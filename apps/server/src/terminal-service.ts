import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TERMINAL_ROWS,
  MAX_TERMINALS,
  MAX_TERMINALS_PER_WORKSPACE,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  TERMINAL_REPLAY_BYTES,
  type TerminalDescriptor,
} from '@pi-workspace/protocol';
import { spawn as spawnPty } from 'node-pty';

/**
 * 服务级 PTY 终端：多终端、输出回放与生命周期归属。
 *
 * 本模块只负责"在已授权的工作区根中启动一个 shell，并把输出按序号交给订阅者"，
 * 不查数据库、不判断工作区属于哪个用户，也不认识 WebSocket。授权与归属校验由接线层
 * 在调用 {@link TerminalService.create} 之前完成，本模块再独立复核根目录是规范绝对目录。
 *
 * ## 生命周期
 *
 * 终端归属服务实例，不归属连接：浏览器断线只调用 attach 返回的 `unsubscribe`，
 * PTY 继续运行、输出继续累积。只有显式 {@link TerminalService.close} 或服务关闭时的
 * {@link TerminalService.closeAll} 才结束进程。`closeAll` 不等待进程被内核回收，
 * 发送终止信号后按 `closeTimeoutMs` 有界收敛，重入复用同一过程。
 *
 * ## 环境变量
 *
 * 子进程环境由**允许列表**逐项从服务端 `process.env` 复制，不整份继承：整份继承会把
 * `GIT_DIR`、云凭证、API key 等无关秘密带进任何仓库里执行的构建脚本。shell 与参数同样
 * 只来自服务端配置（`SHELL` / `COMSPEC`），客户端无法指定 file/args/cwd/env。
 *
 * ## 输出窗口
 *
 * 每个终端只保留最近 {@link TERMINAL_REPLAY_BYTES} 输出，按 UTF-8 code point 切成
 * 不超过 {@link MAX_TERMINAL_OUTPUT_CHUNK_BYTES} 的 chunk，序号从 1 单调递增。
 * 超出保留窗口的 attach 明确返回 `truncated: true` 与 gap 载荷，由客户端清屏重建；
 * 本模块不伪造终端快照——没有屏幕模型，任何"快照"都只是猜测。
 *
 * ## 资源口径
 *
 * 配额与尺寸上下界直接沿用 `@pi-workspace/protocol`：每个工作区最多
 * {@link MAX_TERMINALS_PER_WORKSPACE} 个、全局最多 {@link MAX_TERMINALS} 个；
 * 已退出但未 close 的终端仍占用配额与保留输出。输入上限
 * {@link MAX_TERMINAL_INPUT_BYTES} 字节。所有上限超限即拒绝，不静默降级。
 */

/** 默认列数；协议未约束 create 的缺省值，由服务端取常规终端尺寸。 */
export const DEFAULT_COLS = 80;
/** 默认行数。 */
export const DEFAULT_ROWS = 24;
/** 关闭终端后等待进程退出的上限；超时即认为已收敛。 */
export const DEFAULT_CLOSE_TIMEOUT_MS = 250;
/** workspaceId 的长度上限；ID 由服务端生成，超长输入没有合法来源。 */
const MAX_WORKSPACE_ID_LENGTH = 200;

/**
 * 子进程环境允许列表。
 *
 * 只放行定位可执行文件、家目录、语言与临时目录所需的最小集合；
 * 任何凭证类变量都不在其中。
 */
const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'COLORTERM',
  'SystemRoot',
  'WINDIR',
  'USERPROFILE',
  'COMSPEC',
  'PATHEXT',
] as const;

/**
 * 常见 POSIX 信号名。
 *
 * node-pty 只给数字，协议要求 `signal` 是名称字符串；未列出的按 `SIG<编号>` 归一。
 */
const SIGNAL_NAMES: Record<number, string> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  6: 'SIGABRT',
  9: 'SIGKILL',
  15: 'SIGTERM',
};

