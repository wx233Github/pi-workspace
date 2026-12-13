/**
 * 浏览器端单会话实时连接控制器（供 React 页面使用）。
 *
 * 职责：
 * - 可注入 WebSocket 工厂、HTTP {@link WorkspaceApi}、重连时钟，便于测试与浏览器复用；
 * - 首次 `open(sessionId)` 必须先完成 `stream.subscribe` ACK 并成功读取 HTTP 历史后才 `ready`，
 *   期间到达的实时帧先有界缓存，历史就绪后再按序交付；
 * - 断线只发送 `stream.resume`（携带最后实际消费的游标），绝不重发 `agent.prompt` / `agent.abort`；
 * - `runtime.snapshot` 控制帧先对齐游标，再重读 HTTP 历史，期间状态明确为 `unknown`；
 * - 扩展交互（`extension.ui*`）只维护当前会话的权威待答状态：replay ACK 的
 *   `extensionUi` 先对账，再丢弃该重放窗口内的旧请求，避免已被结算的弹层复活；
 * - 切会话 / 注销 / 关闭会忽略迟到的 HTTP 响应与旧 socket 帧，并取消定时器与在途请求。
 * - `agent.setModel` 只在 `ready` 时发送；成功 ACK 交付安全运行投影，断线 / 切会话后绝不自动重发。
 *
 * 已知限制：HTTP 持久历史与实时增量没有共同水位（无公共 watermark），同一条消息可能在
 * 历史与增量中各出现一次。历史回调以 `source: 'http'`、`merge: 'unknown'` 明确声明：
 * 本模块不保证历史与增量可无损合并，也不实现任何消息合并启发式。
 *
 * 服务端协议见 `apps/server/src/realtime.ts`、`text-execution-coordinator.ts` 与
 * `docs/EVENT_PROTOCOL.md`。
 */
import {
  AgentSetModelAckDataSchema,
  AgentSetModelPayloadSchema,
  ContextUsageSchema,
  ExtensionUiNotifySchema,
  ExtensionUiRequestSchema,
  ExtensionUiResponseSchema,
  ExtensionUiSettledSchema,
  RuntimeUpdatedPayloadSchema,
  SessionUsageSchema,
  type ContextUsage,
  type ExtensionUiNotify,
  type ExtensionUiRequest,
  type ExtensionUiResponse,
  type ExtensionUiSettled,
  type SessionUsage,
} from '@pi-workspace/protocol';
import { MAX_MODEL_ID_LENGTH } from '@pi-workspace/shared';
import { ReplayCursor } from './replay-cursor.ts';
import { WorkspaceApi, WorkspaceApiError, type Snapshot } from './workspace-api.ts';

/** WebSocket 固定路径（同源）。 */
const WS_PATH = '/api/v1/ws';
/** WebSocket.OPEN 数值，避免引入额外类型依赖。 */
const SOCKET_OPEN = 1;
/** 应用级关闭码：未认证/会话已撤销。 */
const CLOSE_UNAUTHORIZED = 4401;
/** 单条命令最大 requestId 长度，与服务端一致。 */
const MAX_REQUEST_ID = 128;
/** sessionId 最大长度，与服务端一致。 */
const MAX_SESSION_ID = 64;
/** 默认缓冲上限，防止历史加载期间实时帧无限积压。 */
const DEFAULT_MAX_BUFFERED_EVENTS = 2000;
/** 默认重连退避参数。 */
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 15000;
const DEFAULT_MAX_ATTEMPTS = 8;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 服务端成功 Prompt 结果的 status 取值（并非都代表成功）。 */
const PROMPT_STATUSES = new Set(['completed', 'failed', 'cancelled', 'duplicate', 'busy']);

/** 服务端队列命令（steer / followUp）的 status 取值。 */
const QUEUE_STATUSES = new Set(['queued', 'handled', 'not_running', 'duplicate', 'failed']);

/** 服务端 TextSessionState 的思考等级取值。 */
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** 连接状态。`unknown` 表示游标已对齐但历史与增量无法无损合并。 */
export type ConnectionState =
  | { status: 'idle' }
  | { status: 'connecting'; sessionId: string }
  | { status: 'ready'; sessionId: string }
  | { status: 'reconnecting'; sessionId: string; attempt: number }
  | { status: 'resyncing'; sessionId: string }
  | { status: 'unknown'; sessionId: string; reason: 'snapshot' }
  | { status: 'error'; sessionId: string | null; code: string; message: string }
  | { status: 'closed' };

/** 服务端实时事件（已通过游标校验；结构见 EVENT_PROTOCOL）。 */
export type ServerEvent = Readonly<{
  protocolVersion: 1;
  eventId: string;
  type: string;
  timestamp: number;
  sequence: number;
  sessionId?: string;
  payload: unknown;
  [key: string]: unknown;
}>;

/** 命令错误的安全结构。 */
export type CommandError = { code: string; message: string; retryable?: boolean };

/** Prompt 结果。status 原样反映服务端，`failed`/`cancelled`/`busy`/`duplicate` 均非成功。 */
export type PromptOutcome = {
  requestId: string;
  sessionId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'duplicate' | 'busy' | 'unknown' | 'disconnected' | 'error';
  error?: CommandError;
};

/** Abort 结果。 */
export type AbortOutcome = {
  requestId: string;
  sessionId: string;
  status: 'ok' | 'error' | 'disconnected';
  aborted?: boolean;
  error?: CommandError;
};

/**
 * 运行中指令（Steer / Follow-up）命令的 ACK 结果。
 *
 * `queued`/`handled` 只表示服务端已接收并注入，**不等同执行完成**，也不会另起一轮运行；
 * 本类型刻意不与 {@link PromptOutcome} 混用，避免把「已排队」误读成「已完成」。
 * `not_running` 表示该条未入队（当前没有真实运行）；`failed` 表示注入失败且已计入去重，
 * 重试同一 requestId 会得到 `duplicate`，因此客户端绝不自动重发。
 */
export type QueueOutcome = {
  requestId: string;
  sessionId: string;
  status: 'queued' | 'handled' | 'not_running' | 'duplicate' | 'failed' | 'unknown' | 'disconnected' | 'error';
  error?: CommandError;
};

/**
 * 选模（`agent.setModel`）结果。
 *
 * `changed` 表示服务端已切换并返回新的安全运行投影（调用方拿到结果时 onRuntime 已交付）；
 * `busy` 表示当前有真实运行占用会话而被拒绝，未改动任何模型状态；
 * `disconnected` 表示命令未发出或断线丢失结果，客户端绝不自动重发；
 * `error` 是其余按安全结构返回的失败。
 */
export type ModelSelectionOutcome =
  | { status: 'changed'; requestId: string; runtime: RuntimeProjection }
  | { status: 'busy'; requestId: string }
  | { status: 'disconnected'; requestId: string }
  | { status: 'error'; requestId: string; error: CommandError };

