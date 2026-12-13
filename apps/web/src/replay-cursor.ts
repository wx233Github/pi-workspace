/**
 * 浏览器端实时事件回放游标（纯逻辑，无 DOM、无依赖）。
 *
 * 一条 WebSocket 连接可同时订阅多个会话，服务端事件按会话各自递增 sequence。
 * 本模块按 sessionId 维护游标，消费 stream.subscribe / stream.resume 的 ACK
 * 与随后到达的事件，保证：
 * - 按会话隔离，互不干扰；
 * - 同纪元内拒绝重复 sequence、检测 sequence 缺口（缺口不推进游标）；
 * - 纪元（epoch）切换时用 runtime.snapshot 重新对齐，快照序号可等于或低于旧纪元；
 * - 断线/缺口只允许重新发送 stream.resume，绝不自动重发 agent.prompt。
 *
 * 服务端语义参见 `apps/server/src/realtime.ts` 与 `docs/EVENT_PROTOCOL.md`。
 */
import { StreamAckDataSchema, EventEnvelopeSchema, CommandErrorSchema } from '@pi-workspace/protocol';
import { safeToken } from '@pi-workspace/shared';

/** 事件流模式，与 realtime.ts 的 ACK `data.mode` 一致。 */
export type StreamMode = 'live' | 'replay' | 'snapshot';

/** 单个会话已确认消费到的位置；`epoch` 为 null 表示尚未建立基线。 */
export type CursorPosition = {
  sessionId: string;
  epoch: string | null;
  sequence: number;
};

/** 浏览器应发送的 stream.subscribe / stream.resume 命令信封。 */
export type StreamCommand = {
  protocolVersion: 1;
  requestId: string;
  type: 'stream.subscribe' | 'stream.resume';
  sessionId: string;
  payload: { lastSequence?: number; epoch?: string };
};

/** ACK 处理结果。 */
export type AckOutcome =
  | {
      kind: 'ack';
      requestId: string;
      sessionId: string;
      mode: StreamMode;
      epoch: string;
      latestSequence: number;
    }
  | { kind: 'error'; requestId: string; code: string; message: string; retryable: boolean }
  | { kind: 'invalid'; reason: string };

/** 事件处理结果。 */
export type EventOutcome =
  | { kind: 'applied'; sessionId: string; sequence: number; epoch: string; type: string }
  | { kind: 'duplicate'; sessionId: string; sequence: number; epoch: string }
  | { kind: 'gap'; sessionId: string; epoch: string; expected: number; received: number }
  | { kind: 'snapshot'; sessionId: string; epoch: string; sequence: number; rolledOver: boolean }
  | { kind: 'invalid'; reason: string };

/** 已发出但尚未收到 ACK 的订阅请求，用于把 ACK 关联回会话与请求点。 */
type PendingRequest = {
  requestId: string;
  sessionId: string;
  type: 'stream.subscribe' | 'stream.resume';
  lastSequence: number;
  epoch?: string;
};

let requestCounter = 0;

/** 生成默认 requestId：优先用 Web Crypto，回退到进程内自增。 */
function defaultRequestId(): string {
  const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID();
  requestCounter += 1;
  return `req-${requestCounter}`;
}

/** 纯对象判定（拒绝数组、null 与类实例）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SAFE_REQUEST_ID = safeToken(128);
const SAFE_SESSION_ID = safeToken(64);

/** 合法序号：非负安全整数（服务端从 1 开始，快照可以为 0）。 */
function isSafeSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 会话作用域的实时回放游标。
 *
 * @param generateRequestId 可选 requestId 生成器，默认使用 Web Crypto，便于测试注入确定性 ID。
 */
export class ReplayCursor {
  private readonly cursors = new Map<string, CursorPosition>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly generateRequestId: () => string;

  constructor(generateRequestId?: () => string) {
    this.generateRequestId = generateRequestId ?? defaultRequestId;
  }

  /**
   * 构造 stream.subscribe 命令并登记待确认请求。
   * 新订阅以服务端当前游标为基线，不重放历史。
   *
   * @throws {RangeError} sessionId 或 requestId 非法时抛出。
   */
  subscribe(sessionId: string, requestId?: string): StreamCommand {
    const resolvedRequestId = this.resolveRequestId(requestId);
    this.assertSessionId(sessionId);
    this.pending.set(resolvedRequestId, {
      requestId: resolvedRequestId,
      sessionId,
      type: 'stream.subscribe',
      lastSequence: 0,
    });
    return {
      protocolVersion: 1,
      requestId: resolvedRequestId,
      type: 'stream.subscribe',
      sessionId,
      payload: {},
    };
  }

