import { createHash, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { z } from 'zod';

/** 数据目录内的固定锁文件；备份与恢复都按名字排除它。 */
export const DATA_LOCK_FILE_NAME = '.data.lock';

/** 备份根目录内的清单文件；恢复时只用于校验，不复制进新数据目录。 */
export const BACKUP_MANIFEST_FILE_NAME = 'backup-manifest.json';

const BACKUP_FORMAT = 'pi-workspace-backup';
const BACKUP_VERSION = 1;
const LOCK_RECORD_MAX_BYTES = 4096;
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const COPY_CHUNK_BYTES = 64 * 1024;
const LOCK_ACQUIRE_ATTEMPTS = 3;
/** util-linux flock 在锁冲突时使用的退出码（-E 42），与命令自身错误区分。 */
const FLOCK_CONFLICT_EXIT_CODE = 42;
const FLOCK_TIMEOUT_MS = 5000;

export type DataMaintenanceErrorCode =
  | 'DATA_DIR_INVALID'
  | 'DATA_LOCK_BUSY'
  | 'DATA_LOCK_UNKNOWN'
  | 'DATA_LOCK_LOST'
  | 'BACKUP_SOURCE_INVALID'
  | 'BACKUP_TARGET_EXISTS'
  | 'BACKUP_TARGET_INSIDE_SOURCE'
  | 'BACKUP_ENTRY_UNSUPPORTED'
  | 'BACKUP_INVALID'
  | 'BACKUP_INTEGRITY_FAILED'
  | 'RESTORE_TARGET_EXISTS'
  | 'RESTORE_TARGET_INSIDE_BACKUP';

/**
 * 数据维护操作的结构化错误。
 *
 * `message` 只包含相对条目名与通用描述，不包含绝对路径或环境信息；
 * 调用方（CLI/启动流程）按 `code` 决定退出码与提示，不要把原始文件系统错误直接透出。
 */
export class DataMaintenanceError extends Error {
  readonly code: DataMaintenanceErrorCode;

  constructor(code: DataMaintenanceErrorCode, message: string) {
    super(message);
    this.name = 'DataMaintenanceError';
    this.code = code;
  }
}

/** 锁文件记录：只描述持有者身份，不含数据目录、主机名或环境变量。 */
const LockRecordSchema = z.object({
  version: z.literal(1),
  pid: z.number().int().positive().max(2 ** 31),
  startTime: z.string().regex(/^\d+$/).nullable(),
  bootId: z.string().min(1).max(128).nullable(),
  nonce: z.string().regex(/^[a-f0-9]{32}$/),
  createdAt: z.string().min(1),
});

type LockRecord = z.infer<typeof LockRecordSchema>;

type ProcessIdentity = {
  pid: number;
  startTime: string | null;
  bootId: string | null;
};

/** 备份清单条目：路径相对于数据目录，文件带字节数与 sha256，目录不带。 */
const BackupEntrySchema = z
  .object({
    path: z.string().min(1).max(4096).refine(isSafeRelativePath, 'Entry path must be a safe relative path'),
    kind: z.enum(['file', 'dir']),
    size: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .refine(
    (entry) =>
      entry.kind === 'dir'
        ? entry.size === undefined && entry.sha256 === undefined
        : typeof entry.size === 'number' && typeof entry.sha256 === 'string',
    'Entry metadata does not match its kind',
  );

export type BackupEntry = z.infer<typeof BackupEntrySchema>;

const BackupManifestSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.literal(BACKUP_VERSION),
  createdAt: z.string().min(1),
  entries: z.array(BackupEntrySchema).min(1),
});

export type BackupManifest = z.infer<typeof BackupManifestSchema>;

/**
 * 获取数据目录锁。锁文件固定为 `<dataDir>/.data.lock`。
 *
 * Linux 用 util-linux `flock` 对已打开的锁 fd 加锁：flock(2) 的锁关联 open file
 * description，父子进程复制的 fd 共享同一把锁，直到所有副本关闭才释放。
 * 因此父进程打开一次锁文件、由 flock 子进程对同一 fd 加锁，父 fd 保持到 release，
 * 进程崩溃时内核关闭 fd 自动释放。锁基于文件 inode，跨 network/PID namespace 生效。
 * 锁文件持久保留、从不 unlink（unlink 会换 inode，破坏跨容器互斥）；备份按名字排除。
 * 运行环境要求 util-linux 的 flock 命令（容器镜像需安装 util-linux），且并发实例
 * 必须挂载同一数据目录 inode；NFS/CIFS 的锁语义取决于服务端与挂载配置，需要单独验收。
 *
 * 锁文件内容仅为诊断元数据，取得 flock 后覆盖；格式异常不会阻塞 Linux 获取。
 * 非 Linux 回退到独占文件锁；无法用内核锁串行化时，任何已存在的锁都不自动清理：
 * 存活持有者返回 `DATA_LOCK_BUSY`，其余情况返回 `DATA_LOCK_UNKNOWN` 并提示人工处理。
 *
 * 正常返回的 release 必须 await；其结果按次缓存，重复或并发调用都返回第一次的结果，
 * 因此第一次释放成功后即使新持有者已拿锁，再次调用旧 release 也不会触碰新锁。
 *
 * `dataDir` 可以是原始路径；目录不存在时会以 0700 创建，内部使用 realpath 后的路径。
 */
export async function acquireDataLock(dataDir: string): Promise<() => Promise<void>> {
  const directory = await resolveDataDirectory(dataDir);
  const lockPath = join(directory, DATA_LOCK_FILE_NAME);
  const self = await currentIdentity();
  const nonce = randomBytes(16).toString('hex');
  const record: LockRecord = {
    version: 1,
    pid: self.pid,
    startTime: self.startTime,
    bootId: self.bootId,
    nonce,
    createdAt: new Date().toISOString(),
  };

  if (process.platform === 'linux') {
    return acquireFlock(lockPath, record);
  }
  return acquireFileLock(lockPath, record, self, nonce);
}

/** 文件锁回退路径（非 Linux）：只做独占创建；stale 锁一律交人工处理，不做读后删除。 */
async function acquireFileLock(
  lockPath: string,
  record: LockRecord,
  self: ProcessIdentity,
  nonce: string,
): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < LOCK_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      await createLockFile(lockPath, record);
      return onceAsync(() => releaseDataLock(lockPath, nonce));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const existing = await readLockRecord(lockPath);
    // 读取前锁刚好消失：直接重试独占创建。
    if (existing === null) continue;
    const verdict = await classifyLock(existing, self);
    if (verdict === 'live') {
      throw new DataMaintenanceError('DATA_LOCK_BUSY', 'Data directory is locked by a running process');
    }
    // 没有内核互斥时，任何 stale 判定都可能与并发抢锁进程穿插；
    // 保守拒绝，交由人工确认后删除，绝不自动 unlink。
    throw new DataMaintenanceError(
      'DATA_LOCK_UNKNOWN',
      'Stale data lock requires manual removal on this platform',
    );
  }

  throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock changed while acquiring; retry');
}

