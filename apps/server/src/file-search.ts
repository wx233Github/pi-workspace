import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import {
  WorkspaceFileError,
  openDirectoryStrict,
  probeFdRelativeSupport,
} from './workspace-files.ts';

/**
 * 工作区文件名搜索：在已授权的根目录内做真实的磁盘遍历，按名称子串匹配。
 *
 * ## 安全模型
 *
 * 与 `listDirectory` / `readFileContent` 一致：从根目录句柄出发，每一级都经
 * **已持有的父目录 fd** 以单名称相对打开（`openat` 语义），子目录句柄在父句柄
 * 关闭之前取得。根目录通过 `openDirectoryStrict` 打开，该函数只走 fd 逐级方案，
 * 平台不支持时抛 `UNSUPPORTED_PLATFORM`，不存在按路径 realpath 重开的降级分支。
 * 因此搜索期间任何一级被替换成符号链接，读到的仍是原 inode。
 *
 * 三条实测约束（改动前请先看）：
 * 1. **列举必须经 fd**：按路径 `opendir(realPath)` 在目标目录被替换后会直接列出
 *    外部目录内容；`opendir(prefix/<fd>)` 列出的始终是原 inode。
 * 2. **打开非普通文件必须带 `O_NONBLOCK`**：`open(fifo, O_RDONLY|O_NOFOLLOW)` 会挂起。
 * 3. **元数据判定同样经 fd**：`lstat` 走 `prefix/<dirfd>/<name>`，不拼 realPath。
 *
 * ## 资源模型：流式 DFS
 *
 * 遍历是同步深度优先，用 `opendir` 的异步迭代器**逐条**读取条目：
 * - 内存占用与单目录大小无关，不存在"先把整个宽目录读进数组"的分配；
 * - 同时打开的目录句柄数 ≤ 当前深度 ≤ `MAX_SEARCH_DEPTH`，
 *   与仓库目录总数无关，不会因为目录多而耗尽文件描述符；
 * - 节点上限与时间上限在**每一条**条目上判定，触顶立即停止并关闭整条祖先链。
 *
 * ## 可见性口径
 *
 * 点文件与点目录（`.env`、`.github`、`.git`）都参与搜索，不做隐式过滤；
 * 符号链接单独汇报为 `symlink`，既不跟随也不下钻。
 * 调用方需要隐藏重目录（`node_modules`、`dist` 等）时通过 `excludeDirectories`
 * 显式传入，跳过的目录数通过 `skippedDirectories` 汇报，不静默丢弃。
 *
 * ## 截断口径
 *
 * 结果数、扫描节点数、耗时三者任一触顶都立即停止，并在 `limitReached` 中说明
 * 是哪一项触顶；`truncated` 是它的布尔投影。调用方据此提示"结果不完整"。
 */

/** 单次搜索返回的条目上限。 */
export const MAX_SEARCH_RESULTS = 500;
/** 默认单次搜索最多访问的节点数（目录 + 文件条目），防止超大仓库打满 CPU。 */
export const DEFAULT_MAX_SCAN_NODES = 50_000;
/** 默认软时间上限（毫秒）；在每条条目上判定。 */
export const DEFAULT_SEARCH_TIME_BUDGET_MS = 2_000;
/** 查询串长度上限。 */
export const MAX_SEARCH_QUERY_LENGTH = 200;
/** 遍历深度上限；同时决定同时打开的目录句柄数上限。 */
export const MAX_SEARCH_DEPTH = 32;
/** 每扫描多少个条目让出一次事件循环，使超时判定与并发请求能推进。 */
const YIELD_EVERY_NODES = 256;

/** 匹配命中的节点类型；符号链接单列，便于 UI 区分。 */
export type SearchEntryKind = 'file' | 'directory' | 'symlink' | 'other';

/** 单条命中。路径一律为工作区相对路径，'/' 分隔，不含绝对路径。 */
export type SearchHit = {
  path: string;
  kind: SearchEntryKind;
  /** 普通文件字节数；目录、符号链接与特殊文件为 null。 */
  size: number | null;
};

/** 搜索停止的原因；'none' 表示完整扫完。 */
export type SearchLimitReached = 'none' | 'results' | 'nodes' | 'time';

