import { constants, lstatSync, realpathSync, statSync, watch as fsWatch, type FSWatcher, type WatchEventType } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { openDirectoryStrict, probeFdRelativeSupport } from './workspace-files.ts';

/**
 * 工作区文件变更监听：把文件系统变动收敛为**工作区级失效通知**。
 *
 * 本模块只负责"给定一个已规范化的工作区根目录，观察它内部是否发生变动"，
 * 不知道 Project、Session 或认证；归属与权限由接线层在调用前完成。
 * 对外通知不含 sessionId，因此一个工作区的失效可以同时服务文件树、搜索与 Git 视图。
 *
 * ## 为什么只有工作区级通知
 *
 * `fs.watch` 在各平台的语义不一致：某些平台把一次写入报成多条 `change`，
 * 某些只报 `rename`，删除新建与重命名常常无法区分（Linux 实测：新建 `a.txt`
 * 报 `rename` + `change`，重命名只多一条 `rename`）。因此本模块不承诺任何
 * 单文件增删改语义，只回答"这个工作区可能变了，请重新读取"。路径与类型一律不下发，
 * 客户端据此重新拉取目录列举与文件内容即可。
 *
 * ## 监听方式：受控的非递归逐目录 watcher
 *
 * 刻意**不使用** `recursive: true`。Linux 上递归监听由 libuv 遍历目录树模拟，
 * 实测每目录占 1 个 inotify watch（200 个子目录 = 201 个），且启动后新建的目录
 * 会被自动加挂，目录数上限形同虚设。改为：启动时有界扫描目录，为**每个目录**
 * 单独开一个非递归 watcher；运行中新出现目录经重扫补挂，且补挂同样经过目录预算。
 *
 * ## 符号链接（实测）
 *
 * 扫描与逐目录监听都**不进入符号链接目录**：链接目标不是监听对象，链接出现/消失
 * 只会让所在目录产生一条 `rename`。若外部目录自身变化顺着链接产生了同名事件，
 * 事件首段解析后落在根外即被**丢弃**，工作区外的改动不会引起工作区失效。
 * 链接指向根内时事件照常保留。
 *
 * ## 根替换
 *
 * 实测：根目录被改名或删除后，watcher 不自动重挂，会静默留在旧 inode 上继续观察
 * 已被移走的目录。因此根自身发生变动（`filename` 为空）时立即发出
 * `reason: 'root-changed'` 并停止监听该工作区；接线层必须重新授权后再监听。
 *
 * ## 平台
 *
 * 缺少 `O_DIRECTORY`/`O_NOFOLLOW` 或 fd 相对打开能力（典型为 Windows）时，
 * 显式返回 `UNSUPPORTED_PLATFORM`，不降级为按路径访问的实现。
 * 调用方据此明确告知当前平台不可用，而不是拿到一个"看似能用但不安全"的监听。
 *
 * ## 资源口径
 *
 * 目录数、扫描节点数、扫描耗时都逐条判定并触顶即拒绝（`WORKSPACE_TOO_LARGE`），
 * 不返回"部分监听"：漏监听的子树会让客户端长期看不到变更，比明确失败更糟。
 */

/** 同时监听的工作区根上限。 */
export const MAX_WATCHED_WORKSPACES = 64;
/** 单个工作区允许的订阅者上限。 */
export const MAX_SUBSCRIBERS_PER_WORKSPACE = 32;
/** 合并窗口内最多采样的路径数；超出只置 overflow 标记，不做无界累积。 */
export const MAX_SAMPLED_PATHS = 64;
/** 默认合并窗口；同一窗口内的连续变动合并为一次通知。 */
export const DEFAULT_DEBOUNCE_MS = 200;
/**
 * 单工作区允许监听的目录数上限。
 *
 * 实测：递归监听在 Linux 上按目录逐个登记 inotify watch（200 个子目录 = 201 个 watch），
 * 因此工作区目录数直接决定内核资源占用。超限显式拒绝，不做部分监听。
 */
export const MAX_WATCHED_DIRECTORIES_PER_WORKSPACE = 2000;
/** 全部工作区合计的目录预算；留出余量，避免占满 fs.inotify.max_user_watches。 */
export const MAX_TOTAL_WATCHED_DIRECTORIES = 4000;
/** 建立监听时扫描最多访问的条目数（目录 + 文件），防止超宽目录拖垮启动。 */
export const MAX_WATCH_SCAN_NODES = 50_000;
/** 建立监听时扫描的软时间上限（毫秒），超时即拒绝，不做部分监听。 */
export const MAX_WATCH_SCAN_MS = 2_000;
/** 目录树深度上限；与递归深度解耦，防止异常深的目录结构撑爆栈。 */
export const MAX_WATCH_DEPTH = 32;

export type FileWatchErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_WORKSPACE_ROOT'
  | 'WORKSPACE_CONFLICT'
  | 'TOO_MANY_WATCHES'
  | 'WORKSPACE_TOO_LARGE'
  | 'TOO_MANY_SUBSCRIBERS'
  | 'UNSUPPORTED_PLATFORM'
  | 'SERVICE_CLOSED';

/**
 * 监听失败。
 *
 * `message` 是固定安全文案，不含绝对路径、环境变量与底层 errno 文本；
 * 调用方据此映射 HTTP 状态码或 WebSocket 错误码。
 */
export class FileWatchError extends Error {
  readonly code: FileWatchErrorCode;