/** 把释放操作收敛为单次执行：并发与后续调用共享第一次的 promise 与结果。 */
function onceAsync(operation: () => Promise<void>): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return () => {
    promise ??= operation();
    return promise;
  };
}

/**
 * Linux 锁：父进程打开持久锁文件，flock 子进程对继承的 fd 3 加锁后立即退出。
 *
 * flock(2) 的锁挂在 open file description 上，子进程退出不会释放，父进程保持
 * 同一个 fd 直到 release；崩溃时内核关闭 fd 自动释放。锁文件永不 unlink，
 * 保证所有容器/进程看到同一个 inode。
 */
async function acquireFlock(lockPath: string, record: LockRecord): Promise<() => Promise<void>> {
  let handle: FileHandle;
  try {
    handle = await open(
      lockPath,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } catch {
    throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock path is not a writable regular file');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock path is not a regular file');
    }
    await lockFileDescriptor(handle.fd);
    // 锁已由内核授予后才写诊断元数据；内容异常不会影响互斥判定。
    await writeLockMetadata(handle, record);
    return onceAsync(async () => {
      await handle.close();
    });
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/** 用 util-linux flock 对继承到子进程 fd 3 的已打开文件加非阻塞排他锁。 */
async function lockFileDescriptor(fd: number): Promise<void> {
  const child = spawn(
    'flock',
    ['-n', '-E', String(FLOCK_CONFLICT_EXIT_CODE), '3'],
    {
      // 子进程只拿到 PATH；不传其余环境变量。fd 被放到子进程的 fd 3。
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'ignore', 'pipe', fd],
    },
  );
  const { code } = await waitForFlockExit(child);
  if (code === 0) return;
  if (code === FLOCK_CONFLICT_EXIT_CODE) {
    throw new DataMaintenanceError('DATA_LOCK_BUSY', 'Data directory is locked by a running process');
  }
  if (code === 127) {
    throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'flock utility is not available');
  }
  throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock helper could not acquire the lock');
}

