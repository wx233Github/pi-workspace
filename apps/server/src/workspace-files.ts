import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, opendir, readlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * 工作区文件只读访问：目录列举与文件内容读取。
 *
 * 本模块只负责"给定一个已授权的工作区根目录，安全地访问其内部路径"，
 * 不知道 Project、Session 或认证；归属与权限由调用方在传入根目录前完成。
 *
 * ## 为什么逐级持有目录描述符
 *
 * 在 Linux 上，`O_NOFOLLOW` 只对路径的**最后一个**分量生效，中间分量即使是符号链接
 * 也会被内核照常跟随。已实测：`open("root/lnk/s.txt", O_NOFOLLOW)` 在 lnk 为目录
 * 符号链接时直接读到工作区外的内容。把多级路径一次性拼成
 * `"/proc/self/fd/<fd>/a/b/c"` 同样无效——中间的 a、b 仍然被跟随，实测同样泄露。
 *
 * 因此本模块逐级打开：每一级都只经过**一个名称**，即
 * `open("/proc/self/fd/<已打开父目录 fd>/<单个名称>", O_DIRECTORY | O_NOFOLLOW)`，
 * 并在子节点打开成功之前一直持有父目录的 fd。这样即使攻击者在遍历途中把某个
 * 父目录替换为符号链接，已打开的 fd 仍指向原目录 inode，后续访问从该 fd 相对解析，
 * 不会跑到替换后的位置。已实测：父目录被换成指向外部的符号链接后，
 * 经持有 fd 读取得到的是原目录内容，而按路径重开会读到外部内容。
 *
 * ## 符号链接
 *
 * 由于每一级都用 `O_NOFOLLOW`，符号链接不会被隐式跟随。需要保留"工作区内符号链接
 * 可正常访问"的能力，所以每一级在打开前先 `lstat` 判断：是符号链接就用 `readlink`
 * 解析目标，校验目标仍在根目录之内，再从根目录重新逐级进入。这样越界链接在**进入之前**
 * 被拒绝，而不是依赖内核在打开时才失败。
 *
 * ## 跨平台
 *
 * 逐级 fd 相对打开依赖 `/proc/self/fd`（Linux）或 `/dev/fd`（BSD/macOS）。
 * 该能力在启动时**运行时探测**，不按平台名硬编码。探测失败或平台缺少
 * `O_NOFOLLOW` / `O_DIRECTORY`（典型为 Windows）时，一律返回
 * `UNSUPPORTED_PLATFORM`，不降级为存在竞态的可越界实现。
 * 调用方据此明确判断当前平台是否可用，而不是拿到一个"看似能用但不安全"的结果。
 */

/** 单次列举返回的最大条目数。 */
export const MAX_DIRECTORY_ENTRIES = 2000;
/** 默认单文件读取上限（字节）。 */
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 二进制判定使用的嗅探字节数。 */
const SNIFF_BYTES = 8192;
/** 符号链接解析的最大跳数，防止链接环导致无限递归。 */
const MAX_SYMLINK_HOPS = 32;

export type WorkspaceFileErrorCode =
  | 'INVALID_PATH'
  | 'PATH_ESCAPE'
  | 'RESOURCE_NOT_FOUND'
  | 'NOT_A_DIRECTORY'
  | 'NOT_A_FILE'
  | 'FILE_TOO_LARGE'
  | 'BINARY_FILE'
  | 'WORKSPACE_UNAVAILABLE'
  | 'UNSUPPORTED_PLATFORM'
  | 'TOO_MANY_SYMLINKS';

/**
 * 文件访问失败。
 *
 * `message` 是固定安全文案，不含绝对路径、环境变量与底层 errno 文本；
 * 调用方据此映射 HTTP 状态码，不要把路径拼进 message。
 */
export class WorkspaceFileError extends Error {
  readonly code: WorkspaceFileErrorCode;

  constructor(code: WorkspaceFileErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceFileError';
    this.code = code;
  }
}

export type FileEntryKind = 'file' | 'directory' | 'symlink' | 'other';

export type FileEntry = {
  /** 相对所在目录的条目名（单层，不含分隔符）。 */
  name: string;
  kind: FileEntryKind;
  /** 普通文件字节数；目录、符号链接与特殊文件为 null。 */
  size: number | null;
};

export type DirectoryListing = {
  entries: FileEntry[];
  /** 条目数超过上限时为 true；未返回的部分不静默丢弃。 */
  truncated: boolean;
};