  constructor(code: FileWatchErrorCode, message: string) {
    super(message);
    this.name = 'FileWatchError';
    this.code = code;
  }
}

/** 失效原因：普通变动，或根自身被替换/删除/监听出错。 */
export type InvalidationReason = 'changed' | 'root-changed' | 'watch-error';

/**
 * 工作区级失效通知。
 *
 * 只表达"该工作区可能变了"：不携带路径、条目类型或增删改判定，也不带 sessionId。
 */
export type WorkspaceInvalidation = {
  workspaceId: string;
  /** 同一 workspaceId 内单调递增；乱序或重复到达时客户端可据此丢弃。 */
  revision: number;
  /** 发出通知的时间（Unix milliseconds）。 */
  at: number;
  reason: InvalidationReason;
};

export type InvalidationListener = (event: WorkspaceInvalidation) => void;

/** 底层事件回调签名，与 `fs.watch` 的 listener 形状一致。 */
export type WatchEventCallback = (eventType: WatchEventType, filename: string | Buffer | null) => void;

/** 最小 watcher 契约；便于测试注入不支持递归的假实现。 */
export type WatcherLike = {
  close: () => void;
  on: (event: 'error', listener: (error: unknown) => void) => unknown;
};

export type FileWatchServiceOptions = {
  /**
   * 默认回调：所有订阅者之外再收一份；接线层可据此直接发布实时事件。
   * 订阅者回调与它在同一合并窗口内各收一次。
   */
  onInvalidate?: InvalidationListener;
  /** 合并窗口（毫秒），默认 {@link DEFAULT_DEBOUNCE_MS}。 */
  debounceMs?: number;
  /** 同时监听的工作区上限，默认 {@link MAX_WATCHED_WORKSPACES}。 */
  maxWatches?: number;
  /** 单工作区订阅者上限，默认 {@link MAX_SUBSCRIBERS_PER_WORKSPACE}。 */
  maxSubscribersPerWorkspace?: number;
  /** 单工作区可监听目录数上限，默认 {@link MAX_WATCHED_DIRECTORIES_PER_WORKSPACE}。 */
  maxDirectoriesPerWorkspace?: number;
  /** 全部工作区合计目录预算，默认 {@link MAX_TOTAL_WATCHED_DIRECTORIES}。 */
  maxTotalDirectories?: number;
  /** 扫描节点上限，默认 {@link MAX_WATCH_SCAN_NODES}。 */
  maxScanNodes?: number;
  /** 扫描软时间上限（毫秒），默认 {@link MAX_WATCH_SCAN_MS}。 */
  scanTimeBudgetMs?: number;
  /**
   * 测试钩子：替换底层 `fs.watch`，用于覆盖平台不支持的路径。
   * 生产调用方不要使用。
   */
  watcherFactory?: (path: string, options: { recursive: false }, listener: WatchEventCallback) => WatcherLike;
};

/**
 * 一个目录的监听句柄。
 *
 * `identity` 是挂载时该目录的 `dev:ino`。重扫时同名路径只有 inode 相同才算"未变化"，
 * 否则是"删掉又新建了一个同名目录"，必须换 watcher，否则新目录的改动永远不会通知。
 */
type WatchedWatcher = {
  watcher: WatcherLike;
  identity: string;
};

/** 单个工作区的监听状态。 */
type WatchedWorkspace = {
  workspaceId: string;
  /** 规范绝对路径。 */
  root: string;
  /** 根目录 inode 身份；用于识别根被替换。 */
  identity: string;
  /** 已登记的目录数；释放时归还全局预算。 */
  directories: number;
  /** 每个已监听目录的相对路径 → 该目录的 watcher 与其 inode 身份。 */
  watchers: Map<string, WatchedWatcher>;
  /**
   * 自上次重扫以来"自身条目发生过 rename"的目录相对路径。
   *
   * 实测：目录删除后立刻重建，ext4 会复用同一个 inode 号，`dev:ino` 无法区分。
   * 但删除/重建一定伴随 rename 事件，因此用事件标记脏路径：脏目录一律换 watcher，
   * 不依赖 inode 是否恰好被复用。
   */
  dirty: Set<string>;
  subscribers: Set<InvalidationListener>;
  /** 合并窗口内采样到的首个路径分量；用 Set 去重并封顶。 */
  sampled: Set<string>;
  /** 采样是否溢出：溢出视为"确实有大量改动"，直接通知。 */
  overflow: boolean;
  timer: NodeJS.Timeout | undefined;
  /** 待执行的重扫描定时器；有新目录出现时合并为一次。 */
  rescanTimer: NodeJS.Timeout | undefined;
  /** 正在执行的重扫描；通知前先等它完成，保证新目录已挂上 watcher。 */
  rescanning: Promise<void> | undefined;
  /** 重扫描期间又有新事件：结束后补跑一次，避免并发重扫。 */
  rescanQueued: boolean;
  revision: number;
};

/** 目录是否严格位于 parent 之内（不含相等）。 */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 校验正整数选项，非法直接抛错而不是静默取默认值。 */
function requirePositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`Invalid ${name}`);
  return value;
}