/** 等待 flock 子进程退出；stderr 只消费不写入错误消息，避免泄漏原始错误文本。 */
function waitForFlockExit(child: ChildProcess): Promise<{ code: number | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock helper timed out'));
    }, FLOCK_TIMEOUT_MS);
    child.stderr?.resume();
    child.once('error', () => {
      clearTimeout(timer);
      rejectPromise(new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock helper could not be started'));
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolvePromise({ code });
    });
  });
}

/** 取得 flock 后覆盖诊断元数据；文件句柄保持打开，锁随句柄关闭而释放。 */
async function writeLockMetadata(handle: FileHandle, record: LockRecord): Promise<void> {
  await handle.truncate(0);
  await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
  await handle.chmod(0o600);
  await handle.sync();
}

/**
 * 备份整个数据目录到 `targetDir`，并在复制期间对源目录持有同一把数据锁。
 *
 * - 复制 app.sqlite（含 -wal/-shm）、admin.credentials、sessions、pi-agent 等全部条目；
 * - 排除本模块的锁文件；拒绝符号链接与特殊文件，不跟随链接；
 * - 先在目标父目录内的 staging 目录完成复制、清单校验与 SQLite integrity_check，
 *   最后 rename 发布，目标已存在时失败且不覆盖；
 * - 源目录与目标目录不得重叠。
 *
 * 面向离线、可信的数据目录：符号链接检查基于 lstat，不承诺防御同权限进程
 * 在复制期间替换路径；该场景应停止服务并由受信任管理员操作。
 *
 * 任何失败都会清理 staging 并释放锁，源数据不被修改。
 * 返回写入备份的清单；清单不含绝对路径。
 */
export async function backupData(sourceDir: string, targetDir: string): Promise<BackupManifest> {
  const source = await resolveExistingDirectory(sourceDir, 'BACKUP_SOURCE_INVALID');
  const target = await resolveNewTarget(targetDir, 'BACKUP_TARGET_EXISTS');
  if (isSameOrInside(source, target)) {
    throw new DataMaintenanceError('BACKUP_TARGET_INSIDE_SOURCE', 'Backup target must be outside the data directory');
  }

  const release = await acquireDataLock(source);
  try {
    return await createBackup(source, target);
  } finally {
    await release();
  }
}

/**
 * 从备份恢复到全新的数据目录 `newDataDir`。
 *
 * 目标必须不存在，恢复只创建并写入该目录，绝不覆盖既有数据；备份目录本身只读。
 * 恢复前校验清单版本、清单与备份树的一致性、最小结构（app.sqlite/admin.credentials/sessions），
 * 复制后在新目录的副本上执行 SQLite integrity_check；任一步失败都会删除新建目录。
 * 清单文件不复制进新数据目录，锁文件也不会被恢复。
 */