export type FileContent = {
  text: string;
  /** 实际读取的字节数。 */
  size: number;
};

export type ListDirectoryOptions = {
  /**
   * 测试钩子：在目录已打开、开始列举之前调用，用于复现替换竞争。
   * 生产调用方不要使用。
   */
  beforeEnumerate?: () => Promise<void>;
};

export type ReadFileOptions = {
  /** 单文件读取上限，默认 {@link DEFAULT_MAX_FILE_BYTES}。 */
  maxBytes?: number;
  /**
   * 测试钩子：在目录遍历完成、打开最终文件之前调用，用于复现并发替换。
   * 生产调用方不要使用。
   */
  beforeOpen?: () => Promise<void>;
};

/** 校验运行平台是否提供安全访问所需的打开标志。 */
function requireDirFlags(): number {
  const directory = (constants as { O_DIRECTORY?: number }).O_DIRECTORY;
  const noFollow = constants.O_NOFOLLOW;
  if (typeof directory !== 'number' || typeof noFollow !== 'number') {
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }
  return constants.O_RDONLY | noFollow | directory;
}

function requireFileFlags(): number {
  const noFollow = constants.O_NOFOLLOW;
  if (typeof noFollow !== 'number') {
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }
  return constants.O_RDONLY | noFollow | constants.O_NONBLOCK;
}

/**
 * fd 相对打开的候选前缀。
 *
 * 按优先级尝试；实际是否支持由 {@link probeFdRelativeSupport} 运行时确认，
 * 不依据进程平台名推断。
 */
function fdPrefixes(): string[] {
  const candidates = process.platform === 'linux' ? ['/proc/self/fd', '/dev/fd'] : ['/dev/fd'];
  return candidates;
}

/** 探测结果缓存；探测只做一次，避免每次读文件都付出代价。 */
let fdRelativeSupport: Promise<string | undefined> | undefined;

/**
 * 运行时探测「能否通过 fd 路径打开该目录的子项」。
 *
 * 仅检查目录是否存在不足以说明问题：某些平台存在 fd 路径但只接受纯 fd 引用，
 * 不接受 `fd/child` 形式。因此实际打开一个子目录来验证。
 *
 * @returns 可用的 fd 前缀；不支持时返回 undefined。
 */
export function probeFdRelativeSupport(): Promise<string | undefined> {
  fdRelativeSupport ??= (async () => {
    for (const prefix of fdPrefixes()) {
      let probe: FileHandle | undefined;
      try {
        probe = await open(prefix, requireDirFlags());
        // 用该目录本身再打开一次，验证 child 形式是否被接受。
        const self = await open(`${prefix}/${probe.fd}/.`, requireDirFlags(), undefined);
        await self.close();
        return prefix;
      } catch {
        // 换下一个候选前缀继续探测。
      } finally {
        if (probe) await probe.close().catch(() => {});
      }
    }
    return undefined;
  })();
  return fdRelativeSupport;
}

/** 仅供测试使用：清空探测缓存，便于模拟不支持 fd 的平台。 */
export function resetFdRelativeProbeForTests(): void {
  fdRelativeSupport = undefined;
}

/**
 * 把相对路径拆成安全分量。
 *
 * 拒绝绝对路径、NUL 与 ".."，不依赖 realpath 的事后归一化；
 * 空串与 "." 表示根目录本身，返回空数组。
 */
function splitRelativePath(raw: string): string[] {
  if (raw.includes('\u0000') || isAbsolute(raw)) {
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid path');
  }
  const parts = raw.split(/[\\/]+/).filter((part) => part.length > 0 && part !== '.');
  if (parts.includes('..')) {
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid path');
  }
  return parts;
}

/** child 是否严格位于 parent 之下（不含相等）。 */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 条目类型归类：按 lstat 结果判定，不跟随符号链接。 */
function kindOf(info: Stats): FileEntryKind {
  if (info.isSymbolicLink()) return 'symlink';
  if (info.isFile()) return 'file';
  if (info.isDirectory()) return 'directory';
  return 'other';
}