export type TerminalErrorCode =
  | 'INVALID_WORKSPACE_ID'
  | 'INVALID_WORKSPACE_ROOT'
  | 'WORKSPACE_UNAVAILABLE'
  | 'INVALID_DIMENSIONS'
  | 'INVALID_INPUT'
  | 'INVALID_SEQUENCE'
  | 'INVALID_LISTENER'
  | 'WORKSPACE_LIMIT'
  | 'GLOBAL_LIMIT'
  | 'TERMINAL_NOT_FOUND'
  | 'TERMINAL_EXITED'
  | 'PTY_SPAWN_FAILED'
  | 'SERVICE_CLOSED';

/**
 * 终端操作失败。
 *
 * `message` 是固定安全文案，不含工作区绝对路径、pid、环境变量或底层 errno 文本；
 * 调用方据此映射协议错误码，不要把路径拼进 message。
 */
export class TerminalError extends Error {
  readonly code: TerminalErrorCode;

  constructor(code: TerminalErrorCode, message: string) {
    super(message);
    this.name = 'TerminalError';
    this.code = code;
  }
}

/** 输出 chunk；`sequence` 在同一终端内从 1 单调递增。 */
export type TerminalOutputChunk = {
  sequence: number;
  data: string;
};

/**
 * 订阅者收到的事件；输出、退出与 gap 是可区分联合，与协议事件类型一一对应。
 *
 * `gap` 由 attach 的截断结果产生（见 {@link TerminalAttachResult.gap}），
 * 必须排在回放之前下发，因此不经过订阅回调，而由接线层按 attach 结果构造。
 */
export type TerminalEvent =
  | { type: 'output'; sequence: number; data: string }
  | { type: 'exit'; sequence: number; exitCode: number | null; signal: string | null }
  | { type: 'gap'; sequence: number; firstAvailableSequence: number };

export type TerminalEventListener = (event: TerminalEvent) => void;

/** {@link TerminalService.attach} 的结果；对应 `terminal.attach` 回执与回放。 */
export type TerminalAttachResult = {
  descriptor: TerminalDescriptor;
  /** 需先于回放下发的 `terminal.gap` 载荷；保留窗口完整时为 null。 */
  gap: { firstAvailableSequence: number } | null;
  /** 序号大于 afterSequence 的保留 chunk，按序号升序。 */
  replay: TerminalOutputChunk[];
  /** 服务端当前最后序号，对应回执里的 `latestSequence`。 */
  latest: number;
  /** 请求游标已不在保留窗口内，客户端必须清屏而不能直接拼接。 */
  truncated: boolean;
  /** 只解除本次订阅；PTY 继续运行。重复调用幂等。 */
  unsubscribe: () => void;
};

/** spawn 子进程时使用的选项，字段与 node-pty 的 fork 选项一致。 */
export type PtySpawnOptions = {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  handleFlowControl: boolean;
};

/**
 * 最小 PTY 契约。
 *
 * 只声明本模块实际使用的方法，便于测试注入假实现；node-pty 的 `IPty` 结构上满足它。
 */
export type PtyLike = {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly onData: (listener: (data: string) => void) => { dispose: () => void };
  readonly onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => { dispose: () => void };
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: (signal?: string) => void;
};

export type PtyFactory = (file: string, args: string[], options: PtySpawnOptions) => PtyLike;

export type CreateTerminalInput = {
  /** 服务端已授权的 workspace ID；不接受客户端自报的归属。 */
  workspaceId: string;
  /** 服务端已授权的工作区根；本模块会 realpath 与 stat 复核。 */
  workspaceRoot: string;
  /** 初始列数，默认 {@link DEFAULT_COLS}。 */
  cols?: number;
  /** 初始行数，默认 {@link DEFAULT_ROWS}。 */
  rows?: number;
};

export type TerminalServiceOptions = {
  /**
   * 测试钩子：替换底层 PTY 实现。生产环境不要设置。
   */
  ptyFactory?: PtyFactory;
  /**
   * 服务端 shell 覆盖；仅供部署方与测试使用。客户端无法触及该值。
   * 未设置时按平台取 `SHELL`（POSIX）或 `COMSPEC` / `powershell.exe`（Windows）。
   */
  shell?: string;
  /** 单工作区终端上限，默认 {@link MAX_TERMINALS_PER_WORKSPACE}。 */
  maxTerminalsPerWorkspace?: number;
  /** 全局终端上限，默认 {@link MAX_TERMINALS}。 */
  maxTerminalsTotal?: number;
  /** 关闭后等待进程退出的上限（毫秒），默认 {@link DEFAULT_CLOSE_TIMEOUT_MS}。 */
  closeTimeoutMs?: number;
};