/** 把底层错误收敛为固定安全文案；不透传 errno 文本或路径。 */
function watcherError(error: unknown): FileWatchError {
  // 已经是本模块的分类错误：原样传播，避免把 UNSUPPORTED_PLATFORM 等覆盖成根不可用。
  if (error instanceof FileWatchError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  // 平台未提供递归监听能力时显式拒绝，不降级为其他实现。
  if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' || code === 'ERR_NOT_SUPPORTED') {
    return new FileWatchError('UNSUPPORTED_PLATFORM', 'Platform does not support recursive file watching');
  }
  return new FileWatchError('INVALID_WORKSPACE_ROOT', 'Workspace is not accessible');
}

/**
 * 工作区变更监听服务。
 *
 * 每个工作区只有一个底层 watcher，多个订阅者共享；最后一个订阅者退订或
 * {@link close} 时释放 watcher 与定时器。所有通知在同一合并窗口内合并为一条。
 *
 * 归属与授权由接线层完成：本类只校验"根是规范绝对目录"，
 * 不查数据库、不判断工作区属于哪个用户或机器。
 */
export class FileWatchService {
  private readonly watches = new Map<string, WatchedWorkspace>();
  /** 正在建立中的监听（扫描/挂载是异步的）；并发请求复用同一个 Promise。 */
  private readonly starting = new Map<string, { root: string; promise: Promise<WatchedWorkspace> }>();
  private readonly onInvalidate: InvalidationListener | undefined;
  private readonly debounceMs: number;
  private readonly maxWatches: number;
  private readonly maxSubscribers: number;
  private readonly maxDirectories: number;
  private readonly maxTotalDirectories: number;
  private readonly maxScanNodes: number;
  private readonly scanTimeBudgetMs: number;
  /** 当前已占用的目录数预算；stop 时归还。 */
  private totalDirectories = 0;
  private readonly watcherFactory: NonNullable<FileWatchServiceOptions['watcherFactory']>;
  private closed = false;

  constructor(options: FileWatchServiceOptions = {}) {
    this.debounceMs = requirePositiveInt(options.debounceMs, DEFAULT_DEBOUNCE_MS, 'debounceMs');
    this.maxWatches = requirePositiveInt(options.maxWatches, MAX_WATCHED_WORKSPACES, 'maxWatches');
    this.maxSubscribers = requirePositiveInt(
      options.maxSubscribersPerWorkspace,
      MAX_SUBSCRIBERS_PER_WORKSPACE,
      'maxSubscribersPerWorkspace',
    );
    this.maxDirectories = requirePositiveInt(
      options.maxDirectoriesPerWorkspace,
      MAX_WATCHED_DIRECTORIES_PER_WORKSPACE,
      'maxDirectoriesPerWorkspace',
    );
    this.maxTotalDirectories = requirePositiveInt(
      options.maxTotalDirectories,
      MAX_TOTAL_WATCHED_DIRECTORIES,
      'maxTotalDirectories',
    );
    this.maxScanNodes = requirePositiveInt(options.maxScanNodes, MAX_WATCH_SCAN_NODES, 'maxScanNodes');
    this.scanTimeBudgetMs = requirePositiveInt(options.scanTimeBudgetMs, MAX_WATCH_SCAN_MS, 'scanTimeBudgetMs');
    this.onInvalidate = options.onInvalidate;
    this.watcherFactory = options.watcherFactory
      ?? ((path, watchOptions, listener) => fsWatch(path, watchOptions, listener) as FSWatcher);
  }

  /** 当前监听的工作区数量。 */
  get size(): number {
    return this.watches.size;
  }

  /** 是否仍在监听某个工作区。 */
  has(workspaceId: string): boolean {
    return this.watches.has(workspaceId);
  }

  /**
   * 开始监听一个已授权的工作区根，不附带订阅者。
   *
   * 同一 workspaceId 以同一根重复调用是幂等的；以不同根重复调用抛 `WORKSPACE_CONFLICT`，
   * 避免两个根竞争同一个工作区的事件序列。
   *
   * @param workspaceId 已通过归属校验的工作区 ID。
   * @param rootPath 已授权的规范绝对路径（与库内登记值完全一致）。
   * @throws {FileWatchError} 输入非法、根不是规范目录、工作区冲突、数量超限、
   *   平台不支持递归监听或服务已关闭。
   */
  async watch(workspaceId: string, rootPath: string): Promise<void> {
    this.requireOpen();
    const root = this.requireRoot(workspaceId, rootPath);
    await this.ensureStarted(workspaceId, root);
  }

  /**
   * 取得（必要时建立）某工作区的监听。
   *
   * 同 workspaceId 的并发请求复用同一个进行中的 Promise：扫描与挂载是异步的，
   * 若每个请求各自 start，会创建多个条目互相覆盖，watcher 与目录预算随之泄漏。
   * pending 期间的 root 不同则直接冲突，避免两个根竞争同一工作区。
   */
  private async ensureStarted(workspaceId: string, root: string): Promise<WatchedWorkspace> {
    const existing = this.watches.get(workspaceId);
    if (existing) {
      if (existing.root !== root) {
        throw new FileWatchError('WORKSPACE_CONFLICT', 'Workspace is already watched from another path');
      }
      return existing;
    }
    const pending = this.starting.get(workspaceId);
    if (pending) {
      if (pending.root !== root) {
        throw new FileWatchError('WORKSPACE_CONFLICT', 'Workspace is already watched from another path');
      }
      return pending.promise;
    }
    if (this.watches.size + this.starting.size >= this.maxWatches) {
      throw new FileWatchError('TOO_MANY_WATCHES', 'Too many watched workspaces');
    }
    const promise = this.start(workspaceId, root);
    this.starting.set(workspaceId, { root, promise });
    try {
      return await promise;
    } finally {
      // 只清理自己登记的那一条，避免覆盖后来者。
      if (this.starting.get(workspaceId)?.promise === promise) this.starting.delete(workspaceId);
    }
  }

