import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  MAX_FORK_ENTRIES,
  MAX_FORK_ENTRY_ID_LENGTH,
  MAX_FORK_PREVIEW_LENGTH,
  type SessionForkEntry,
} from '@pi-workspace/shared';
import { z } from 'zod';

/**
 * Pi 会话文件的持久化边界。
 *
 * 只负责在服务端私有目录内创建/打开 Pi 原生 JSONL 会话文件；
 * 消息与上下文格式全部交给 SDK，不在应用层重新定义。
 */

/** 与 SDK 内部 `assertValidSessionId` 相同的约束；SDK 未导出该函数，故在此保留一份。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** 会话文件名：仅允许安全字符且必须以 `.jsonl` 结尾，禁止路径分隔符。 */
const SESSION_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/;
/** 头部行最大读取字节数；正常头部不足 1KB，超过即视为异常文件。 */
const MAX_HEADER_BYTES = 1024 * 1024;

export type SessionFileErrorCode =
  | 'INVALID_OPTIONS'
  | 'PRIVATE_DIR_MISSING'
  | 'ALREADY_EXISTS'
  | 'MISSING'
  | 'EMPTY'
  | 'INVALID'
  | 'IDENTITY_MISMATCH'
  | 'NOT_REGULAR'
  | 'ENTRY_NOT_FOUND'
  | 'INVALID_ENTRY';

/** 会话文件访问失败；`code` 供调用方区分可重试与需人工修复的情形。 */
export class SessionFileError extends Error {
  readonly code: SessionFileErrorCode;

  constructor(code: SessionFileErrorCode, message: string) {
    super(message);
    this.name = 'SessionFileError';
    this.code = code;
  }
}

export type CreateSessionFileOptions = {
  /** 服务端私有会话目录（绝对路径）；不存在时按 0700 创建。 */
  privateDir: string;
  /** 已授权的会话工作目录（绝对路径），写入并校验到 Pi 头部。 */
  cwd: string;
  /** 可选文件名（仅 basename，需以 .jsonl 结尾）；默认随机生成。 */
  fileName?: string;
};

export type OpenedSessionFile = {
  /** Pi 头部中的会话 ID。 */
  sessionId: string;
  /** 会话文件绝对路径。 */
  sessionFile: string;
  /** 已绑定该文件的 SessionManager。 */
  manager: SessionManager;
};

export type OpenSessionFileOptions = {
  /** 服务端私有会话目录（绝对路径），必须已存在。 */
  privateDir: string;
  /** 已授权的会话工作目录（绝对路径），必须与 Pi 头部一致。 */
  cwd: string;
  /** 已记录的 Pi 会话 ID。 */
  sessionId: string;
  /** 已记录的会话文件绝对路径，必须直接位于 privateDir 内且为安全 basename。 */
  sessionFile: string;
};

/** 整会话 fork，或用 `entryId` 指定只保留 root→该消息的路径。 */
export type ForkSessionFileOptions = OpenSessionFileOptions & {
  /** 分支入口的 Pi entry ID；省略表示复制整个会话。 */
  entryId?: string;
};

/**
 * 可作为 fork 入口的消息摘要；只暴露展示所需字段，不含原始消息对象或工具参数。
 *
 * 直接复用 shared 的契约类型，避免与 HTTP schema 的同义定义漂移。
 */
export type ForkEntryPoint = SessionForkEntry;

function requireAbsolute(value: string, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new SessionFileError('INVALID_OPTIONS', `${field} 必须是绝对路径`);
  }
  return resolve(value);
}

function requireSessionId(id: string): string {
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) {
    throw new SessionFileError('INVALID_OPTIONS', '会话 ID 不合法');
  }
  return id;
}

/** 校验外部传入的分支入口 ID：不透明字符串，但禁止超长与控制字符。 */
function requireEntryId(entryId: unknown): string {
  if (typeof entryId !== 'string' || entryId.length === 0 || entryId.length > MAX_FORK_ENTRY_ID_LENGTH) {
    throw new SessionFileError('INVALID_ENTRY', 'entryId 不合法');
  }
  for (const char of entryId) {
    // 控制字符（含 NUL/DEL）不允许出现在入口 ID 中。
    if (char < ' ' || char === '\u007f') {
      throw new SessionFileError('INVALID_ENTRY', 'entryId 不合法');
    }
  }
  return entryId;
}

function requireFileName(fileName: string): string {
  if (typeof fileName !== 'string' || basename(fileName) !== fileName || !SESSION_FILE_PATTERN.test(fileName)) {
    throw new SessionFileError('INVALID_OPTIONS', '会话文件名必须是安全的 basename');
  }
  return fileName;
}