/** 把底层 errno 收敛为固定安全错误码，不外露 errno 文案。 */
function mapFsError(error: unknown): WorkspaceFileError {
  const code = (error as NodeJS.ErrnoException)?.code;
  switch (code) {
    case 'ELOOP':
      return new WorkspaceFileError('PATH_ESCAPE', 'Path escapes the workspace');
    case 'ENOENT':
      return new WorkspaceFileError('RESOURCE_NOT_FOUND', 'Resource not found');
    case 'ENOTDIR':
      return new WorkspaceFileError('NOT_A_DIRECTORY', 'Path component is not a directory');
    case 'EISDIR':
      return new WorkspaceFileError('NOT_A_FILE', 'Path is not a regular file');
    case 'EPERM':
    case 'EACCES':
      // 特殊文件（FIFO/socket）或权限不足；统一按不可读资源处理，不区分以免泄露。
      return new WorkspaceFileError('RESOURCE_NOT_FOUND', 'Resource not found');
    default:
      return new WorkspaceFileError('RESOURCE_NOT_FOUND', 'Resource not found');
  }
}

/**
 * 校验工作区根可用。
 *
 * 只做词法校验；真正的根目录归属由 {@link openRootDirectory} 用逐级 fd 打开确认。
 * 不能用 `lstat` 判断根是否被替换：`lstat` 只不跟随**最后一个**分量，
 * 祖先目录被换成符号链接时 `lstat(root)` 仍返回 isDirectory=true、isSymbolicLink=false。
 * 已实测该场景下经旧实现打开的根会指向替换后的目录。
 */
function requireWorkspaceRoot(workspaceRoot: string): string {
  if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot) || workspaceRoot.includes('\u0000')) {
    throw new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
  }
  return workspaceRoot;
}

/** 从文件系统根逐级打开到 `absolutePath` 的目录句柄。 */
async function openFromFilesystemRoot(absolutePath: string): Promise<FileHandle> {
  const dirFlags = requireDirFlags();
  const prefix = await probeFdRelativeSupport();
  if (prefix === undefined) {
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }
  // 逐级进入：每一级都只经过单个名称，任何一级（含祖先）是符号链接都会失败。
  // 因此根目录自身的祖先被替换时也无法通过，不会打开到替换后的目录。
  let current: FileHandle;
  try {
    current = await open('/', dirFlags);
  } catch {
    throw new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
  }
  const segments = absolutePath.split(sep).filter((part) => part.length > 0);
  try {
    for (const segment of segments) {
      const next: FileHandle = await open(`${prefix}/${current.fd}/${segment}`, dirFlags).catch((error: unknown) => {
        throw mapRootWalkError(error);
      });
      await current.close().catch(() => {});
      current = next;
    }
    const info = await current.stat();
    if (!info.isDirectory()) {
      throw new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
    }
    return current;
  } catch (error) {
    await current.close().catch(() => {});
    throw error;
  }
}

/** 根目录逐级打开的失败收敛：一律按工作区不可用处理，不外露 errno。 */
function mapRootWalkError(error: unknown): WorkspaceFileError {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
    return new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
  }
  return new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
}

/**
 * 安全打开已登记的工作区根目录，返回持有并已确认的目录句柄。
 *
 * 与 `open(workspaceRoot, O_NOFOLLOW)` 的区别：后者只保护最后一级，
 * 祖先目录被替换成符号链接时照样会打开到替换后的位置；本函数从 `/` 起逐级打开，
 * 任何一级是符号链接都立即失败。调用方负责关闭句柄。
 *
 * @throws {WorkspaceFileError} 根不可用、被替换或平台不支持。
 */
export async function openRootDirectory(workspaceRoot: string): Promise<FileHandle> {
  return openFromFilesystemRoot(requireWorkspaceRoot(workspaceRoot));
}

/** 遍历产物：最终节点句柄（可能未打开）、真实路径与是否具备竞态保护。 */
type WalkResult = {
  /** 已解析的规范绝对路径，用于列举与错误定位。 */
  realPath: string;
  /** 最终节点的状态（lstat 语义，不跟随符号链接）。 */
  info: Stats;
  /** 打开的父目录句柄；调用方负责关闭。 */
  parent: FileHandle | undefined;
  /** 最终节点在父目录中的名称。 */
  name: string | undefined;
  /** 已打开的目录句柄（目标为目录时返回，供调用方直接列举）。 */
  directory: FileHandle | undefined;
};

/**
 * 逐级进入目标路径，每一级都只经过单个名称。
 *
 * 该函数是竞态防护的核心：父目录 fd 在子节点打开成功前保持打开，
 * 因此途中任何一级被替换都不会影响已打开的句柄。
 */