  /**
   * 订阅工作区失效通知，返回幂等的退订函数。
   *
   * 首次订阅会自动开始监听；退订最后一个订阅者会释放该工作区的 watcher。
   *
   * @param workspaceId 已通过归属校验的工作区 ID。
   * @param rootPath 已授权的规范绝对路径。
   * @param listener 收到工作区级失效通知；其抛出的异常被隔离，不影响其他订阅者。
   * @returns 退订函数；重复调用无副作用。
   * @throws {FileWatchError} 与 {@link watch} 相同的失败原因。
   */
  async subscribe(
    workspaceId: string,
    rootPath: string,
    listener: InvalidationListener,
  ): Promise<() => void> {
    this.requireOpen();
    if (typeof listener !== 'function') {
      throw new FileWatchError('INVALID_INPUT', 'Invalid listener');
    }
    const root = this.requireRoot(workspaceId, rootPath);
    // 必须走与 watch() 同一个入口：否则并发订阅各自 start，会创建多个条目互相覆盖。
    const entry = await this.ensureStarted(workspaceId, root);

    // await 期间服务可能已关闭、条目可能已被释放或换根，订阅者上限也可能被别人占满。
    if (this.closed) {
      throw new FileWatchError('SERVICE_CLOSED', 'File watch service is closed');
    }
    if (this.watches.get(workspaceId) !== entry || entry.root !== root) {
      throw new FileWatchError('WORKSPACE_CONFLICT', 'Workspace is already watched from another path');
    }
    if (entry.subscribers.size >= this.maxSubscribers) {
      throw new FileWatchError('TOO_MANY_SUBSCRIBERS', 'Too many subscriptions');
    }

    // 记录本次订阅归属的条目实例：该条目被释放后，退订函数不能再动新条目。
    const owner = entry;
    owner.subscribers.add(listener);
    return () => {
      if (!owner.subscribers.delete(listener)) return;
      if (owner.subscribers.size === 0 && this.watches.get(workspaceId) === owner) {
        this.stop(workspaceId, owner);
      }
    };
  }

  /** 停止监听某个工作区，并移除其全部订阅者。 */
  unwatch(workspaceId: string): void {
    const entry = this.watches.get(workspaceId);
    if (entry) this.stop(workspaceId, entry);
  }

  /** 停止全部监听并释放定时器；之后的 watch/subscribe 抛 `SERVICE_CLOSED`。 */
  async close(): Promise<void> {
    this.closed = true;
    for (const [workspaceId, entry] of [...this.watches]) this.stop(workspaceId, entry);
    // 进行中的 start 会在 await 之后自行放弃（见 start）：这里等它们收尾，
    // 保证 close 返回后没有任何 watcher 或目录预算残留在账上。
    const pending = [...this.starting.values()].map((item) => item.promise.catch(() => undefined));
    this.starting.clear();
    await Promise.all(pending);
  }

  /** 服务已关闭即拒绝新的监听请求。 */
  private requireOpen(): void {
    if (this.closed) throw new FileWatchError('SERVICE_CLOSED', 'File watch service is closed');
  }