/** 校验已记录的会话文件路径：绝对路径、直接位于私有目录、basename 安全。 */
function requireSessionFilePath(filePath: string, privateDir: string): string {
  const resolved = requireAbsolute(filePath, 'sessionFile');
  const fileName = basename(resolved);
  if (!SESSION_FILE_PATTERN.test(fileName)) {
    throw new SessionFileError('INVALID_OPTIONS', '会话文件名必须是安全的 basename');
  }
  if (dirname(resolved) !== privateDir) {
    throw new SessionFileError('INVALID_OPTIONS', '会话文件必须直接位于私有会话目录内');
  }
  return resolved;
}

/** 解析当前平台的真实路径；目录缺失时转换为明确错误。 */
async function resolvePrivateDir(privateDir: string, create: boolean): Promise<string> {
  const dir = requireAbsolute(privateDir, 'privateDir');
  if (create) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  let real: string;
  try {
    real = await realpath(dir);
  } catch {
    throw new SessionFileError('PRIVATE_DIR_MISSING', '私有会话目录不存在');
  }
  const info = await lstat(real);
  if (!info.isDirectory()) {
    throw new SessionFileError('PRIVATE_DIR_MISSING', '私有会话目录不是目录');
  }
  return real;
}

/** 读取文件首行（头部）内容，避免为校验头部落入整个大文件。 */
async function readHeaderLine(filePath: string): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(8192);
    while (total < MAX_HEADER_BYTES) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      const view = buffer.subarray(0, bytesRead);
      const newline = view.indexOf(0x0a);
      if (newline !== -1) {
        chunks.push(Buffer.from(view.subarray(0, newline)));
        total += newline;
        break;
      }
      chunks.push(Buffer.from(view));
      total += bytesRead;
    }
    if (total >= MAX_HEADER_BYTES) {
      throw new SessionFileError('INVALID', '会话头部超长');
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Pi 会话头部中应用关心的三个字段。
 *
 * 非 strict：Pi 头部还带 version、createdAt 等 SDK 自有字段，这里只校验应用依赖的部分，
 * 消息与上下文格式完全交给 SDK，不在应用层重新定义。
 */
const SessionHeaderSchema = z.object({
  type: z.literal('session'),
  id: z.string(),
  cwd: z.string(),
});

type SessionHeader = z.infer<typeof SessionHeaderSchema>;

/** 解析并校验头部字段；不合法时抛 INVALID。 */
function parseHeader(line: string): SessionHeader {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new SessionFileError('INVALID', '会话头部不是合法 JSON');
  }
  const parsed = SessionHeaderSchema.safeParse(value);
  if (!parsed.success) {
    throw new SessionFileError('INVALID', '会话头部缺少 session/id/cwd');
  }
  return parsed.data;
}

/**
 * 在私有目录内独占创建一个零字节文件，再交给 SDK 写入原生会话头部。
 * 文件已存在时拒绝，避免覆盖已有会话。
 *
 * @returns 含 SDK 生成的会话 ID、文件绝对路径和已绑定文件的 SessionManager。
 * @throws {SessionFileError} 参数非法、文件已存在或 SDK 写入失败。
 */
export async function createSessionFile(options: CreateSessionFileOptions): Promise<OpenedSessionFile> {
  const privateDir = await resolvePrivateDir(options.privateDir, true);
  const cwd = requireAbsolute(options.cwd, 'cwd');
  const fileName = requireFileName(options.fileName ?? `${randomUUID()}.jsonl`);
  const sessionFile = join(privateDir, fileName);

  try {
    const handle = await open(sessionFile, 'wx', 0o600);
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SessionFileError('ALREADY_EXISTS', '会话文件已存在');
    }
    throw error;
  }

  try {
    // 传入显式 cwd，SDK 会直接把该 cwd 写入头部。
    const manager = SessionManager.open(sessionFile, privateDir, cwd);
    const header = manager.getHeader();
    if (!header || header.type !== 'session' || !SESSION_ID_PATTERN.test(header.id)) {
      throw new SessionFileError('INVALID', 'SDK 未写入合法会话头部');
    }
    if (resolve(header.cwd) !== cwd) {
      throw new SessionFileError('IDENTITY_MISMATCH', '会话头部 cwd 与授权目录不一致');
    }
    return { sessionId: header.id, sessionFile, manager };
  } catch (error) {
    // 走到这里说明文件已由上面的独占创建成功，失败时直接回收，避免留下空文件。
    await rm(sessionFile, { force: true });
    throw error;
  }
}

/**
 * 打开已存在的 Pi 会话文件，先自行校验身份，再交给 SDK。
 *
 * 文件缺失、零字节、头部非法、ID 或 cwd 不匹配、符号链接/非普通文件均直接拒绝，
 * 不会调用 SDK 在空文件上生成新会话（那会静默替换原会话身份）。
 *
 * @throws {SessionFileError} 任一校验失败。
 */