/** 一次搜索的完整结果。 */
export type SearchResult = {
  /** 实际使用的查询串（去除首尾空白之后）。 */
  query: string;
  hits: SearchHit[];
  /** 是否被任一上限截断。 */
  truncated: boolean;
  /** 触顶的上限；'none' 表示未截断。 */
  limitReached: SearchLimitReached;
  /** 已访问的条目数（文件、目录、符号链接、特殊文件各计 1）。 */
  scannedNodes: number;
  /** 因 `excludeDirectories` 或深度上限跳过的目录数，保证跳过行为可见。 */
  skippedDirectories: number;
  /** 因权限不足、列举期间删除或类型不符而无法读取的目录数。 */
  unreadableDirectories: number;
  /**
   * 本次遍历是否具备 fd 钉住保证。本模块恒为 true：
   * 不具备该能力时直接抛 UNSUPPORTED_PLATFORM，不产出降级结果。
   */
  raceProtected: true;
};

export type SearchWorkspaceFilesOptions = {
  /** 查询串；按名称做大小写不敏感子串匹配，去除首尾空白后必须非空。 */
  query: string;
  /** 结果条数上限，默认 {@link MAX_SEARCH_RESULTS}，硬上限同值。 */
  maxResults?: number;
  /** 扫描节点上限，默认 {@link DEFAULT_MAX_SCAN_NODES}。 */
  maxScanNodes?: number;
  /** 软时间上限，默认 {@link DEFAULT_SEARCH_TIME_BUDGET_MS}；0 表示不限。 */
  timeBudgetMs?: number;
  /**
   * 按名称跳过的目录（大小写敏感，只匹配目录名本身），例如 `node_modules`。
   * 默认空数组：点目录与重目录都参与搜索；跳过的数量通过 skippedDirectories 汇报。
   */
  excludeDirectories?: readonly string[];
  /**
   * 测试钩子：每处理完一条条目后调用，参数为累计状态。
   * 抛出的异常会原样传播，用于验证异常路径下的句柄清理。
   */
  onEntry?: (state: { scannedNodes: number; hits: number; depth: number }) => void;
};

/** 流式 DFS 的调用上下文：计数器与上限集中一处，避免散落到各分支。 */
type ScanContext = {
  prefix: string;
  dirFlags: number;
  fileFlags: number;
  needle: string;
  maxResults: number;
  maxScanNodes: number;
  timeBudgetMs: number;
  excluded: Set<string>;
  startedAt: number;
  hits: SearchHit[];
  scannedNodes: number;
  skippedDirectories: number;
  unreadableDirectories: number;
  limitReached: SearchLimitReached;
  yieldedAt: number;
  /** 同时打开的目录句柄数（含正在列举的那一个），仅用于测试断言。 */
  openHandles: number;
  /** 观测到的同时打开句柄峰值。 */
  peakHandles: number;
  onEntry?: SearchWorkspaceFilesOptions['onEntry'];
};

function requireOpenFlags(): { dir: number; file: number } {
  const directory = (constants as { O_DIRECTORY?: number }).O_DIRECTORY;
  const noFollow = constants.O_NOFOLLOW;
  if (typeof directory !== 'number' || typeof noFollow !== 'number') {
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }
  return {
    dir: constants.O_RDONLY | noFollow | directory,
    // O_NONBLOCK：FIFO/设备文件被替换进来时打开立即返回而不是挂起。
    file: constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0),
  };
}

/** 规范化并校验查询串。 */
function normalizeQuery(query: unknown): { raw: string; needle: string } {
  if (typeof query !== 'string') {
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid search query');
  }
  const raw = query.trim();
  if (raw.length === 0 || raw.length > MAX_SEARCH_QUERY_LENGTH || raw.includes('\u0000')) {
    throw new WorkspaceFileError('INVALID_PATH', 'Invalid search query');
  }
  return { raw, needle: raw.toLowerCase() };
}

/** 解析并收敛数值上限；非法值按 0（立即截断）处理。 */
function readLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) return 0;
  return value;
}

/** 经 fd 拼接单名称路径；fd 与前缀均来自本次搜索内部，不接受外部输入。 */
function fdPath(prefix: string, fd: number, name: string): string {
  return name === '' ? `${prefix}/${fd}` : `${prefix}/${fd}/${name}`;
}