  /** 校验并返回规范绝对根目录：绝对、存在、是真实目录（非符号链接）。 */
  private requireRoot(workspaceId: string, rootPath: string): string {
    if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 64) {
      throw new FileWatchError('INVALID_INPUT', 'Invalid workspace id');
    }
    if (typeof rootPath !== 'string' || rootPath.length === 0 || rootPath.includes('\u0000')
      || !isAbsolute(rootPath)) {
      throw new FileWatchError('INVALID_WORKSPACE_ROOT', 'Workspace path is not a canonical directory');
    }
    return rootPath;
  }

  /**
   * 关闭尚未安装成功的条目上的全部 watcher，并回滚它们占用的预算。
   *
   * attachTree 对每个新建 watcher 都已即时记账，因此这里按实际数量归还，
   * 不能只清空 map —— 否则预算会永久偏高，后续工作区会被误判超限。
   */
  private disposeUninstalled(entry: WatchedWorkspace): void {
    const count = entry.watchers.size;
    for (const item of entry.watchers.values()) closeQuietly(item.watcher);
    entry.watchers.clear();
    entry.directories = 0;
    this.totalDirectories = Math.max(0, this.totalDirectories - count);
  }

  /**
   * 建立底层监听：对工作区内每个目录各开一个**非递归** watcher。
   *
   * 刻意不使用 `recursive: true`：那会把"目录数"直接变成内核 inotify watch 数，
   * 且启动后新建的目录会由 libuv 自动加挂，目录数上限形同虚设。逐目录显式登记后，
   * 每个目录都经过本服务的计数与预算，新增目录也要经过同一入口才会被监听。
   *
   * 扫描与登记都是异步的（带节点/时间/深度上限），不阻塞事件循环。
   */
  private async start(workspaceId: string, root: string): Promise<WatchedWorkspace> {
    const identity = rootIdentity(root);
    const prefix = await probeFdRelativeSupport();
    if (prefix === undefined) {
      throw new FileWatchError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
    }

    const entry: WatchedWorkspace = {
      workspaceId,
      root,
      identity,
      directories: 0,
      watchers: new Map(),
      dirty: new Set(),
      subscribers: new Set(),
      sampled: new Set(),
      overflow: false,
      timer: undefined,
      rescanTimer: undefined,
      rescanning: undefined,
      rescanQueued: false,
      revision: 0,
    };

    // 扫描与挂载在同一遍遍历里完成：每个目录用自己持有的 fd 挂 watch，
    // 挂上后立即关闭 fd。这样"校验过的 inode"与"被监听的 inode"是同一个，
    // 不存在按绝对路径重开的替换窗口（实测：fd 伪路径挂载后外部替换不再命中）。
    //
    // 任一步失败都必须关掉已挂上的 watcher：扫描超限发生在遍历中途，
    // 此时 entry.watchers 里已经有部分条目，不清理就是内核资源泄漏。
    // attachTree 在挂载每个目录时已即时记账并逐次校验全局上限，
    // 因此这里不再重复入账；失败时它已回滚，只剩"已挂在条目上"的部分要清。
    try {
      await this.attachTree(workspaceId, entry, entry.watchers, root, prefix);
    } catch (error) {
      this.disposeUninstalled(entry);
      throw error;
    }

    // 扫描/挂载是异步的：期间可能已经 close。此时不得注册条目。
    if (this.closed) {
      this.disposeUninstalled(entry);
      throw new FileWatchError('SERVICE_CLOSED', 'File watch service is closed');
    }

    entry.directories = entry.watchers.size;
    this.watches.set(workspaceId, entry);
    return entry;
  }

  /**
   * 一遍遍历完成"有界扫描 + 逐目录挂 watch"。
   *
   * 每个目录都经 `/proc/self/fd/<parent>` 单名称相对打开（父 fd 持有到子 fd 取得），
   * 拿到 fd 后立刻用它挂 watch 并关闭 fd，因此：
   * - 校验与监听是同一个 inode，符号链接替换不会把监听带到外部；
   * - 目录数、节点数、耗时逐条判定，触顶抛 `WORKSPACE_TOO_LARGE` 且不保留部分监听
   *   （调用方负责 stop 已挂上的）。
   *
   * 一遍遍历完成"有界扫描 + 逐目录挂 watch"，并对新增挂载即时记账。
   *
   * ## 预算口径：记账等于真实存活数
   *
   * 每新增一个 watcher 立刻 `totalDirectories += 1` 并同步检查全局上限，
   * 因此并发扫描/重扫看到的是同一个真实余额，不存在"各自按同一份余额通过、
   * 累加后越限"的窗口。失败时自己回滚已记账部分并关闭已建 watcher。
   *
   * ## 复用已有 watcher
   *
   * 传入 `reuse` 时，该 map 中已有的相对路径不再重挂，而是直接放进 sink。
   * 重扫因此只增减差异：不会出现"旧 watcher 仍活着 + 新 watcher 已挂上"的
   * 双倍峰值，也不会对未变化的目录重复消耗内核句柄。
   *
   * @param workspaceId 工作区 ID。
   * @param owner 回调归属条目（必须是在册条目，否则 onEvent 会丢弃事件）。
   * @param sink 收集挂好的 watcher（start 传条目自身的 map，rescan 传临时 map）。
   * @param root 已授权的规范绝对路径。
   * @param prefix fd 相对路径前缀。
   * @param reuse 可选：可复用的既有 watcher。
   * @returns 本次新增挂载的 watcher 数量（已计入 totalDirectories）。
   * @throws {FileWatchError} 目录/节点/时间超限、根不可用或平台不支持。
   */
  private async attachTree(
    workspaceId: string,
    owner: WatchedWorkspace,
    sink: Map<string, WatchedWatcher>,
    root: string,
    prefix: string,
    reuse?: Map<string, WatchedWatcher>,
    dirty?: ReadonlySet<string>,
  ): Promise<number> {
    const { dir: dirFlags } = requireDirFlags();
    const { handle: rootHandle } = await openDirectoryStrict(root, '');
    const perWorkspaceLimit = this.maxDirectories;
    const startedAt = Date.now();
    const tooLarge = (): FileWatchError =>
      new FileWatchError('WORKSPACE_TOO_LARGE', 'Workspace has too many directories to watch');
    /** 本次新建的条目；失败时按路径从 sink 移除并回滚预算。 */
    const created: string[] = [];
    let nodes = 0;

    // 回调必须绑定真正在册的条目（owner），不能绑定收集用的临时 map：
    // onEvent 会校验条目身份，绑错会让新建目录的所有事件被静默丢弃。
    const attach = async (handle: FileHandle, relativePath: string): Promise<void> => {
      // 用已打开的 fd 取身份，不按路径重开：避免校验与挂载之间被替换。
      const info = await handle.stat();
      const identity = `${info.dev}:${info.ino}`;

      const reusable = reuse?.get(relativePath);
      // 只有"inode 未变"且"该条目自身没发生过 rename"时才复用：
      // inode 号可能被文件系统复用，单看 dev:ino 会把已失效的 watcher 当成有效。
      if (reusable !== undefined && reusable.identity === identity && !dirty?.has(relativePath)) {
        // 同一个 inode：既不再占一份内核句柄，也不改动全局记账。
        sink.set(relativePath, reusable);
        return;
      }
      // 同名路径但 inode 已变（目录被删除后重建）：旧 watcher 监听的是旧 inode，
      // 必须换掉，否则新目录的改动永远不会通知。
      //
      // 这里**不动账本、也不关旧 watcher**：重扫期间 entry 的旧映射与旧额度必须
      // 保持完整，否则后续失败走 stop 时会按 entry.directories 再扣一次。
      // 旧 watcher 的关闭与额度归还在 commit 换表时按净额统一结算。
      // 同步硬约束：单工作区上限与全局真实余额都必须留出这一个位置。
      if (sink.size + 1 > perWorkspaceLimit) throw tooLarge();
      if (this.totalDirectories + 1 > this.maxTotalDirectories) throw tooLarge();
      const watcher = this.watcherFactory(`${prefix}/${handle.fd}`, { recursive: false }, (eventType, filename) => {
        this.onEvent(workspaceId, owner, relativePath, watcher, eventType, filename);
      });
      watcher.on('error', () => { this.onWatcherError(workspaceId, owner); });
      sink.set(relativePath, { watcher, identity });
      // 立即记账：并发扫描/重扫据此看到真实占用，而不是各自快照。
      this.totalDirectories += 1;
      created.push(relativePath);
    };

    const walk = async (handle: FileHandle, segments: string[]): Promise<void> => {
      // 挂 watch 只借用 fd 一次；fd 仍要用于列举本目录与打开子目录，
      // 因此关闭由调用方（子树遍历结束后）负责，这里不能提前关。
      await attach(handle, segments.join('/'));

      let directory;
      try {
        directory = await opendir(`${prefix}/${handle.fd}`);
      } catch {
        return;
      }
      try {
        // 逐条读取：单目录内存占用恒定，不把宽目录整体读进数组。
        const iterator = directory[Symbol.asyncIterator]();
        for (;;) {
          const step = await iterator.next();
          if (step.done === true) return;
          const item = step.value;
          nodes += 1;
          if (nodes > this.maxScanNodes) throw tooLarge();
          if (Date.now() - startedAt > this.scanTimeBudgetMs) throw tooLarge();
          // 只下钻真实目录：符号链接既不跟随也不监听。
          if (!item.isDirectory()) continue;
          if (segments.length + 1 > MAX_WATCH_DEPTH) {
            // 过深目录无法登记：显式拒绝而不是假装已完整监听。
            throw tooLarge();
          }
          let child;
          try {
            child = await open(`${prefix}/${handle.fd}/${item.name}`, dirFlags);
          } catch {
            continue;
          }
          try {
            await walk(child, [...segments, item.name]);
          } finally {
            await child.close().catch(() => {});
          }
        }
      } finally {
        await directory.close().catch(() => {});
      }
    };

    try {
      await walk(rootHandle, []);
    } catch (error) {
      // 失败不留部分监听。清理责任只在这一层：关闭本次新建的 watcher、
      // 从 sink 中移除它们、并回滚对应预算。调用方不得再按 sink.size 重复处理，
      // 否则会把其他活跃工作区的额度一并扣掉。
      for (const relativePath of created) {
        const entry = sink.get(relativePath);
        if (entry === undefined) continue;
        closeQuietly(entry.watcher);
        sink.delete(relativePath);
      }
      this.totalDirectories = Math.max(0, this.totalDirectories - created.length);
      throw watcherError(error);
    } finally {
      await rootHandle.close().catch(() => {});
    }
    return created.length;
  }

  /** 处理一条底层文件事件：采样、按需安排重扫描，并在合并窗口后统一判定。 */
  private onEvent(
    workspaceId: string,
    entry: WatchedWorkspace,
    directory: string,
    watcher: WatcherLike,
    eventType: WatchEventType,
    filename: string | Buffer | null,
  ): void {
    // 已释放、已换根或该目录的 watcher 已被替换：迟到的回调一律丢弃。
    if (this.watches.get(workspaceId) !== entry || this.closed) return;
    if (entry.watchers.get(directory)?.watcher !== watcher) return;

    const name = typeof filename === 'string'
      ? filename
      : filename instanceof Uint8Array ? Buffer.from(filename).toString('utf8') : '';

    // 空文件名表示该目录自身发生变化（实测：目录被改名/删除时报 rename ""）。
    if (name === '') {
      this.flush(workspaceId, entry, directory === '' ? 'root-changed' : 'changed');
      return;
    }
    if (eventType !== 'rename' && eventType !== 'change') return;

    // 非递归 watcher 只在被监听目录内报告条目标题；相对路径需要拼上目录前缀。
    const relativePath = directory === '' ? name : `${directory}/${name}`;
    // rename 表示该条目本身被创建/删除/改名：它的 watcher 可能已指向失效 inode。
    if (eventType === 'rename') entry.dirty.add(relativePath);
    const [head] = relativePath.split(sep);
    if (head !== undefined && head.length > 0) {
      if (entry.sampled.size < MAX_SAMPLED_PATHS) entry.sampled.add(head);
      else entry.overflow = true;
    }
    // 可能出现新目录：安排一次合并后的重扫描来补挂 watcher。
    entry.rescanTimer ??= setTimeout(() => { void this.runRescan(workspaceId, entry); }, this.debounceMs);
    entry.timer ??= setTimeout(() => { void this.flushSampled(workspaceId, entry); }, this.debounceMs);
  }

  /**
   * 串行执行一次重扫描。
   *
   * 并发触发的重扫描不会并行跑：正在跑时只置 `rescanQueued`，结束后再补跑一次。
   * 并行重扫会同时改写 watchers 与目录预算，是记账错乱的根源。
   */
  private async runRescan(workspaceId: string, entry: WatchedWorkspace): Promise<void> {
    if (entry.rescanning !== undefined) {
      entry.rescanQueued = true;
      await entry.rescanning.catch(() => {});
      return;
    }
    const running = this.rescan(workspaceId, entry);
    entry.rescanning = running;
    try {
      await running;
    } finally {
      if (entry.rescanning === running) entry.rescanning = undefined;
    }
    if (entry.rescanQueued) {
      entry.rescanQueued = false;
      // 队列中的下一次重扫只在本条目仍存活时执行。
      if (this.watches.get(workspaceId) === entry && !this.closed) {
        await this.runRescan(workspaceId, entry);
      }
    }
  }

  /**
   * 为启动后新建的目录补挂 watcher，并移除已消失目录的 watcher。
   *
   * 这是"目录上限在运行期间仍成立"的关键：新目录必须经过与启动时同一套预算与计数，
   * 触顶时停止监听并显式失效，而不是静默漏掉后续变更。
   *
   * 所有 `await` 之后都复检条目仍是当前条目且服务未关闭：期间可能已被
   * stop/close 释放，此时不得再挂 watcher，也不得再改动目录预算。
   */
  private async rescan(workspaceId: string, entry: WatchedWorkspace): Promise<void> {
    if (this.watches.get(workspaceId) !== entry || this.closed) return;

    // 重扫按"最小复用"处理：未变化的目录沿用原 watcher，只对新增目录挂载、
    // 对消失目录关闭。这样资源峰值始终等于真实存活数，不会出现
    // "旧 watcher 还活着 + 新 watcher 已挂上"的双倍占用，也不会重复记账。
    const prefix = await probeFdRelativeSupport();
    if (prefix === undefined) {
      this.flush(workspaceId, entry, 'watch-error');
      return;
    }

    const fresh = new Map<string, WatchedWatcher>();
    // 本次重扫消费脏路径标记；重扫期间新产生的事件继续累积到下一轮。
    const dirty = entry.dirty;
    entry.dirty = new Set();
    // catch 分支一律 return，因此走到下面时 added 必然已被赋值。
    let added: number;
    try {
      added = await this.attachTree(workspaceId, entry, fresh, entry.root, prefix, entry.watchers, dirty);
    } catch (error) {
      // attachTree 已关闭本次新建的 watcher 并回滚其预算；
      // fresh 里剩下的都是复用的旧 watcher，不能关闭。
      for (const path of dirty) entry.dirty.add(path);
      if (this.watches.get(workspaceId) !== entry || this.closed) return;
      if (error instanceof FileWatchError && error.code === 'WORKSPACE_TOO_LARGE') {
        // 目录数或扫描预算已超限：显式失效，交由接线层重新授权，不保留部分监听。
        this.flush(workspaceId, entry, 'root-changed');
        return;
      }
      // 根已被删除或替换（重扫打不开根）属于根变更，不是 watcher 故障。
      if (this.rootUnchanged(entry.root, entry.identity) === false) {
        this.flush(workspaceId, entry, 'root-changed');
        return;
      }
      this.flush(workspaceId, entry, 'watch-error');
      return;
    }

    // await 期间可能已被 stop/close 释放：放弃本次结果，只清理新增部分。
    if (this.watches.get(workspaceId) !== entry || this.closed) {
      for (const [relativePath, item] of fresh) {
        if (entry.watchers.get(relativePath)?.watcher === item.watcher) continue;
        closeQuietly(item.watcher);
      }
      this.totalDirectories = Math.max(0, this.totalDirectories - added);
      return;
    }

    // 成功换表：账本所有权集中在这一刻结算。
    // 需要关闭的旧 watcher = 已消失的目录 + 同名但 inode 已变（换了新 watcher）的目录。
    let released = 0;
    for (const [relativePath, item] of entry.watchers) {
      const next = fresh.get(relativePath);
      if (next !== undefined && next.watcher === item.watcher) continue;
      closeQuietly(item.watcher);
      released += 1;
    }
    this.totalDirectories = Math.max(0, this.totalDirectories - released);
    entry.watchers = fresh;
    entry.directories = fresh.size;
  }

  /** 合并窗口到期：丢弃根外符号链接事件、复核根身份后决定是否通知。 */
  private async flushSampled(workspaceId: string, entry: WatchedWorkspace): Promise<void> {
    entry.timer = undefined;
    // 新目录必须先挂上 watcher 再通知：否则客户端收到通知后立刻改动新目录，
    // 这次改动会落在"目录已存在但尚未监听"的空隙里而丢失。
    if (entry.rescanning !== undefined) await entry.rescanning.catch(() => {});
    const samples = [...entry.sampled];
    entry.sampled.clear();
    const overflow = entry.overflow;
    entry.overflow = false;
    if (this.watches.get(workspaceId) !== entry || this.closed) return;

    // 实测：根被改名/删除后 watcher 静默留在旧 inode 上。事件可能丢失，
    // 因此每次判定都复核根仍是登记时的那个目录；换了就失效并停止，交给接线层重新授权。
    if (!this.rootUnchanged(entry.root, entry.identity)) {
      this.flush(workspaceId, entry, 'root-changed');
      return;
    }

    // 逐条判定首段是否为指向根外的符号链接；指向根外的丢弃。
    let escaped = 0;
    for (const head of samples) {
      if (await this.headEscapes(entry.root, head)) escaped += 1;
    }
    const kept = samples.length - escaped;
    // 只采样到根外链接事件时视为"工作区未变"。
    if (kept === 0 && !overflow) return;
    this.flush(workspaceId, entry, 'changed');
  }

  /** 根是否仍是启动时那个目录（`dev:ino` 不变）；不可读时同样视为已变更。 */
  private rootUnchanged(root: string, identity: string): boolean {
    try {
      const info = statSync(root);
      return `${info.dev}:${info.ino}` === identity;
    } catch {
      return false;
    }
  }

  /** 首段解析后是否落在根外；不是符号链接或解析失败（已被删除）时视为根内。 */
  private async headEscapes(root: string, head: string): Promise<boolean> {
    const candidate = join(root, head);
    try {
      const info = await lstat(candidate);
      if (!info.isSymbolicLink()) return false;
      // 链接目标可能是相对路径，也可能是链式链接；realpath 一并解析。
      const target = await realpath(candidate).catch(() => undefined);
      const resolvedRoot = await realpath(root).catch(() => undefined);
      if (target === undefined || resolvedRoot === undefined) return false;
      return target !== resolvedRoot && !within(resolvedRoot, target);
    } catch {
      // 条目已在采样与判定之间消失：这是工作区内的真实变动，照常通知。
      return false;
    }
  }

  /** 发出一次失效通知；`root-changed` 之后释放该工作区。 */
  private flush(workspaceId: string, entry: WatchedWorkspace, reason: InvalidationReason): void {
    if (this.watches.get(workspaceId) !== entry) return;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.rescanTimer !== undefined) {
      clearTimeout(entry.rescanTimer);
      entry.rescanTimer = undefined;
    }
    entry.sampled.clear();
    entry.overflow = false;
    entry.revision += 1;
    const event: WorkspaceInvalidation = {
      workspaceId,
      revision: entry.revision,
      at: Date.now(),
      reason,
    };
    // 订阅者集合属于生命周期资源，只有 stop 时才清空；此处只做快照后分发，
    // 否则之后的退订函数会误判"已退订"，watcher 永远得不到释放。
    const listeners = [...entry.subscribers];
    // 根已变更或监听出错：先停止监听，回调里看到的服务状态与事实一致。
    if (reason !== 'changed') this.stop(workspaceId, entry);

    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // 订阅者错误不向发布方传播，也不影响其他订阅者。
      }
    }
    if (this.onInvalidate) {
      try {
        this.onInvalidate(event);
      } catch {
        // 同上：默认回调的异常不影响服务状态。
      }
    }
  }

  /** 底层 watcher 报错：失效并停止监听，避免静默僵死。 */
  private onWatcherError(workspaceId: string, entry: WatchedWorkspace): void {
    if (this.watches.get(workspaceId) !== entry) return;
    this.flush(workspaceId, entry, 'watch-error');
  }

  /** 释放全部目录 watcher、定时器与订阅者，并归还目录预算。 */
  private stop(workspaceId: string, entry: WatchedWorkspace): void {
    if (this.watches.get(workspaceId) === entry) this.watches.delete(workspaceId);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.rescanTimer !== undefined) {
      clearTimeout(entry.rescanTimer);
      entry.rescanTimer = undefined;
    }
    entry.sampled.clear();
    entry.subscribers.clear();
    for (const item of entry.watchers.values()) closeQuietly(item.watcher);
    entry.watchers.clear();
    this.totalDirectories = Math.max(0, this.totalDirectories - entry.directories);
    entry.directories = 0;
  }

}