/**
 * 扩展交互应答（`extension.uiRespond`）结果。
 *
 * `accepted` 只表示服务端已接收该应答；待答状态的真实变化仍以随后的
 * `extension.uiSettled` 事件为准。`unknown` 表示快照重读期间状态未知、未发送；
 * `disconnected` 表示未发出或断线丢失结果，客户端绝不自动重发。
 */
export type ExtensionUiRespondOutcome =
  | { status: 'accepted'; requestId: string }
  | { status: 'unknown'; requestId: string }
  | { status: 'disconnected'; requestId: string }
  | { status: 'error'; requestId: string; error: CommandError };

/**
 * 服务端已加载会话的真实运行能力投影（来自 `runtime.snapshot.payload.runtime`）。
 *
 * 只包含安全的模型标识、思考等级与用量指标，绝不携带 baseUrl、API Key 或凭据。
 * `context` 为 SDK 的上下文占用估算；`usage` 是全会话累计用量，费用（USD）为 SDK 汇总的
 * 已报告值，不等同账单。字段缺省表示该维度未知（未知不当作 0）。
 */
export type RuntimeProjection = {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  context?: ContextUsage;
  usage?: SessionUsage;
};

/** 历史交付；`source` 与 `merge` 显式声明来源与合并局限：不保证历史与增量有共同水位。 */
export type HistoryDelivery = {
  sessionId: string;
  reason: 'open' | 'snapshot';
  source: 'http';
  merge: 'unknown';
  snapshot: Snapshot;
};

/** UI 回调集合。 */
export type SessionConnectionHandlers = {
  onState?: (state: ConnectionState) => void;
  onEvent?: (event: ServerEvent) => void;
  onHistory?: (history: HistoryDelivery) => void;
  /**
   * 运行能力投影：控制帧带安全 runtime 时交付；缺省/非法时以 `undefined` 交付（表示 unknown）。
   * 只在当前会话的 `runtime.snapshot` 控制帧上触发，不与其他帧混淆。
   */
  onRuntime?: (runtime: RuntimeProjection | undefined) => void;
  /**
   * 扩展交互的权威待答请求：有值即展示弹层，`undefined` 表示当前没有待答请求。
   * 只在状态变化时回调；旧服务端订阅 ACK 不带 `extensionUi` 时不会回调。
   */
  onExtensionUi?: (request: ExtensionUiRequest | undefined) => void;
  /** 扩展交互结束原因（answered/cancelled/timeout/closed/superseded）。 */
  onExtensionUiSettled?: (settled: ExtensionUiSettled) => void;
  /** 扩展只读通知；不占用交互通道，也不改变待答状态。 */
  onExtensionUiNotify?: (notify: ExtensionUiNotify) => void;
};

/** 可注入的重连时钟。 */
export type Clock = {
  setTimeout: (handler: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

/** 注入的 WebSocket 最小接口；浏览器 `WebSocket` 结构兼容。 */
export type ConnectionSocket = {
  readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
};

/** WebSocket 工厂。 */
export type SocketFactory = (url: string) => ConnectionSocket;

/** 连接依赖的 HTTP 客户端最小接口（默认使用真实 {@link WorkspaceApi}）。 */
export type ConnectionApi = {
  getSnapshot: (
    sessionId: string,
    page?: { limit?: number; before?: number },
    options?: { signal?: AbortSignal },
  ) => Promise<Snapshot>;
  logout: (options?: { signal?: AbortSignal }) => Promise<void>;
};

export type SessionConnectionOptions = {
  /** HTTP 客户端；缺省为同源 {@link WorkspaceApi}。 */
  api?: ConnectionApi;
  /** WebSocket 工厂；缺省为浏览器 `WebSocket`。 */
  socketFactory?: SocketFactory;
  /** WebSocket 地址；缺省按同源 `http->ws / https->wss` 推导。 */
  url?: string | (() => string);
  /** 重连时钟；缺省为全局 `setTimeout/clearTimeout`。 */
  clock?: Clock;
  /** requestId 生成器；缺省使用 Web Crypto。 */
  generateRequestId?: () => string;
  /** UI 回调。 */
  handlers?: SessionConnectionHandlers;
  /** 读历史的分页 limit（可选）。 */
  historyPageLimit?: number;
  /** 缓冲上限，默认 2000。 */
  maxBufferedEvents?: number;
  /** 重连退避配置。 */
  reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
};

/** 连接级错误（open 拒绝、失败状态携带 code）。 */
export class SessionConnectionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SessionConnectionError';
    this.code = code;
  }
}

/** 纯对象判定。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全短令牌：非空、长度受限、无控制字符。 */
function isSafeToken(value: unknown, maxLength: number): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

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