  /**
   * 构造 stream.resume 命令，从当前游标（无游标则从 0）续传。
   * 这是检测到缺口或断线后的唯一恢复入口，只补事件，不重发 Prompt。
   *
   * @throws {RangeError} sessionId 或 requestId 非法时抛出。
   */
  resume(sessionId: string, requestId?: string): StreamCommand {
    const resolvedRequestId = this.resolveRequestId(requestId);
    this.assertSessionId(sessionId);
    const position = this.cursors.get(sessionId);
    const lastSequence = position ? position.sequence : 0;
    const epoch = position?.epoch ?? undefined;
    this.pending.set(resolvedRequestId, {
      requestId: resolvedRequestId,
      sessionId,
      type: 'stream.resume',
      lastSequence,
      ...(epoch === undefined ? {} : { epoch }),
    });
    return {
      protocolVersion: 1,
      requestId: resolvedRequestId,
      type: 'stream.resume',
      sessionId,
      payload: { lastSequence, ...(epoch === undefined ? {} : { epoch }) },
    };
  }

  /**
   * 处理服务端 ACK：校验结构，并按模式建立/保留基线。
   * 关键约束：replay 模式下 ACK 不推进游标，只把基线钉在请求时的 lastSequence，
   * 随后的重放事件才逐条推进，避免把重放事件误判为重复。
   */
  handleAck(raw: unknown): AckOutcome {
    if (!isPlainObject(raw)) return { kind: 'invalid', reason: 'ACK 必须是对象' };
    const parsedRequestId = SAFE_REQUEST_ID.safeParse(raw.requestId);
    if (!parsedRequestId.success) return { kind: 'invalid', reason: 'ACK requestId 非法' };
    // 后续映射、回传一律使用解析后的字符串，跨线输入不再以 unknown 参与。
    const requestId = parsedRequestId.data;
    const pending = this.pending.get(requestId);
    if (!pending) return { kind: 'invalid', reason: '未知的 requestId' };
    const fail = (reason: string): AckOutcome => {
      this.pending.delete(requestId);
      return { kind: 'invalid', reason };
    };

    if (raw.ok === false) {
      const parsed = CommandErrorSchema.safeParse(raw.error);
      if (!parsed.success) {
        return fail('ACK 错误结构非法');
      }
      this.pending.delete(requestId);
      return {
        kind: 'error',
        requestId,
        code: parsed.data.code,
        message: parsed.data.message,
        retryable: parsed.data.retryable,
      };
    }
    if (raw.ok !== true) return fail('ACK ok 字段非法');

    const parsed = StreamAckDataSchema.safeParse(raw.data);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      if (issues.some((issue) => issue.path[0] === 'sessionId')) return fail('ACK sessionId 不匹配');
      if (issues.some((issue) => issue.path[0] === 'mode')) return fail('ACK mode 非法');
      if (issues.some((issue) => issue.path[0] === 'epoch')) return fail('ACK epoch 非法');
      if (issues.some((issue) => issue.path[0] === 'latestSequence')) return fail('ACK latestSequence 非法');
      return fail('ACK data 非法');
    }
    const { sessionId, mode, epoch, latestSequence } = parsed.data;
    if (sessionId !== pending.sessionId) return fail('ACK sessionId 不匹配');

    if (mode === 'live') {
      // 无历史可重放：以当前最新序号作为基线，下一条事件应为 latestSequence + 1。
      this.cursors.set(sessionId, { sessionId, epoch, sequence: latestSequence });
    } else if (mode === 'replay') {
      // 不消费事件：基线停在请求点，等待重放事件推进。
      this.cursors.set(sessionId, { sessionId, epoch, sequence: pending.lastSequence });
    }
    // snapshot：不改动游标，交给随后的 runtime.snapshot 提交（可能伴随纪元切换）。

