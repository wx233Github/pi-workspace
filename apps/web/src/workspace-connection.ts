/**
 * 浏览器端单工作区变更订阅控制器（文件、Git 与 Worktree 视图共用）。
 *
 * 每个实例只订阅一个工作区；切换时先释放旧订阅，旧 socket 的迟到帧不通知。
 * 首次订阅用 `workspace.subscribe`，断线或序号缺口只发 `workspace.resume`；
 * `workspace.changed` 按 revision 去重后交付，`workspace.snapshot` 控制帧同样交付
 * （`source: 'snapshot'`）。认证拒绝与不可重试错误终止，只有可重试错误才退避重连。
 *
 * 服务端契约见 `apps/server/src/realtime.ts` 与 `docs/EVENT_PROTOCOL.md`。
 */
import {
  CommandErrorSchema,
  EventEnvelopeSchema,
  MAX_TOKEN_LENGTH,
  PROTOCOL_VERSION,
  WorkspaceChangedPayloadSchema,
  WorkspaceSnapshotPayloadSchema,
  WorkspaceStreamAckDataSchema,
} from '@pi-workspace/protocol';
import { safeToken } from '@pi-workspace/shared';
import type { Clock, ConnectionSocket, SocketFactory } from './session-connection.ts';

/** WebSocket.OPEN 数值，避免引入额外类型依赖。 */
const SOCKET_OPEN = 1;
/** WebSocket.CLOSED 数值。 */
const SOCKET_CLOSED = 3;
/** 应用级关闭码：未认证/会话已撤销。 */
const CLOSE_UNAUTHORIZED = 4401;
/** 默认重连退避参数，与 {@link SessionConnection} 保持一致。 */
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 15000;
const DEFAULT_MAX_ATTEMPTS = 8;

/** 工作区失效原因，与服务端 `workspace.changed.payload.reason` 一致。 */
export type WorkspaceInvalidateReason = 'changed' | 'root-changed' | 'watch-error';

/**
 * 失效通知。
 *
 * `source: 'event'` 来自 `workspace.changed`，带该工作区单调递增的 revision；
 * `source: 'snapshot'` 来自无法续传时的 `workspace.snapshot` 控制帧，没有 revision，
 * 调用方必须整体重取而不是只做增量刷新。
 */
export type WorkspaceInvalidation = {
  reason: WorkspaceInvalidateReason;
  revision?: number;
  source: 'event' | 'snapshot';
};

/** 连接状态；`unsupported` 表示当前平台不支持文件监听，终止且不可重试。 */
export type WorkspaceConnectionStatus =
  | 'idle'
  | 'subscribing'
  | 'live'
  | 'replaying'
  | 'snapshot'
  | 'recovering'
  | 'unsupported'
  | 'stopped';

/** 状态附带的诊断信息；错误码来自服务端命令结果或客户端协议校验。 */
export type WorkspaceStatusDetail = {
  attempt?: number;
  code?: string;
  message?: string;
  retryable?: boolean;
};

/** UI 回调集合；回调异常不影响连接状态机。 */
export type WorkspaceSubscribeHandlers = {
  onInvalidate?: (invalidation: WorkspaceInvalidation) => void;
  onStatus?: (status: WorkspaceConnectionStatus, detail?: WorkspaceStatusDetail) => void;
};

export type WorkspaceConnectionOptions = {
  /** 与现有实时通道相同的 WebSocket 地址（由调用方复用实际地址，不在此推导）。 */
  url: string;
  /** WebSocket 工厂；缺省为浏览器 `WebSocket`。 */
  socketFactory?: SocketFactory;
  /** 重连时钟；缺省为全局 `setTimeout/clearTimeout`。 */
  clock?: Clock;
  /** requestId 生成器；缺省使用 Web Crypto。 */
  generateRequestId?: () => string;
  /** 有界重连退避配置。 */
  reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
};