/** 关闭 watcher；已失效的 watcher 关闭时报错属正常情况，忽略即可。 */
function closeQuietly(watcher: WatcherLike): void {
  try {
    watcher.close();
  } catch {
    // 已关闭或底层句柄已失效：资源已不可用，无需处理。
  }
}

/** 目录打开标志；缺少 O_DIRECTORY/O_NOFOLLOW 的平台显式拒绝。 */
function requireDirFlags(): { dir: number; file: number } {
  const directory = (constants as { O_DIRECTORY?: number }).O_DIRECTORY;
  const noFollow = constants.O_NOFOLLOW;
  if (typeof directory !== 'number' || typeof noFollow !== 'number') {
    throw new FileWatchError('UNSUPPORTED_PLATFORM', 'Platform does not support safe file access');
  }
  return { dir: constants.O_RDONLY | noFollow | directory, file: constants.O_RDONLY | noFollow };
}

/**
 * 同步校验根并返回 `dev:ino` 身份。
 *
 * 校验与 files-http 的授权判定一致：根必须是真实目录（非符号链接），
 * 且登记值已是规范路径。同步执行是为了让"校验"与"开始监听"之间没有异步窗口。
 *
 * @throws {FileWatchError} 根不存在、不是目录、是符号链接或不是规范路径。
 */
function rootIdentity(root: string): string {
  try {
    const linkInfo = lstatSync(root);
    if (linkInfo.isSymbolicLink() || !linkInfo.isDirectory()) throw new Error('not a directory');
    if (realpathSync(root) !== root) throw new Error('not canonical');
    const info = statSync(root);
    return `${info.dev}:${info.ino}`;
  } catch {
    throw new FileWatchError('INVALID_WORKSPACE_ROOT', 'Workspace path is not a canonical directory');
  }
}