async function walkWithFd(
  rootPath: string,
  parts: string[],
  prefix: string,
  rootHandle: FileHandle,
): Promise<WalkResult> {
  const dirFlags = requireDirFlags();
  // 根句柄由调用方经"从文件系统根逐级打开"取得，已确认祖先无符号链接。
  let current: FileHandle | undefined = rootHandle;
  let realPath = rootPath;
  let hops = 0;

  try {
    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      const isLast = index === parts.length - 1;
      const candidate = join(realPath, name);

      // 经已持有的当前目录 fd 判断这一级，而不是按原路径 lstat：
      // 原路径可能已被替换，按路径检查会与 fd 指向的目录错位。
      const entryPath = `${prefix}/${current.fd}/${name}`;
      let info: Stats;
      try {
        info = await lstat(entryPath);
      } catch (error) {
        throw mapFsError(error);
      }

      if (info.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new WorkspaceFileError('TOO_MANY_SYMLINKS', 'Too many symbolic links');
        }
        const target = await readlink(entryPath).catch(() => {
          throw new WorkspaceFileError('RESOURCE_NOT_FOUND', 'Resource not found');
        });
        // 相对链接基于其所在目录解析，绝对链接直接使用。
        const absolute = isAbsolute(target) ? target : resolve(realPath, target);
        if (absolute !== rootPath && !within(rootPath, absolute)) {
          throw new WorkspaceFileError('PATH_ESCAPE', 'Path escapes the workspace');
        }

        await current.close().catch(() => {});
        // 重新从文件系统根逐级打开根目录，避免经由可能已被替换的祖先路径。
        current = await openFromFilesystemRoot(rootPath);

        const segments = relative(rootPath, absolute).split(sep).filter((s) => s.length > 0);
        if (segments.length === 0) {
          // 链接指回根目录本身：从根重新开始，继续处理剩余分量。
          realPath = rootPath;
          continue;
        }

        // 目标路径中的中间段必须是真实目录；末段可能正是要打开的文件本身。
        const dirSegments = isLast ? segments.slice(0, -1) : segments;
        // 交接所有权：walkIntoSegments 接管并在任意结果下负责关闭 current
        //（成功时关闭后返回新句柄，失败时关闭后抛错）。置空本层引用，
        // 避免外层 catch 二次关闭已失效句柄。
        const owned = current;
        current = undefined;
        const redo = await walkIntoSegments(owned, prefix, rootPath, dirSegments, dirFlags);
        current = redo.handle;
        realPath = redo.realPath;

        if (isLast) {
          // 末段就是要访问的节点：以父 fd + 单名称形式交给调用方打开，
          // 若它本身仍是符号链接，下一轮循环会继续解析（受跳数限制保护）。
          const finalName = segments[segments.length - 1];
          const finalPath = join(realPath, finalName);
          // 经当前目录 fd 单名检查，避免按原路径 lstat 与 fd 指向的目录错位。
          const finalInfo = await lstat(`${prefix}/${current.fd}/${finalName}`).catch(() => {
            throw new WorkspaceFileError('RESOURCE_NOT_FOUND', 'Resource not found');
          });
          if (finalInfo.isSymbolicLink()) {
            // 链式符号链接：把当前段替换为解析结果后继续循环。
            parts[index] = finalName;
            index -= 1;
            continue;
          }
          if (finalInfo.isDirectory()) {
            const opened: FileHandle = await open(`${prefix}/${current.fd}/${finalName}`, dirFlags).catch((error: unknown) => {
              throw mapFsError(error);
            });
            await current.close().catch(() => {});
            return { realPath: finalPath, info: finalInfo, parent: undefined, name: undefined, directory: opened };
          }
          return { realPath: finalPath, info: finalInfo, parent: current, name: finalName, directory: undefined };
        }
        continue;
      }

      if (isLast) {
        // 末节点是目录时，经已持有的父 fd 相对打开它，把句柄作为 directory 交出，
        // 供调用方直接列举；非目录则只交出父 fd 与名称，由调用方按单名打开。
        if (info.isDirectory()) {
          const opened: FileHandle = await open(`${prefix}/${current.fd}/${name}`, dirFlags).catch((error: unknown) => {
            throw mapFsError(error);
          });
          await current.close().catch(() => {});
          return { realPath: candidate, info, parent: undefined, name: undefined, directory: opened };
        }
        return { realPath: candidate, info, parent: current, name, directory: undefined };
      }

      if (!info.isDirectory()) {
        throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Path component is not a directory');
      }
      // 经已持有的父 fd 相对进入下一级：只经过单个名称，且不跟随符号链接。
      const next: FileHandle = await open(`${prefix}/${current.fd}/${name}`, dirFlags).catch((error: unknown) => {
        throw mapFsError(error);
      });
      const nextInfo = await next.stat();
      if (!nextInfo.isDirectory()) {
        await next.close().catch(() => {});
        throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Path component is not a directory');
      }
      await current.close().catch(() => {});
      current = next;
      realPath = candidate;
    }

    // parts 为空：目标就是根目录本身，信息直接取自已持有的句柄。
    return {
      realPath,
      info: await current.stat(),
      parent: undefined,
      name: undefined,
      directory: current,
    };
  } catch (error) {
    await current?.close().catch(() => {});
    throw error;
  }
}