/** 在途 subscribe / resume 请求。 */
type PendingStream = {
  purpose: 'initial' | 'reconnect' | 'resync';
  lastSequence: number;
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

/**
 * 单工作区变更订阅控制器。
 *
 * @param options 注入的地址、socket 工厂、时钟与 requestId 生成器。
 * @throws {RangeError} `url` 为空时同步抛出。
 */
export class WorkspaceConnection {
  private readonly url: string;
  private readonly socketFactory: SocketFactory;
  private readonly clock: Clock;
  private readonly generateRequestId: () => string;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly maxAttempts: number;

  private workspaceId: string | null = null;
  private handlers: WorkspaceSubscribeHandlers | undefined;
  private currentStatus: WorkspaceConnectionStatus = 'idle';
  private socket: ConnectionSocket | null = null;
  /** 令牌：任何会作废此前异步结果的操作都会自增，旧回调据此忽略。 */
  private token = 0;
  private attempt = 0;
  private reconnectTimer: unknown = null;
  /** 当前事件流的已交付位置；null 表示尚未建立基线。 */
  private cursor: { epoch: string; sequence: number } | null = null;
  /** 同一事件流内已交付的最大 revision，用于抑制重复刷新。 */
  private lastRevision = 0;
  /** replay 模式下需要消费到的终点序号。 */
  private replayTarget: number | null = null;
  private acknowledged = false;
  private disposed = false;
  private readonly pending = new Map<string, PendingStream>();

  constructor(options: WorkspaceConnectionOptions) {
    if (typeof options?.url !== 'string' || options.url.length === 0) {
      throw new RangeError('Invalid workspace connection url');
    }
    this.url = options.url;
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.clock = options.clock ?? defaultClock;
    this.generateRequestId = options.generateRequestId ?? defaultRequestId;
    this.baseDelay = options.reconnect?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelay = options.reconnect?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.maxAttempts = options.reconnect?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** 当前状态快照。 */
  get status(): WorkspaceConnectionStatus {
    return this.currentStatus;
  }

  /**
   * 订阅（或切换）工作区。同一工作区重复调用只更新回调；切换工作区会先释放旧订阅。
   *
   * @throws {RangeError} workspaceId 非法时同步抛出。
   */
  subscribe(workspaceId: string, handlers?: WorkspaceSubscribeHandlers): void {
    if (!safeToken(MAX_TOKEN_LENGTH).safeParse(workspaceId).success) {
      throw new RangeError('Invalid workspace id');
    }
    if (
      workspaceId === this.workspaceId
      && !this.disposed
      && this.currentStatus !== 'stopped'
      && this.currentStatus !== 'unsupported'
      && this.currentStatus !== 'idle'
    ) {
      this.handlers = handlers;
      return;
    }

    this.resetSession();
    this.disposed = false;
    this.workspaceId = workspaceId;
    this.handlers = handlers;

    const token = ++this.token;
    this.setStatus('subscribing');
    try {
      this.createSocket(token, 'subscribe');
    } catch {
      this.stopWith('stopped', { code: 'SOCKET_ERROR', message: 'Failed to create WebSocket', retryable: false });
    }
  }

  /** 释放订阅与本地资源；迟到 socket 事件不再通知。 */
  dispose(): void {
    if (this.disposed) return;
    this.resetSession();
    this.workspaceId = null;
    this.disposed = true;
    this.setStatus('stopped');
  }

  // —— 内部实现 ——

  /** 结束当前订阅：自增令牌作废旧回调，取消定时器、关闭 socket、清空在途请求。 */
  private resetSession(): void {
    this.token += 1;
    this.cancelReconnect();
    this.closeSocket();
    this.pending.clear();
    this.cursor = null;
    this.lastRevision = 0;
    this.replayTarget = null;
    this.acknowledged = false;
    this.attempt = 0;
  }

  private setStatus(status: WorkspaceConnectionStatus, detail?: WorkspaceStatusDetail): void {
    this.currentStatus = status;
    try {
      this.handlers?.onStatus?.(status, detail);
    } catch {
      // UI 回调异常不得影响连接状态机。
    }
  }

  private emitInvalidate(invalidation: WorkspaceInvalidation): void {
    try {
      this.handlers?.onInvalidate?.(invalidation);
    } catch {
      // 单个消费方的异常不影响后续通知。
    }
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

  /** 创建 socket 并绑定回调；回调携带令牌，令牌变化后一律忽略。 */
  private createSocket(token: number, kind: 'subscribe' | 'resume'): void {
    const socket = this.socketFactory(this.url);
    this.socket = socket;
    socket.onopen = () => {
      if (token !== this.token) return;
      if (kind === 'resume') this.sendResume('reconnect');
      else this.sendSubscribe();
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

  private sendSubscribe(): void {
    const workspaceId = this.workspaceId;
    if (!workspaceId) return;
    const requestId = this.nextRequestId();
    this.pending.set(requestId, { purpose: 'initial', lastSequence: 0 });
    const sent = this.sendCommand({
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      type: 'workspace.subscribe',
      workspaceId,
      payload: {},
    });
    if (!sent) this.handleTransportClosed(null);
  }

  private sendResume(purpose: 'reconnect' | 'resync'): void {
    const workspaceId = this.workspaceId;
    if (!workspaceId) return;
    const lastSequence = this.cursor?.sequence ?? 0;
    const requestId = this.nextRequestId();
    this.pending.set(requestId, { purpose, lastSequence });
    const sent = this.sendCommand({
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      type: 'workspace.resume',
      workspaceId,
      payload: {
        lastSequence,
        ...(this.cursor === null ? {} : { epoch: this.cursor.epoch }),
      },
    });
    if (!sent) this.handleTransportClosed(null);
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
      this.handleCommandError(raw.error);
      return;
    }
    if (raw.ok !== true) {
      this.failProtocol('Invalid command result');
      return;
    }
    const parsed = WorkspaceStreamAckDataSchema.safeParse(raw.data);
    if (!parsed.success) {
      this.failProtocol('Invalid stream acknowledgement');
      return;
    }
    const ack = parsed.data;
    if (ack.workspaceId !== this.workspaceId) {
      this.failProtocol('Acknowledgement workspace mismatch');
      return;
    }
    this.attempt = 0;
    this.acknowledged = true;

    if (ack.mode === 'snapshot') {
      // 游标交给随后的 workspace.snapshot 控制帧提交。
      this.replayTarget = null;
      this.setStatus('snapshot');
      return;
    }
    if (ack.mode === 'live') {
      this.cursor = { epoch: ack.epoch, sequence: ack.latestSequence };
      this.replayTarget = null;
      this.setStatus('live');
      return;
    }
    // replay：基线停在请求点，等待重放事件逐条推进，避免把重放事件误判为重复。
    this.cursor = { epoch: ack.epoch, sequence: pending.lastSequence };
    if (pending.lastSequence >= ack.latestSequence) {
      this.replayTarget = null;
      this.setStatus('live');
      return;
    }
    this.replayTarget = ack.latestSequence;
    this.setStatus(pending.purpose === 'resync' ? 'recovering' : 'replaying');
  }

  /** 命令错误分类：平台不支持直接终止，可重试错误退避重连，其余明确终止。 */
  private handleCommandError(raw: unknown): void {
    const parsed = CommandErrorSchema.safeParse(raw);
    if (!parsed.success) {
      this.failProtocol('Invalid error result');
      return;
    }
    const error = parsed.data;
    if (error.code === 'UNSUPPORTED_PLATFORM') {
      this.stopWith('unsupported', {
        code: error.code,
        message: error.message,
        retryable: false,
      });
      return;
    }
    if (error.retryable) {
      this.scheduleReconnect({ code: error.code, message: error.message, retryable: true });
      return;
    }
    this.stopWith('stopped', {
      code: error.code,
      message: error.message,
      retryable: false,
    });
  }

  private handleEvent(raw: unknown): void {
    const parsed = EventEnvelopeSchema.safeParse(raw);
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.workspaceId !== this.workspaceId) return; // 其它工作区/旧帧
    if (event.type === 'workspace.snapshot') {
      this.handleSnapshotEvent(event.payload);
      return;
    }
    if (event.type !== 'workspace.changed') return;

    const payload = WorkspaceChangedPayloadSchema.safeParse(event.payload);
    if (!payload.success) return;
    if (this.cursor === null) {
      this.requestResync();
      return;
    }
    // 同一条事件重复到达：不推进、不通知。
    if (event.sequence <= this.cursor.sequence) return;
    // 序号缺口：丢弃本条，改用 resume 补齐，避免游标越过未交付事件。
    if (event.sequence > this.cursor.sequence + 1) {
      this.requestResync();
      return;
    }
    this.cursor.sequence = event.sequence;

    const { revision, reason } = payload.data;
    if (revision <= this.lastRevision) return;
    this.lastRevision = revision;
    this.emitInvalidate({ reason, revision, source: 'event' });
    if (reason !== 'changed') {
      // 根变更或监听错误会让服务端停止并作废当前流。用旧 epoch resume，
      // 服务端会返回新快照；直接 subscribe 会落到 live，无法确认期间是否漏事件。
      this.handleTransportClosed(null);
      return;
    }
    this.maybeFinishReplay();
  }

  /** 快照控制帧：对齐到新纪元并整体重取；新纪元的 revision 从零重新计数。 */
  private handleSnapshotEvent(rawPayload: unknown): void {
    const payload = WorkspaceSnapshotPayloadSchema.safeParse(rawPayload);
    if (!payload.success) {
      this.failProtocol('Invalid workspace snapshot');
      return;
    }
    const { epoch, latestSequence } = payload.data;
    const epochChanged = this.cursor === null || this.cursor.epoch !== epoch;
    this.cursor = { epoch, sequence: latestSequence };
    if (epochChanged) this.lastRevision = 0;
    this.replayTarget = null;
    this.acknowledged = true;
    this.setStatus('live');
    this.emitInvalidate({ reason: 'changed', source: 'snapshot' });
  }

  /** 缺口恢复：只发一次 resume，避免重复风暴。 */
  private requestResync(): void {
    if (this.pending.size > 0) return;
    if (this.socket === null || this.socket.readyState !== SOCKET_OPEN) {
      this.handleTransportClosed(null);
      return;
    }
    this.setStatus('recovering');
    this.sendResume('resync');
  }

  /** 重放推进到 ACK 的终点后结束恢复并回到 live。 */
  private maybeFinishReplay(): void {
    if (this.replayTarget === null || this.cursor === null) return;
    if (this.cursor.sequence < this.replayTarget) return;
    this.replayTarget = null;
    this.setStatus('live');
  }

  /** 统一的断线处理：作废旧 socket，认证拒绝终止，其余安排有界重连。 */
  private handleTransportClosed(code: number | null): void {
    this.token += 1;
    this.closeSocket();
    this.pending.clear();
    this.replayTarget = null;
    if (this.disposed || this.workspaceId === null) return;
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

  /** 安排重连；已确认过订阅时用 resume，否则重新完成首次订阅。 */
  private scheduleReconnect(detail?: WorkspaceStatusDetail): void {
    if (this.reconnectTimer !== null || this.workspaceId === null || this.disposed) return;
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
    this.setStatus('recovering', { attempt: this.attempt, ...detail });
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.workspaceId === null || this.disposed) return;
      const token = ++this.token;
      try {
        this.createSocket(token, this.acknowledged ? 'resume' : 'subscribe');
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

  /** 终止当前订阅：停止重连、清理资源并进入终止状态。 */
  private stopWith(status: 'stopped' | 'unsupported', detail?: WorkspaceStatusDetail): void {
    this.token += 1;
    this.cancelReconnect();
    this.closeSocket();
    this.pending.clear();
    this.replayTarget = null;
    this.acknowledged = false;
    this.setStatus(status, detail);
  }

  private failProtocol(message: string): void {
    this.stopWith('stopped', { code: 'PROTOCOL_ERROR', message, retryable: false });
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