export async function restoreData(backupDir: string, newDataDir: string): Promise<BackupManifest> {
  const backup = await resolveExistingDirectory(backupDir, 'BACKUP_INVALID');
  const target = await resolveNewTarget(newDataDir, 'RESTORE_TARGET_EXISTS');
  if (isSameOrInside(backup, target) || isSameOrInside(target, backup)) {
    throw new DataMaintenanceError(
      'RESTORE_TARGET_INSIDE_BACKUP',
      'Restore target must be outside the backup directory',
    );
  }

  const manifest = await readBackupManifest(backup);
  const entries = await scanTree(backup);
  assertManifestMatches(manifest.entries, entries);
  assertRequiredEntries(entries);

  try {
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new DataMaintenanceError('RESTORE_TARGET_EXISTS', 'Restore target already exists');
    }
    throw error;
  }

  try {
    await copyTree(backup, target);
    // 校验在新目录的临时副本上进行，恢复出来的目录与备份逐字节一致。
    await verifySqliteCopy(dirname(target), join(target, 'app.sqlite'));
    return manifest;
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** 备份主流程：staging 复制 → 清单 → 完整性校验 → 原子发布。 */
async function createBackup(source: string, target: string): Promise<BackupManifest> {
  const parent = dirname(target);
  const staging = await mkdtemp(join(parent, `.${basename(target)}.staging-`));
  try {
    await assertNoReservedManifest(source);
    const entries = await copyTree(source, staging);
    assertRequiredEntries(entries);
    // 完整性检查只读取 staging 的临时副本，保证发布出去的备份与源逐字节一致。
    await verifySqliteCopy(parent, join(staging, 'app.sqlite'));

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      entries,
    };
    await writeNewFile(join(staging, BACKUP_MANIFEST_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
    await publishDirectory(staging, target, 'BACKUP_TARGET_EXISTS');
    return manifest;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** 创建锁文件并写入身份记录；写入失败时删除本次创建的半成品锁。 */
async function createLockFile(lockPath: string, record: LockRecord): Promise<void> {
  const handle = await open(
    lockPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await unlink(lockPath).catch(() => {});
    throw error;
  }
  await handle.close();
}

/** 释放锁：只删除 nonce 仍属于本次获取的锁文件。 */
async function releaseDataLock(lockPath: string, nonce: string): Promise<void> {
  let handle;
  try {
    handle = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new DataMaintenanceError('DATA_LOCK_LOST', 'Data lock file can no longer be read');
  }
  try {
    const info = await handle.stat();
    const current = await lstat(lockPath).catch(() => null);
    if (!info.isFile() || current === null || current.dev !== info.dev || current.ino !== info.ino) {
      throw new DataMaintenanceError('DATA_LOCK_LOST', 'Data lock file was replaced by another owner');
    }
    const parsed = parseLockRecord(await handle.readFile('utf8'));
    if (parsed.nonce !== nonce) {
      throw new DataMaintenanceError('DATA_LOCK_LOST', 'Data lock file was replaced by another owner');
    }
    await unlink(lockPath);
  } catch (error) {
    if (error instanceof DataMaintenanceError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new DataMaintenanceError('DATA_LOCK_LOST', 'Data lock could not be released cleanly');
  } finally {
    await handle.close();
  }
}

/** 读取锁文件；不存在返回 null，格式非法或不是普通文件则拒绝。 */
async function readLockRecord(lockPath: string): Promise<LockRecord | null> {
  let handle;
  try {
    handle = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock file is not readable as a regular file');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > LOCK_RECORD_MAX_BYTES) {
      throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock file is not a valid lock record');
    }
    return parseLockRecord(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
}

function parseLockRecord(text: string): LockRecord {
  const parsed = LockRecordSchema.safeParse(safeJsonParse(text));
  if (!parsed.success) {
    throw new DataMaintenanceError('DATA_LOCK_UNKNOWN', 'Data lock file is malformed; resolve it manually');
  }
  return parsed.data;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function currentIdentity(): Promise<ProcessIdentity> {
  return {
    pid: process.pid,
    startTime: await readProcessStartTime(process.pid),
    bootId: await readBootId(),
  };
}

/** 读取 /proc/<pid>/stat 的 starttime（第 22 个字段），用于区分 PID 复用。 */
async function readProcessStartTime(pid: number): Promise<string | null> {
  try {
    const text = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/** 读取本次启动的 boot_id；与锁记录不同则说明持有者来自上一次启动。 */
async function readBootId(): Promise<string | null> {
  try {
    const value = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** 进程存活探测；无法判断时返回 null，由调用方按保守策略拒绝。 */
async function isPidAlive(pid: number): Promise<boolean | null> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return null;
  }
}

/** 判定锁持有者：live=仍存活，stale=可安全清理，unknown=需人工处理。 */
async function classifyLock(record: LockRecord, self: ProcessIdentity): Promise<'live' | 'stale' | 'unknown'> {
  if (record.pid === self.pid) {
    if (record.startTime !== null && self.startTime !== null) {
      return record.startTime === self.startTime ? 'live' : 'stale';
    }
    return 'live';
  }
  // 单机部署：上一次启动的进程不可能仍然存活。数据目录跨机共享不在支持范围内。
  if (record.bootId !== null && self.bootId !== null && record.bootId !== self.bootId) return 'stale';

  const alive = await isPidAlive(record.pid);
  if (alive === false) return 'stale';
  if (alive === null) return 'unknown';
  if (record.startTime === null || self.bootId === null) return 'unknown';

  const currentStartTime = await readProcessStartTime(record.pid);
  if (currentStartTime === null) return 'unknown';
  return currentStartTime === record.startTime ? 'live' : 'stale';
}

/** 递归复制数据树并返回清单条目；排除锁，拒绝符号链接与特殊文件。 */
async function copyTree(sourceRoot: string, destRoot: string): Promise<BackupEntry[]> {
  const entries: BackupEntry[] = [];

  async function walk(sourceDir: string, destDir: string, prefix: string): Promise<void> {
    for (const dirent of await readdir(sourceDir, { withFileTypes: true })) {
      const entryPath = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      if (!prefix && dirent.name === DATA_LOCK_FILE_NAME) continue;
      if (!prefix && dirent.name === BACKUP_MANIFEST_FILE_NAME) continue;

      const sourcePath = join(sourceDir, dirent.name);
      const destPath = join(destDir, dirent.name);
      const info = await lstat(sourcePath);
      if (info.isSymbolicLink()) throw unsupportedEntry(entryPath);
      if (info.isDirectory()) {
        await mkdir(destPath, { mode: 0o700 });
        entries.push({ path: entryPath, kind: 'dir' });
        await walk(sourcePath, destPath, entryPath);
        continue;
      }
      if (!info.isFile()) throw unsupportedEntry(entryPath);
      const copied = await copyRegularFile(sourcePath, destPath, entryPath);
      entries.push({ path: entryPath, kind: 'file', size: copied.size, sha256: copied.sha256 });
    }
  }
  await walk(sourceRoot, destRoot, '');
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return entries;
}

/**
 * 逐块复制普通文件并计算 sha256；目标固定 0600，仅额外保留源文件的 owner 执行位
 * （Pi 辅助脚本依赖它），group/other 权限一律清除。
 *
 * 复制长度与源大小不一致时按源被改动处理；写入使用 writeFile 的完整写语义，
 * 不假设单次 write 一定写满。
 */
async function copyRegularFile(
  sourcePath: string,
  destPath: string,
  entryPath: string,
): Promise<{ size: number; sha256: string }> {
  const sourceHandle = await open(
    sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await sourceHandle.stat();
    if (!info.isFile()) throw unsupportedEntry(entryPath);
    const mode = 0o600 | (info.mode & 0o100);

    const destHandle = await open(
      destPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      mode,
    );
    try {
      // open 的 mode 受 umask 影响，显式 chmod 保证结果精确为 0600/0700。
      await destHandle.chmod(mode);
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
      let position = 0;
      for (;;) {
        const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await destHandle.writeFile(chunk);
        position += bytesRead;
      }
      if (position !== info.size) throw unsupportedEntry(entryPath);
      await destHandle.sync();
      return { size: position, sha256: hash.digest('hex') };
    } finally {
      await destHandle.close();
    }
  } finally {
    await sourceHandle.close();
  }
}

/**
 * 扫描目录树，返回排序后的清单条目。
 *
 * 根目录的备份清单被跳过；锁文件、符号链接与特殊文件一律拒绝。
 * 硬链接按普通文件处理，复制内容；正常 Pi fork 发布完成后 nlink 为 1。
 */
async function scanTree(root: string): Promise<BackupEntry[]> {
  const entries: BackupEntry[] = [];

  async function walk(directory: string, prefix: string): Promise<void> {
    for (const dirent of await readdir(directory, { withFileTypes: true })) {
      const entryPath = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      if (!prefix && dirent.name === BACKUP_MANIFEST_FILE_NAME) continue;
      if (!prefix && dirent.name === DATA_LOCK_FILE_NAME) throw unsupportedEntry(entryPath);

      const fullPath = join(directory, dirent.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) throw unsupportedEntry(entryPath);
      if (info.isDirectory()) {
        entries.push({ path: entryPath, kind: 'dir' });
        await walk(fullPath, entryPath);
        continue;
      }
      if (!info.isFile()) throw unsupportedEntry(entryPath);
      const hashed = await hashRegularFile(fullPath, entryPath);
      entries.push({ path: entryPath, kind: 'file', size: hashed.size, sha256: hashed.sha256 });
    }
  }

  await walk(root, '');
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return entries;
}

/** 只读计算普通文件大小与 sha256；读取长度与 stat 不一致时按文件被改动处理。 */
async function hashRegularFile(filePath: string, entryPath: string): Promise<{ size: number; sha256: string }> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw unsupportedEntry(entryPath);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (position !== info.size) throw unsupportedEntry(entryPath);
    return { size: position, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

/** 清单与磁盘内容必须逐条一致：路径、类型、文件大小。 */
function assertManifestMatches(expected: BackupEntry[], actual: BackupEntry[]): void {
  const expectedByPath = new Map(expected.map((entry) => [entry.path, entry]));
  if (expectedByPath.size !== expected.length || actual.length !== expected.length) {
    throw invalidBackup();
  }
  for (const entry of actual) {
    const recorded = expectedByPath.get(entry.path);
    if (recorded === undefined || recorded.kind !== entry.kind) throw invalidBackup();
    if (
      entry.kind === 'file'
      && (recorded.size !== entry.size || recorded.sha256 !== entry.sha256)
    ) {
      throw invalidBackup();
    }
  }
}

/** 最小可用结构：非空 app.sqlite、admin.credentials 与 sessions 目录。 */
function assertRequiredEntries(entries: BackupEntry[]): void {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const database = byPath.get('app.sqlite');
  if (database === undefined || database.kind !== 'file' || !database.size) throw invalidBackup();
  const credentials = byPath.get('admin.credentials');
  if (credentials === undefined || credentials.kind !== 'file' || !credentials.size) throw invalidBackup();
  const sessions = byPath.get('sessions');
  if (sessions === undefined || sessions.kind !== 'dir') throw invalidBackup();
}

/** 校验备份清单：版本、格式、路径安全与去重。 */
async function readBackupManifest(root: string): Promise<BackupManifest> {
  const manifestPath = join(root, BACKUP_MANIFEST_FILE_NAME);
  let handle;
  try {
    handle = await open(
      manifestPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw invalidBackup();
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > MANIFEST_MAX_BYTES) throw invalidBackup();
    let value: unknown;
    try {
      value = JSON.parse(await handle.readFile('utf8'));
    } catch {
      throw invalidBackup();
    }
    const parsed = BackupManifestSchema.safeParse(value);
    if (!parsed.success) throw invalidBackup();
    const seen = new Set<string>();
    for (const entry of parsed.data.entries) {
      if (seen.has(entry.path)) throw invalidBackup();
      seen.add(entry.path);
    }
    return parsed.data;
  } finally {
    await handle.close();
  }
}

/**
 * 在父目录下用临时副本做 SQLite integrity_check。
 *
 * `@libsql/client` 没有只读连接选项，直接打开备份会改写备份（例如 checkpoint WAL），
 * 因此始终检查复制出的临时副本，原备份保持逐字节不变。
 */
async function verifySqliteCopy(parentDir: string, databasePath: string): Promise<void> {
  const verifyDir = await mkdtemp(join(parentDir, '.pi-workspace-verify-'));
  try {
    const databaseInfo = await lstat(databasePath);
    if (!databaseInfo.isFile()) throw invalidBackup();
    await copyRegularFile(databasePath, join(verifyDir, 'app.sqlite'), 'app.sqlite');
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${databasePath}${suffix}`;
      const sidecarInfo = await lstat(sidecar).catch(() => null);
      if (sidecarInfo === null) continue;
      if (!sidecarInfo.isFile()) throw unsupportedEntry(`app.sqlite${suffix}`);
      await copyRegularFile(sidecar, join(verifyDir, `app.sqlite${suffix}`), `app.sqlite${suffix}`);
    }

    let client: Client | undefined;
    try {
      // 校验对象是刚复制出的新副本，没有其他连接争用，不需要 busy timeout 选项。
      client = createClient({ url: `file:${join(verifyDir, 'app.sqlite')}` });
      const result = await client.execute('PRAGMA integrity_check');
      const values = result.rows.map((row) => String(row.integrity_check));
      if (values.length !== 1 || values[0] !== 'ok') throw integrityFailure();
    } catch (error) {
      if (error instanceof DataMaintenanceError) throw error;
      throw integrityFailure();
    } finally {
      client?.close();
    }
  } finally {
    await rm(verifyDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 源数据目录里出现保留的清单文件名时拒绝备份，避免发布时覆盖或混淆。 */
async function assertNoReservedManifest(source: string): Promise<void> {
  const info = await lstat(join(source, BACKUP_MANIFEST_FILE_NAME)).catch(() => null);
  if (info !== null) {
    throw new DataMaintenanceError('BACKUP_INVALID', 'Source contains a reserved backup manifest file');
  }
}

/** 写入新文件（O_EXCL + O_NOFOLLOW），用于生成清单。 */
async function writeNewFile(path: string, content: string): Promise<void> {
  const handle = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * 发布 staging：先用 mkdir 原子占位目标（并发创建会 EEXIST），再 rename 覆盖自己刚建的空目录。
 *
 * Node 没有 rename-no-replace；占位保证不会覆盖并发出现的非空目标，
 * rename 仍是同一文件系统内的原子发布。
 */
async function publishDirectory(staging: string, target: string, existsCode: 'BACKUP_TARGET_EXISTS'): Promise<void> {
  try {
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new DataMaintenanceError(existsCode, 'Target directory already exists');
    }
    throw error;
  }
  try {
    await rename(staging, target);
  } catch (error) {
    // 只回收本次占位的空目录；若已被他人写入则保留，不递归删除。
    await rmdir(target).catch(() => {});
    throw error;
  }
}

/** 解析已存在目录为规范绝对路径；失败映射为给定错误码。 */
async function resolveExistingDirectory(path: string, code: 'BACKUP_SOURCE_INVALID' | 'BACKUP_INVALID'): Promise<string> {
  try {
    const resolved = await realpath(path);
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error('not a directory');
    return resolved;
  } catch {
    throw new DataMaintenanceError(code, 'Directory does not exist or is not a directory');
  }
}

/** 数据目录允许不存在：先以 0700 创建再取 realpath。 */
async function resolveDataDirectory(dataDir: string): Promise<string> {
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    return await resolveExistingDirectory(dataDir, 'BACKUP_SOURCE_INVALID');
  } catch (error) {
    if (error instanceof DataMaintenanceError) {
      throw new DataMaintenanceError('DATA_DIR_INVALID', 'Data directory is not usable');
    }
    throw new DataMaintenanceError('DATA_DIR_INVALID', 'Data directory is not usable');
  }
}

/** 解析一个必须不存在的新目标；父目录必须已存在。 */
async function resolveNewTarget(
  targetDir: string,
  existsCode: 'BACKUP_TARGET_EXISTS' | 'RESTORE_TARGET_EXISTS',
): Promise<string> {
  const absolute = resolve(targetDir);
  if (basename(absolute) === '') {
    throw new DataMaintenanceError('DATA_DIR_INVALID', 'Target directory path is invalid');
  }
  let parent: string;
  try {
    parent = await realpath(dirname(absolute));
    const info = await stat(parent);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new DataMaintenanceError('DATA_DIR_INVALID', 'Target parent directory is not usable');
  }
  const target = join(parent, basename(absolute));
  try {
    await lstat(target);
    throw new DataMaintenanceError(existsCode, 'Target directory already exists');
  } catch (error) {
    if (error instanceof DataMaintenanceError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new DataMaintenanceError('DATA_DIR_INVALID', 'Target directory cannot be inspected');
    }
  }
  return target;
}

function isSameOrInside(parent: string, child: string): boolean {
  const relation = relative(parent, child);
  return relation === '' || (!relation.startsWith(`..${sep}`) && relation !== '..' && !isAbsolute(relation));
}

function isSafeRelativePath(value: string): boolean {
  if (value.startsWith('/') || value.includes('\\')) return false;
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function unsupportedEntry(entryPath: string): DataMaintenanceError {
  return new DataMaintenanceError(
    'BACKUP_ENTRY_UNSUPPORTED',
    `Unsupported data entry: ${entryPath}`,
  );
}

function invalidBackup(): DataMaintenanceError {
  return new DataMaintenanceError('BACKUP_INVALID', 'Backup manifest or structure is invalid');
}

function integrityFailure(): DataMaintenanceError {
  return new DataMaintenanceError(
    'BACKUP_INTEGRITY_FAILED',
    'SQLite integrity check failed on the copied database',
  );
}
