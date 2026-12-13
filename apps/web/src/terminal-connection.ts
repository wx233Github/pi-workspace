/**
 * 浏览器端单工作区终端连接控制器（P3 Terminal）。
 *
 * 职责：
 * - 复用现有 `/api/v1/ws` 通道与同源 Cookie 认证；一个实例只服务一个工作区；
 * - 命令与 ACK 按 `requestId` 配对，ACK 数据一律用 `@pi-workspace/protocol` 的 Zod schema 复核；
 * - 终端输出按单终端 `sequence` 单调交付，重复与迟到帧丢弃；
 * - 断线只重连，重连后重新 `terminal.list` 并按已存游标 `terminal.attach`，从不结束 PTY；
 * - `dispose()` 只解除输出订阅并关闭 socket，绝不发送 `terminal.close`。
 *
 * 命令与事件契约见 `packages/protocol/src/index.ts`：终端命令使用独立信封，`terminalId`
 * 在信封顶层而不在 payload 内；事件序号作用域是单个终端。
 */
import {
  CommandErrorSchema,
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TOKEN_LENGTH,
  PROTOCOL_VERSION,
  TerminalAttachAckDataSchema,
  TerminalAttachPayloadSchema,
  TerminalCloseAckDataSchema,
  TerminalClosePayloadSchema,
  TerminalCreateAckDataSchema,
  TerminalCreatePayloadSchema,
  TerminalDetachAckDataSchema,
  TerminalDetachPayloadSchema,
  TerminalEventEnvelopeSchema,
  TerminalExitPayloadSchema,
  TerminalGapPayloadSchema,
  TerminalInputAckDataSchema,
  TerminalInputPayloadSchema,
  TerminalListAckDataSchema,
  TerminalListPayloadSchema,
  TerminalOutputPayloadSchema,
  TerminalResizeAckDataSchema,
  TerminalResizePayloadSchema,
} from '@pi-workspace/protocol';
import type { TerminalCommandType, TerminalDescriptor } from '@pi-workspace/protocol';
import { safeToken } from '@pi-workspace/shared';
import type { Clock, ConnectionSocket, SocketFactory } from './session-connection.ts';

/** WebSocket.OPEN 数值，避免引入额外类型依赖。 */
const SOCKET_OPEN = 1;
/** WebSocket.CLOSED 数值。 */
const SOCKET_CLOSED = 3;
/** 应用级关闭码：未认证/会话已撤销。 */
const CLOSE_UNAUTHORIZED = 4401;
/** 默认重连退避参数，与 {@link WorkspaceConnection} 保持一致。 */
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 15000;
const DEFAULT_MAX_ATTEMPTS = 8;

/** 连接状态；`stopped` 为终止态，不再自动重连。 */
export type TerminalConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'stopped';

/** 状态附带的诊断信息；错误码来自服务端命令结果或客户端协议校验。 */
export type TerminalStatusDetail = {
  attempt?: number;
  code?: string;
  message?: string;
  retryable?: boolean;
};

/** 终端输出分片；`sequence` 为该终端事件流内的位置。 */
export type TerminalOutputChunk = {
  terminalId: string;
  data: string;
  sequence: number;
};

/** 终端退出通知；被信号终止时 `exitCode` 可能为 null。 */
export type TerminalExitInfo = {
  terminalId: string;
  exitCode: number | null;
  signal: string | null;
};

/** 回放窗口不足提示；UI 应清屏后重新附加。 */
export type TerminalGapInfo = {
  terminalId: string;
  firstAvailableSequence: number;
};

/** 单个终端的回调集合；任一回调异常不影响连接状态机。 */
export type TerminalHandlers = {
  onData?: (chunk: TerminalOutputChunk) => void;
  onExit?: (info: TerminalExitInfo) => void;
  onGap?: (info: TerminalGapInfo) => void;
};