    this.pending.delete(requestId);
    return { kind: 'ack', requestId, sessionId, mode, epoch, latestSequence };
  }

  /**
   * 处理单条服务端事件：校验协议信封，区分普通事件与快照，按会话游标判定。
   * 缺口时游标不推进，返回 `gap`，调用方应改用 `resume()` 补齐而非重发 Prompt。
   */
  handleEvent(raw: unknown): EventOutcome {
    if (!isPlainObject(raw)) return { kind: 'invalid', reason: '事件必须是对象' };
    const parsed = EventEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      if (issues.some((issue) => issue.path[0] === 'protocolVersion')) {
        return { kind: 'invalid', reason: '协议版本不匹配' };
      }
      if (issues.some((issue) => issue.path[0] === 'type')) return { kind: 'invalid', reason: '事件 type 非法' };
      if (issues.some((issue) => issue.path[0] === 'sequence')) {
        return { kind: 'invalid', reason: '事件 sequence 非法' };
      }
      if (issues.some((issue) => issue.path[0] === 'sessionId')) {
        return { kind: 'invalid', reason: '事件 sessionId 非法' };
      }
      return { kind: 'invalid', reason: '事件信封结构非法' };
    }
    const { type, sequence, sessionId } = parsed.data;
    // 游标按会话隔离，事件必须带合法 sessionId 才能定位。
    if (sessionId === undefined || !SAFE_SESSION_ID.safeParse(sessionId).success) {
      return { kind: 'invalid', reason: '事件 sessionId 非法' };
    }

    if (type === 'runtime.snapshot') return this.applySnapshot(sessionId, raw.payload);

    const position = this.cursors.get(sessionId);
    if (!position || position.epoch === null) return { kind: 'invalid', reason: '会话缺少基线游标' };
    if (sequence <= position.sequence) {
      return { kind: 'duplicate', sessionId, sequence, epoch: position.epoch };
    }
    const expected = position.sequence + 1;
    if (sequence > expected) {
      return { kind: 'gap', sessionId, epoch: position.epoch, expected, received: sequence };
    }
    position.sequence = sequence;
    return { kind: 'applied', sessionId, sequence, epoch: position.epoch, type };
  }

  /**
   * 统一入口：按是否存在 `eventId` 区分事件与 ACK，方便挂在 WebSocket onmessage 上。
   */
  handle(raw: unknown): AckOutcome | EventOutcome {
    if (!isPlainObject(raw)) return { kind: 'invalid', reason: '消息必须是对象' };
    return 'eventId' in raw ? this.handleEvent(raw) : this.handleAck(raw);
  }

  /** 返回某会话游标副本；未知会话返回 undefined。 */
  position(sessionId: string): CursorPosition | undefined {
    const position = this.cursors.get(sessionId);
    return position ? { ...position } : undefined;
  }

  /** 返回全部会话游标副本。 */
  positions(): CursorPosition[] {
    return [...this.cursors.values()].map((position) => ({ ...position }));
  }

  /**
   * 丢弃某会话（或全部）尚未 ACK 的订阅请求，但保留已消费游标。
   * 连接断开时这些请求不会再有响应，及时移除避免长期占用映射。
   */
  discardPending(sessionId?: string): void {
    if (sessionId === undefined) {
      this.pending.clear();
      return;
    }
    for (const [requestId, pending] of this.pending) {
      if (pending.sessionId === sessionId) this.pending.delete(requestId);
    }
  }

  /**
   * 清除某会话（或全部）的游标与在途请求；用于登出、切会话或关闭时彻底重置本地状态。
   */
  reset(sessionId?: string): void {
    if (sessionId === undefined) {
      this.cursors.clear();
      this.pending.clear();
      return;
    }
    this.cursors.delete(sessionId);
    this.discardPending(sessionId);
  }

  private resolveRequestId(requestId?: string): string {
    const resolved = requestId ?? this.generateRequestId();
    if (!SAFE_REQUEST_ID.safeParse(resolved).success) throw new RangeError('Invalid request id');
    return resolved;
  }

  private assertSessionId(sessionId: unknown): void {
    if (!SAFE_SESSION_ID.safeParse(sessionId).success) throw new RangeError('Invalid session id');
  }

  /**
   * 应用快照。纪元相同只能前进（相等或更高，更低视为重复）；
   * 纪元切换（含首次建立）接受相同或更低的 sequence，与「服务重启后序号归零」一致。
   */
  private applySnapshot(sessionId: string, payload: unknown): EventOutcome {
    if (!isPlainObject(payload)) return { kind: 'invalid', reason: 'snapshot payload 非法' };
    const latestSequence = payload.latestSequence;
    if (!isSafeSequence(latestSequence)) return { kind: 'invalid', reason: 'snapshot latestSequence 非法' };
    const epoch = payload.epoch;
    if (typeof epoch !== 'string' || !SAFE_SESSION_ID.safeParse(epoch).success) {
      return { kind: 'invalid', reason: 'snapshot epoch 非法' };
    }

    const position = this.cursors.get(sessionId);
    if (position && position.epoch === epoch) {
      if (latestSequence < position.sequence) {
        return { kind: 'duplicate', sessionId, sequence: latestSequence, epoch };
      }
      position.sequence = latestSequence;
      return { kind: 'snapshot', sessionId, epoch, sequence: latestSequence, rolledOver: false };
    }
    const rolledOver = position !== undefined && position.epoch !== null;
    this.cursors.set(sessionId, { sessionId, epoch, sequence: latestSequence });
    return { kind: 'snapshot', sessionId, epoch, sequence: latestSequence, rolledOver };
  }
}
