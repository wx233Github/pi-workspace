import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { createClient } from '@libsql/client';
import {
  BACKUP_MANIFEST_FILE_NAME,
  DATA_LOCK_FILE_NAME,
  DataMaintenanceError,
  acquireDataLock,
  backupData,
  restoreData,
} from '../src/data-maintenance.ts';

const CREDENTIAL_RECORD = `scrypt-v1:${'a'.repeat(32)}:${'b'.repeat(64)}\n`;

/** 建临时基目录，测试结束后递归删除。 */
async function tempRoot(t) {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'pi-data-maintenance-'));
  t.onTestFinished(async () => {
    assert.equal(dirname(await realpath(dir)), root);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * 造一份接近真实布局的数据目录：app.sqlite(+WAL/SHM)、admin.credentials、
 * sessions/、pi-agent/。`keepDbOpen` 保持连接打开，用于让 -wal/-shm 留在磁盘上。
 */
async function makeDataDir(root, { keepDbOpen = false } = {}) {
  const dir = join(root, 'data');
  await mkdir(dir, { mode: 0o700 });
  const dbPath = join(dir, 'app.sqlite');
  const client = createClient({ url: `file:${dbPath}` });
  await client.execute('PRAGMA journal_mode = WAL');
  await client.execute('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  await client.execute("INSERT INTO notes (body) VALUES ('first')");
  if (!keepDbOpen) await client.close();

  await writeFile(join(dir, 'admin.credentials'), CREDENTIAL_RECORD, { mode: 0o600 });
  await mkdir(join(dir, 'sessions'), { mode: 0o700 });
  await writeFile(join(dir, 'sessions', 'pi-1.jsonl'), '{"id":"pi-1"}\n', { mode: 0o600 });
  await mkdir(join(dir, 'pi-agent', 'skills', 'demo'), { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'pi-agent', 'skills', 'demo', 'SKILL.md'), '# demo\n', { mode: 0o600 });
  return { dir, client };
}

/** 目录快照：相对路径 → 目录标记或文件内容 sha256，用于证明源/备份未被改写。 */
async function treeSnapshot(root, prefix = '') {
  const snapshot = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    // 锁文件是持久 inode，不属于数据内容，也不参与备份。
    if (!prefix && entry.name === DATA_LOCK_FILE_NAME) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      snapshot[relative] = 'dir';
      Object.assign(snapshot, await treeSnapshot(full, relative));
    } else if (entry.isFile()) {
      snapshot[relative] = createHash('sha256').update(await readFile(full)).digest('hex');
    } else if (entry.isSymbolicLink()) {
      snapshot[relative] = 'symlink';
    }
  }
  return snapshot;
}

/** 读取 /proc/self/stat 的 starttime（字段 22），用于构造 PID 复用场景。 */
async function selfStartTime() {
  const statText = await readFile('/proc/self/stat', 'utf8');
  const fields = statText.slice(statText.lastIndexOf(')') + 2).split(' ');
  return fields[19];
}

/** 读取当前 boot_id；与实现使用同一来源，避免测试自造另一套判定。 */
async function currentBootId() {
  try {
    return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  } catch {
    return null;
  }
}

/** 写入一份手工锁记录，覆盖异常退出、PID 复用、非法内容等场景。 */
async function writeLockRecord(dataDir, record) {
  await writeFile(join(dataDir, DATA_LOCK_FILE_NAME), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** 断言 promise 以指定 code 的 DataMaintenanceError 拒绝。 */
async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof DataMaintenanceError, `期望 DataMaintenanceError，实际 ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('数据锁互斥、幂等释放，正常释放后可重新获取', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });

  const release = await acquireDataLock(dataDir);
  const lockPath = join(dataDir, DATA_LOCK_FILE_NAME);
  assert.equal((await stat(lockPath)).mode & 0o777, 0o600);
  const record = await readFile(lockPath, 'utf8');
  assert.ok(!record.includes(dataDir), '锁内容不得包含数据目录路径');
  assert.ok(!record.includes(root), '锁内容不得包含环境路径');

  await rejectsWithCode(acquireDataLock(dataDir), 'DATA_LOCK_BUSY');
  assert.ok((await lstat(lockPath)).isFile(), '活跃锁不得被删除');

  const inodeBefore = (await stat(lockPath)).ino;
  await release();
  assert.ok((await lstat(lockPath)).isFile(), '锁 inode 必须持久保留');
  await release();

  const again = await acquireDataLock(dataDir);
  assert.equal((await stat(lockPath)).ino, inodeBefore, '重新获取必须复用同一锁 inode');
  await again();
});

test('release 结果被缓存：并发与后续调用不影响新持有者', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const lockPath = join(dataDir, DATA_LOCK_FILE_NAME);

  const releaseFirst = await acquireDataLock(dataDir);
  await Promise.all([releaseFirst(), releaseFirst()]);
  assert.ok((await lstat(lockPath)).isFile());

  const releaseSecond = await acquireDataLock(dataDir);
  const secondRecord = await readFile(lockPath, 'utf8');
  // 旧 release 已完成并被缓存，新持有者拿锁后再调用不得删除新锁。
  await releaseFirst();
  assert.equal(await readFile(lockPath, 'utf8'), secondRecord);

  await releaseSecond();
  assert.ok((await lstat(lockPath)).isFile());
});

test('异常退出留下的锁文件由 flock 自动释放，PID 复用不影响重新获取', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });

  await writeLockRecord(dataDir, {
    version: 1,
    pid: 2 ** 31 - 1,
    startTime: '1',
    bootId: await currentBootId(),
    nonce: '0'.repeat(32),
    createdAt: new Date().toISOString(),
  });
  if (process.platform === 'linux') {
    const releaseDead = await acquireDataLock(dataDir);
    await releaseDead();
  } else {
    // 非 Linux 没有内核互斥，stale 锁不自动清理，交由人工处理。
    await rejectsWithCode(acquireDataLock(dataDir), 'DATA_LOCK_UNKNOWN');
    assert.ok((await lstat(join(dataDir, DATA_LOCK_FILE_NAME))).isFile());
  }

  // 同一个 PID 仍活着，但 starttime 对不上：说明是 PID 复用后的旧锁。
  if (process.platform === 'linux') {
    await writeLockRecord(dataDir, {
      version: 1,
      pid: process.pid,
      startTime: '0',
      bootId: await currentBootId(),
      nonce: '1'.repeat(32),
      createdAt: new Date().toISOString(),
    });
    const releaseReused = await acquireDataLock(dataDir);
    await releaseReused();
  }
});

test('无法可靠判定持有者的锁拒绝清理并保留原文件', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const lockPath = join(dataDir, DATA_LOCK_FILE_NAME);

  await writeLockRecord(dataDir, {
    version: 1,
    pid: 1,
    startTime: null,
    bootId: null,
    nonce: '2'.repeat(32),
    createdAt: new Date().toISOString(),
  });
  if (process.platform === 'linux') {
    // 内核锁已证明没有活持有者：合法但无法核验的元数据按 stale 覆盖。
    const release = await acquireDataLock(dataDir);
    await release();
  } else {
    // 文件锁回退路径无法确认 pid 1 是否仍是同一个进程，保守拒绝。
    await rejectsWithCode(acquireDataLock(dataDir), 'DATA_LOCK_UNKNOWN');
    assert.ok((await lstat(lockPath)).isFile());
  }

  await writeFile(lockPath, 'not a lock record\n', { mode: 0o600 });
  if (process.platform === 'linux') {
    // flock 是唯一判据；格式异常的诊断元数据在取得锁后直接覆盖。
    const release = await acquireDataLock(dataDir);
    await release();
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).version, 1);
  } else {
    await rejectsWithCode(acquireDataLock(dataDir), 'DATA_LOCK_UNKNOWN');
    assert.equal(await readFile(lockPath, 'utf8'), 'not a lock record\n');
  }

  await rm(lockPath);
  await symlink(join(root, 'elsewhere'), lockPath);
  await rejectsWithCode(acquireDataLock(dataDir), 'DATA_LOCK_UNKNOWN');
  assert.ok((await lstat(lockPath)).isSymbolicLink());
});

test('释放时发现锁已被替换则报错且不删除他人锁', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });

  const release = await acquireDataLock(dataDir);
  const lockPath = join(dataDir, DATA_LOCK_FILE_NAME);
  await writeLockRecord(dataDir, {
    version: 1,
    pid: process.pid,
    startTime: await selfStartTime(),
    bootId: await currentBootId(),
    nonce: 'f'.repeat(32),
    createdAt: new Date().toISOString(),
  });

  if (process.platform === 'linux') {
    // flock 路径不依赖元数据归属：release 只关闭 fd，不会误删或报错。
    await release();
    assert.ok((await lstat(lockPath)).isFile());
  } else {
    await rejectsWithCode(release(), 'DATA_LOCK_LOST');
    assert.ok((await lstat(lockPath)).isFile());
  }
});

test.skipIf(process.platform !== 'linux')('flock 异常退出返回安全 DATA_LOCK_UNKNOWN，不泄漏原始错误', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const binDir = join(root, 'bin');
  await mkdir(binDir);
  await writeFile(join(binDir, 'flock'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });

  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}:${originalPath}`;
  try {
    await assert.rejects(acquireDataLock(dataDir), (error) => {
      assert.ok(error instanceof DataMaintenanceError);
      assert.equal(error.code, 'DATA_LOCK_UNKNOWN');
      for (const leaked of [binDir, '#!/bin/sh', 'exit 7']) {
        assert.ok(!error.message.includes(leaked), `错误消息泄漏了 ${leaked}`);
      }
      return true;
    });
  } finally {
    process.env.PATH = originalPath;
  }
});

test.skipIf(process.platform !== 'linux')('flock 缺失返回安全 DATA_LOCK_UNKNOWN，不泄漏路径', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const emptyBin = join(root, 'empty-bin');
  await mkdir(emptyBin);

  const originalPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    await assert.rejects(acquireDataLock(dataDir), (error) => {
      assert.ok(error instanceof DataMaintenanceError);
      assert.equal(error.code, 'DATA_LOCK_UNKNOWN');
      assert.ok(!error.message.includes(emptyBin));
      assert.ok(!error.message.includes('ENOENT'));
      return true;
    });
  } finally {
    process.env.PATH = originalPath;
  }
});