/** 单个终端的内部状态；不对外暴露。 */
type TerminalEntry = {
  terminalId: string;
  workspaceId: string;
  /** 规范绝对路径；只用于 spawn，不进入描述符。 */
  root: string;
  createdAt: number;
  pty: PtyLike;
  cols: number;
  rows: number;
  /** 进程已退出或被 close；此后拒绝 write/resize。 */
  finished: boolean;
  exitCode: number | null;
  signal: string | null;
  /** 事件序号；每次输出或退出事件递增。 */
  sequence: number;
  /** 保留窗口内的 chunk，按序号升序。 */
  chunks: TerminalOutputChunk[];
  retainedBytes: number;
  subscribers: Set<TerminalEventListener>;
  dataDisposable: { dispose: () => void } | undefined;
  exitDisposable: { dispose: () => void } | undefined;
  exitTimer: NodeJS.Timeout | undefined;
  /** close/退出收敛：进程退出或超时后 resolve，closeAll 据此有界等待。 */
  exited: Promise<void>;
  settle: () => void;
  settled: boolean;
};

/** 校验正整数选项，非法直接抛错而不是静默取默认值。 */
function requirePositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`Invalid ${name}`);
  return value;
}

/** 校验 workspace ID；只接受服务端生成形态的非空字符串。 */
function requireWorkspaceId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_WORKSPACE_ID_LENGTH) {
    throw new TerminalError('INVALID_WORKSPACE_ID', 'Invalid workspace id');
  }
  if (value !== value.trim()) {
    throw new TerminalError('INVALID_WORKSPACE_ID', 'Invalid workspace id');
  }
  return value;
}

/**
 * 复核工作区根：必须是绝对路径，realpath 后是目录。
 *
 * realpath 让符号链接根按其真实位置启动，spawn 与校验使用同一个规范路径；
 * 失败统一收敛为固定文案，不回传底层 errno 或路径。
 */
async function resolveWorkspaceRoot(value: unknown): Promise<string> {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\u0000')) {
    throw new TerminalError('INVALID_WORKSPACE_ROOT', 'Workspace root must be an absolute path');
  }
  try {
    const canonical = await realpath(value);
    const info = await stat(canonical);
    if (!info.isDirectory()) {
      throw new TerminalError('WORKSPACE_UNAVAILABLE', 'Workspace root is not a directory');
    }
    return canonical;
  } catch (error) {
    if (error instanceof TerminalError) throw error;
    throw new TerminalError('WORKSPACE_UNAVAILABLE', 'Workspace root is not accessible');
  }
}