export async function openSessionFile(options: OpenSessionFileOptions): Promise<OpenedSessionFile> {
  const privateDir = await resolvePrivateDir(options.privateDir, false);
  const cwd = requireAbsolute(options.cwd, 'cwd');
  const sessionId = requireSessionId(options.sessionId);
  const sessionFile = requireSessionFilePath(options.sessionFile, privateDir);

  let info: Stats;
  try {
    info = await lstat(sessionFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionFileError('MISSING', '会话文件不存在');
    }
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new SessionFileError('NOT_REGULAR', '会话文件必须是普通文件且不能是符号链接');
  }
  if (info.size === 0) {
    throw new SessionFileError('EMPTY', '会话文件为空，拒绝生成替换会话');
  }
  // 真实路径必须仍在私有目录内，防止父目录/文件符号链接逃逸。
  if (dirname(await realpath(sessionFile)) !== privateDir) {
    throw new SessionFileError('NOT_REGULAR', '会话文件真实路径不在私有目录内');
  }

  const header = parseHeader(await readHeaderLine(sessionFile));
  if (header.id !== sessionId) {
    throw new SessionFileError('IDENTITY_MISMATCH', '会话头部 ID 与记录不一致');
  }
  if (resolve(header.cwd) !== cwd) {
    throw new SessionFileError('IDENTITY_MISMATCH', '会话头部 cwd 与授权目录不一致');
  }

  const manager = SessionManager.open(sessionFile, privateDir, cwd);
  const opened = manager.getHeader();
  if (!opened || opened.id !== sessionId || resolve(opened.cwd) !== cwd) {
    throw new SessionFileError('IDENTITY_MISMATCH', 'SDK 打开的会话身份不一致');
  }
  return { sessionId, sessionFile, manager };
}

/**
 * 将持久化的用户和助手文本映射为快照消息。
 *
 * @throws {SessionFileError} 身份、文件缺失或不合法等任一校验失败（不生成替换文件）。
 */
export async function readSessionMessages(options: OpenSessionFileOptions) {
  const { manager } = await openSessionFile(options);
  const messages: { role: 'user' | 'assistant'; content: string; timestamp: number }[] = [];
  for (const entry of manager.getEntries()) {
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    messages.push({ role: message.role, content: textOf(message.content), timestamp: message.timestamp });
  }
  return messages;
}

/** 提取消息的纯文本内容：只拼接 text 块，忽略图片等其它块。 */
function textOf(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  return typeof content === 'string'
    ? content
    : content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('');
}

/**
 * 可作 fork 入口的判据：user/assistant 消息且含非空纯文本。
 *
 * 查询与创建共用这一份判据，避免列表里可选、fork 时却被拒（或反之）。
 * @returns 入口摘要；不可作为入口时返回 undefined。
 */
function forkableEntryPoint(entry: SessionEntry): ForkEntryPoint | undefined {
  if (entry.type !== 'message') return undefined;
  const message = entry.message;
  if (message.role !== 'user' && message.role !== 'assistant') return undefined;
  const text = textOf(message.content);
  if (text.trim().length === 0) return undefined;
  return {
    entryId: entry.id,
    role: message.role,
    preview: text.replace(/\s+/g, ' ').trim().slice(0, MAX_FORK_PREVIEW_LENGTH),
    timestamp: message.timestamp,
  };
}

/**
 * 列出当前分支上可作为 fork 入口的消息，最多 200 条（旧→新）。
 *
 * 只按源 manager 的当前分支（root→leaf）读取，不遍历整棵树；
 * 入口判据与 `forkSessionFile` 完全一致（user/assistant 且含非空纯文本）。
 * 超过 200 条时只取最近的 200 条；返回字段均为纯文本摘要，
 * 不含原始消息对象、工具参数或文件路径。
 *
 * @throws {SessionFileError} 源文件身份、cwd、普通文件等校验失败。
 */
export async function readForkEntryPoints(options: OpenSessionFileOptions): Promise<ForkEntryPoint[]> {
  const { manager } = await openSessionFile(options);
  const points: ForkEntryPoint[] = [];
  for (const entry of manager.getBranch()) {
    const point = forkableEntryPoint(entry);
    if (point !== undefined) {
      points.push(point);
    }
  }
  return points.slice(-MAX_FORK_ENTRIES);
}

/**
 * 只清理本次 fork 新建、且确认位于私有目录内的文件；路径不合规时一律不动。
 */