/** 条目类型归类：dirent 判定不跟随符号链接。 */
function kindOfDirent(item: Dirent): SearchEntryKind {
  if (item.isSymbolicLink()) return 'symlink';
  if (item.isDirectory()) return 'directory';
  if (item.isFile()) return 'file';
  return 'other';
}

/**
 * 读取普通文件的字节数。
 *
 * 先经父 fd 的 `lstat` 确认仍是普通文件，再以 `O_NOFOLLOW | O_NONBLOCK` 打开并复核句柄类型；
 * 列举后被替换成符号链接、FIFO 或其它类型时返回 null，绝不跟随。
 */
async function readRegularFileSize(
  prefix: string,
  parentFd: number,
  name: string,
  fileFlags: number,
): Promise<number | null> {
  const target = fdPath(prefix, parentFd, name);
  const probed = await lstat(target).catch(() => undefined);
  if (probed === undefined || !probed.isFile()) return null;
  let handle;
  try {
    handle = await open(target, fileFlags);
    const info = await handle.stat();
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 判定是否应停止遍历。
 *
 * 节点上限在每一条条目上检查；时间上限同样逐条检查，而不是等整个目录列举完，
 * 否则超宽目录会让时间预算完全失效。命中达到 `maxResults` 时也立即停止。
 */
function shouldStop(context: ScanContext): boolean {
  if (context.limitReached !== 'none') return true;
  if (context.timeBudgetMs > 0 && Date.now() - context.startedAt >= context.timeBudgetMs) {
    context.limitReached = 'time';
    return true;
  }
  return false;
}

/**
 * 处理单条目录条目，返回应当下钻的子目录（若有）。
 *
 * 命中判定、跳过判定与限额判定都集中在这里，保证每一条目走同一套规则。
 */
async function inspectEntry(
  context: ScanContext,
  parentFd: number,
  segments: string[],
  item: Dirent,
): Promise<{ name: string; segments: string[] } | undefined> {
  const isDirectory = item.isDirectory();
  if (isDirectory && context.excluded.has(item.name)) {
    context.skippedDirectories += 1;
    return undefined;
  }

  const kind = kindOfDirent(item);
  if (item.name.toLowerCase().includes(context.needle)) {
    context.hits.push({
      path: segments.join('/'),
      kind,
      size: kind === 'file' ? await readRegularFileSize(context.prefix, parentFd, item.name, context.fileFlags) : null,
    });
  }

  if (!isDirectory) return undefined;
  if (segments.length >= MAX_SEARCH_DEPTH) {
    // 深度上限：子树整体跳过并计数，调用方能在结果里看到"这里没搜"。
    context.skippedDirectories += 1;
    return undefined;
  }
  return { name: item.name, segments };
}

/**
 * 流式深度优先遍历一个目录。
 *
 * `opendir` 的异步迭代器逐条产出条目，因此单目录的内存占用恒定；
 * 子目录在当前句柄仍打开时被打开，递归结束后才关闭当前句柄，
 * 使同时打开的句柄数始终等于当前深度。
 */
async function scanDirectory(context: ScanContext, handle: { fd: number }, segments: string[]): Promise<void> {
  let directory;
  try {
    // 经 fd 列举：句柄指向的 inode 内容，目录被替换也不受影响。
    directory = await opendir(fdPath(context.prefix, handle.fd, ''));
  } catch {
    context.unreadableDirectories += 1;
    return;
  }

  try {
    // 迭代器单独驱动：只有"列举本身"失败才算目录不可读。
    // 把递归子目录也放进同一个 try，会把子层抛出的异常误吞成"目录不可读"。
    const iterator = directory[Symbol.asyncIterator]();
    for (;;) {
      let step;
      try {
        step = await iterator.next();
      } catch {
        // 列举中途出错（目录被删、IO 错误）：该子树停止，已收集的结果保留。
        context.unreadableDirectories += 1;
        return;
      }
      if (step.done === true) return;
      const item = step.value;

      if (shouldStop(context)) return;
      if (context.scannedNodes >= context.maxScanNodes) {
        context.limitReached = 'nodes';
        return;
      }
      context.scannedNodes += 1;

      const childSegments = [...segments, item.name];
      const child = await inspectEntry(context, handle.fd, childSegments, item);

      context.onEntry?.({
        scannedNodes: context.scannedNodes,
        hits: context.hits.length,
        depth: segments.length,
      });

      if (context.hits.length >= context.maxResults) {
        context.limitReached = 'results';
        return;
      }
      if (shouldStop(context)) return;

      if (child !== undefined) {
        // 父句柄仍打开时打开子目录；子句柄在递归返回后立即关闭。
        let childHandle;
        try {
          childHandle = await open(fdPath(context.prefix, handle.fd, child.name), context.dirFlags);
        } catch {
          // 列举与打开之间被删除、权限变化或被替换成非目录：该子树计入不可读。
          context.unreadableDirectories += 1;
          childHandle = undefined;
        }
        if (childHandle !== undefined) {
          context.openHandles += 1;
          context.peakHandles = Math.max(context.peakHandles, context.openHandles);
          try {
            await scanDirectory(context, childHandle, child.segments);
          } finally {
            context.openHandles -= 1;
            await childHandle.close().catch(() => {});
          }
        }
      }

      // 按累计条目数让出事件循环：不让单个搜索饿死其它请求，也让超时有机会推进。
      if (context.scannedNodes - context.yieldedAt >= YIELD_EVERY_NODES) {
        context.yieldedAt = context.scannedNodes;
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
    }
  } finally {
    await directory.close().catch(() => {});
  }
}

/**
 * 在根目录下按名称子串搜索文件与目录。
 *
 * 流程：校验查询串 → `openDirectoryStrict` 严格打开根目录（内含根可用性与平台能力校验）
 * → 流式 DFS 逐条判定。
 *
 * 单个目录不可读时跳过该子树并计入 `unreadableDirectories`，不中断整次搜索；
 * 根不可用或平台不支持才抛错。
 *
 * @param workspaceRoot 已授权的规范绝对路径。
 * @param options 查询串与各项上限。
 * @returns 命中列表、截断原因与遍历统计。
 * @throws {WorkspaceFileError} 查询串非法、根不可用或平台不支持安全访问。
 */
export async function searchWorkspaceFiles(
  workspaceRoot: string,
  options: SearchWorkspaceFilesOptions,
): Promise<SearchResult> {
  const { raw, needle } = normalizeQuery(options.query);
  const maxResults = Math.min(readLimit(options.maxResults, MAX_SEARCH_RESULTS), MAX_SEARCH_RESULTS);
  const maxScanNodes = readLimit(options.maxScanNodes, DEFAULT_MAX_SCAN_NODES);
  const timeBudgetMs = readLimit(options.timeBudgetMs, DEFAULT_SEARCH_TIME_BUDGET_MS);

  const { dir: dirFlags, file: fileFlags } = requireOpenFlags();
  // 根打开走 workspace-files 的严格实现：根校验、逐级 fd 与平台能力都在那一处完成。
  const { handle: rootHandle } = await openDirectoryStrict(workspaceRoot, '');
  const prefix = await probeFdRelativeSupport();
  if (prefix === undefined) {
    await rootHandle.close().catch(() => {});
    throw new WorkspaceFileError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }

  const context: ScanContext = {
    prefix,
    dirFlags,
    fileFlags,
    needle,
    maxResults,
    maxScanNodes,
    timeBudgetMs,
    excluded: new Set(options.excludeDirectories ?? []),
    startedAt: Date.now(),
    hits: [],
    scannedNodes: 0,
    skippedDirectories: 0,
    unreadableDirectories: 0,
    limitReached: 'none',
    yieldedAt: 0,
    openHandles: 1,
    peakHandles: 1,
    ...(options.onEntry === undefined ? {} : { onEntry: options.onEntry }),
  };

  try {
    await scanDirectory(context, rootHandle, []);
  } finally {
    await rootHandle.close().catch(() => {});
  }

  return {
    query: raw,
    hits: context.hits,
    truncated: context.limitReached !== 'none',
    limitReached: context.limitReached,
    scannedNodes: context.scannedNodes,
    skippedDirectories: context.skippedDirectories,
    unreadableDirectories: context.unreadableDirectories,
    raceProtected: true,
  };
}