export type TerminalConnectionOptions = {
  /** 与现有实时通道相同的 WebSocket 地址（由调用方复用实际地址，不在此推导）。 */
  url: string;
  /** 终端所属工作区；命令一律携带该值。 */
  workspaceId: string;
  /** WebSocket 工厂；缺省为浏览器 `WebSocket`。 */
  socketFactory?: SocketFactory;
  /** 重连时钟；缺省为全局 `setTimeout/clearTimeout`。 */
  clock?: Clock;
  /** requestId 生成器；缺省使用 Web Crypto。 */
  generateRequestId?: () => string;
  /** 有界重连退避配置。 */
  reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
  /** 连接状态回调。 */
  onStatus?: (status: TerminalConnectionStatus, detail?: TerminalStatusDetail) => void;
};

/** 命令失败的安全结构；`retryable` 由服务端显式给出。 */
export class TerminalConnectionError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = 'TerminalConnectionError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** 只依赖 `safeParse` 的结构化 schema，避免把 zod 变成 web 包的直接依赖。 */
type ParseSchema<T> = {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false };
};

/** 在途命令。 */
type PendingRequest = {
  schema: ParseSchema<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: TerminalConnectionError) => void;
  onAck?: (data: unknown) => void;
  terminalId?: string;
};

/** 单个终端的本地状态：已交付游标与回调。 */
type TerminalState = {
  terminalId: string;
  lastSequence: number;
  /** 是否已有可信游标；首次 attach 前为 false。 */
  hasSequence: boolean;
  handlers?: TerminalHandlers;
  /** 已发送 terminal.close，等待随后的 terminal.exit 再释放回调。 */
  closed?: boolean;
};

/** 默认重连时钟（浏览器与 Node 均可用）。 */
const defaultClock: Clock = {
  setTimeout: (handler, delayMs) => globalThis.setTimeout(handler, delayMs) as unknown,
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 默认 WebSocket 工厂：延迟引用全局构造器，非浏览器环境仅在使用时报错。 */
const defaultSocketFactory: SocketFactory = (url) => {
  const ctor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;
  if (typeof ctor !== 'function') throw new Error('WebSocket 不可用');
  return new ctor(url) as ConnectionSocket;
};

let fallbackRequestCounter = 0;

/** 默认 requestId 生成器：优先 Web Crypto，回退进程内自增。 */
function defaultRequestId(): string {
  const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID();
  fallbackRequestCounter += 1;
  return `req-${fallbackRequestCounter}`;
}

/** 纯对象判定（拒绝数组、null 与类实例）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把任意异常归一为带错误码的连接错误。 */
function asTerminalError(error: unknown): TerminalConnectionError {
  if (error instanceof TerminalConnectionError) return error;
  return new TerminalConnectionError('PROTOCOL_ERROR', 'Unexpected terminal connection failure', false);
}

/** 本地校验命令载荷；非法输入不发送，直接以 INVALID_INPUT 拒绝。 */
function parsePayload<T>(schema: ParseSchema<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new TerminalConnectionError('INVALID_INPUT', 'Invalid terminal command payload', false);
  }
  return parsed.data;
}

/**
 * 按 UTF-8 字节切分输入，且不切断码点。
 *
 * `terminal.input` 的字节上限由服务端按 `Buffer.byteLength` 复核，客户端必须自行分片，
 * 否则多字节字符会绕过按字符计数的检查。
 */