/** 由协议与 host 推导同源 WebSocket 地址；http->ws、https->wss。 */
export function toWebSocketUrl(protocol: string, host: string): string {
  const scheme = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${host}${WS_PATH}`;
}

/** 将 socket 消息解码为 UTF-8 文本；不支持的类型返回 undefined。 */
function decodeSocketData(data: unknown): string | undefined {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) {
    try {
      return new TextDecoder().decode(data);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 校验并提取错误结构；非法时返回 undefined。 */
function parseCommandError(raw: unknown): CommandError | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (!isSafeToken(raw.code, MAX_REQUEST_ID)) return undefined;
  if (typeof raw.message !== 'string' || raw.message.length === 0) return undefined;
  return {
    code: raw.code,
    message: raw.message,
    ...(typeof raw.retryable === 'boolean' ? { retryable: raw.retryable } : {}),
  };
}

/**
 * 注销错误收敛：仅透传已知安全的 {@link WorkspaceApiError} 结构（其 message 来自服务端安全错误体），
 * 其它任意异常一律使用固定文案，避免把可能含敏感内容的 message 暴露出去。
 */
function toLogoutError(error: unknown): CommandError {
  if (error instanceof WorkspaceApiError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'LOGOUT_FAILED', message: 'Logout failed' };
}

/** 简单 deferred。 */
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 在途 stream.subscribe / stream.resume 请求。 */
type StreamPending = {
  sessionId: string;
  kind: 'subscribe' | 'resume';
  purpose: 'open' | 'reconnect' | 'resync';
};

/** 在途命令（prompt / abort / queue / setModel）。 */
type PendingCommand =
  | { kind: 'prompt'; sessionId: string; resolve: (outcome: PromptOutcome) => void }
  | { kind: 'abort'; sessionId: string; resolve: (outcome: AbortOutcome) => void }
  | { kind: 'queue'; sessionId: string; resolve: (outcome: QueueOutcome) => void }
  | { kind: 'model'; sessionId: string; resolve: (outcome: ModelSelectionOutcome) => void }
  | { kind: 'extensionUi'; sessionId: string; resolve: (outcome: ExtensionUiRespondOutcome) => void };

/** 把控制帧 payload.runtime 收敛为安全投影；结构不合法一律视为 unknown。 */
function parseRuntimeProjection(raw: unknown): RuntimeProjection | undefined {
  if (!isPlainObject(raw)) return undefined;
  const projection: RuntimeProjection = {};
  const model = raw.model;
  // 模型标识是展示标识而非路由资源 ID，长度上限必须与 shared.MAX_MODEL_ID_LENGTH 对齐。
  if (isPlainObject(model) && isSafeToken(model.provider, MAX_MODEL_ID_LENGTH) && isSafeToken(model.id, MAX_MODEL_ID_LENGTH)) {
    projection.model = { provider: model.provider, id: model.id };
  }
  if (typeof raw.thinkingLevel === 'string' && THINKING_LEVELS.has(raw.thinkingLevel)) {
    projection.thinkingLevel = raw.thinkingLevel;
  }
  // 复用协议 schema：严格白名单只接受已知字段，未知/敏感字段整块丢弃而不是复制进投影。
  const context = ContextUsageSchema.safeParse(raw.context);
  if (context.success) projection.context = context.data;
  const usage = SessionUsageSchema.safeParse(raw.usage);
  if (usage.success) projection.usage = usage.data;
  return projection.model || projection.thinkingLevel || projection.context || projection.usage
    ? projection
    : undefined;
}

/**
 * 单会话连接控制器。
 *
 * @param options 依赖注入与回调；所有副作用都通过注入的工厂/时钟完成，便于测试。
 */
export class SessionConnection {
  private readonly api: ConnectionApi;
  private readonly socketFactory: SocketFactory;
  private readonly urlOption: string | (() => string) | undefined;
  private readonly clock: Clock;
  private readonly generateRequestId: () => string;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly maxAttempts: number;
  private readonly maxBufferedEvents: number;
  private readonly historyLimit: number | undefined;

  private handlers: SessionConnectionHandlers | undefined;
  private readonly cursor = new ReplayCursor();

  private sessionId: string | null = null;
  private currentState: ConnectionState = { status: 'idle' };
  private socket: ConnectionSocket | null = null;
  /** 令牌：任何会作废此前异步结果的操作都会自增，旧回调据此忽略。 */
  private token = 0;
  private isReady = false;
  private attempt = 0;
  private reconnectTimer: unknown = null;
  private historyAbort: AbortController | null = null;
  private buffering = false;
  private buffer: ServerEvent[] = [];
  private resyncing = false;
  private resyncTarget: number | null = null;
  private openDeferred: Deferred<void> | null = null;
  private readonly streamPending = new Map<string, StreamPending>();
  private readonly commandPending = new Map<string, PendingCommand>();
  /** 扩展交互：当前权威待答请求；null 表示没有待答请求。 */
  private extensionUiRequest: ExtensionUiRequest | null = null;
  /** 扩展交互：replay ACK 的对账边界，序号不大于它的旧扩展 UI 事件一律丢弃。 */
  private extensionUiBoundary: number | null = null;

  constructor(options: SessionConnectionOptions = {}) {
    this.api = options.api ?? new WorkspaceApi();
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.urlOption = options.url;
    this.clock = options.clock ?? defaultClock;
    this.generateRequestId = options.generateRequestId ?? defaultRequestId;
    this.handlers = options.handlers;
    this.baseDelay = options.reconnect?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelay = options.reconnect?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.maxAttempts = options.reconnect?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.maxBufferedEvents = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    this.historyLimit = options.historyPageLimit;
  }

  /** 当前状态快照。 */
  get state(): ConnectionState {
    return this.currentState;
  }

  /** 当前会话 ID。 */
  get currentSessionId(): string | null {
    return this.sessionId;
  }

  /** 最后实际消费的游标序号。 */
  get lastSequence(): number {
    if (!this.sessionId) return 0;
    return this.cursor.position(this.sessionId)?.sequence ?? 0;
  }

  /** 更新回调（例如 React 组件重建时）。 */
  setHandlers(handlers?: SessionConnectionHandlers): void {
    this.handlers = handlers;
  }

  /**
   * 打开（或切换）会话。返回的 Promise 在首次历史读取成功、进入 `ready` 时 resolve；
   * 历史失败、会话不存在、重连耗尽等会 reject（{@link SessionConnectionError}）。
   * 重连期间的中间断线不会 reject，只有最终失败才 reject。
   *
   * @throws {RangeError} sessionId 非法时同步抛出。
   */
  open(sessionId: string): Promise<void> {
    if (!isSafeToken(sessionId, MAX_SESSION_ID)) throw new RangeError('Invalid session id');

    // 结束上一个会话：忽略迟到 HTTP/旧帧，未决命令得到 disconnected。
    this.teardownForSwitch();

    this.sessionId = sessionId;
    this.isReady = false;
    this.attempt = 0;
    this.buffering = false;
    this.buffer = [];
    this.resyncing = false;
    this.resyncTarget = null;

    const deferred = createDeferred<void>();
    // 防止调用方忽略时产生未处理拒绝。
    deferred.promise.catch(() => {});
    this.openDeferred = deferred;

    const token = ++this.token;
    this.setState({ status: 'connecting', sessionId });
    try {
      this.createSocket(token, 'open');
    } catch {
      this.failSession('SOCKET_ERROR', 'Failed to create WebSocket');
    }
    return deferred.promise;
  }

  /** 关闭连接并清理本地状态（不调用服务端登出）。 */
  close(): void {
    this.teardownForSwitch();
    this.sessionId = null;
    this.isReady = false;
    this.setState({ status: 'closed' });
  }

  /** close 的别名。 */
  dispose(): void {
    this.close();
  }

  /**
   * 注销：先调用 HTTP 退出；成功后再关闭 WS、清状态并忽略迟到响应。
   * HTTP 失败时返回可见错误并保持当前连接（便于重试）。
   */
  async logout(): Promise<{ ok: true } | { ok: false; error: CommandError }> {
    try {
      await this.api.logout();
    } catch (error) {
      return { ok: false, error: toLogoutError(error) };
    }
    this.teardownForSwitch();
    this.sessionId = null;
    this.isReady = false;
    this.setState({ status: 'closed' });
    return { ok: true };
  }

  /**
   * 发送 Prompt。仅在 `ready` 时真正发送；否则立即返回 `disconnected` / `unknown`。
   * 返回的 Promise 在服务端命令结果到达（执行结束）时 resolve，失败/取消/忙/重复按 status 区分。
   */
  prompt(text: string): Promise<PromptOutcome> {
    const sessionId = this.sessionId ?? '';
    if (typeof text !== 'string' || text.length === 0) {
      return Promise.resolve({
        requestId: '',
        sessionId,
        status: 'error',
        error: { code: 'INVALID_TEXT', message: 'Prompt text must be a non-empty string' },
      });
    }
    if (this.currentState.status === 'unknown') {
      return Promise.resolve({ requestId: '', sessionId, status: 'unknown' });
    }
    if (this.currentState.status !== 'ready' || !sessionId) {
      return Promise.resolve({ requestId: '', sessionId, status: 'disconnected' });
    }
    if (!this.socketOpen()) {
      // 已 ready 但链路已断：统一走断线恢复，不在无连接时静默失败。
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId: '', sessionId, status: 'disconnected' });
    }
    const requestId = this.nextRequestId();
    const command = { protocolVersion: 1, requestId, type: 'agent.prompt', sessionId, payload: { text } };
    if (!this.sendCommand(command)) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId, sessionId, status: 'disconnected' });
    }
    return new Promise<PromptOutcome>((resolve) => {
      this.commandPending.set(requestId, { kind: 'prompt', sessionId, resolve });
    });
  }

  /** 发送中止。仅在 `ready` 时发送；返回是否确有执行被中止。 */
  abort(): Promise<AbortOutcome> {
    const sessionId = this.sessionId ?? '';
    if (this.currentState.status !== 'ready' || !sessionId) {
      return Promise.resolve({ requestId: '', sessionId, status: 'disconnected' });
    }
    if (!this.socketOpen()) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId: '', sessionId, status: 'disconnected' });
    }
    const requestId = this.nextRequestId();
    const command = { protocolVersion: 1, requestId, type: 'agent.abort', sessionId };
    if (!this.sendCommand(command)) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId, sessionId, status: 'disconnected' });
    }
    return new Promise<AbortOutcome>((resolve) => {
      this.commandPending.set(requestId, { kind: 'abort', sessionId, resolve });
    });
  }

  /** 向正在运行的一轮注入调整指令；语义见 {@link sendQueueCommand}。 */
  steer(text: string): Promise<QueueOutcome> {
    return this.sendQueueCommand('agent.steer', text);
  }

  /** 在当前一轮结束后继续执行的指令；语义见 {@link sendQueueCommand}。 */
  followUp(text: string): Promise<QueueOutcome> {
    return this.sendQueueCommand('agent.followUp', text);
  }

  /**
   * 切换当前会话使用的模型。仅在 `ready` 时发送，不自动重发。
   *
   * 目标先用协议载荷 schema 本地校验，非法值不发送；成功 ACK 严格解析并交付安全运行投影。
   * 选模只改变模型选择，不影响 Prompt 状态、运行状态或事件游标。
   *
   * @param selection 目标模型（provider + 模型 id）。
   */
  setModel(selection: { provider: string; id: string }): Promise<ModelSelectionOutcome> {
    const parsed = AgentSetModelPayloadSchema.safeParse(selection);
    if (!parsed.success) {
      return Promise.resolve({
        requestId: '',
        status: 'error',
        error: { code: 'INVALID_MODEL', message: 'Invalid model selection' },
      });
    }
    const sessionId = this.sessionId;
    if (this.currentState.status !== 'ready' || !sessionId) {
      return Promise.resolve({ requestId: '', status: 'disconnected' });
    }
    if (!this.socketOpen()) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId: '', status: 'disconnected' });
    }
    const requestId = this.nextRequestId();
    const command = {
      protocolVersion: 1,
      requestId,
      type: 'agent.setModel',
      sessionId,
      payload: { provider: parsed.data.provider, id: parsed.data.id },
    };
    if (!this.sendCommand(command)) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId, status: 'disconnected' });
    }
    return new Promise<ModelSelectionOutcome>((resolve) => {
      this.commandPending.set(requestId, { kind: 'model', sessionId, resolve });
    });
  }

  /**
   * 回答扩展交互请求（`extension.uiRespond`）。仅在 `ready` 时发送，绝不自动重发。
   *
   * 本地先用协议 schema 校验响应，且只接受与当前权威待答请求一致的 requestId，
   * 避免迟到点击把旧答案提交给新请求。快照重读期间返回 `unknown` 且不发送。
   *
   * @param response 已按 method 填好 value/confirmed 的交互结果；null 值表示用户取消。
   */
  respondExtensionUi(response: ExtensionUiResponse): Promise<ExtensionUiRespondOutcome> {
    const parsed = ExtensionUiResponseSchema.safeParse(response);
    if (!parsed.success) {
      return Promise.resolve({
        requestId: '',
        status: 'error',
        error: { code: 'INVALID_RESPONSE', message: 'Invalid extension UI response' },
      });
    }
    const current = this.extensionUiRequest;
    if (!current || current.requestId !== parsed.data.requestId || current.method !== parsed.data.method) {
      return Promise.resolve({
        requestId: '',
        status: 'error',
        error: { code: 'STALE_REQUEST', message: 'Extension UI request is no longer pending' },
      });
    }
    const sessionId = this.sessionId;
    if (this.currentState.status === 'unknown') {
      return Promise.resolve({ requestId: '', status: 'unknown' });
    }
    if (this.currentState.status !== 'ready' || !sessionId) {
      return Promise.resolve({ requestId: '', status: 'disconnected' });
    }
    if (!this.socketOpen()) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId: '', status: 'disconnected' });
    }
    const requestId = this.nextRequestId();
    const command = {
      protocolVersion: 1,
      requestId,
      type: 'extension.uiRespond',
      sessionId,
      payload: parsed.data,
    };
    if (!this.sendCommand(command)) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId, status: 'disconnected' });
    }
    return new Promise<ExtensionUiRespondOutcome>((resolve) => {
      this.commandPending.set(requestId, { kind: 'extensionUi', sessionId, resolve });
    });
  }

  // —— 内部实现 ——

  /**
   * 发送运行中队列命令（steer / followUp），与 Prompt 共用同一命令发送与 ACK 关联机制。
   *
   * - 未 ready：`disconnected`；快照重读期间（unknown）：`unknown`，均不发送；
   * - 链路已断：走统一断线恢复并返回 `disconnected`；
   * - ACK 只表示「已排队」，不等同执行完成，也不等待自己 requestId 的 `agent.started`；
   * - 断线/切会话/关闭后在途命令立即得到 `disconnected`（由统一的未决命令清理完成），
   *   细分为 `closed` 时由服务端错误码表达，客户端绝不自动重发。
   */
  private sendQueueCommand(type: 'agent.steer' | 'agent.followUp', text: string): Promise<QueueOutcome> {
    const sessionId = this.sessionId ?? '';
    if (typeof text !== 'string' || text.length === 0) {
      return Promise.resolve({
        requestId: '',
        sessionId,
        status: 'error',
        error: { code: 'INVALID_TEXT', message: 'Queue text must be a non-empty string' },
      });
    }
    if (this.currentState.status === 'unknown') {
      return Promise.resolve({ requestId: '', sessionId, status: 'unknown' });
    }
    if (this.currentState.status !== 'ready' || !sessionId) {
      return Promise.resolve({ requestId: '', sessionId, status: 'disconnected' });
    }
    if (!this.socketOpen()) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId: '', sessionId, status: 'disconnected' });
    }
    const requestId = this.nextRequestId();
    if (!this.sendCommand({ protocolVersion: 1, requestId, type, sessionId, payload: { text } })) {
      this.handleTransportClosed(null);
      return Promise.resolve({ requestId, sessionId, status: 'disconnected' });
    }
    return new Promise<QueueOutcome>((resolve) => {
      this.commandPending.set(requestId, { kind: 'queue', sessionId, resolve });
    });
  }

  /** 结束当前会话：自增令牌作废旧回调，取消定时器、HTTP、socket，未决命令置 disconnected。 */
  private teardownForSwitch(): void {
    this.token += 1;
    this.cancelReconnect();
    this.abortHistory();
    this.closeSocket();
    this.resolveCommandsDisconnected();
    this.streamPending.clear();
    this.cursor.reset(this.sessionId ?? undefined);
    this.buffer = [];
    this.buffering = false;
    this.resyncing = false;
    this.resyncTarget = null;
    this.resetExtensionUi();
    const deferred = this.openDeferred;
    this.openDeferred = null;
    if (deferred) deferred.reject(new SessionConnectionError('SUPERSEDED', 'Superseded by a new operation'));
  }

  private setState(state: ConnectionState): void {
    this.currentState = state;
    try {
      this.handlers?.onState?.(state);
    } catch {
      // UI 回调异常不得影响连接状态机。
    }
  }

  private emitEvent(event: ServerEvent): void {
    // `runtime.updated` 与普通事件共用同一交付点，游标、缓冲与去重路径完全一致。
    if (event.type === 'runtime.updated') this.handleRuntimeUpdated(event);
    // 扩展交互事件同样只在「已按序消费」的事件上生效，缺口/重复帧不改变待答状态。
    if (event.type === 'extension.uiRequest'
      || event.type === 'extension.uiSettled'
      || event.type === 'extension.uiNotify') {
      this.handleExtensionUiEvent(event);
    }
    try {
      this.handlers?.onEvent?.(event);
    } catch {
      // 单个事件消费方的异常不影响后续事件交付。
    }
  }

  /**
   * 可回放的 `runtime.updated`：载荷必须严格合法才交付安全投影。
   * 非法载荷或未知敏感字段直接忽略（不交付 runtime），也不改动连接状态或触发历史重读。
   */
  private handleRuntimeUpdated(event: ServerEvent): void {
    const parsed = RuntimeUpdatedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) return;
    const projection = parseRuntimeProjection(parsed.data.runtime);
    if (projection) this.deliverRuntime(projection);
  }

  /**
   * 处理扩展交互事件（已通过游标校验，且只属于当前会话）。
   *
   * replay 窗口内（sequence <= ACK.latestSequence）的事件已被 ACK 的权威
   * `extensionUi` 替代，整帧忽略，避免旧重放请求把已结算的弹层重新弹出；
   * 越过边界后清除对账标记，后续实时事件正常应用。
   */
  private handleExtensionUiEvent(event: ServerEvent): void {
    const boundary = this.extensionUiBoundary;
    if (boundary !== null) {
      if (event.sequence <= boundary) return;
      this.extensionUiBoundary = null;
    }
    if (event.type === 'extension.uiNotify') {
      const parsed = ExtensionUiNotifySchema.safeParse(event.payload);
      if (parsed.success) this.deliverExtensionUiNotify(parsed.data);
      return;
    }
    if (event.type === 'extension.uiSettled') {
      const parsed = ExtensionUiSettledSchema.safeParse(event.payload);
      if (!parsed.success) return;
      if (this.extensionUiRequest?.requestId === parsed.data.requestId) this.setExtensionUi(undefined);
      this.deliverExtensionUiSettled(parsed.data);
      return;
    }
    // 新请求直接替换当前待答态；旧请求的结算由服务端的 settled 事件表达。
    const parsed = ExtensionUiRequestSchema.safeParse(event.payload);
    if (parsed.success) this.setExtensionUi(parsed.data);
  }

  /**
   * 用订阅/恢复 ACK 的权威 `extensionUi` 对账当前待答状态。
   *
   * 旧服务端缺省该字段时什么都不改；`null` 表示服务端在该序号处没有待答请求，
   * 必须清空；对象表示权威待答请求。replay 模式先应用权威态，再把该序号设为边界，
   * 丢弃随后到达的旧重放扩展 UI 事件。
   */
  private reconcileExtensionUi(data: unknown, mode: 'live' | 'replay' | 'snapshot'): void {
    if (!isPlainObject(data) || !('extensionUi' in data)) return;
    if (data.extensionUi === null) {
      this.setExtensionUi(undefined);
    } else {
      const parsed = ExtensionUiRequestSchema.safeParse(data.extensionUi);
      if (!parsed.success) return;
      this.setExtensionUi(parsed.data);
    }
    this.extensionUiBoundary = mode === 'replay' && typeof data.latestSequence === 'number'
      ? data.latestSequence
      : null;
  }

  /** 提交权威待答状态；只有 requestId 实际变化才回调 UI。 */
  private setExtensionUi(request: ExtensionUiRequest | undefined): void {
    if ((this.extensionUiRequest?.requestId ?? null) === (request?.requestId ?? null)) return;
    this.extensionUiRequest = request ?? null;
    try {
      this.handlers?.onExtensionUi?.(request);
    } catch {
      // UI 回调异常不得影响连接状态机。
    }
  }

  /** 切会话/失败时清空扩展交互权威态，避免上一个会话的弹层残留。 */
  private resetExtensionUi(): void {
    this.extensionUiBoundary = null;
    this.setExtensionUi(undefined);
  }

  private deliverExtensionUiSettled(settled: ExtensionUiSettled): void {
    try {
      this.handlers?.onExtensionUiSettled?.(settled);
    } catch {
      // UI 回调异常不得影响事件交付。
    }
  }

  private deliverExtensionUiNotify(notify: ExtensionUiNotify): void {
    try {
      this.handlers?.onExtensionUiNotify?.(notify);
    } catch {
      // UI 回调异常不得影响事件交付。
    }
  }

  private emitHistory(history: HistoryDelivery): void {
    try {
      this.handlers?.onHistory?.(history);
    } catch {
      // UI 历史替换异常不得阻断后续增量交付。
    }
  }

  private resolveUrl(): string {
    if (typeof this.urlOption === 'function') return this.urlOption();
    if (typeof this.urlOption === 'string') return this.urlOption;
    const location = (globalThis as { location?: { protocol: string; host: string } }).location;
    if (!location) throw new Error('无法确定 WebSocket 地址');
    return toWebSocketUrl(location.protocol, location.host);
  }

  private socketOpen(): boolean {
    return this.socket !== null && this.socket.readyState === SOCKET_OPEN;
  }

  private sendCommand(command: unknown): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return false;
    try {
      socket.send(JSON.stringify(command));
      return true;
    } catch {
      return false;
    }
  }

  /** 创建 socket 并绑定回调；回调携带 token，令牌变化后一律忽略。 */
  private createSocket(token: number, purpose: 'open' | 'resume'): void {
    const socket = this.socketFactory(this.resolveUrl());
    this.socket = socket;
    socket.onopen = () => {
      if (token !== this.token) return;
      if (purpose === 'open') this.sendSubscribe();
      else this.sendResume('reconnect');
    };
    socket.onmessage = (event) => {
      if (token !== this.token) return;
      this.handleMessage(token, event?.data);
    };
    socket.onclose = (event) => {
      if (token !== this.token) return;
      this.handleClose(token, event);
    };
    socket.onerror = () => {
      // 具体处理交给随后的 close；这里仅忽略旧 socket 的错误。
    };
  }

  private sendSubscribe(): void {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const requestId = this.nextRequestId();
    let command;
    try {
      command = this.cursor.subscribe(sessionId, requestId);
    } catch {
      this.failSession('INVALID_SESSION', 'Invalid session id');
      return;
    }
    this.streamPending.set(requestId, { sessionId, kind: 'subscribe', purpose: 'open' });
    if (!this.sendCommand(command)) this.failSession('SOCKET_ERROR', 'Failed to send stream.subscribe');
  }

  private sendResume(purpose: 'reconnect' | 'resync'): void {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const requestId = this.nextRequestId();
    let command;
    try {
      command = this.cursor.resume(sessionId, requestId);
    } catch {
      this.failSession('INVALID_SESSION', 'Invalid session id');
      return;
    }
    this.streamPending.set(requestId, { sessionId, kind: 'resume', purpose });
    if (!this.sendCommand(command)) this.failSession('SOCKET_ERROR', 'Failed to send stream.resume');
  }

  private handleMessage(token: number, data: unknown): void {
    const text = decodeSocketData(data);
    if (text === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // 坏 JSON 帧直接忽略，不破坏状态。
    }
    if (!isPlainObject(parsed)) return;
    const requestId = parsed.requestId;
    if (isSafeToken(requestId, MAX_REQUEST_ID) && this.commandPending.has(requestId)) {
      this.handleCommandResult(requestId, parsed);
      return;
    }
    if ('eventId' in parsed) {
      this.handleEventFrame(parsed);
      return;
    }
    if (isSafeToken(requestId, MAX_REQUEST_ID) && this.streamPending.has(requestId)) {
      this.handleStreamAck(requestId, parsed);
      return;
    }
    // 迟到或未知的帧：忽略。
  }

  private handleEventFrame(raw: Record<string, unknown>): void {
    const sessionId = raw.sessionId;
    if (typeof sessionId !== 'string' || sessionId !== this.sessionId) return; // 忽略其它会话/旧帧
    // 控制帧即使处于缓冲期也要立即处理（需要切换纪元并重读历史）。
    if (raw.type === 'runtime.snapshot') {
      // 只有真正的 snapshot（新纪元或同纪元推进）才重读历史；duplicate 不清缓冲、不重读。
      if (this.cursor.handleEvent(raw).kind !== 'snapshot') return;
      this.onSnapshotFrame(raw);
      return;
    }
    if (this.buffering) {
      // 交付前不推进游标，仅按到达顺序缓存；交付时再经游标逐条应用，
      // 保证游标只代表“已交付”事件，断线重连不会越过尚未交付的缓冲。
      this.pushBuffer(raw as ServerEvent);
      return;
    }
    const outcome = this.cursor.handleEvent(raw);
    if (outcome.kind === 'invalid' || outcome.kind === 'duplicate') return;
    if (outcome.kind === 'gap') {
      this.requestResync();
      return;
    }
    if (outcome.kind === 'snapshot') {
      this.onSnapshotFrame(raw as ServerEvent);
      return;
    }
    this.emitEvent(raw as ServerEvent);
    this.maybeFinishResync();
  }

  /** runtime.snapshot 控制帧：对齐游标后重读 HTTP 历史，期间缓冲新帧且状态 unknown。 */
  private onSnapshotFrame(raw: ServerEvent | Record<string, unknown>): void {
    // 控制帧被独立处理（不进普通事件流、不参与去重），其安全 runtime 投影在此单独交付。
    this.emitRuntime((raw as { payload?: unknown }).payload);
    this.isReady = false;
    // 新快照作废旧恢复目标，避免旧 resyncTarget 残留导致提前 ready。
    this.resyncing = false;
    this.resyncTarget = null;
    // 新纪元下旧 ACK 的 replay 边界不再成立，避免误丢新纪元的实时扩展 UI 事件。
    this.extensionUiBoundary = null;
    // 旧纪元的缓冲增量一律丢弃，避免把旧 epoch 增量交付进新历史。
    this.buffer = [];
    this.buffering = true;
    this.setState({ status: 'unknown', sessionId: this.sessionId ?? '', reason: 'snapshot' });
    void this.loadHistory('snapshot');
  }

  /** 交付控制帧里的安全 runtime 投影；只有本会话帧才会走到这里。 */
  private emitRuntime(payload: unknown): void {
    const projection = isPlainObject(payload) ? parseRuntimeProjection(payload.runtime) : undefined;
    this.deliverRuntime(projection);
  }

  /** 交付运行投影；`undefined` 表示该维度未知。 */
  private deliverRuntime(projection: RuntimeProjection | undefined): void {
    try {
      this.handlers?.onRuntime?.(projection);
    } catch {
      // UI 回调异常不得影响控制帧处理。
    }
  }

  /** 缺口恢复：只发一次 stream.resume，避免重复风暴。 */
  private requestResync(): void {
    if (this.resyncing) return;
    if (!this.socketOpen()) {
      this.handleTransportClosed(null);
      return;
    }
    this.resyncing = true;
    this.resyncTarget = null;
    this.setState({ status: 'resyncing', sessionId: this.sessionId ?? '' });
    this.sendResume('resync');
  }

  /** 重放推进到 ACK 的 latestSequence 终点后结束恢复并回到 ready。 */
  private maybeFinishResync(): void {
    if (!this.resyncing || this.resyncTarget === null) return;
    const sessionId = this.sessionId;
    if (!sessionId) return;
    if ((this.cursor.position(sessionId)?.sequence ?? 0) >= this.resyncTarget) {
      this.resyncing = false;
      this.resyncTarget = null;
      this.isReady = true;
      this.setState({ status: 'ready', sessionId });
      // 初次 open 期间发生的恢复在此才真正就绪，兑现 open 的 Promise。
      this.resolveOpen();
    }
  }

  private handleStreamAck(requestId: string, raw: Record<string, unknown>): void {
    const pending = this.streamPending.get(requestId);
    if (!pending) return;
    const outcome = this.cursor.handleAck(raw);
    if (outcome.kind === 'invalid') {
      this.streamPending.delete(requestId);
      this.failSession('PROTOCOL_ERROR', 'Invalid stream acknowledgement');
      return;
    }
    this.streamPending.delete(requestId);
    if (outcome.kind === 'error') {
      this.failSession(outcome.code, outcome.message);
      return;
    }
    if (outcome.sessionId !== this.sessionId) return;
    this.attempt = 0;
    // 权威待答态必须先于随后到达的重放事件对账，旧重放请求才不会覆盖 ACK 快照。
    this.reconcileExtensionUi(raw.data, outcome.mode);

    if (pending.purpose === 'open') {
      // 首次订阅成功：读取 HTTP 历史，期间缓冲实时帧；成功后才 ready。
      void this.loadHistory('open');
      return;
    }
    // 重连 resume 与缺口 resync 复用同一恢复决策：live/replay/snapshot 一视同仁。
    this.handleResumeAck(outcome);
  }

  /**
   * 统一处理 stream.resume 的 ACK（重连与缺口恢复共用）：
   * - snapshot：超窗，转 unknown 等待 runtime.snapshot 控制帧重读历史；
   * - replay：必须逐条消费到 ACK 的 latestSequence 终点后才 ready，期间保持 resyncing（禁 prompt）；
   * - live：无重放，立即恢复。
   */
  private handleResumeAck(outcome: Extract<ReturnType<ReplayCursor['handleAck']>, { kind: 'ack' }>): void {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    if (outcome.mode === 'snapshot') {
      this.resyncing = false;
      this.resyncTarget = null;
      this.isReady = false;
      this.buffering = true;
      this.setState({ status: 'unknown', sessionId, reason: 'snapshot' });
      return;
    }
    const target = outcome.latestSequence;
    const current = this.cursor.position(sessionId)?.sequence ?? 0;
    if (outcome.mode === 'live' || current >= target) {
      this.resyncing = false;
      this.resyncTarget = null;
      this.isReady = true;
      this.deliverBuffered();
      if (this.resyncing) return; // 交付缓冲时若发现缺口，转入恢复，等终点再 ready
      this.setState({ status: 'ready', sessionId });
      this.resolveOpen();
    } else {
      this.resyncing = true;
      this.resyncTarget = target;
      this.setState({ status: 'resyncing', sessionId });
    }
  }

  /** 读取 HTTP 历史；迟到的响应（会话已切换/令牌变化/被中止）一律忽略。 */
  private async loadHistory(reason: 'open' | 'snapshot'): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const token = this.token;
    this.buffering = true;
    this.abortHistory();
    const controller = new AbortController();
    this.historyAbort = controller;

    let snapshot: Snapshot;
    try {
      snapshot = await this.api.getSnapshot(
        sessionId,
        this.historyLimit === undefined ? {} : { limit: this.historyLimit },
        { signal: controller.signal },
      );
    } catch {
      if (token !== this.token || this.sessionId !== sessionId || controller.signal.aborted) return;
      this.historyAbort = null;
      // 历史失败绝不 ready；snapshot 重读失败也不能回退到 ready。
      this.failSession('HISTORY_FAILED', 'Failed to load session history');
      return;
    }
    // 忽略迟到/被中止/已被更新请求取代的 HTTP 响应，避免旧历史覆盖新历史。
    if (token !== this.token || this.sessionId !== sessionId
      || controller.signal.aborted || this.historyAbort !== controller) return;
    this.historyAbort = null;

    this.buffering = false;

    // 先交付历史（明确来源与 unknown 合并状态），再交付/校验期间缓冲的增量。
    this.emitHistory({
      sessionId,
      reason,
      source: 'http',
      merge: 'unknown',
      snapshot,
    });
    this.deliverBuffered();
    // 交付缓冲期间可能因断线自增令牌：此时放弃置 ready。
    if (token !== this.token || this.sessionId !== sessionId) return;
    if (this.resyncing) {
      // 缓冲含序号缺口：保持恢复态，等重放到终点后由 maybeFinishResync 置 ready 并 resolveOpen。
      return;
    }

    this.isReady = true;
    this.setState({ status: 'ready', sessionId });
    // 无论 open 还是 snapshot 重读，只要首次历史就绪就兑现 open 的 Promise。
    this.resolveOpen();
  }

  private pushBuffer(event: ServerEvent): void {
    if (this.buffer.length >= this.maxBufferedEvents) {
      // ponytail: 有界缓冲，超限即失败而非无限积压；需要更大窗口时提高 maxBufferedEvents。
      this.failSession('BUFFER_OVERFLOW', 'Realtime buffer exceeded its bound');
      return;
    }
    this.buffer.push(event);
  }

  /**
   * 交付缓冲的实时帧：逐条经游标应用后再交付，保证游标始终代表已交付事件。
   * 遇缺口则丢弃剩余缓冲并进入恢复，由 stream.resume 补齐。
   */
  private deliverBuffered(): void {
    const buffered = this.buffer;
    this.buffer = [];
    this.buffering = false;
    for (const event of buffered) {
      const outcome = this.cursor.handleEvent(event);
      if (outcome.kind === 'applied') {
        this.emitEvent(event);
        this.maybeFinishResync();
        continue;
      }
      if (outcome.kind === 'duplicate' || outcome.kind === 'invalid') continue;
      if (outcome.kind === 'gap') {
        this.requestResync();
        return;
      }
      if (outcome.kind === 'snapshot') {
        this.onSnapshotFrame(event);
        return;
      }
    }
  }

  private handleCommandResult(requestId: string, raw: Record<string, unknown>): void {
    const pending = this.commandPending.get(requestId);
    if (!pending) return;
    this.commandPending.delete(requestId);
    // 选模结果的形状与 prompt/abort/queue 不同（无 sessionId，busy 需单独映射），单独处理。
    if (pending.kind === 'model') {
      this.handleModelResult(requestId, pending.sessionId, raw, pending.resolve);
      return;
    }
    // 扩展交互应答只要求 ok:true（协议未定义必填 data），不与其它命令共用 sessionId 强校验。
    if (pending.kind === 'extensionUi') {
      this.handleExtensionUiResult(requestId, pending.sessionId, raw, pending.resolve);
      return;
    }

    const fail = (error: CommandError): void => {
      pending.resolve({ requestId, sessionId: pending.sessionId, status: 'error', error });
    };

    if (raw.ok === false) {
      fail(parseCommandError(raw.error) ?? { code: 'PROTOCOL_ERROR', message: 'Invalid error result' });
      return;
    }
    if (raw.ok !== true) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid command result' });
      return;
    }
    const data = raw.data;
    if (!isPlainObject(data) || data.sessionId !== pending.sessionId) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Command result session mismatch' });
      return;
    }
    if (pending.kind === 'prompt') {
      const status = data.status;
      if (typeof status !== 'string' || !PROMPT_STATUSES.has(status)) {
        fail({ code: 'PROTOCOL_ERROR', message: 'Invalid prompt status' });
        return;
      }
      pending.resolve({ requestId, sessionId: pending.sessionId, status: status as PromptOutcome['status'] });
      return;
    }
    if (pending.kind === 'queue') {
      const status = data.status;
      if (typeof status !== 'string' || !QUEUE_STATUSES.has(status)) {
        fail({ code: 'PROTOCOL_ERROR', message: 'Invalid queue status' });
        return;
      }
      pending.resolve({ requestId, sessionId: pending.sessionId, status: status as QueueOutcome['status'] });
      return;
    }
    const aborted = data.aborted;
    if (typeof aborted !== 'boolean') {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid abort result' });
      return;
    }
    pending.resolve({ requestId, sessionId: pending.sessionId, status: 'ok', aborted });
  }

  /**
   * 处理选模命令结果。
   *
   * 只接受 `{sessionId, runtime}` 严格结构；成功后先交付安全投影再兑现 `changed`。
   * `AGENT_BUSY` 收敛为 `busy`，其余错误按安全结构原样返回，均不自动重发。
   */
  private handleModelResult(
    requestId: string,
    sessionId: string,
    raw: Record<string, unknown>,
    resolve: (outcome: ModelSelectionOutcome) => void,
  ): void {
    const fail = (error: CommandError): void => resolve({ requestId, status: 'error', error });
    if (raw.ok === false) {
      const error = parseCommandError(raw.error) ?? { code: 'PROTOCOL_ERROR', message: 'Invalid error result' };
      if (error.code === 'AGENT_BUSY') {
        resolve({ requestId, status: 'busy' });
        return;
      }
      fail(error);
      return;
    }
    if (raw.ok !== true) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid command result' });
      return;
    }
    const parsed = AgentSetModelAckDataSchema.safeParse(raw.data);
    if (!parsed.success || parsed.data.sessionId !== sessionId) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid model selection result' });
      return;
    }
    const runtime = parseRuntimeProjection(parsed.data.runtime);
    if (!runtime) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid runtime projection' });
      return;
    }
    this.deliverRuntime(runtime);
    resolve({ requestId, status: 'changed', runtime });
  }

  /**
   * 处理扩展交互应答结果。
   *
   * 成功 ACK 只要求 `ok: true`；若带 `data.sessionId` 则必须与当前会话一致。
   * 失败原样返回安全错误结构；`accepted` 不等于已结算，客户端不自动重发。
   */
  private handleExtensionUiResult(
    requestId: string,
    sessionId: string,
    raw: Record<string, unknown>,
    resolve: (outcome: ExtensionUiRespondOutcome) => void,
  ): void {
    const fail = (error: CommandError): void => resolve({ requestId, status: 'error', error });
    if (raw.ok === false) {
      fail(parseCommandError(raw.error) ?? { code: 'PROTOCOL_ERROR', message: 'Invalid error result' });
      return;
    }
    if (raw.ok !== true) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid command result' });
      return;
    }
    const data = raw.data;
    if (data !== undefined && data !== null && !isPlainObject(data)) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Invalid command result' });
      return;
    }
    if (isPlainObject(data) && typeof data.sessionId === 'string' && data.sessionId !== sessionId) {
      fail({ code: 'PROTOCOL_ERROR', message: 'Command result session mismatch' });
      return;
    }
    resolve({ requestId, status: 'accepted' });
  }

  private handleClose(token: number, event: { code: number; reason?: string }): void {
    if (token !== this.token) return;
    const code = typeof event?.code === 'number' ? event.code : 0;
    this.handleTransportClosed(code);
  }

  /** 统一的断线处理：作废旧 socket/令牌，清理在途请求与缓冲，再安排重连或终止。 */
  private handleTransportClosed(code: number | null): void {
    // 立即自增令牌并解绑旧 socket，作废其迟到帧与迟到异步结果。
    this.token += 1;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      if (socket.readyState !== 3) {
        try {
          socket.close();
        } catch {
          // ignore
        }
      }
    }
    // 这些在途请求不会再有响应：清理并让未决命令得到明确断开结果。
    this.cursor.discardPending(this.sessionId ?? undefined);
    this.streamPending.clear();
    this.resolveCommandsDisconnected();
    this.abortHistory();
    this.buffer = [];
    this.buffering = false;
    this.resyncing = false;
    this.resyncTarget = null;
    // 断线后旧 ACK 的重放边界作废；待答请求保留展示，由重连 ACK 的权威态纠正。
    this.extensionUiBoundary = null;

    if (code === CLOSE_UNAUTHORIZED) {
      this.failSession('UNAUTHORIZED', 'Connection closed: unauthorized');
      return;
    }
    this.scheduleReconnect();
  }

  /** 安排重连。未 ready 时重做 subscribe+历史；已 ready 时只发 stream.resume。 */
  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || !this.sessionId) return;
    if (this.attempt >= this.maxAttempts) {
      this.failSession('RECONNECT_EXHAUSTED', 'Reconnect attempts exhausted');
      return;
    }
    this.attempt += 1;
    const delay = Math.min(this.baseDelay * 2 ** (this.attempt - 1), this.maxDelay);
    this.setState({ status: 'reconnecting', sessionId: this.sessionId, attempt: this.attempt });
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.sessionId) return;
      const token = ++this.token;
      try {
        // 仅历史读取成功过（isReady）才用 resume；否则必须重新完成初始订阅与历史读取。
        this.createSocket(token, this.isReady ? 'resume' : 'open');
      } catch {
        this.scheduleReconnect();
      }
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private abortHistory(): void {
    const controller = this.historyAbort;
    this.historyAbort = null;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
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
    try {
      socket.close();
    } catch {
      // ignore
    }
  }

  private resolveCommandsDisconnected(): void {
    for (const [requestId, pending] of this.commandPending) {
      if (pending.kind === 'model') {
        pending.resolve({ requestId, status: 'disconnected' });
        continue;
      }
      if (pending.kind === 'extensionUi') {
        pending.resolve({ requestId, status: 'disconnected' });
        continue;
      }
      pending.resolve({ requestId, sessionId: pending.sessionId, status: 'disconnected' });
    }
    this.commandPending.clear();
  }

  /** 终止当前会话：停止重连、清理资源、拒绝 open 并进入错误状态。 */
  private failSession(code: string, message: string): void {
    this.token += 1;
    this.cancelReconnect();
    this.abortHistory();
    this.closeSocket();
    this.resolveCommandsDisconnected();
    this.streamPending.clear();
    this.cursor.reset(this.sessionId ?? undefined);
    this.buffer = [];
    this.buffering = false;
    this.resyncing = false;
    this.resyncTarget = null;
    this.isReady = false;
    this.resetExtensionUi();
    const sessionId = this.sessionId;
    this.setState({ status: 'error', sessionId, code, message });
    const deferred = this.openDeferred;
    this.openDeferred = null;
    if (deferred) deferred.reject(new SessionConnectionError(code, message));
  }

  private resolveOpen(): void {
    const deferred = this.openDeferred;
    if (!deferred) return;
    this.openDeferred = null;
    deferred.resolve();
  }

  private nextRequestId(): string {
    let id = this.generateRequestId();
    if (!isSafeToken(id, MAX_REQUEST_ID)) {
      fallbackRequestCounter += 1;
      id = `req-${fallbackRequestCounter}`;
    }
    return id;
  }
}
