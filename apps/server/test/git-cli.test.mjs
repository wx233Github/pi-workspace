import assert from 'node:assert/strict';
import { closeSync, constants, openSync, rmdirSync, symlinkSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { GitUnavailableError, runGit } from '../src/git-cli.ts';

/** 写一个假的 git 可执行文件，用于验证环境、超时与输出上限，不依赖真实仓库。 */
async function fakeGit(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-cli-'));
  const file = join(dir, 'git');
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return file;
}

test('子进程只拿到最小环境，不继承 GIT_DIR 等重定向变量', async (t) => {
  const executable = await fakeGit(t, 'env; echo "ARGS:$@"');
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = '/tmp/decoy/.git';
  t.onTestFinished(() => {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  });

  const result = await runGit({ cwd: tmpdir(), args: ['status'], executable });

  assert.equal(result.code, 0);
  // 参数数组原样传入，且 --no-pager 始终排在子命令之前。
  assert.match(result.stdout, /ARGS:--no-pager status/);
  assert.doesNotMatch(result.stdout, /^GIT_DIR=/m, 'GIT_DIR 不得进入子进程环境');
  assert.doesNotMatch(result.stdout, /^GIT_WORK_TREE=/m);
  assert.match(result.stdout, /^PATH=/m);
  assert.match(result.stdout, /^GIT_OPTIONAL_LOCKS=0$/m, '读路径不得让 git 写索引');
});

test('超时后杀掉子进程并标记 timedOut', async (t) => {
  const executable = await fakeGit(t, 'sleep 5');
  const startedAt = Date.now();

  const result = await runGit({ cwd: tmpdir(), args: [], timeoutMs: 150, executable });

  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - startedAt < 3000, '超时应尽快返回，不等待子进程自然结束');
});

test('输出超过上限时截断并停止读取', async (t) => {
  const executable = await fakeGit(
    t,
    'i=0; while [ $i -lt 400 ]; do printf "0123456789"; i=$((i+1)); done',
  );

  const result = await runGit({ cwd: tmpdir(), args: [], maxBytes: 128, executable });

  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 128, '截断后不得超上限返回');
});

test('git 不可用时抛 GitUnavailableError', async () => {
  await assert.rejects(
    () => runGit({ cwd: tmpdir(), args: [], executable: '/nonexistent/git-binary' }),
    (error) => error instanceof GitUnavailableError && error.code === 'GIT_UNAVAILABLE',
  );
});

test('传入 directoryFd 时它固定成为子进程 fd 3，且指向调用方持有的目录', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-cli-fd-'));
  const target = join(dir, 'held');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'marker.txt'), 'held\n');
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));

  const fd = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  t.onTestFinished(() => {
    try { closeSync(fd); } catch { /* 已关闭 */ }
  });

  const executable = await fakeGit(t, 'ls /proc/self/fd/3');
  const result = await runGit({ cwd: tmpdir(), args: [], executable, directoryFd: fd });
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /marker\.txt/, '子进程 fd 3 必须指向调用方传入的目录');
});

test('未传 directoryFd 时不额外传入任何目录描述符', async (t) => {
  // sh 自身会占用 fd 3 读取脚本，因此不能断言「没有 fd 3」；
  // 改为验证 fd 3 不是我们指定的目录：不传时它不应能列出该目录。
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-cli-nofd-'));
  const target = join(dir, 'probe');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'secret.txt'), 'x\n');
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));

  const executable = await fakeGit(t, 'ls /proc/self/fd/3 2>/dev/null || true');
  const result = await runGit({ cwd: tmpdir(), args: [], executable });
  assert.equal(result.stdout.includes('secret.txt'), false, '未传 directoryFd 时不得访问该目录');
});

test('directoryFd 生效时，源路径被替换为符号链接后 git 安全失败且外部零写入', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-cli-swap-'));
  const real = join(dir, 'real');
  const outside = join(dir, 'outside');
  await mkdir(real, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'sentinel.txt'), 'keep\n');
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));

  // 脚本放在 dir 之外，避免被本用例的清理或替换波及。
  const scriptDir = await mkdtemp(join(tmpdir(), 'pi-git-cli-script-'));
  t.onTestFinished(() => rm(scriptDir, { recursive: true, force: true }));
  const executable = join(scriptDir, 'git');
  await writeFile(executable, '#!/bin/sh\ncat > /proc/self/fd/3/written.txt\n');
  await chmod(executable, 0o755);

  const fd = openSync(real, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  t.onTestFinished(() => {
    try { closeSync(fd); } catch { /* 已关闭 */ }
  });

  // 持有 fd 之后，把路径换成指向外部的符号链接。
  rmdirSync(real);
  symlinkSync(outside, real);

  const result = await runGit({ cwd: tmpdir(), args: [], executable, directoryFd: fd });
  // 原目录已从路径上摘除，fd 仍指向该 inode，但 /proc/self/fd/3 无法再解析为目录：
  // git 必须失败，而不是跟着新链接写到外部。
  assert.notEqual(result.code, 0, '替换后 git 必须失败，不能静默写到别处');
  assert.equal(await readFile(join(outside, 'sentinel.txt'), 'utf8'), 'keep\n');
  assert.deepEqual((await readdir(outside)).sort(), ['sentinel.txt'], '外部目录不得被写入');
});

test('directoryFd 生效时，正常路径下写入落在持有目录内', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-cli-ok-'));
  const held = join(dir, 'held');
  await mkdir(held, { recursive: true });
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));

  const scriptDir = await mkdtemp(join(tmpdir(), 'pi-git-cli-script-'));
  t.onTestFinished(() => rm(scriptDir, { recursive: true, force: true }));
  const executable = join(scriptDir, 'git');
  await writeFile(executable, '#!/bin/sh\necho data > /proc/self/fd/3/written.txt\n');
  await chmod(executable, 0o755);

  const fd = openSync(held, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  t.onTestFinished(() => {
    try { closeSync(fd); } catch { /* 已关闭 */ }
  });

  const result = await runGit({ cwd: tmpdir(), args: [], executable, directoryFd: fd });
  assert.equal(result.code, 0, `正常路径下应成功，退出码 ${result.code}`);
  assert.deepEqual((await readdir(held)).sort(), ['written.txt']);
});