async function removeCreatedFile(filePath: string, privateDir: string): Promise<void> {
  const resolved = resolve(filePath);
  if (!isAbsolute(filePath) || dirname(resolved) !== privateDir || !SESSION_FILE_PATTERN.test(basename(resolved))) {
    return;
  }
  await rm(resolved, { force: true });
}

/** 只清理本次 mkdtemp 创建的 staging 目录；不再核对一遍路径就不删除。 */
async function removeStagingDir(stagingDir: string, privateDir: string): Promise<void> {
  if (dirname(stagingDir) !== privateDir || !basename(stagingDir).startsWith('.fork-')) {
    return;
  }
  await rm(stagingDir, { recursive: true, force: true });
}

/**
 * 基于源会话文件 fork 出一个新的 Pi 会话文件。
 *
 * 省略 `entryId` 时用 SDK 的 `forkFrom` 复制整段历史；提供 `entryId` 时，
 * 在独立的 manager 上按当前分支校验入口后调用 `createBranchedSession`，只保留
 * root→该条目的路径。整个过程只读源文件，不会改动运行中的源 manager。
 *
 * SDK 写入先落在私有目录内的临时 staging 目录，成功后再以硬链接方式
 * 不覆盖地发布到私有目录并收紧到 0600，随后用 `openSessionFile` 复核身份，
 * 最后才清掉 staging 并返回；任一失败都会回收本次新建的文件与 staging 目录。
 *
 * @returns 新会话的会话 ID、绝对路径，以及绑定新文件的独立 SessionManager。
 * @throws {SessionFileError} 源会话校验失败、入口非法或不存在、新文件身份不符。
 */
export async function forkSessionFile(options: ForkSessionFileOptions): Promise<OpenedSessionFile> {
  const source = await openSessionFile(options);
  const entryId = options.entryId === undefined ? undefined : requireEntryId(options.entryId);
  if (entryId !== undefined) {
    // 与 readForkEntryPoints 同一判据：入口必须位于当前分支，且是可展示的文本消息。
    const branchEntry = source.manager.getBranch().find((entry) => entry.id === entryId);
    if (!branchEntry) {
      throw new SessionFileError('ENTRY_NOT_FOUND', '源会话中不存在该分支入口');
    }
    if (forkableEntryPoint(branchEntry) === undefined) {
      throw new SessionFileError('INVALID_ENTRY', '分支入口必须是含文本的 user/assistant 消息');
    }
  }
  // 源文件真实所在目录（openSessionFile 已核对它就是 canonical privateDir）。
  const privateDir = dirname(await realpath(source.sessionFile));
  // SDK 的 fork 写入过程不保证失败回滚，先落到私有 staging 目录，失败时整目录回收。
  const stagingDir = await mkdtemp(join(privateDir, '.fork-'));
  let createdFile: string | undefined;
  try {
    const manager = entryId === undefined
      ? SessionManager.forkFrom(source.sessionFile, source.manager.getCwd(), stagingDir)
      : SessionManager.open(source.sessionFile, stagingDir, source.manager.getCwd());
    const stagedFile = entryId === undefined ? manager.getSessionFile() : manager.createBranchedSession(entryId);
    if (!stagedFile) {
      throw new SessionFileError('INVALID', 'SDK 未返回新会话文件');
    }
    // 不信任 SDK 返回的路径：必须直接落在本次 staging 目录内且是安全 basename。
    const staged = resolve(stagedFile);
    if (dirname(staged) !== stagingDir || !SESSION_FILE_PATTERN.test(basename(staged))) {
      throw new SessionFileError('INVALID', 'SDK 写入的会话文件路径不合法');
    }
    const newSessionId = manager.getSessionId();
    if (newSessionId === source.sessionId) {
      throw new SessionFileError('IDENTITY_MISMATCH', 'fork 未生成新的会话 ID');
    }
    // SDK 以默认 umask 创建文件，这里收紧到仅服务端可读写。
    await chmod(staged, 0o600);
    // 硬链接到私有目录：目标已存在时 EEXIST，绝不覆盖；删除 staging 后只剩这一个链接。
    const finalFile = join(privateDir, basename(staged));
    try {
      await link(staged, finalFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new SessionFileError('ALREADY_EXISTS', '会话文件已存在');
      }
      throw error;
    }
    createdFile = finalFile;
    const opened = await openSessionFile({
      privateDir,
      cwd: source.manager.getCwd(),
      sessionId: newSessionId,
      sessionFile: finalFile,
    });
    // 先清 staging 再返回：清理失败会走 catch，连同已发布的 finalFile 一起回收。
    await removeStagingDir(stagingDir, privateDir);
    return opened;
  } catch (error) {
    if (createdFile !== undefined) {
      await removeCreatedFile(createdFile, privateDir);
    }
    await removeStagingDir(stagingDir, privateDir);
    throw error;
  }
}