/**
 * 从当前句柄继续逐级进入已解析的绝对段（符号链接解析后复用）。
 *
 * 句柄所有权约定：进入成功后 `start` 已被关闭，返回新句柄由调用方负责关闭；
 * 任意一步失败时本函数会关闭 `start` 与已打开的全部中间句柄，不留残余描述符。
 */
async function walkIntoSegments(
  start: FileHandle,
  prefix: string,
  rootPath: string,
  segments: string[],
  dirFlags: number,
): Promise<{ handle: FileHandle; realPath: string }> {
  let current: FileHandle = start;
  let realPath = rootPath;
  try {
    for (const segment of segments) {
      const next: FileHandle = await open(`${prefix}/${current.fd}/${segment}`, dirFlags).catch((error: unknown) => {
        throw mapFsError(error);
      });
      // stat 失败时必须先关闭刚打开的 next，否则该描述符泄漏。
      let nextInfo: Stats;
      try {
        nextInfo = await next.stat();
      } catch (error) {
        await next.close().catch(() => {});
        throw mapFsError(error);
      }
      if (!nextInfo.isDirectory()) {
        await next.close().catch(() => {});
        throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Path component is not a directory');
      }
      await current.close().catch(() => {});
      current = next;
      realPath = join(realPath, segment);
    }
    return { handle: current, realPath };
  } catch (error) {
    // 关闭当前持有的句柄后向调用方抛出；调用方不应再关闭 start。
    await current.close().catch(() => {});
    throw error;
  }
}

/**
 * 统一入口：只使用 fd 逐级方案。
 *
 * 平台缺少 O_NOFOLLOW/O_DIRECTORY 或探测不到 fd 相对打开能力时，
 * 直接抛 UNSUPPORTED_PLATFORM，绝不降级为存在竞态的可越界实现。
 */
async function walk(rootPath: string, parts: string[]): Promise<WalkResult> {
  requireDirFlags();
  const prefix = await probeFdRelativeSupport();
  if (prefix === undefined) {
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }
  // 根目录自身也经"从文件系统根逐级打开"取得，避免祖先被替换导致打开到别处。
  const rootHandle = await openFromFilesystemRoot(rootPath);
  return walkWithFd(rootPath, parts, prefix, rootHandle);
}

/**
 * 在工作区内安全创建一个子目录，并返回该目录的句柄。
 *
 * 只接受**单个名称**（不允许 `a/b` 这类多级路径）：多级切片拼接会让中间分量
 * 的符号链接被内核跟随，实测多级 fd 相对拼接同样会被穿透。调用方需要多级时，
 * 应逐级调用本函数并在每层关闭上一层的句柄。
 *
 * 流程：从 `/` 逐级 fd 打开工作区根 → 经已持有的根句柄用单名 `mkdir` →
 * 以 `O_NOFOLLOW | O_DIRECTORY` 单名打开结果并复核为目录。
 * 末级已存在时返回 `created: false` 并同样以安全方式打开；
 * 末级是符号链接或非目录时拒绝，不会跟随。
 *
 * @param workspaceRoot 已授权的规范绝对路径。
 * @param relativePath 单个目录名（不含分隔符）。
 * @returns 是否本次新建、已打开的目录句柄（调用方负责 close）与规范绝对路径。
 * @throws {WorkspaceFileError} 名称非法、越界、末级非目录、根不可用或平台不支持。
 */