test.skipIf(process.platform !== 'linux')('持锁子进程被 SIGKILL 后内核释放 flock，重新获取复用同一 inode', async (t) => {
  const root = await tempRoot(t);
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const lockPath = join(dataDir, DATA_LOCK_FILE_NAME);
  const moduleUrl = new URL('../src/data-maintenance.ts', import.meta.url).href;
  const script = [
    `import { acquireDataLock } from ${JSON.stringify(moduleUrl)};`,
    'await acquireDataLock(process.argv[1]);',
    "process.stdout.write('locked\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dataDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  t.onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child lock timeout: ${stderr}`));
    }, 10_000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('locked\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`child exited before ready: code=${code} signal=${signal} stderr=${stderr}`));
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const inodeBefore = (await stat(lockPath)).ino;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;

  const release = await acquireDataLock(dataDir);
  assert.equal((await stat(lockPath)).ino, inodeBefore, '重新获取必须复用被杀进程留下的锁 inode');
  await release();
  assert.ok((await lstat(lockPath)).isFile());
});

test('备份完整复制数据目录、排除锁，恢复只写入全新目录且不改动源与备份', async (t) => {
  const root = await tempRoot(t);
  const { dir: source, client } = await makeDataDir(root, { keepDbOpen: true });
  const backupDir = join(root, 'data-backup');
  const restoredDir = join(root, 'data-restored');

  try {
    // 超过单个复制块（64 KiB）的文件，覆盖逐块复制与完整性校验。
    const largeSession = Buffer.alloc(200 * 1024);
    for (let index = 0; index < largeSession.length; index += 1) largeSession[index] = index % 251;
    await writeFile(join(source, 'sessions', 'large.jsonl'), largeSession, { mode: 0o600 });
    // Pi 扩展辅助脚本依赖 owner 执行位，备份/恢复必须保留。
    await mkdir(join(source, 'pi-agent', 'extensions'), { mode: 0o700 });
    await writeFile(join(source, 'pi-agent', 'extensions', 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    const sourceBefore = await treeSnapshot(source);
    const manifest = await backupData(source, backupDir);
    assert.equal(manifest.version, 1);

    assert.ok((await lstat(join(source, DATA_LOCK_FILE_NAME))).isFile(), '锁文件必须持久保留');
    assert.deepEqual(await treeSnapshot(source), sourceBefore, '备份不得改动源数据');

    const backupTree = await treeSnapshot(backupDir);
    for (const required of [
      'app.sqlite',
      'app.sqlite-wal',
      'app.sqlite-shm',
      'admin.credentials',
      'sessions/pi-1.jsonl',
      'pi-agent/skills/demo/SKILL.md',
      'pi-agent/extensions/run.sh',
      BACKUP_MANIFEST_FILE_NAME,
    ]) {
      assert.ok(required in backupTree, `备份缺少 ${required}`);
    }
    assert.ok(!(DATA_LOCK_FILE_NAME in backupTree), '备份不得包含锁文件');
    assert.equal((await stat(backupDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(backupDir, 'admin.credentials'))).mode & 0o777, 0o600);
    assert.equal(
      (await stat(join(backupDir, 'pi-agent', 'extensions', 'run.sh'))).mode & 0o777,
      0o700,
      '备份必须保留 owner 执行位并清除 group/other',
    );

    const backupBefore = await treeSnapshot(backupDir);
    await restoreData(backupDir, restoredDir);
    assert.deepEqual(await treeSnapshot(backupDir), backupBefore, '恢复不得改动备份');

    const restoredTree = await treeSnapshot(restoredDir);
    for (const [path, value] of Object.entries(backupTree)) {
      if (path === BACKUP_MANIFEST_FILE_NAME) continue;
      assert.equal(restoredTree[path], value, `恢复后的 ${path} 与备份不一致`);
    }
    assert.ok(!(BACKUP_MANIFEST_FILE_NAME in restoredTree), '恢复目录不保留备份清单');
    assert.ok(!(DATA_LOCK_FILE_NAME in restoredTree));
    assert.equal((await stat(restoredDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(restoredDir, 'sessions'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(restoredDir, 'admin.credentials'))).mode & 0o777, 0o600);
    assert.equal(
      (await stat(join(restoredDir, 'pi-agent', 'extensions', 'run.sh'))).mode & 0o777,
      0o700,
      '恢复必须保留 owner 执行位并清除 group/other',
    );
    assert.equal(
      (await stat(join(restoredDir, 'pi-agent', 'skills', 'demo', 'SKILL.md'))).mode & 0o777,
      0o600,
      '无执行位的普通文件不得变成可执行',
    );

    const restoredDb = createClient({ url: `file:${join(restoredDir, 'app.sqlite')}` });
    try {
      const rows = await restoredDb.execute('SELECT body FROM notes');
      assert.equal(rows.rows[0].body, 'first');
    } finally {
      restoredDb.close();
    }

    assert.deepEqual(await treeSnapshot(source), sourceBefore, '恢复不得改动源数据');
  } finally {
    await client.close();
  }
});

test('服务持锁时备份返回 busy，目标不存在且不留下 staging', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const backupDir = join(root, 'data-backup');

  const release = await acquireDataLock(source);
  const sourceBefore = await treeSnapshot(source);
  try {
    await rejectsWithCode(backupData(source, backupDir), 'DATA_LOCK_BUSY');
    await assert.rejects(lstat(backupDir), { code: 'ENOENT' });
    assert.deepEqual(await treeSnapshot(source), sourceBefore);
  } finally {
    await release();
  }
});

test('备份拒绝已存在目标与位于源内的目标', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const existing = join(root, 'existing');
  await mkdir(existing);
  await writeFile(join(existing, 'keep.txt'), 'keep\n');

  await rejectsWithCode(backupData(source, existing), 'BACKUP_TARGET_EXISTS');
  assert.equal(await readFile(join(existing, 'keep.txt'), 'utf8'), 'keep\n');

  await rejectsWithCode(backupData(source, join(source, 'nested-backup')), 'BACKUP_TARGET_INSIDE_SOURCE');
  await assert.rejects(lstat(join(source, 'nested-backup')), { code: 'ENOENT' });
});

test('备份拒绝符号链接与特殊文件，失败后清理 staging 并释放 flock', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const backupDir = join(root, 'data-backup');
  const outside = join(root, 'outside.txt');
  await writeFile(outside, 'outside\n');
  await symlink(outside, join(source, 'link.txt'));

  await rejectsWithCode(backupData(source, backupDir), 'BACKUP_ENTRY_UNSUPPORTED');
  await assert.rejects(lstat(backupDir), { code: 'ENOENT' });
  assert.ok((await lstat(join(source, DATA_LOCK_FILE_NAME))).isFile(), '锁文件必须持久保留');
  assert.deepEqual(
    (await readdir(root)).sort(),
    ['data', 'outside.txt'].sort(),
    '失败后不得留下 staging 目录',
  );

  await rm(join(source, 'link.txt'));
  const server = createServer();
  const socketPath = join(source, 'special.sock');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  try {
    await rejectsWithCode(backupData(source, backupDir), 'BACKUP_ENTRY_UNSUPPORTED');
    await assert.rejects(lstat(backupDir), { code: 'ENOENT' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SQLite 完整性检查失败时备份失败并清理目标', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  // 关掉 WAL 后 SQLite 可能留下 sidecar；不先移除，损坏的主库会被 WAL 里的内容掩盖。
  await rm(join(source, 'app.sqlite-wal'), { force: true });
  await rm(join(source, 'app.sqlite-shm'), { force: true });
  await writeFile(join(source, 'app.sqlite'), Buffer.alloc(4096));
  const backupDir = join(root, 'data-backup');

  await rejectsWithCode(backupData(source, backupDir), 'BACKUP_INTEGRITY_FAILED');
  await assert.rejects(lstat(backupDir), { code: 'ENOENT' });
  assert.ok((await lstat(join(source, DATA_LOCK_FILE_NAME))).isFile(), '锁文件必须持久保留');
  assert.deepEqual((await readdir(root)).sort(), ['data']);
});

test('恢复拒绝已存在目录、清单版本不符、清单与内容不一致', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const backupDir = join(root, 'data-backup');
  await backupData(source, backupDir);
  const restoredDir = join(root, 'data-restored');

  await mkdir(restoredDir, { mode: 0o700 });
  await writeFile(join(restoredDir, 'keep.txt'), 'keep\n');
  await rejectsWithCode(restoreData(backupDir, restoredDir), 'RESTORE_TARGET_EXISTS');
  assert.equal(await readFile(join(restoredDir, 'keep.txt'), 'utf8'), 'keep\n');
  await rm(restoredDir, { recursive: true });

  const manifestPath = join(backupDir, BACKUP_MANIFEST_FILE_NAME);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: 2 })}\n`);
  await rejectsWithCode(restoreData(backupDir, restoredDir), 'BACKUP_INVALID');
  await assert.rejects(lstat(restoredDir), { code: 'ENOENT' });

  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);
  await writeFile(join(backupDir, 'extra.txt'), 'extra\n');
  await rejectsWithCode(restoreData(backupDir, restoredDir), 'BACKUP_INVALID');
  await assert.rejects(lstat(restoredDir), { code: 'ENOENT' });
});

test('恢复拒绝备份内的符号链接，且不留下新目录', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const backupDir = join(root, 'data-backup');
  await backupData(source, backupDir);
  const outside = join(root, 'outside.txt');
  await writeFile(outside, 'outside\n');
  await symlink(outside, join(backupDir, 'link.txt'));
  const restoredDir = join(root, 'data-restored');

  await rejectsWithCode(restoreData(backupDir, restoredDir), 'BACKUP_ENTRY_UNSUPPORTED');
  await assert.rejects(lstat(restoredDir), { code: 'ENOENT' });
});

test('恢复用清单 sha256 检出同长度内容损坏', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const backupDir = join(root, 'data-backup');
  await backupData(source, backupDir);
  const restoredDir = join(root, 'data-restored');

  const sessionFile = join(backupDir, 'sessions', 'pi-1.jsonl');
  const content = await readFile(sessionFile);
  content[0] ^= 0xff;
  await writeFile(sessionFile, content);

  await rejectsWithCode(restoreData(backupDir, restoredDir), 'BACKUP_INVALID');
  await assert.rejects(lstat(restoredDir), { code: 'ENOENT' });
});

test('恢复后 SQLite 校验失败时删除新建目录', async (t) => {
  const root = await tempRoot(t);
  const { dir: source } = await makeDataDir(root);
  const backupDir = join(root, 'data-backup');
  await backupData(source, backupDir);
  const restoredDir = join(root, 'data-restored');

  await rm(join(backupDir, 'app.sqlite-wal'), { force: true });
  await rm(join(backupDir, 'app.sqlite-shm'), { force: true });
  const manifestPath = join(backupDir, BACKUP_MANIFEST_FILE_NAME);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.entries = manifest.entries.filter(
    (entry) => entry.path !== 'app.sqlite-wal' && entry.path !== 'app.sqlite-shm',
  );

  const dbPath = join(backupDir, 'app.sqlite');
  const size = (await stat(dbPath)).size;
  const corrupted = Buffer.alloc(size);
  await writeFile(dbPath, corrupted);
  // 清单同步改为损坏后的 sha256，让校验真正落到 SQLite integrity_check。
  const databaseEntry = manifest.entries.find((entry) => entry.path === 'app.sqlite');
  databaseEntry.size = corrupted.length;
  databaseEntry.sha256 = createHash('sha256').update(corrupted).digest('hex');
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  await rejectsWithCode(restoreData(backupDir, restoredDir), 'BACKUP_INTEGRITY_FAILED');
  await assert.rejects(lstat(restoredDir), { code: 'ENOENT' });
});