function splitUtf8(data: string, maxBytes: number): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of data) {
    const size = encoder.encode(char).length;
    if (bytes + size > maxBytes && current.length > 0) {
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

/**
 * 单工作区终端连接控制器。
 *
 * @param options 注入的地址、工作区、socket 工厂、时钟与 requestId 生成器。
 * @throws {RangeError} `url` 为空或 `workspaceId` 非法时同步抛出。
 */
export class TerminalConnection {
  private readonly url: string;
  private readonly workspaceId: string;
  private readonly socketFactory: SocketFactory;
  private readonly clock: Clock;
  private readonly generateRequestId: () => string;
  private readonly onStatus: ((status: TerminalConnectionStatus, detail?: TerminalStatusDetail) => void) | undefined;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly maxAttempts: number;

  private currentStatus: TerminalConnectionStatus = 'idle';
  private socket: ConnectionSocket | null = null;
  /** 令牌：任何会作废此前异步结果的操作都会自增，旧回调据此忽略。 */
  private token = 0;
  private attempt = 0;
  private reconnectTimer: unknown = null;
  private disposed = false;
  private connectDeferred: {
    resolve: (terminals: TerminalDescriptor[]) => void;
    reject: (error: TerminalConnectionError) => void;
  } | null = null;
  private connectPromise: Promise<TerminalDescriptor[]> | null = null;
  private lastList: TerminalDescriptor[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private readonly states = new Map<string, TerminalState>();
  /** 每个终端的输入串行链，保证多片输入与后续写入按调用顺序到达 PTY。 */
  private readonly writeChains = new Map<string, Promise<void>>();

  constructor(options: TerminalConnectionOptions) {
    if (typeof options?.url !== 'string' || options.url.length === 0) {
      throw new RangeError('Invalid terminal connection url');
    }
    if (!safeToken(MAX_TOKEN_LENGTH).safeParse(options.workspaceId).success) {
      throw new RangeError('Invalid workspace id');
    }
    this.url = options.url;
    this.workspaceId = options.workspaceId;
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.clock = options.clock ?? defaultClock;
    this.generateRequestId = options.generateRequestId ?? defaultRequestId;
    this.onStatus = options.onStatus;
    this.baseDelay = options.reconnect?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelay = options.reconnect?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.maxAttempts = options.reconnect?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** 当前状态快照。 */
  get status(): TerminalConnectionStatus {
    return this.currentStatus;
  }

  /** 最近一次 `terminal.list` 的结果；重连后由新的列表覆盖。 */
  get terminals(): TerminalDescriptor[] {
    return this.lastList;
  }

  /**
   * 建立连接并拉取当前工作区的终端列表。
   *
   * 已处于 `live` 时重新拉取一次列表；首次调用期间断线会按退避重试，
   * 直到成功、认证拒绝或重试耗尽才 settle。
   */
  connect(): Promise<TerminalDescriptor[]> {
    if (this.disposed) {
      return Promise.reject(new TerminalConnectionError('DISPOSED', 'Terminal connection disposed', false));
    }
    if (this.currentStatus === 'live') return this.list();
    if (this.connectPromise !== null) return this.connectPromise;

    this.setStatus('connecting');
    const promise = new Promise<TerminalDescriptor[]>((resolve, reject) => {
      this.connectDeferred = { resolve, reject };
    });
    const tracked = promise.then(
      (value) => {
        this.connectPromise = null;
        return value;
      },
      (error: unknown) => {
        this.connectPromise = null;
        throw error;
      },
    );
    this.connectPromise = tracked;
    this.startSocket();
    return tracked;
  }

  /**
   * 订阅某个终端的输出。
   *
   * 返回退订函数；退订只停止交付，不解除服务端订阅（用 {@link detach} 解除）。
   */
  subscribe(terminalId: string, handlers: TerminalHandlers): () => void {
    this.assertTerminalId(terminalId);
    const state = this.stateFor(terminalId);
    state.handlers = handlers;
    return () => {
      const current = this.states.get(terminalId);
      if (current && current.handlers === handlers) current.handlers = undefined;
    };
  }

  /** 新建终端；`cols`/`rows` 缺省时由服务端取默认值。 */
  async create(cols?: number, rows?: number): Promise<TerminalDescriptor> {
    this.assertOpen();
    const payload = parsePayload(TerminalCreatePayloadSchema, {
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
    });
    const ack = await this.command('terminal.create', undefined, payload, TerminalCreateAckDataSchema);
    return ack.descriptor;
  }

  /**
   * 附加到终端并开始接收输出。
   *
   * 已有可信游标（重连、重复附加）时带上 `afterSequence` 续传，否则只收后续输出，
   * 并把 ACK 的 `latestSequence` 作为起始游标。
   */
  async attach(terminalId: string): Promise<TerminalDescriptor> {
    this.assertTerminalId(terminalId);
    this.assertOpen();
    const state = this.stateFor(terminalId);
    const payload = parsePayload(
      TerminalAttachPayloadSchema,
      state.hasSequence ? { afterSequence: state.lastSequence } : {},
    );
    const ack = await this.command(
      'terminal.attach',
      terminalId,
      payload,
      TerminalAttachAckDataSchema,
      (data) => {
        this.checkAckTerminalId(data.descriptor.terminalId, terminalId);
        if (!state.hasSequence) {
          state.lastSequence = data.latestSequence;
          state.hasSequence = true;
        }
        state.closed = false;
      },
    );
    return ack.descriptor;
  }

  /** 解除输出订阅；PTY 保持存活。 */
  async detach(terminalId: string): Promise<void> {
    this.assertTerminalId(terminalId);
    this.assertOpen();
    const payload = parsePayload(TerminalDetachPayloadSchema, {});
    await this.command('terminal.detach', terminalId, payload, TerminalDetachAckDataSchema, (data) => {
      this.checkAckTerminalId(data.terminalId, terminalId);
    });
    this.states.delete(terminalId);
    this.writeChains.delete(terminalId);
  }

  /** 写入输入；超过 16KiB 时按 UTF-8 字节自动分片，返回写入的总字节数。 */
  write(terminalId: string, data: string): Promise<number> {
    this.assertTerminalId(terminalId);
    if (typeof data !== 'string' || data.length === 0) {
      return Promise.reject(
        new TerminalConnectionError('INVALID_INPUT', 'Terminal input must be a non-empty string', false),
      );
    }
    const previous = this.writeChains.get(terminalId) ?? Promise.resolve();
    const run = previous.then(
      () => this.sendInput(terminalId, data),
      () => this.sendInput(terminalId, data),
    );
    this.writeChains.set(
      terminalId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** 调整 PTY 尺寸；列数与行数都必填。 */
  async resize(terminalId: string, cols: number, rows: number): Promise<void> {
    this.assertTerminalId(terminalId);
    this.assertOpen();
    const payload = parsePayload(TerminalResizePayloadSchema, { cols, rows });
    await this.command('terminal.resize', terminalId, payload, TerminalResizeAckDataSchema, (data) => {
      this.checkAckTerminalId(data.terminalId, terminalId);
    });
  }

  /** 结束终端进程；随后到达的 `terminal.exit` 仍会交付给已订阅的回调。 */
  async close(terminalId: string): Promise<void> {
    this.assertTerminalId(terminalId);
    this.assertOpen();
    const payload = parsePayload(TerminalClosePayloadSchema, {});
    await this.command('terminal.close', terminalId, payload, TerminalCloseAckDataSchema, (data) => {
      this.checkAckTerminalId(data.terminalId, terminalId);
      const state = this.states.get(terminalId);
      if (state) state.closed = true;
    });
  }

  /**
   * 释放本地资源：解除所有已附加终端的输出订阅并关闭 socket。
   *
   * 绝不发送 `terminal.close`，PTY 由服务端与用户显式关闭决定生命周期。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const state of this.states.values()) {
      if (state.handlers !== undefined && state.closed !== true) this.sendDetach(state.terminalId);
    }
    this.stopWith('stopped', { code: 'DISPOSED', message: 'Terminal connection disposed', retryable: false });
  }

  // —— 内部实现 ——

  private setStatus(status: TerminalConnectionStatus, detail?: TerminalStatusDetail): void {
    this.currentStatus = status;
    try {
      this.onStatus?.(status, detail);
    } catch {
      // UI 回调异常不得影响连接状态机。
    }
  }

  private assertTerminalId(terminalId: string): void {
    if (!safeToken(MAX_TOKEN_LENGTH).safeParse(terminalId).success) {
      throw new RangeError('Invalid terminal id');
    }
  }

  /** 命令前置条件：已 dispose 或通道未就绪时直接拒绝，不排队等待重连。 */
  private assertOpen(): void {
    if (this.disposed) {
      throw new TerminalConnectionError('DISPOSED', 'Terminal connection disposed', false);
    }
    if (this.socket === null || this.socket.readyState !== SOCKET_OPEN) {
      throw new TerminalConnectionError('NOT_CONNECTED', 'Terminal connection is not open', true);
    }
  }

  private stateFor(terminalId: string): TerminalState {
    let state = this.states.get(terminalId);
    if (!state) {
      state = { terminalId, lastSequence: 0, hasSequence: false };
      this.states.set(terminalId, state);
    }
    return state;
  }

  private checkAckTerminalId(ackTerminalId: string, terminalId: string): void {
    if (ackTerminalId !== terminalId) {
      throw new TerminalConnectionError('PROTOCOL_ERROR', 'Terminal acknowledgement mismatch', false);
    }
  }

  /** 创建 socket 并绑定回调；回调携带令牌，令牌变化后一律忽略。 */
  private startSocket(): void {
    const token = ++this.token;
    let socket: ConnectionSocket;
    try {
      socket = this.socketFactory(this.url);
    } catch {
      if (this.attempt > 0) {
        this.scheduleReconnect({ code: 'SOCKET_ERROR', message: 'Failed to create WebSocket', retryable: true });
        return;
      }
      this.stopWith('stopped', { code: 'SOCKET_ERROR', message: 'Failed to create WebSocket', retryable: false });
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (token !== this.token) return;
      void this.handleOpen();
    };
    socket.onmessage = (event) => {
      if (token !== this.token) return;
      this.handleMessage(event?.data);
    };
    socket.onclose = (event) => {
      if (token !== this.token) return;
      this.handleTransportClosed(typeof event?.code === 'number' ? event.code : null);
    };
    socket.onerror = () => {
      // 具体处理交给随后的 close；这里仅忽略旧 socket 的错误。
    };
  }

  /** 通道就绪：先拉列表，再按已存游标重新附加此前已订阅的终端。 */
  private async handleOpen(): Promise<void> {
    try {
      const terminals = await this.list();
      await this.reattachAll(terminals);
    } catch (error) {
      // 命令失败已按 retryable 走重连或终止；这里只处理握手期间的终止。
      if (this.currentStatus === 'stopped') this.rejectConnect(asTerminalError(error));
      return;
    }
    this.attempt = 0;
    this.setStatus('live');
    const deferred = this.connectDeferred;
    this.connectDeferred = null;
    deferred?.resolve(this.lastList);
  }

  /**
   * 重连后重新附加此前已订阅的终端。
   *
   * 列表里已不存在的终端（进程结束或服务重启）按退出处理，避免 UI 一直等待。
   */
  private async reattachAll(terminals: TerminalDescriptor[]): Promise<void> {
    const attached = [...this.states.values()].filter(
      (state) => state.handlers !== undefined && state.closed !== true,
    );
    if (attached.length === 0) return;
    const available = new Set(terminals.map((descriptor) => descriptor.terminalId));
    for (const state of attached) {
      if (!available.has(state.terminalId)) {
        this.states.delete(state.terminalId);
        this.writeChains.delete(state.terminalId);
        this.emitExit(state, null, null);
        continue;
      }
      await this.attach(state.terminalId);
    }
  }

  /** 拉取终端列表；同时刷新 {@link terminals}。 */
  private async list(): Promise<TerminalDescriptor[]> {
    const payload = parsePayload(TerminalListPayloadSchema, {});
    const ack = await this.command('terminal.list', undefined, payload, TerminalListAckDataSchema);
    this.lastList = ack.terminals;
    return ack.terminals;
  }

  /** 发送一条终端命令并等待匹配 requestId 的 ACK。 */
  private command<T>(
    type: TerminalCommandType,
    terminalId: string | undefined,
    payload: unknown,
    schema: ParseSchema<T>,
    onAck?: (data: T) => void,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new TerminalConnectionError('DISPOSED', 'Terminal connection disposed', false));
    }
    const socket = this.socket;
    if (socket === null || socket.readyState !== SOCKET_OPEN) {
      return Promise.reject(
        new TerminalConnectionError('NOT_CONNECTED', 'Terminal connection is not open', true),
      );
    }
    const requestId = this.nextRequestId();
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      type,
      workspaceId: this.workspaceId,
      ...(terminalId === undefined ? {} : { terminalId }),
      payload,
    };
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        schema: schema as ParseSchema<unknown>,
        resolve: (value) => resolve(value as T),
        reject,
        ...(onAck === undefined ? {} : { onAck: (value: unknown) => onAck(value as T) }),
        ...(terminalId === undefined ? {} : { terminalId }),
      };
      this.pending.set(requestId, pending);
      try {
        socket.send(JSON.stringify(envelope));
      } catch {
        this.pending.delete(requestId);
        reject(new TerminalConnectionError('SOCKET_ERROR', 'Failed to send terminal command', true));
        this.handleTransportClosed(null);
      }
    });
  }

  /** 分片写入；同一终端的写入由 {@link write} 串行化。 */
  private async sendInput(terminalId: string, data: string): Promise<number> {
    let bytes = 0;
    for (const chunk of splitUtf8(data, MAX_TERMINAL_INPUT_BYTES)) {
      const payload = parsePayload(TerminalInputPayloadSchema, { data: chunk });
      const ack = await this.command('terminal.input', terminalId, payload, TerminalInputAckDataSchema, (result) => {
        this.checkAckTerminalId(result.terminalId, terminalId);
      });
      bytes += ack.bytes;
    }
    return bytes;
  }

  private handleMessage(data: unknown): void {
    // 服务端只发送文本帧；其它编码直接忽略。
    if (typeof data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return; // 坏 JSON 帧直接忽略，不破坏状态。
    }
    if (!isPlainObject(parsed)) return;
    const requestId = parsed.requestId;
    if (typeof requestId === 'string' && this.pending.has(requestId)) {
      this.handleAck(requestId, parsed);
      return;
    }
    if ('eventId' in parsed) this.handleEvent(parsed);
    // 迟到或未知的帧：忽略。
  }

  private handleAck(requestId: string, raw: Record<string, unknown>): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);

    if (raw.ok === false) {
      const parsed = CommandErrorSchema.safeParse(raw.error);
      const failure = parsed.success
        ? new TerminalConnectionError(parsed.data.code, parsed.data.message, parsed.data.retryable)
        : new TerminalConnectionError('PROTOCOL_ERROR', 'Invalid command error result', false);
      pending.reject(failure);
      this.handleCommandFailure(failure);
      return;
    }
    if (raw.ok !== true) {
      pending.reject(new TerminalConnectionError('PROTOCOL_ERROR', 'Invalid command result', false));
      this.failProtocol('Invalid terminal command result');
      return;
    }
    const parsed = pending.schema.safeParse(raw.data);
    if (!parsed.success) {
      pending.reject(new TerminalConnectionError('PROTOCOL_ERROR', 'Invalid terminal acknowledgement', false));
      this.failProtocol('Invalid terminal acknowledgement');
      return;
    }
    try {
      pending.onAck?.(parsed.data);
    } catch (error) {
      const failure = asTerminalError(error);
      pending.reject(failure);
      this.failProtocol(failure.message);
      return;
    }
    pending.resolve(parsed.data);
  }

  /** 命令失败分类：可重试错误重建通道并退避重连，其余明确终止。 */
  private handleCommandFailure(error: TerminalConnectionError): void {
    if (error.retryable) {
      this.dropTransport(
        new TerminalConnectionError('DISCONNECTED', 'Terminal connection reset after retryable error', true),
      );
      this.scheduleReconnect({ code: error.code, message: error.message, retryable: true });
      return;
    }
    this.stopWith('stopped', { code: error.code, message: error.message, retryable: false });
  }

  private handleEvent(raw: unknown): void {
    const parsed = TerminalEventEnvelopeSchema.safeParse(raw);
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.workspaceId !== this.workspaceId) return; // 其它工作区/旧帧
    const state = this.states.get(event.terminalId);
    if (!state || state.handlers === undefined) return;

    if (event.type === 'terminal.output') {
      const payload = TerminalOutputPayloadSchema.safeParse(event.payload);
      if (!payload.success) return;
      // 重复或迟到帧：游标只前进，不重复交付。
      if (event.sequence <= state.lastSequence) return;
      state.lastSequence = event.sequence;
      state.hasSequence = true;
      this.emitData(state, {
        terminalId: event.terminalId,
        data: payload.data.data,
        sequence: event.sequence,
      });
      return;
    }
    if (event.type === 'terminal.exit') {
      const payload = TerminalExitPayloadSchema.safeParse(event.payload);
      if (!payload.success) return;
      this.states.delete(event.terminalId);
      this.writeChains.delete(event.terminalId);
      this.emitExit(state, payload.data.exitCode, payload.data.signal);
      return;
    }
    if (event.type === 'terminal.gap') {
      const payload = TerminalGapPayloadSchema.safeParse(event.payload);
      if (!payload.success) return;
      this.emitGap(state, {
        terminalId: event.terminalId,
        firstAvailableSequence: payload.data.firstAvailableSequence,
      });
    }
  }

  private emitData(state: TerminalState, chunk: TerminalOutputChunk): void {
    try {
      state.handlers?.onData?.(chunk);
    } catch {
      // 单个消费方的异常不影响后续通知。
    }
  }

  private emitExit(state: TerminalState, exitCode: number | null, signal: string | null): void {
    try {
      state.handlers?.onExit?.({ terminalId: state.terminalId, exitCode, signal });
    } catch {
      // 同上。
    }
  }

  private emitGap(state: TerminalState, info: TerminalGapInfo): void {
    try {
      state.handlers?.onGap?.(info);
    } catch {
      // 同上。
    }
  }

  /** 统一的断线处理：作废旧 socket，认证拒绝终止，其余安排有界重连。 */
  private handleTransportClosed(code: number | null): void {
    this.dropTransport(
      new TerminalConnectionError('DISCONNECTED', 'Terminal connection closed', true),
    );
    if (this.disposed) return;
    if (code === CLOSE_UNAUTHORIZED) {
      this.stopWith('stopped', {
        code: 'UNAUTHORIZED',
        message: 'Connection closed: unauthorized',
        retryable: false,
      });
      return;
    }
    this.scheduleReconnect();
  }

  /** 丢弃当前通道：作废旧 socket 与在途请求，但保留终端状态用于重连续传。 */
  private dropTransport(error: TerminalConnectionError): void {
    this.token += 1;
    this.closeSocket();
    this.failAll(error);
  }

  private scheduleReconnect(detail?: TerminalStatusDetail): void {
    if (this.reconnectTimer !== null || this.disposed) return;
    if (this.attempt >= this.maxAttempts) {
      this.stopWith('stopped', {
        code: 'RECONNECT_EXHAUSTED',
        message: 'Reconnect attempts exhausted',
        retryable: false,
      });
      return;
    }
    this.attempt += 1;
    const delay = Math.min(this.baseDelay * 2 ** (this.attempt - 1), this.maxDelay);
    this.setStatus('reconnecting', { attempt: this.attempt, ...detail });
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      this.startSocket();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (socket.readyState !== SOCKET_CLOSED) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
  }

  /** 终止当前连接：停止重连、拒绝在途请求与首次 connect，进入终止态。 */
  private stopWith(status: 'stopped', detail: TerminalStatusDetail): void {
    this.token += 1;
    this.cancelReconnect();
    this.closeSocket();
    const failure = new TerminalConnectionError(
      detail.code ?? 'STOPPED',
      detail.message ?? 'Terminal connection stopped',
      false,
    );
    this.failAll(failure);
    this.states.clear();
    this.writeChains.clear();
    this.lastList = [];
    this.setStatus(status, detail);
    this.rejectConnect(failure);
  }

  private rejectConnect(error: TerminalConnectionError): void {
    const deferred = this.connectDeferred;
    this.connectDeferred = null;
    deferred?.reject(error);
  }

  private failAll(error: TerminalConnectionError): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) request.reject(error);
  }

  private failProtocol(message: string): void {
    this.stopWith('stopped', { code: 'PROTOCOL_ERROR', message, retryable: false });
  }

  /** dispose 时的解除订阅：尽力发送，不等 ACK，也不登记在途请求。 */
  private sendDetach(terminalId: string): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return;
    try {
      socket.send(
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          requestId: this.nextRequestId(),
          type: 'terminal.detach',
          workspaceId: this.workspaceId,
          terminalId,
          payload: {},
        }),
      );
    } catch {
      // 通道已坏：重连时不会再附加该终端，PTY 仍由服务端保留。
    }
  }

  private nextRequestId(): string {
    let id = this.generateRequestId();
    if (!safeToken(128).safeParse(id).success) {
      fallbackRequestCounter += 1;
      id = `req-${fallbackRequestCounter}`;
    }
    return id;
  }
}