export async function createDirectoryStrict(
  workspaceRoot: string,
  relativePath: string,
): Promise<{ created: boolean; handle: FileHandle; realPath: string }> {
  const root = requireWorkspaceRoot(workspaceRoot);
  const parts = splitRelativePath(relativePath);
  if (parts.length === 0) {
    // 根目录本身不需要创建。
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid path');
  }
  if (parts.length > 1) {
    // 拒绝多级：逐级单名才能避免中间分量被符号链接穿透。
    throw new WorkspaceFileError('INVALID_PATH', 'Path must be a single name');
  }
  const name = parts[0];
  if (name === '.' || name === '..' || name.includes('\0')) {
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid path');
  }

  const dirFlags = requireDirFlags();
  const prefix = await probeFdRelativeSupport();
  if (prefix === undefined) {
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }

  // 根目录自身也从文件系统根逐级打开，祖先被替换时不会创建到别处。
  const rootHandle = await openFromFilesystemRoot(root);
  let created = false;
  try {
    const target = `${prefix}/${rootHandle.fd}/${name}`;
    try {
      await mkdir(target);
      created = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
      }
      // 已存在：继续用下面的安全打开复核类型，不在这里放行。
    }

    // 以不跟随符号链接的方式单名打开，并复核确实是目录。
    const handle = await open(target, dirFlags).catch((error: unknown) => {
      throw mapFsError(error);
    });
    try {
      const info = await handle.stat();
      if (!info.isDirectory()) {
        throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Path is not a directory');
      }
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return { created, handle, realPath: join(root, name) };
  } finally {
    await rootHandle.close().catch(() => {});
  }
}

/**
 * 以严格模式打开工作区内的目录，返回已打开的目录句柄。
 *
 * 供需要自行列举目录的调用方（如搜索）复用，保证它们同样经过逐级 fd 遍历，
 * 而不是自行按路径访问。调用方负责关闭返回的 `handle`。
 *
 * 平台不支持 fd 相对打开时抛 `UNSUPPORTED_PLATFORM`，不降级。
 *
 * @param workspaceRoot 已授权的规范绝对路径。
 * @param relativePath 相对工作区根的目录路径；空串表示根目录。
 * @returns 已打开的目录句柄，以及其规范绝对路径。
 * @throws {WorkspaceFileError} 路径非法、越界、不是目录、工作区不可用或平台不支持。
 */
export async function openDirectoryStrict(
  workspaceRoot: string,
  relativePath: string,
): Promise<{ handle: FileHandle; realPath: string }> {
  const parts = splitRelativePath(relativePath);
  const root = await requireWorkspaceRoot(workspaceRoot);
  const target = await walk(root, parts);
  if (target.directory !== undefined) {
    return { handle: target.directory, realPath: target.realPath };
  }
  await target.parent?.close().catch(() => {});
  throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Path is not a directory');
}

/**
 * 列出工作区内某个目录的直接子项。
 *
 * 列举与逐项元数据都经**已持有的目录描述符**完成，不在打开之后按路径重开：
 * 已实测按路径 `opendir` 在目标目录被替换为指向外部的符号链接时，
 * 会直接把外部目录的条目名返回给调用方；经持有 fd 列举则只看到原目录内容。
 *
 * 不隐藏 `node_modules`、`.git` 或点文件，是否展示由调用方或 UI 决定；
 * 符号链接以 `symlink` 类型返回且不跟随，避免循环与越界。
 *
 * @param workspaceRoot 已授权的规范绝对路径。
 * @param relativePath 相对工作区根的目录路径；空串表示根目录。
 * @returns 按名称排序的条目，以及是否因条目上限被截断。
 * @throws {WorkspaceFileError} 路径非法、越界、不是目录、工作区不可用或平台不支持。
 */