/** 校验尺寸取值：必须是区间内的整数。 */
function requireDimensionValue(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TerminalError('INVALID_DIMENSIONS', `Terminal ${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** 校验单个尺寸：缺省取默认值，否则必须是区间内的整数。 */
function requireDimension(value: unknown, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  return requireDimensionValue(value, name, min, max);
}

/** 从允许列表构造子进程环境；不整份继承 `process.env`。 */
function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** 解析服务端 shell；客户端无法影响该结果。 */
function resolveShell(override: string | undefined): string {
  const explicit = override?.trim();
  if (explicit) return explicit;
  if (process.platform === 'win32') {
    return process.env.COMSPEC?.trim() || 'powershell.exe';
  }
  return process.env.SHELL?.trim() || '/bin/sh';
}

/** 把 node-pty 的数字信号归一为协议要求的信号名。 */
function signalName(signal: number | undefined): string | null {
  if (signal === undefined) return null;
  return SIGNAL_NAMES[signal] ?? `SIG${signal}`;
}

/**
 * 按 UTF-8 code point 切分输出。
 *
 * 按字符边界切分而不是按字节切分，避免把多字节字符拆成半个序列；
 * 每个 chunk 不超过 {@link MAX_TERMINAL_OUTPUT_CHUNK_BYTES} 字节。
 */
function splitOutputChunks(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > MAX_TERMINAL_OUTPUT_CHUNK_BYTES) {
      chunks.push(current);
      current = '';
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** 终端在 Map 中的复合键；workspaceId 与 terminalId 用 NUL 分隔，避免拼接歧义。 */
function entryKey(workspaceId: string, terminalId: string): string {
  return `${workspaceId}\u0000${terminalId}`;
}

/** 描述符是纯数据快照，调用方修改它不会影响内部状态。 */
function describe(entry: TerminalEntry): TerminalDescriptor {
  return {
    terminalId: entry.terminalId,
    workspaceId: entry.workspaceId,
    createdAt: entry.createdAt,
    cols: entry.cols,
    rows: entry.rows,
    status: entry.finished ? 'exited' : 'running',
    exitCode: entry.exitCode,
    signal: entry.signal,
  };
}

/**
 * 终端服务。
 *
 * 一个实例即一个进程级终端表；{@link terminalService} 是默认单例，供接线层使用。
 * 归属与授权由调用方完成：本类只校验根是规范绝对目录，并按 workspaceId 分账配额。
 */
export class TerminalService {
  private readonly terminals = new Map<string, TerminalEntry>();
  private readonly ptyFactory: PtyFactory;
  /** 服务端显式覆盖的 shell；未设置时在每次 spawn 时按当前进程环境解析。 */
  private readonly shellOverride: string | undefined;
  private readonly maxPerWorkspace: number;
  private readonly maxTotal: number;
  private readonly closeTimeoutMs: number;
  /** closeAll 的进行中过程；重入复用，保证幂等。 */
  private closing: Promise<void> | undefined;

  constructor(options: TerminalServiceOptions = {}) {
    this.ptyFactory = options.ptyFactory
      ?? ((file, args, spawnOptions) => spawnPty(file, args, {
        name: spawnOptions.name,
        cols: spawnOptions.cols,
        rows: spawnOptions.rows,
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        handleFlowControl: spawnOptions.handleFlowControl,
      }));
    this.shellOverride = options.shell;
    this.maxPerWorkspace = requirePositiveInt(
      options.maxTerminalsPerWorkspace,
      MAX_TERMINALS_PER_WORKSPACE,
      'maxTerminalsPerWorkspace',
    );
    this.maxTotal = requirePositiveInt(options.maxTerminalsTotal, MAX_TERMINALS, 'maxTerminalsTotal');
    this.closeTimeoutMs = requirePositiveInt(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 'closeTimeoutMs');
  }

  /** 当前终端总数（含已退出但未 close 的终端）。 */
  get size(): number {
    return this.terminals.size;
  }

  /**
   * 在已授权的工作区根中启动一个 shell。
   *
   * 输入只影响尺寸；shell、参数、cwd 与环境全部由服务端决定。
   *
   * @param input 工作区归属、根目录与初始尺寸。
   * @returns 新建终端的描述符；新终端尚无输出，回执里的 `latestSequence` 恒为 0。
   * @throws {TerminalError} ID/根/尺寸非法、根不可用、配额超限、spawn 失败或服务已关闭。
   */
  async create(input: CreateTerminalInput): Promise<TerminalDescriptor> {
    this.requireOpen();
    const workspaceId = requireWorkspaceId(input?.workspaceId);
    const root = await resolveWorkspaceRoot(input?.workspaceRoot);
    // realpath 是异步的：等待期间可能已进入关闭流程，创建前再确认一次。
    this.requireOpen();
    const cols = requireDimension(input?.cols, DEFAULT_COLS, 'cols', MIN_TERMINAL_COLS, MAX_TERMINAL_COLS);
    const rows = requireDimension(input?.rows, DEFAULT_ROWS, 'rows', MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS);
    this.requireCapacity(workspaceId);

    const ptyProcess = this.spawn(root, cols, rows);
    const entry = this.register(workspaceId, root, ptyProcess, cols, rows);
    return describe(entry);
  }

  /** 列出某个工作区的终端；已退出但未 close 的终端同样返回。 */
  list(workspaceId: string): TerminalDescriptor[] {
    const scoped = requireWorkspaceId(workspaceId);
    const result: TerminalDescriptor[] = [];
    for (const entry of this.terminals.values()) {
      if (entry.workspaceId === scoped) result.push(describe(entry));
    }
    return result;
  }

  /**
   * 读取单个终端描述符。
   *
   * @throws {TerminalError} 工作区 ID 非法或终端不存在（含归属不匹配）。
   */
  get(workspaceId: string, terminalId: string): TerminalDescriptor {
    return describe(this.requireEntry(workspaceId, terminalId));
  }

  /**
   * 安装订阅并同步取回游标。
   *
   * 回放与订阅在同一个同步块内完成，中间没有 await：要么订阅者已经装好，
   * 要么回放已包含全部既有输出，不会漏掉夹缝里产生的一行。
   *
   * @param workspaceId 终端所属工作区。
   * @param terminalId 终端 ID。
   * @param afterSequence 客户端已消费到的最后序号；0 表示从头开始。
   * @param subscriber 输出与退出事件回调。
   * @returns 当前描述符、gap 载荷、回放 chunk、最后序号与退订函数。
   * @throws {TerminalError} 参数非法、终端不存在或服务已关闭。
   */
  attach(
    workspaceId: string,
    terminalId: string,
    afterSequence: number,
    subscriber: TerminalEventListener,
  ): TerminalAttachResult {
    this.requireOpen();
    const entry = this.requireEntry(workspaceId, terminalId);
    if (typeof afterSequence !== 'number' || !Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new TerminalError('INVALID_SEQUENCE', 'Invalid output sequence');
    }
    if (typeof subscriber !== 'function') {
      throw new TerminalError('INVALID_LISTENER', 'Invalid terminal listener');
    }

    const replay = entry.chunks.filter((chunk) => chunk.sequence > afterSequence);
    // 无保留 chunk 时窗口为空：first 取 last + 1，此时 afterSequence 只能等于 last 才算完整。
    const firstAvailableSequence = entry.chunks[0]?.sequence ?? entry.sequence + 1;
    const truncated = afterSequence < firstAvailableSequence - 1 || afterSequence > entry.sequence;
    entry.subscribers.add(subscriber);

    return {
      descriptor: describe(entry),
      gap: truncated ? { firstAvailableSequence } : null,
      replay: replay.map((chunk) => ({ sequence: chunk.sequence, data: chunk.data })),
      latest: entry.sequence,
      truncated,
      unsubscribe: () => {
        entry.subscribers.delete(subscriber);
      },
    };
  }

  /**
   * 向终端写入输入。
   *
   * @returns 实际写入 PTY 的 UTF-8 字节数。
   * @throws {TerminalError} 终端不存在、已退出、输入不是字符串或超过
   *   {@link MAX_TERMINAL_INPUT_BYTES}。
   */
  write(workspaceId: string, terminalId: string, data: string): number {
    this.requireOpen();
    const entry = this.requireEntry(workspaceId, terminalId);
    this.requireRunning(entry);
    if (typeof data !== 'string') {
      throw new TerminalError('INVALID_INPUT', 'Terminal input must be a string');
    }
    const bytes = Buffer.byteLength(data, 'utf8');
    if (bytes > MAX_TERMINAL_INPUT_BYTES) {
      throw new TerminalError('INVALID_INPUT', 'Terminal input exceeds the size limit');
    }
    if (bytes === 0) return 0;
    try {
      entry.pty.write(data);
    } catch {
      // 进程在检查之后退出：写入已不可能成功，按已退出处理，不把底层错误文本传出去。
      throw new TerminalError('TERMINAL_EXITED', 'Terminal is no longer running');
    }
    return bytes;
  }

  /**
   * 调整终端尺寸。
   *
   * @returns 更新后的描述符。
   * @throws {TerminalError} 终端不存在、已退出或尺寸非法。
   */
  resize(workspaceId: string, terminalId: string, cols: number, rows: number): TerminalDescriptor {
    this.requireOpen();
    const entry = this.requireEntry(workspaceId, terminalId);
    this.requireRunning(entry);
    // resize 的尺寸是必填参数：缺省值只用于 create 的初始尺寸，不能把漏传当成 80x24。
    const nextCols = requireDimensionValue(cols, 'cols', MIN_TERMINAL_COLS, MAX_TERMINAL_COLS);
    const nextRows = requireDimensionValue(rows, 'rows', MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS);
    try {
      entry.pty.resize(nextCols, nextRows);
    } catch {
      throw new TerminalError('TERMINAL_EXITED', 'Terminal is no longer running');
    }
    entry.cols = nextCols;
    entry.rows = nextRows;
    return describe(entry);
  }

  /**
   * 结束终端并释放其配额与保留输出。
   *
   * 这是唯一由客户端触发的终止路径；断线不调用它。
   *
   * @throws {TerminalError} 终端不存在或服务已关闭。
   */
  close(workspaceId: string, terminalId: string): void {
    this.requireOpen();
    const entry = this.requireEntry(workspaceId, terminalId);
    // 关闭后等待进程退出的 Promise 由 closeAll 统一等待；单次 close 不阻塞调用方。
    void this.closeEntry(entry);
  }

  /**
   * 结束全部终端，供服务关闭时调用。
   *
   * 幂等：重入复用同一过程。有界收敛：每个终端发送终止信号后最多等
   * `closeTimeoutMs`，不等待进程被内核回收，因此不会因不响应的子进程挂住关闭流程。
   */
  closeAll(): Promise<void> {
    this.closing ??= (async () => {
      const entries = [...this.terminals.values()];
      await Promise.all(entries.map((entry) => this.closeEntry(entry)));
    })();
    return this.closing;
  }

  /** 拒绝在关闭流程开始后的新操作。 */
  private requireOpen(): void {
    if (this.closing) throw new TerminalError('SERVICE_CLOSED', 'Terminal service is closed');
  }

  /** 校验配额；已退出但未 close 的终端仍占用名额，直到显式 close。 */
  private requireCapacity(workspaceId: string): void {
    let scoped = 0;
    for (const entry of this.terminals.values()) {
      if (entry.workspaceId === workspaceId) scoped += 1;
    }
    if (scoped >= this.maxPerWorkspace) {
      throw new TerminalError('WORKSPACE_LIMIT', 'Workspace terminal limit reached');
    }
    if (this.terminals.size >= this.maxTotal) {
      throw new TerminalError('GLOBAL_LIMIT', 'Terminal limit reached');
    }
  }

  /** 启动 PTY；失败统一收敛为固定文案，不透传底层错误文本。 */
  private spawn(root: string, cols: number, rows: number): PtyLike {
    try {
      return this.ptyFactory(resolveShell(this.shellOverride), [], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: root,
        env: buildChildEnv(),
        handleFlowControl: true,
      });
    } catch {
      throw new TerminalError('PTY_SPAWN_FAILED', 'Terminal could not be started');
    }
  }

  /** 登记终端并安装输出/退出监听。 */
  private register(workspaceId: string, root: string, ptyProcess: PtyLike, cols: number, rows: number): TerminalEntry {
    let settle = () => {};
    const exited = new Promise<void>((resolve) => {
      settle = () => resolve();
    });
    const entry: TerminalEntry = {
      terminalId: randomUUID(),
      workspaceId,
      root,
      createdAt: Date.now(),
      pty: ptyProcess,
      cols,
      rows,
      finished: false,
      exitCode: null,
      signal: null,
      sequence: 0,
      chunks: [],
      retainedBytes: 0,
      subscribers: new Set(),
      dataDisposable: undefined,
      exitDisposable: undefined,
      exitTimer: undefined,
      exited,
      settle,
      settled: false,
    };

    entry.dataDisposable = ptyProcess.onData((data) => {
      this.appendOutput(entry, data);
    });
    entry.exitDisposable = ptyProcess.onExit((event) => {
      this.handleExit(entry, event);
    });

    this.terminals.set(entryKey(workspaceId, entry.terminalId), entry);
    return entry;
  }

  /** 进程自行退出：标记状态、通知订阅者，但保留回放直到显式 close。 */
  private handleExit(entry: TerminalEntry, event: { exitCode: number; signal?: number }): void {
    if (!entry.finished) {
      entry.finished = true;
      entry.exitCode = event.exitCode;
      entry.signal = signalName(event.signal);
      // 退出事件占用下一个序号：同一终端的事件序号必须严格递增。
      entry.sequence += 1;
      this.emit(entry, {
        type: 'exit',
        sequence: entry.sequence,
        exitCode: entry.exitCode,
        signal: entry.signal,
      });
    }
    this.settle(entry);
  }

  /** 关闭单个终端：结束进程、通知订阅者、释放归属，并返回收敛 Promise。 */
  private closeEntry(entry: TerminalEntry): Promise<void> {
    this.terminals.delete(entryKey(entry.workspaceId, entry.terminalId));
    if (entry.finished) {
      this.settle(entry);
      return entry.exited;
    }

    entry.finished = true;
    entry.exitCode = null;
    entry.signal = null;
    entry.dataDisposable?.dispose();
    entry.dataDisposable = undefined;
    try {
      entry.pty.kill();
    } catch {
      // 进程可能已自行退出；关闭语义仍然成立。
    }
    entry.sequence += 1;
    // 服务端主动 close 没有退出码与信号：close 回执已明确告知终止来源。
    this.emit(entry, { type: 'exit', sequence: entry.sequence, exitCode: null, signal: null });
    entry.exitTimer = setTimeout(() => {
      this.settle(entry);
    }, this.closeTimeoutMs);
    return entry.exited;
  }

  /** 收敛终端：清定时器、解绑监听、放行等待者；重复调用无副作用。 */
  private settle(entry: TerminalEntry): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.exitTimer) {
      clearTimeout(entry.exitTimer);
      entry.exitTimer = undefined;
    }
    entry.exitDisposable?.dispose();
    entry.exitDisposable = undefined;
    entry.dataDisposable?.dispose();
    entry.dataDisposable = undefined;
    entry.settle();
  }

  /** 追加输出：按 code point 切块、维护保留窗口，再逐块广播。 */
  private appendOutput(entry: TerminalEntry, data: string): void {
    for (const chunk of splitOutputChunks(data)) {
      const bytes = Buffer.byteLength(chunk, 'utf8');
      entry.sequence += 1;
      entry.chunks.push({ sequence: entry.sequence, data: chunk });
      entry.retainedBytes += bytes;
      while (entry.retainedBytes > TERMINAL_REPLAY_BYTES && entry.chunks.length > 1) {
        const dropped = entry.chunks.shift();
        if (!dropped) break;
        entry.retainedBytes -= Buffer.byteLength(dropped.data, 'utf8');
      }
      this.emit(entry, { type: 'output', sequence: entry.sequence, data: chunk });
    }
  }

  /**
   * 广播事件。
   *
   * 订阅者异常被隔离：传输层回调抛错不能中断 PTY 输出流，否则一个坏订阅者
   * 会让整个终端的输出停摆。这与实时通道对事件消费者的处理口径一致。
   */
  private emit(entry: TerminalEntry, event: TerminalEvent): void {
    for (const listener of [...entry.subscribers]) {
      try {
        listener(event);
      } catch {
        // 有意忽略：见方法注释。
      }
    }
  }

  /** 取终端并校验归属；归属不匹配与不存在返回同一错误，避免泄露终端是否存在。 */
  private requireEntry(workspaceId: string, terminalId: string): TerminalEntry {
    const scoped = requireWorkspaceId(workspaceId);
    if (typeof terminalId !== 'string') throw new TerminalError('TERMINAL_NOT_FOUND', 'Terminal not found');
    const entry = this.terminals.get(entryKey(scoped, terminalId));
    if (!entry) throw new TerminalError('TERMINAL_NOT_FOUND', 'Terminal not found');
    return entry;
  }

  /** 已退出或被关闭的终端拒绝写入与 resize。 */
  private requireRunning(entry: TerminalEntry): void {
    if (entry.finished) throw new TerminalError('TERMINAL_EXITED', 'Terminal is no longer running');
  }
}

/**
 * 进程级默认实例。
 *
 * 接线层（实时通道、HTTP）共享它，因此终端生命周期与任何 socket 无关；
 * 服务关闭时由接线层调用 {@link TerminalService.closeAll}。
 */
export const terminalService = new TerminalService();