export async function listDirectory(
  workspaceRoot: string,
  relativePath: string,
  options: ListDirectoryOptions = {},
): Promise<DirectoryListing> {
  const parts = splitRelativePath(relativePath);
  const root = await requireWorkspaceRoot(workspaceRoot);
  const target = await walk(root, parts);

  // 目标必须是目录：walk 返回 directory 句柄时说明逐级进入已确认它是目录。
  const dirHandle = target.directory;
  if (dirHandle === undefined) {
    await target.parent?.close().catch(() => {});
    throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Path is not a directory');
  }

  const prefix = await probeFdRelativeSupport();
  if (prefix === undefined) {
    await dirHandle.close().catch(() => {});
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }

  const entries: FileEntry[] = [];
  let truncated = false;
  let dir;
  try {
    // 测试钩子：目录 fd 已持有，此处替换目标目录不应影响列举结果。
    if (options.beforeEnumerate) await options.beforeEnumerate();
    // 经已持有的 fd 列举，而非按路径重开。
    dir = await opendir(`${prefix}/${dirHandle.fd}`).catch(() => {
      throw new WorkspaceFileError('RESOURCE_NOT_FOUND', 'Resource not found');
    });
    for await (const item of dir) {
      if (entries.length >= MAX_DIRECTORY_ENTRIES) {
        truncated = true;
        break;
      }
      // 逐项元数据同样经目录 fd 相对获取，避免同名条目在 lstat 前被替换。
      let info: Stats;
      try {
        info = await lstat(`${prefix}/${dirHandle.fd}/${item.name}`);
      } catch {
        // 列举期间条目被删除：跳过该项，不中断整个列举。
        continue;
      }
      const kind = kindOf(info);
      entries.push({ name: item.name, kind, size: kind === 'file' ? info.size : null });
    }
  } finally {
    if (dir) await dir.close().catch(() => {});
    await dirHandle.close().catch(() => {});
    await target.parent?.close().catch(() => {});
  }

  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return { entries, truncated };
}

/**
 * 读取工作区内普通文件的文本内容。
 *
 * 流程：词法校验 → 逐级 fd 进入（每级单名称 + O_DIRECTORY|O_NOFOLLOW，
 * 父 fd 持有到子节点打开）→ 末级以 O_NOFOLLOW 打开 → 校验普通文件与大小 →
 * 从描述符读取。符号链接在进入前显式解析并校验目标仍在根内。
 *
 * @param workspaceRoot 已授权的规范绝对路径。
 * @param relativePath 相对工作区根的文件路径。
 * @param options 读取上限与测试钩子。
 * @returns 文本内容、实际字节数与竞态保护标记。
 * @throws {WorkspaceFileError} 路径非法、越界、非普通文件、超限、二进制或工作区不可用。
 */
export async function readFileContent(
  workspaceRoot: string,
  relativePath: string,
  options: ReadFileOptions = {},
): Promise<FileContent> {
  const parts = splitRelativePath(relativePath);
  if (parts.length === 0) {
    throw new WorkspaceFileError('NOT_A_FILE', 'Path is not a file');
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid size limit');
  }

  const root = await requireWorkspaceRoot(workspaceRoot);
  const target = await walk(root, parts);

  try {
    if (target.info.isDirectory()) {
      throw new WorkspaceFileError('NOT_A_FILE', 'Path is not a regular file');
    }

    if (options.beforeOpen) await options.beforeOpen();

    // 末级打开：优先经已持有的父目录 fd 相对打开，保证即使父目录已被替换
    // 仍访问原目录内的文件。
    const fileFlags = requireFileFlags();
    const fdPrefix = await probeFdRelativeSupport();
    if (target.parent === undefined || target.name === undefined || fdPrefix === undefined) {
      // 没有已持有的父目录句柄就无法保证不跟随替换后的路径，直接拒绝而不是按路径打开。
      throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
    }
    const handle: FileHandle = await open(`${fdPrefix}/${target.parent.fd}/${target.name}`, fileFlags).catch((error: unknown) => {
      throw mapFsError(error);
    });

    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new WorkspaceFileError('NOT_A_FILE', 'Path is not a regular file');
      }
      if (info.size > maxBytes) {
        throw new WorkspaceFileError('FILE_TOO_LARGE', 'File exceeds the size limit');
      }
      const buffer = Buffer.allocUnsafe(Math.min(info.size, maxBytes));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const bytes = buffer.subarray(0, offset);
      if (looksBinary(bytes)) {
        throw new WorkspaceFileError('BINARY_FILE', 'File appears to be binary');
      }
      return { text: bytes.toString('utf8'), size: bytes.length };
    } finally {
      await handle.close().catch(() => {});
    }
  } finally {
    // 目标为目录时 walk 会返回已打开的目录句柄，这里必须一并关闭；
    // 只关 parent 会让「把目录当文件读」的失败路径泄漏一个描述符。
    await target.directory?.close().catch(() => {});
    await target.parent?.close().catch(() => {});
  }
}

/** 前 8KB 内出现 NUL 字节即视为二进制。 */
function looksBinary(bytes: Buffer): boolean {
  const limit = Math.min(bytes.length, SNIFF_BYTES);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}
