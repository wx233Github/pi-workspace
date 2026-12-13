import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  AgentAbortPayloadSchema,
  AgentSetModelAckDataSchema,
  AgentSetModelPayloadSchema,
  AgentTextPayloadSchema,
  CommandEnvelopeSchema,
  ExtensionUiRequestSchema,
  ExtensionUiResponseSchema,
  RuntimeProjectionSchema,
  RuntimeUpdatedPayloadSchema,
  TerminalAttachAckDataSchema,
  TerminalAttachPayloadSchema,
  TerminalCloseAckDataSchema,
  TerminalClosePayloadSchema,
  TerminalCommandEnvelopeSchema,
  TerminalCreateAckDataSchema,
  TerminalCreatePayloadSchema,
  TerminalDetachAckDataSchema,
  TerminalDetachPayloadSchema,
  TerminalEventEnvelopeSchema,
  TerminalExitPayloadSchema,
  TerminalInputAckDataSchema,
  TerminalInputPayloadSchema,
  TerminalListAckDataSchema,
  TerminalListPayloadSchema,
  TerminalOutputPayloadSchema,
  TerminalGapPayloadSchema,
  TerminalResizeAckDataSchema,
  TerminalResizePayloadSchema,
  TERMINAL_COMMAND_TYPES,
  MAX_COMMAND_BYTES,
  MAX_REQUEST_ID_LENGTH,
  PROTOCOL_VERSION,
  StreamPayloadSchema,
  WORKSPACE_COMMAND_TYPES,
  WorkspaceCommandEnvelopeSchema,
  WorkspaceStreamPayloadSchema,
  type EventEnvelope,
  type ExtensionUiRequest,
  type ExtensionUiResponse,
  type RuntimeProjection,
} from '@pi-workspace/protocol';
import { and, eq } from 'drizzle-orm';
import { safeToken } from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { EventJournal } from './event-journal.ts';
import { FileWatchError, FileWatchService, type WorkspaceInvalidation } from './file-watch.ts';
import { findSession, toSessionDto } from './session-http.ts';
import { projects, workspaces, type StorageDatabase } from './storage.ts';
import { TerminalError, TerminalService, type TerminalEvent } from './terminal-service.ts';
import type { TextExecutionCoordinator } from './text-execution-coordinator.ts';
import { toRuntimeProjection, type TextSessionState } from './adapters/pi/text-session.ts';

/** 单条客户端命令最大字节数，超限直接拒绝，避免解析超大报文。 */
export const REALTIME_MAX_MESSAGE_BYTES = MAX_COMMAND_BYTES;
/** 单连接最多订阅的会话数，防止单连接占满内存。 */
const MAX_SESSIONS_PER_CONNECTION = 16;
/** 单连接最多订阅的工作区数；工作区监听持有内核资源，配额比会话更紧。 */
const MAX_WORKSPACES_PER_CONNECTION = 8;
/** 单连接允许积压的未发送字节；超过即视为慢客户端并断开（背压）。 */
const MAX_BUFFERED_BYTES = 1 << 20; // 1 MiB
/** 默认每会话事件日志容量；超出窗口的恢复请求改发快照。 */
const DEFAULT_JOURNAL_CAPACITY = 256;

/** 快照投影失败时的固定日志：不含模型、统计或 SDK 原文。 */
const RUNTIME_PROJECTION_WARNING = 'Realtime runtime projection failed';
/** 待答快照读取或校验失败时的固定日志：不含请求标题、选项或用户输入。 */
const EXTENSION_UI_SNAPSHOT_WARNING = 'Realtime extension UI snapshot failed';

/**
 * 把协调器只读状态投影为协议白名单字段。
 *
 * 统计维度非法时整体省略（客户端按 unknown 处理）并记固定日志，不向客户端透出原始对象。
 */
function toSafeRuntimeProjection(state: TextSessionState): RuntimeProjection | undefined {
  const parsed = RuntimeProjectionSchema.safeParse(toRuntimeProjection(state));
  if (!parsed.success) {
    console.warn(RUNTIME_PROJECTION_WARNING);
    return undefined;
  }
  return parsed.data;
}
/** WebSocket.OPEN 的数值；避免为类型引入额外运行时依赖。 */
const WS_OPEN = 1;
/** 应用级关闭码：未认证/会话已撤销。 */
const CLOSE_UNAUTHORIZED = 4401;
/** 应用级关闭码：慢客户端背压。 */
const CLOSE_SLOW_CONSUMER = 1013;

/** 已定型的实时事件（不含序号）；序号由有界日志追加时分配。 */
type EventValue = Omit<EventEnvelope, 'sequence'>;

type JournalEntry = { sequence: number; value: EventValue };

type PublishInput = {
  type: string;
  payload?: unknown;
  projectId?: string;
  workspaceId?: string;
  taskId?: string;
};

/** 每个会话一条事件流：有界日志 + 同进程内的同步订阅通知。 */
class SessionStream {
  private readonly journal: EventJournal<EventValue>;
  private readonly listeners = new Set<(entry: JournalEntry) => void>();

  constructor(capacity: number) {
    this.journal = new EventJournal(capacity);
  }

  get cursor(): { epoch: string; sequence: number } {
    return this.journal.cursor;
  }

  /** 回放游标之后的完整历史；无法完整回放时返回 null（需快照）。 */
  replay(after: { epoch: string; sequence: number }): JournalEntry[] | null {
    return this.journal.replay(after);
  }

  /** 订阅后续事件，返回解绑函数。 */
  subscribe(listener: (entry: JournalEntry) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 追加事件并同步通知所有订阅者；单个订阅者异常不影响其他订阅者。 */
  publish(value: EventValue): JournalEntry {
    const entry = this.journal.append(value);
    for (const listener of [...this.listeners]) {
      try {
        listener(entry);
      } catch {
        // 事件消费方的错误不向发布方传播，避免拖垮其他连接。
      }
    }
    return entry;
  }
}

/**
 * 实时事件中枢：按会话维护有界事件流。
 * Agent 运行时（后续接入）通过 publish 推送应用事件；WebSocket 连接只订阅与回放。
 */
export class RealtimeHub {
  private readonly machineId: string;
  private readonly journalCapacity: number;
  private readonly streams = new Map<string, SessionStream>();

  constructor(options: { machineId: string; journalCapacity?: number }) {
    const capacity = options.journalCapacity ?? DEFAULT_JOURNAL_CAPACITY;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid journal capacity');
    this.machineId = options.machineId;
    this.journalCapacity = capacity;
  }

  /** 取得（必要时创建）某会话的事件流。 */
  stream(sessionId: string): SessionStream {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 64) {
      throw new RangeError('Invalid session id');
    }
    let stream = this.streams.get(sessionId);
    if (!stream) {
      stream = new SessionStream(this.journalCapacity);
      this.streams.set(sessionId, stream);
    }
    return stream;
  }

  /** 发布一条会话事件并分配流内序号。 */
  publish(sessionId: string, input: PublishInput): JournalEntry {
    if (typeof input.type !== 'string' || input.type.length === 0 || input.type.length > 128) {
      throw new RangeError('Invalid event type');
    }
    const event: EventValue = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: randomUUID(),
      type: input.type,
      timestamp: Date.now(),
      machineId: this.machineId,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      sessionId,
      payload: input.payload ?? null,
    };
    return this.stream(sessionId).publish(event);
  }
}

/** 每个工作区一条事件流：有界日志 + 订阅通知；与 session 流互不干扰。 */
class WorkspaceStream {
  private readonly journal: EventJournal<EventValue>;
  private readonly listeners = new Set<(entry: JournalEntry) => void>();

  constructor(capacity: number) {
    this.journal = new EventJournal(capacity);
  }

  get cursor(): { epoch: string; sequence: number } {
    return this.journal.cursor;
  }

  replay(after: { epoch: string; sequence: number }): JournalEntry[] | null {
    return this.journal.replay(after);
  }

  subscribe(listener: (entry: JournalEntry) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(value: EventValue): JournalEntry {
    const entry = this.journal.append(value);
    for (const listener of [...this.listeners]) {
      try {
        listener(entry);
      } catch {
        // 单个订阅方异常不影响其他连接。
      }
    }
    return entry;
  }
}

/**
 * 工作区级事件中枢：按 workspaceId 维护独立事件流。
 *
 * 与 Agent 事件共用信封形状，但不使用 `sessionId`：一个工作区可能同时被多个
 * Session 与多个浏览器标签观察，事件归属只有工作区这一层。
 */
export class WorkspaceRealtime {
  private readonly machineId: string;
  private readonly projectIdByWorkspace: (workspaceId: string) => string | undefined;
  private readonly journalCapacity: number;
  private readonly streams = new Map<string, WorkspaceStream>();
  /**
   * 已失效的工作区：监听已停止（最后一个订阅者离开、root-changed、watch-error），
   * 期间发生的变更没有任何事件记录，因此后续 resume 不得声称可续传。
   */
  private readonly stale = new Set<string>();

  constructor(options: {
    machineId: string;
    journalCapacity?: number;
    projectIdByWorkspace?: (workspaceId: string) => string | undefined;
  }) {
    this.machineId = options.machineId;
    this.journalCapacity = options.journalCapacity ?? DEFAULT_JOURNAL_CAPACITY;
    this.projectIdByWorkspace = options.projectIdByWorkspace ?? (() => undefined);
  }

  /** 取得（必要时创建）某工作区的事件流。 */
  stream(workspaceId: string): WorkspaceStream {
    let stream = this.streams.get(workspaceId);
    if (!stream) {
      stream = new WorkspaceStream(this.journalCapacity);
      this.streams.set(workspaceId, stream);
    }
    return stream;
  }

  /** 是否存在该工作区的事件流。 */
  has(workspaceId: string): boolean {
    return this.streams.has(workspaceId);
  }

  /**
   * 判断本次订阅能否从历史续传。
   *
   * 不能续传的情形一律走快照：本进程从未观察过该工作区、监听已停止（期间变更无记录）、
   * 客户端 epoch 不再匹配（进程重启或流被重置）。"没有可回放事件"不等于"状态是最新的"。
   *
   * @param workspaceId 工作区 ID。
   * @param epoch 客户端持有的 epoch；缺省表示未提供。
   * @returns 可续传时返回 true。
   */
  canResume(workspaceId: string, epoch: string | undefined): boolean {
    if (!this.streams.has(workspaceId)) return false;
    if (this.stale.has(workspaceId)) return false;
    const stream = this.stream(workspaceId);
    return epoch === undefined || epoch === stream.cursor.epoch;
  }

  /** 该工作区是否处于"监听已停止、期间变更无记录"的失效态。 */
  isStale(workspaceId: string): boolean {
    return this.stale.has(workspaceId);
  }

  /** 工作区重新被观察：清除失效标记，此后从新流的游标开始记录。 */
  markFresh(workspaceId: string): void {
    this.stale.delete(workspaceId);
  }

  /**
   * 标记工作区监听已停止。
   *
   * 丢弃旧流并换新 epoch：此后任何带旧 epoch 的 resume 都必然判为不可续传，
   * 即使客户端手里缓存了过期的 unsubscribe 也不会复用已停服务。
   */
  markStale(workspaceId: string): void {
    this.stale.add(workspaceId);
    this.streams.delete(workspaceId);
  }

  /** 发布工作区失效事件并分配流内序号；根变更等失效原因同时标记失效。 */
  publishInvalidation(event: WorkspaceInvalidation): JournalEntry {
    const payload = { revision: event.revision, reason: event.reason };
    const entry = this.stream(event.workspaceId).publish({
      protocolVersion: PROTOCOL_VERSION,
      eventId: randomUUID(),
      type: 'workspace.changed',
      timestamp: Date.now(),
      machineId: this.machineId,
      workspaceId: event.workspaceId,
      ...(this.projectIdByWorkspace(event.workspaceId) === undefined
        ? {}
        : { projectId: this.projectIdByWorkspace(event.workspaceId) }),
      payload,
    });
    // 监听已停止的两种原因：发完这一帧就让流失效，后续订阅必须走快照。
    if (event.reason !== 'changed') this.markStale(event.workspaceId);
    return entry;
  }
}

/**
 * 扩展 UI 实时注册端口：每个 Pi 会话一个桥时由宿主实现。
 *
 * Realtime 只负责鉴权、归属与协议校验；端口负责定位该会话的桥并转交响应。
 * 两个方法都必须同步返回，保证待答快照与事件游标在同一帧内读取。
 */
export interface ExtensionUiPort {
  /** 会话当前待答交互的独立副本；该会话没有桥或没有待答请求时返回 undefined。 */
  snapshot(sessionId: string): ExtensionUiRequest | undefined;
  /**
   * 提交已通过 `ExtensionUiResponseSchema` 校验的响应。
   *
   * @returns 请求仍待答且 method/requestId 匹配时为 true；已结算或不属于该会话为 false。
   */
  respond(sessionId: string, response: ExtensionUiResponse): boolean;
}

export type RealtimeHttpOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID。 */
  machineId: string;
  /** 管理员认证判定，与 HTTP 守卫复用同一实现。 */
  authorize: AdminAuthGuard['authorize'];
  /** 已规范化的外部 Origin，升级前与异步发送前都需严格相等。 */
  allowedOrigin: string;
  /** 每会话事件日志容量，默认 256。 */
  journalCapacity?: number;
  /**
   * 可选：用实时中枢构造纯文本执行协调器。仅在注入后启用 agent.prompt / agent.abort；
   * 未注入时这两类命令保持不支持，避免在未接线时意外执行。
   */
  createCoordinator?: (hub: RealtimeHub) => TextExecutionCoordinator;
  /**
   * 关闭时给在途执行的宽限期（毫秒）。
   *
   * 缺省或 0 表示立即中止，保持既有调用语义；生产入口注入部署配置值。
   */
  shutdownGraceMs?: number;
  /** 工作区文件监听；未注入时创建默认实例，并在应用关闭时释放。 */
  createWatchService?: () => FileWatchService;
  /** PTY 终端服务；未注入时每个 Fastify 实例创建一个，并在关闭时回收所有子进程。 */
  createTerminalService?: () => TerminalService;
  /**
   * 扩展 UI 端口。未注入时不提供待答快照（ACK 省略 `extensionUi`），
   * 且 `extension.uiRespond` 作为不支持的命令处理。
   */
  extensionUi?: ExtensionUiPort;
};

/**
 * 工作区归属校验：工作区必须存在且属于本机 Machine。
 *
 * 未知工作区与别台机器的工作区返回同一个结果，避免据此枚举资源 ID。
 */
async function findWorkspaceRoot(
  db: StorageDatabase,
  machineId: string,
  workspaceId: string,
): Promise<{ id: string; path: string; projectId: string } | undefined> {
  const rows = await db
    .select({ id: workspaces.id, path: workspaces.path, projectId: workspaces.projectId })
    .from(workspaces)
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(and(eq(workspaces.id, workspaceId), eq(projects.machineId, machineId)))
    .limit(1);
  return rows[0];
}

type ParsedCommand =
  | {
    ok: true;
    requestId: string;
    type: string;
    sessionId: string;
    payload: unknown;
  }
  | { ok: false; requestId: string; code: string; message: string };

/** 粗略判定是否为工作区命令；只看顶层字段，不承担格式校验。 */
function isWorkspaceCommand(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if ('workspaceId' in record) return true;
  return typeof record.type === 'string' && record.type.startsWith('workspace.');
}

type ParsedWorkspaceCommand =
  | { ok: true; requestId: string; type: string; workspaceId: string; payload: unknown }
  | { ok: false; requestId: string; code: string; message: string };

type ParsedTerminalCommand =
  | {
    ok: true;
    requestId: string;
    type: string;
    workspaceId: string;
    terminalId?: string;
    payload: unknown;
  }
  | { ok: false; requestId: string; code: string; message: string };

/** 终端命令使用独立 envelope；即使 workspaceId 缺失，也按终端命令给出明确格式错误。 */
function isTerminalCommand(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  return (typeof record.type === 'string' && record.type.startsWith('terminal.')) || 'terminalId' in record;
}

/** 解析终端命令并保留可用于错误回执的 requestId。 */
function parseTerminalCommand(raw: unknown): ParsedTerminalCommand {
  const requestId = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    && typeof (raw as Record<string, unknown>).requestId === 'string'
    ? (raw as Record<string, string>).requestId
    : '';
  const parsed = TerminalCommandEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    const hasUnknownFields = parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys');
    return {
      ok: false,
      requestId,
      code: 'INVALID_COMMAND',
      message: hasUnknownFields ? 'Unknown terminal command field' : 'Invalid terminal command',
    };
  }
  return {
    ok: true,
    requestId: parsed.data.requestId,
    type: parsed.data.type,
    workspaceId: parsed.data.workspaceId,
    terminalId: parsed.data.terminalId,
    payload: parsed.data.payload,
  };
}

/** 需要"运行中注入"语义的队列命令；它们与 prompt 共用同一份严格 text payload。 */
const QUEUE_COMMAND_TYPES = new Set(['agent.steer', 'agent.followUp']);

/** 队列命令结果 → 命令结果 code；安全固定文案，不透传内部错误。 */
function queueErrorCode(status: 'not_found' | 'closed'): 'RESOURCE_NOT_FOUND' | 'SERVER_CLOSING' {
  return status === 'not_found' ? 'RESOURCE_NOT_FOUND' : 'SERVER_CLOSING';
}
/** 信封 requestId 允许回填的判定；非法时不回填，避免把任意内容塞进错误结果。 */
function readRequestId(value: unknown): string {
  return safeToken(MAX_REQUEST_ID_LENGTH).safeParse(value).success ? (value as string) : '';
}

type StreamPayload =
  | { ok: true; lastSequence: number; hasLastSequence: boolean; epoch?: string }
  | { ok: false; message: string };

/** 校验 stream.subscribe / stream.resume 的 payload：只允许 lastSequence 与 epoch。 */
function parseStreamPayload(payload: unknown): StreamPayload {
  const parsed = StreamPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    const issues = parsed.error.issues;
    if (issues.some((issue) => issue.code === 'unrecognized_keys')) {
      return { ok: false, message: 'Unknown payload field' };
    }
    if (issues.some((issue) => issue.path[0] === 'lastSequence')) {
      return { ok: false, message: 'Invalid lastSequence' };
    }
    if (issues.some((issue) => issue.path[0] === 'epoch')) {
      return { ok: false, message: 'Invalid epoch' };
    }
    return { ok: false, message: 'Unknown payload field' };
  }
  const data = parsed.data ?? {};
  return {
    ok: true,
    lastSequence: data.lastSequence ?? 0,
    hasLastSequence: data.lastSequence !== undefined,
    ...(data.epoch === undefined ? {} : { epoch: data.epoch }),
  };
}

/**
 * 校验 agent.prompt 的 payload：只允许非空字符串 text。
 * 拒绝 cwd、文件路径、model/provider、apiKey 等一切附加字段，这些只能由服务端解析。
 */
function parsePromptPayload(payload: unknown): { ok: true; text: string } | { ok: false; message: string } {
  const parsed = AgentTextPayloadSchema.safeParse(payload);
  if (parsed.success) return { ok: true, text: parsed.data.text };
  const issues = parsed.error.issues;
  if (issues.some((issue) => issue.code === 'unrecognized_keys')) {
    return { ok: false, message: 'Unknown payload field' };
  }
  if (issues.some((issue) => issue.path[0] === 'text')) {
    return { ok: false, message: 'Invalid text' };
  }
  return { ok: false, message: 'agent.prompt requires a payload' };
}

/** 校验 agent.abort 的 payload：不接受任何字段（缺失、null 或空对象均视为无 payload）。 */
function parseAbortPayload(payload: unknown): { ok: true } | { ok: false; message: string } {
  return AgentAbortPayloadSchema.safeParse(payload).success
    ? { ok: true }
    : { ok: false, message: 'agent.abort does not accept a payload' };
}

/**
 * 校验 agent.setModel 的 payload：只允许 provider 与 id。
 * 凭据、baseUrl、cwd 等一律拒绝，只能由服务端按部署配置解析。
 */
function parseSetModelPayload(
  payload: unknown,
): { ok: true; provider: string; id: string } | { ok: false; message: string } {
  const parsed = AgentSetModelPayloadSchema.safeParse(payload);
  if (parsed.success) return { ok: true, provider: parsed.data.provider, id: parsed.data.id };
  const issues = parsed.error.issues;
  if (issues.some((issue) => issue.code === 'unrecognized_keys')) {
    return { ok: false, message: 'Unknown payload field' };
  }
  if (issues.some((issue) => issue.path[0] === 'provider')) {
    return { ok: false, message: 'Invalid provider' };
  }
  if (issues.some((issue) => issue.path[0] === 'id')) {
    return { ok: false, message: 'Invalid model id' };
  }
  return { ok: false, message: 'agent.setModel requires a payload' };
}

/**
 * 选模结果 → 命令错误码；文案固定，不透出协调器或 Provider 的原始异常。
 * 忙与服务关闭属于可重试状态，模型不可选与选模失败需要用户重新选择。
 */
const MODEL_SELECTION_ERRORS = {
  busy: { code: 'AGENT_BUSY', message: 'Agent is busy', retryable: true },
  closed: { code: 'SERVICE_CLOSED', message: 'Server is shutting down', retryable: true },
  unavailable: { code: 'MODEL_UNAVAILABLE', message: 'Model is unavailable', retryable: false },
  failed: { code: 'MODEL_SELECTION_FAILED', message: 'Model selection failed', retryable: false },
} as const;

/**
 * 用共享 schema 校验客户端命令信封，并把 issue 还原为既有错误码与固定文案。
 *
 * payload 的字段形状由各命令在分发处按类型严格校验；信封只拒绝非对象 payload。
 * 出错时尽量回填可用的 requestId，便于客户端关联错误结果。
 */
function parseCommand(raw: unknown): ParsedCommand {
  const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
  const requestId = readRequestId(record?.requestId);
  const fail = (code: string, message: string): ParsedCommand => ({ ok: false, requestId, code, message });

  const parsed = CommandEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues;
    // 额外键优先于字段取值错误，与既有判定顺序一致。
    if (issues.some((issue) => issue.code === 'unrecognized_keys')) {
      return fail('INVALID_COMMAND', 'Unknown command field');
    }
    if (issues.some((issue) => issue.path[0] === 'protocolVersion')) {
      return fail('UNSUPPORTED_PROTOCOL_VERSION', 'Unsupported protocol version');
    }
    if (issues.some((issue) => issue.path[0] === 'requestId')) {
      return fail('INVALID_COMMAND', 'Invalid requestId');
    }
    if (issues.some((issue) => issue.path[0] === 'type')) {
      return fail('INVALID_COMMAND', 'Invalid command type');
    }
    if (issues.some((issue) => issue.path[0] === 'sessionId')) {
      return fail('INVALID_COMMAND', 'Invalid sessionId');
    }
    if (issues.some((issue) => issue.path[0] === 'payload')) {
      return fail('INVALID_COMMAND', 'Invalid payload');
    }
    return fail('INVALID_COMMAND', 'Invalid command envelope');
  }
  return {
    ok: true,
    requestId: parsed.data.requestId,
    type: parsed.data.type,
    sessionId: parsed.data.sessionId,
    payload: parsed.data.payload,
  };
}

/** 把 WebSocket 消息解码为 UTF-8 文本；不支持的类型返回 undefined。 */
function decodeMessage(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8');
  return undefined;
}

/**
 * 与 session-http 的文件操作校验等价：工作区路径仍存在、是目录，
 * 且 realpath 与登记值完全一致（拒绝事后被替换为符号链接等）。
 */
async function workspacePathIsCanonical(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return false;
    return (await realpath(path)) === path;
  } catch {
    return false;
  }
}

/** 安全错误结果，不泄露内部路径、堆栈或环境变量。 */
function errorResult(
  requestId: string,
  code: string,
  message: string,
  retryable = false,
): Record<string, unknown> {
  return { requestId, ok: false, error: { code, message, retryable } };
}

/**
 * 注册实时 WebSocket 路由 `GET /api/v1/ws`。
 * 实现订阅与恢复（stream.subscribe / stream.resume）；仅当注入协调器时，
 * 额外支持显式 agent.prompt / agent.abort，且不启用任何工具或自主流程。
 * 认证与 Origin 在升级前由 preValidation 校验，并在每次异步发送与资源查找后复检。
 */
export function registerRealtimeHttp(app: FastifyInstance, options: RealtimeHttpOptions): RealtimeHub {
  const { db, machineId, authorize, allowedOrigin } = options;
  const hub = new RealtimeHub({ machineId, journalCapacity: options.journalCapacity });
  const coordinator = options.createCoordinator?.(hub);
  // 协调器持有真实文本会话与定时资源：应用关闭时必须一并释放。
  if (coordinator) {
    app.addHook('onClose', async () => { await coordinator.close({ graceMs: options.shutdownGraceMs }); });
  }

  // 工作区事件中枢与监听服务：监听持有内核资源，关闭时必须整批释放。
  const projectIdByWorkspace = new Map<string, string>();
  const workspaceRealtime = new WorkspaceRealtime({
    machineId,
    projectIdByWorkspace: (workspaceId) => projectIdByWorkspace.get(workspaceId),
  });
  const watchService = (options.createWatchService ?? (() => new FileWatchService({
    onInvalidate: (event) => { workspaceRealtime.publishInvalidation(event); },
  })))();
  /**
   * 每个工作区当前的观察连接数。
   *
   * 失效判定必须落在"最后一个观察者离开"这一刻：多连接共享同一份监听，
   * 只要还有别的连接订阅着，监听继续、事件继续记录，resume 仍可 replay。
   */
  const workspaceViewers = new Map<string, number>();
  app.addHook('onClose', async () => { await watchService.close(); });

  // PTY 按服务实例持有，不与 socket 同生共死；应用关闭时再统一结束所有 shell。
  const terminalService = (options.createTerminalService ?? (() => new TerminalService()))();
  app.addHook('onClose', async () => { await terminalService.closeAll(); });

  const originAllowed = (request: FastifyRequest): boolean => request.headers.origin === allowedOrigin;
  const stillAuthorized = (request: FastifyRequest): boolean => originAllowed(request) && authorize(request);

  /** 扩展 UI 端口；未注入时 ACK 省略 `extensionUi`，响应命令不支持。 */
  const extensionUi = options.extensionUi;

  /**
   * 读取会话待答交互快照。
   *
   * @returns undefined 表示未注入端口（ACK 省略字段，客户端保持 unknown）；
   *   null 表示端口存在但没有待答请求（客户端清空）；否则是校验后的请求副本。
   */
  const readExtensionUiSnapshot = (sessionId: string): ExtensionUiRequest | null | undefined => {
    if (extensionUi === undefined) return undefined;
    let snapshot: ExtensionUiRequest | undefined;
    try {
      snapshot = extensionUi.snapshot(sessionId);
    } catch {
      console.warn(EXTENSION_UI_SNAPSHOT_WARNING);
      return null;
    }
    if (snapshot === undefined) return null;
    // 端口实现有误时降级为"无待答"，不把无法解释的对象发给浏览器。
    const parsed = ExtensionUiRequestSchema.safeParse(snapshot);
    if (!parsed.success) {
      console.warn(EXTENSION_UI_SNAPSHOT_WARNING);
      return null;
    }
    return parsed.data;
  };

  app.get('/api/v1/ws', {
    websocket: true,
    preValidation: async (request, reply) => {
      if (!originAllowed(request)) {
        reply.code(403).send({ error: { code: 'ORIGIN_FORBIDDEN', message: 'Origin not allowed', requestId: request.id } });
        return;
      }
      if (!authorize(request)) {
        reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required', requestId: request.id } });
      }
    },
  }, (socket, request) => {
    const subscriptions = new Map<string, () => void>();
    /** 本连接订阅的 PTY 输出；socket 断开只删除这些 listener，不关闭终端进程。 */
    const terminalUnsubscribers = new Map<string, () => void>();
    /** 本连接订阅的工作区；退订时释放底层监听引用。 */
    const workspaceSubscriptions = new Set<string>();
    /** workspaceId → 底层监听的退订函数（引用计数由 FileWatchService 维护）。 */
    const workspaceUnsubscribers = new Map<string, () => void>();
    /** workspaceId → 事件流订阅的解绑函数。 */
    const workspaceStreamOffs = new Map<string, () => void>();
    let closed = false;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
      for (const unsubscribe of terminalUnsubscribers.values()) unsubscribe();
      terminalUnsubscribers.clear();
      // 断开只解绑本连接的订阅，不停止任何 Agent 或改动工作区本身。
      // 逐个 await：最后一个订阅者离开时底层监听要在本次清理内释放，不能悬空。
      const releasing = [...workspaceSubscriptions];
      workspaceSubscriptions.clear();
      for (const workspaceId of releasing) {
        void releaseWorkspace(workspaceId).catch(() => {});
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    /** 发送前统一复检身份与 Origin，并做背压保护；失败则关闭连接。 */
    const sendJson = (message: unknown): boolean => {
      if (closed || socket.readyState !== WS_OPEN) return false;
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return false;
      }
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        socket.close(CLOSE_SLOW_CONSUMER, 'Slow consumer');
        return false;
      }
      socket.send(JSON.stringify(message));
      return true;
    };

    /** 发送事件信封：在日志分配的序号上补齐 sequence 字段。 */
    const sendEntry = (entry: JournalEntry): boolean => sendJson({ ...entry.value, sequence: entry.sequence });

    type ValidCommand = Extract<ParsedCommand, { ok: true }>;

    /**
     * 资源查找与归属校验。查找是异步的，期间登录态可能被注销，
     * 因此必须在任何副作用（执行 Prompt、订阅）之前复检身份。
     */
    const lookupOwnedSession = async (
      requestId: string,
      sessionId: string,
    ): Promise<{ ok: true; found: NonNullable<Awaited<ReturnType<typeof findSession>>> } | { ok: false }> => {
      let found: Awaited<ReturnType<typeof findSession>>;
      try {
        found = await findSession(db, machineId, sessionId);
      } catch {
        request.log.error('Realtime session lookup failed');
        sendJson(errorResult(requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return { ok: false };
      }
      // 复检 cookie：异步查找期间会话可能被注销，未复检就执行会越权。
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return { ok: false };
      }
      if (!found) {
        // 不区分不存在与不属于本机，避免泄露其他会话是否存在。
        sendJson(errorResult(requestId, 'RESOURCE_NOT_FOUND', 'Session not found'));
        return { ok: false };
      }
      return { ok: true, found };
    };

    /**
     * Prompt / steer / followUp 共用的准入校验：payload 严格校验、资源归属、
     * 工作区规范路径复检，以及异步步骤后的登录态复检。
     * 返回 undefined 表示已向客户端发送错误（或已关闭连接），调用方应停止。
     */
    const admitAgentInput = async (
      command: ValidCommand,
    ): Promise<{ text: string; path: string } | undefined> => {
      const payload = parsePromptPayload(command.payload);
      if (!payload.ok) {
        sendJson(errorResult(command.requestId, 'INVALID_COMMAND', payload.message));
        return undefined;
      }
      const lookup = await lookupOwnedSession(command.requestId, command.sessionId);
      if (!lookup.ok) return undefined;
      // 协调器会缓存已加载的文本会话，后续命令不再走 load；
      // 因此每次命令前都独立复检工作区路径仍是授权时的规范路径。
      if (!(await workspacePathIsCanonical(lookup.found.path))) {
        sendJson(errorResult(command.requestId, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized'));
        return undefined;
      }
      // 路径复检是异步的，执行前再次确认登录态与 Origin 未被注销。
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return undefined;
      }
      return { text: payload.text, path: lookup.found.path };
    };

    /**
     * 处理 agent.setModel：严格载荷 → 资源归属 → 工作区规范路径 → 身份复检 → 协调器选模。
     *
     * 成功时把 `runtime.updated` 直接写入会话事件日志：全部已订阅客户端按流序收到，
     * 断线重连可回放；不借用 runtime.snapshot 控制帧，也不改变快照语义。
     * 事件与回执谁先到达都合法，客户端按 runtime 幂等更新。
     */
    const handleSetModel = async (
      command: ValidCommand,
      active: TextExecutionCoordinator,
    ): Promise<void> => {
      const payload = parseSetModelPayload(command.payload);
      if (!payload.ok) {
        sendJson(errorResult(command.requestId, 'INVALID_COMMAND', payload.message));
        return;
      }
      const lookup = await lookupOwnedSession(command.requestId, command.sessionId);
      if (!lookup.ok) return;
      // 与 Prompt 一致：选模前独立复检工作区仍是登记时的规范路径。
      if (!(await workspacePathIsCanonical(lookup.found.path))) {
        sendJson(errorResult(command.requestId, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized'));
        return;
      }
      // 事件信封需要 projectId：按登记值补齐，不用客户端提供的任何信息。
      const workspace = await findWorkspaceRoot(db, machineId, lookup.found.session.workspaceId);
      if (!workspace) {
        sendJson(errorResult(command.requestId, 'RESOURCE_NOT_FOUND', 'Session not found'));
        return;
      }
      // 归属与路径复检都是异步的，执行前再次确认登录态与 Origin 未被注销。
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }

      let selected: Awaited<ReturnType<TextExecutionCoordinator['setModel']>>;
      try {
        // 只传会话 ID 与目标模型；模型可用性、凭据与加载都由协调器在服务端判定。
        selected = await active.setModel({
          sessionId: command.sessionId,
          provider: payload.provider,
          id: payload.id,
        });
      } catch {
        // 不透出异常详情：可能包含 Provider 或凭据线索。
        request.log.error('Realtime model selection failed');
        sendJson(errorResult(command.requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      if (selected.status !== 'changed') {
        const failure = MODEL_SELECTION_ERRORS[selected.status];
        sendJson(errorResult(command.requestId, failure.code, failure.message, failure.retryable));
        return;
      }

      // 只投影白名单字段（含上下文与累计用量）：不 spread SDK state，
      // 也不把 Model 实例或凭据带进协议。
      const runtime = RuntimeProjectionSchema.parse(toRuntimeProjection(selected.runtime));
      // 选模已被协调器受理：即使调用者登录态在 await 期间失效，也应完成本次切换并
      // 通知其他有效订阅者；断线不是取消依据。调用者自身不再收到 ACK。
      hub.publish(command.sessionId, {
        type: 'runtime.updated',
        projectId: workspace.projectId,
        workspaceId: lookup.found.session.workspaceId,
        payload: RuntimeUpdatedPayloadSchema.parse({ runtime }),
      });
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }
      sendJson({
        requestId: command.requestId,
        ok: true,
        data: AgentSetModelAckDataSchema.parse({ sessionId: command.sessionId, runtime }),
      });
    };

    /** 处理显式 agent.prompt / agent.steer / agent.followUp / agent.abort；未注入协调器时保持不支持。 */
    const handleAgentCommand = async (command: ValidCommand): Promise<void> => {
      // 选模必须单独分支：否则会落到下方 abort 兜底。无协调器时明确回 AGENT_UNAVAILABLE。
      if (command.type === 'agent.setModel') {
        if (!coordinator) {
          sendJson(errorResult(command.requestId, 'AGENT_UNAVAILABLE', 'Agent runtime is unavailable'));
          return;
        }
        await handleSetModel(command, coordinator);
        return;
      }
      if (!coordinator) {
        sendJson(errorResult(command.requestId, 'UNSUPPORTED_COMMAND', 'Unsupported command'));
        return;
      }
      if (QUEUE_COMMAND_TYPES.has(command.type)) {
        const admitted = await admitAgentInput(command);
        if (!admitted) return;
        let queued: Awaited<ReturnType<TextExecutionCoordinator['steer']>>;
        try {
          // 只传会话 ID 与文本；cwd、模型与凭据均由服务端解析。
          const input = { sessionId: command.sessionId, requestId: command.requestId, text: admitted.text };
          queued = command.type === 'agent.steer'
            ? await coordinator.steer(input)
            : await coordinator.followUp(input);
        } catch {
          request.log.error('Realtime queue command failed');
          sendJson(errorResult(command.requestId, 'INTERNAL_ERROR', 'Internal server error', true));
          return;
        }
        if (queued.status === 'not_found' || queued.status === 'closed') {
          sendJson(errorResult(
            command.requestId,
            queueErrorCode(queued.status),
            queued.status === 'not_found' ? 'Session not found' : 'Server is shutting down',
            queued.status === 'closed',
          ));
          return;
        }
        // queued/handled 是成功注入；not_running/duplicate/failed 是明确的未执行结果，均由 status 表达。
        // failed 不透出原始异常：调用方据 status 判定该 requestId 已计入去重、不应原样重试。
        sendJson({ requestId: command.requestId, ok: true, data: { sessionId: command.sessionId, status: queued.status } });
        return;
      }
      if (command.type === 'agent.prompt') {
        const admitted = await admitAgentInput(command);
        if (!admitted) return;
        let result: Awaited<ReturnType<TextExecutionCoordinator['prompt']>>;
        try {
          // 只传会话 ID 与文本；cwd、模型与凭据均由服务端协调器解析，杜绝客户端走私。
          result = await coordinator.prompt({
            sessionId: command.sessionId,
            requestId: command.requestId,
            text: admitted.text,
          });
        } catch {
          request.log.error('Realtime prompt failed');
          sendJson(errorResult(command.requestId, 'INTERNAL_ERROR', 'Internal server error', true));
          return;
        }
        if (result.status === 'not_found') {
          sendJson(errorResult(command.requestId, 'RESOURCE_NOT_FOUND', 'Session not found'));
          return;
        }
        if (result.status === 'closed') {
          sendJson(errorResult(command.requestId, 'SERVER_CLOSING', 'Server is shutting down', true));
          return;
        }
        // completed / failed / cancelled / duplicate / busy 均为命令已处理，结果由 status 与事件流表达。
        sendJson({ requestId: command.requestId, ok: true, data: { sessionId: command.sessionId, status: result.status } });
        return;
      }

      const payload = parseAbortPayload(command.payload);
      if (!payload.ok) {
        sendJson(errorResult(command.requestId, 'INVALID_COMMAND', payload.message));
        return;
      }
      if (!(await lookupOwnedSession(command.requestId, command.sessionId)).ok) return;
      let aborted: boolean;
      try {
        aborted = await coordinator.abort(command.sessionId);
      } catch {
        request.log.error('Realtime abort failed');
        sendJson(errorResult(command.requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      sendJson({ requestId: command.requestId, ok: true, data: { sessionId: command.sessionId, aborted } });
    };

    /**
     * 处理 extension.uiRespond：把浏览器答案转交给该会话的扩展 UI 桥。
     *
     * 准入顺序：连接身份/Origin → 严格响应校验 → 本连接已订阅该会话 →
     * 会话归属本机 → 工作区仍是规范路径 → await 后身份复检 → 端口受理。
     * 响应内容不回显、不写日志、不进入事件流；成功回执只带 sessionId。
     */
    const handleExtensionUiRespond = async (command: ValidCommand): Promise<void> => {
      if (extensionUi === undefined) {
        sendJson(errorResult(command.requestId, 'UNSUPPORTED_COMMAND', 'Unsupported command'));
        return;
      }
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }
      const parsed = ExtensionUiResponseSchema.safeParse(command.payload);
      if (!parsed.success) {
        const hasUnknownFields = parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys');
        sendJson(errorResult(
          command.requestId,
          'INVALID_COMMAND',
          hasUnknownFields ? 'Unknown response field' : 'Invalid extension UI response',
        ));
        return;
      }
      // 只有正在观察该会话的连接才能代替用户作答，避免未看到提示的连接越权响应。
      if (!subscriptions.has(command.sessionId)) {
        sendJson(errorResult(
          command.requestId,
          'EXTENSION_UI_NOT_SUBSCRIBED',
          'Subscribe to the session before responding',
        ));
        return;
      }
      const lookup = await lookupOwnedSession(command.requestId, command.sessionId);
      if (!lookup.ok) return;
      if (!(await workspacePathIsCanonical(lookup.found.path))) {
        sendJson(errorResult(command.requestId, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized'));
        return;
      }
      // 归属与路径校验都是异步的，转交前再次确认登录态与 Origin 未被注销。
      if (closed || socket.readyState !== WS_OPEN || !subscriptions.has(command.sessionId)) return;
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }
      let accepted: boolean;
      try {
        accepted = extensionUi.respond(command.sessionId, parsed.data);
      } catch {
        // 不记录响应内容：可能包含用户输入的文本。
        request.log.error('Realtime extension UI response failed');
        sendJson(errorResult(command.requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      if (!accepted) {
        sendJson(errorResult(
          command.requestId,
          'EXTENSION_UI_STALE',
          'Extension UI request is no longer pending',
        ));
        return;
      }
      sendJson({ requestId: command.requestId, ok: true, data: { sessionId: command.sessionId } });
    };

    /**
     * 解析工作区命令信封。与 session 命令共用长度与严格字段限制，
     * 但只接受 workspaceId，拒绝任何 sessionId，避免把两种流的归属混在一起。
     */
    const parseWorkspaceCommand = (raw: unknown): ParsedWorkspaceCommand => {
      const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : undefined;
      const requestId = readRequestId(record?.requestId);
      const fail = (code: string, message: string): ParsedWorkspaceCommand => ({ ok: false, requestId, code, message });
      if (record !== undefined && 'sessionId' in record) {
        return fail('INVALID_COMMAND', 'Unknown command field');
      }
      const parsed = WorkspaceCommandEnvelopeSchema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues;
        if (issues.some((issue) => issue.code === 'unrecognized_keys')) {
          return fail('INVALID_COMMAND', 'Unknown command field');
        }
        if (issues.some((issue) => issue.path[0] === 'protocolVersion')) {
          return fail('UNSUPPORTED_PROTOCOL_VERSION', 'Unsupported protocol version');
        }
        if (issues.some((issue) => issue.path[0] === 'requestId')) {
          return fail('INVALID_COMMAND', 'Invalid requestId');
        }
        if (issues.some((issue) => issue.path[0] === 'type')) {
          return fail('INVALID_COMMAND', 'Invalid command type');
        }
        if (issues.some((issue) => issue.path[0] === 'workspaceId')) {
          return fail('INVALID_COMMAND', 'Invalid workspaceId');
        }
        if (issues.some((issue) => issue.path[0] === 'payload')) {
          return fail('INVALID_COMMAND', 'Invalid payload');
        }
        return fail('INVALID_COMMAND', 'Invalid command envelope');
      }
      return {
        ok: true,
        requestId: parsed.data.requestId,
        type: parsed.data.type,
        workspaceId: parsed.data.workspaceId,
        payload: parsed.data.payload,
      };
    };

    /** 工作区监听错误 → 命令结果码；平台不支持与目录超限不可重试。 */
    const watchErrorResult = (requestId: string, error: FileWatchError): Record<string, unknown> => {
      switch (error.code) {
        case 'UNSUPPORTED_PLATFORM':
          return errorResult(requestId, 'UNSUPPORTED_PLATFORM', 'Platform does not support file watching');
        case 'WORKSPACE_TOO_LARGE':
          return errorResult(requestId, 'WORKSPACE_TOO_LARGE', 'Workspace has too many directories to watch');
        case 'TOO_MANY_WATCHES':
          return errorResult(requestId, 'TOO_MANY_WATCHES', 'Too many watched workspaces', true);
        case 'SERVICE_CLOSED':
          return errorResult(requestId, 'SERVER_CLOSING', 'Server is shutting down', true);
        default:
          return errorResult(requestId, 'WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
      }
    };

    /** 退订某工作区：释放本连接的引用；无人订阅后底层监听随之释放。 */
    const releaseWorkspace = async (workspaceId: string): Promise<void> => {
      workspaceSubscriptions.delete(workspaceId);
      const off = workspaceStreamOffs.get(workspaceId);
      if (off !== undefined) {
        off();
        workspaceStreamOffs.delete(workspaceId);
      }
      const unsubscribe = workspaceUnsubscribers.get(workspaceId);
      if (unsubscribe === undefined) return;
      workspaceUnsubscribers.delete(workspaceId);
      await unsubscribe();
      const remaining = Math.max(0, (workspaceViewers.get(workspaceId) ?? 1) - 1);
      if (remaining === 0) {
        workspaceViewers.delete(workspaceId);
        // 最后一个观察者离开：底层监听已停止，期间变更没有任何事件记录。
        workspaceRealtime.markStale(workspaceId);
      } else {
        workspaceViewers.set(workspaceId, remaining);
      }
    };

    /**
     * 处理 workspace.subscribe / workspace.resume / workspace.unsubscribe。
     *
     * 顺序：载荷校验 → 工作区归属查库 → 复检身份与 Origin → 建立/复用监听 → 订阅。
     * 查库与建立监听都是异步的，期间登录态可能失效，因此在副作用前统一复检。
     */
    const handleWorkspaceCommand = async (command: ParsedWorkspaceCommand & { ok: true }): Promise<void> => {
      const { requestId, type, workspaceId } = command;

      if (type === 'workspace.unsubscribe') {
        // 退订不接受载荷，避免客户端以为可以借此指定别的资源。
        const payload = WorkspaceStreamPayloadSchema.safeParse(command.payload);
        if (!payload.success || (command.payload !== null && command.payload !== undefined)) {
          sendJson(errorResult(requestId, 'INVALID_COMMAND', 'workspace.unsubscribe does not accept a payload'));
          return;
        }
        await releaseWorkspace(workspaceId);
        sendJson({ requestId, ok: true, data: { workspaceId, unsubscribed: true } });
        return;
      }

      const payload = WorkspaceStreamPayloadSchema.safeParse(command.payload);
      if (!payload.success) {
        const issues = payload.error.issues;
        if (issues.some((issue) => issue.code === 'unrecognized_keys')) {
          sendJson(errorResult(requestId, 'INVALID_COMMAND', 'Unknown payload field'));
          return;
        }
        sendJson(errorResult(requestId, 'INVALID_COMMAND', 'Invalid payload'));
        return;
      }
      const data = payload.data ?? {};
      if (type === 'workspace.resume' && data.lastSequence === undefined) {
        sendJson(errorResult(requestId, 'INVALID_COMMAND', 'workspace.resume requires lastSequence'));
        return;
      }

      const isNew = !workspaceSubscriptions.has(workspaceId);
      if (isNew && workspaceSubscriptions.size >= MAX_WORKSPACES_PER_CONNECTION) {
        sendJson(errorResult(requestId, 'TOO_MANY_SUBSCRIPTIONS', 'Too many workarea subscriptions'));
        return;
      }

      let workspace: Awaited<ReturnType<typeof findWorkspaceRoot>>;
      try {
        workspace = await findWorkspaceRoot(db, machineId, workspaceId);
      } catch {
        request.log.error('Realtime workspace lookup failed');
        sendJson(errorResult(requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      // 查库是异步的：期间会话可能被注销，未复检就建立监听会越权。
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }
      if (!workspace) {
        // 不区分"不存在"与"不属于本机"，避免泄露其他工作区是否存在。
        sendJson(errorResult(requestId, 'RESOURCE_NOT_FOUND', 'Workspace not found'));
        return;
      }

      // 工作区根必须仍是登记时的规范目录，事后被替换即视为不再授权。
      if (!(await workspacePathIsCanonical(workspace.path))) {
        sendJson(errorResult(requestId, 'WORKSPACE_UNAVAILABLE', 'Workspace is not accessible'));
        return;
      }
      projectIdByWorkspace.set(workspace.id, workspace.projectId);

      // 建立/复用底层监听：已有监听时不会重复占用内核资源。
      // 这里新建的监听引用必须先持有，任何后续失败路径都要显式归还，
      // 否则连接被关闭时会留下一个再也没人释放的 watcher。
      let unsubscribe: () => void;
      let createdHere = false;
      try {
        // 缓存的退订函数只在底层监听仍然存在时才可复用：
        // root-changed / watch-error 会停止监听，此时旧缓存已失效，必须重新订阅。
        const existingUnsubscribe = workspaceUnsubscribers.get(workspaceId);
        if (existingUnsubscribe !== undefined && watchService.has(workspaceId)) {
          unsubscribe = existingUnsubscribe;
        } else {
          // 旧缓存对应的监听已不存在：先丢弃缓存，避免后续 release 重复减计数。
          workspaceUnsubscribers.delete(workspaceId);
          unsubscribe = await watchService.subscribe(workspaceId, workspace.path, () => {});
          createdHere = true;
        }
      } catch (error) {
        if (error instanceof FileWatchError) {
          sendJson(watchErrorResult(requestId, error));
          return;
        }
        request.log.error('Realtime workspace watch failed');
        sendJson(errorResult(requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      // 归还本次新建的监听引用；已存在的引用属于本连接，由 cleanup 统一释放。
      // FileWatchService 的退订函数是同步的，这里无需 await，只需保证不抛断流程。
      const discardOwnWatch = (): void => {
        if (!createdHere) return;
        try {
          unsubscribe();
        } catch {
          // 退订失败说明该监听已不可用，资源已随之释放，无需额外处理。
        }
      };
      // 建立监听同样是异步的，订阅与发送前再复检一次身份。
      // 复检失败时先归还刚建的监听，再关闭连接，避免 watcher 泄漏。
      if (!stillAuthorized(request)) {
        discardOwnWatch();
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }

      // 监听已失效（最后一个订阅者离开、root-changed、watch-error）：旧流已被丢弃，
      // 本次订阅建立新流、拿到新 epoch；旧 epoch 的 resume 从此必然走快照。
      const wasStale = workspaceRealtime.isStale(workspaceId);
      // 在 stream() 建流之前记录"此前是否真的观察过"：建流之后 has() 恒为 true，
      // 会让一次"从未订阅过就 resume"被误判成可续传。此处已在全部 await 之后，
      // 读到的就是决策时刻的真实状态。
      const hadStream = workspaceRealtime.has(workspaceId);
      const stream = workspaceRealtime.stream(workspaceId);
      // 同步切换：订阅、读游标与回放决策之间不能有 await，否则会漏事件。
      const previousOff = workspaceStreamOffs.get(workspaceId);
      if (previousOff !== undefined) previousOff();
      const off = stream.subscribe((entry) => { sendEntry(entry); });
      workspaceStreamOffs.set(workspaceId, off);
      const firstForThisConnection = !workspaceSubscriptions.has(workspaceId);
      workspaceSubscriptions.add(workspaceId);
      workspaceUnsubscribers.set(workspaceId, unsubscribe);
      // 观察者计数按"连接"计，不按"命令"计：同一连接重复 subscribe/resume
      // 若每次都 +1，退订只减一次，计数永远归不了零，失效判定将永不触发。
      if (firstForThisConnection) {
        workspaceViewers.set(workspaceId, (workspaceViewers.get(workspaceId) ?? 0) + 1);
      }

      const cursor = stream.cursor;
      // 失效后重建的流没有历史，本次 resume 只能走快照。
      if (wasStale) workspaceRealtime.markFresh(workspaceId);
      // resume 只在"确实能完整续传"时才 replay。这里在**决策点**读最新状态：
      // 查库、校验根、建立监听都是 await，期间监听可能已被停止（失效），
      // 用 await 之前读到的快照会让一次假续传通过。
      const resumable = type === 'workspace.resume'
        ? hadStream
          && !wasStale
          && workspaceRealtime.canResume(workspaceId, data.epoch)
          && (data.lastSequence as number) <= cursor.sequence
        : false;
      const entries = resumable
        ? stream.replay({ epoch: data.epoch ?? cursor.epoch, sequence: data.lastSequence as number })
        : [];
      const mode = type === 'workspace.subscribe'
        ? 'live'
        : entries === null || !resumable ? 'snapshot' : entries.length > 0 ? 'replay' : 'live';

      const acknowledged = sendJson({
        requestId,
        ok: true,
        data: {
          workspaceId,
          mode,
          epoch: cursor.epoch,
          latestSequence: cursor.sequence,
        },
      });
      if (!acknowledged) {
        await releaseWorkspace(workspaceId);
        return;
      }

      if (mode === 'snapshot') {
        sendJson({
          protocolVersion: PROTOCOL_VERSION,
          eventId: randomUUID(),
          type: 'workspace.snapshot',
          timestamp: Date.now(),
          machineId,
          projectId: workspace.projectId,
          workspaceId,
          sequence: cursor.sequence,
          payload: { epoch: cursor.epoch, latestSequence: cursor.sequence },
        });
        return;
      }
      if (entries) {
        for (const entry of entries) {
          if (!sendEntry(entry)) break;
        }
      }
    };

    const sendTerminalEvent = (
      workspaceId: string,
      terminalId: string,
      type: 'terminal.output' | 'terminal.exit' | 'terminal.gap',
      sequence: number,
      payload: unknown,
    ): boolean => {
      const parsedPayload = type === 'terminal.output'
        ? TerminalOutputPayloadSchema.parse(payload)
        : type === 'terminal.exit'
          ? TerminalExitPayloadSchema.parse(payload)
          : TerminalGapPayloadSchema.parse(payload);
      return sendJson(TerminalEventEnvelopeSchema.parse({
        protocolVersion: PROTOCOL_VERSION,
        eventId: randomUUID(),
        type,
        timestamp: Date.now(),
      sequence,
      machineId,
        workspaceId,
        terminalId,
        payload: parsedPayload,
      }));
    };

    const publishTerminalEvent = (workspaceId: string, terminalId: string, event: TerminalEvent): boolean => {
      if (event.type === 'output') {
        return sendTerminalEvent(workspaceId, terminalId, 'terminal.output', event.sequence, { data: event.data });
      }
      if (event.type === 'exit') {
        const sent = sendTerminalEvent(workspaceId, terminalId, 'terminal.exit', event.sequence, {
          exitCode: event.exitCode,
          signal: event.signal,
        });
        if (terminalUnsubscribers.get(terminalId) !== undefined) {
          terminalUnsubscribers.get(terminalId)?.();
          terminalUnsubscribers.delete(terminalId);
        }
        return sent;
      }
      return sendTerminalEvent(workspaceId, terminalId, 'terminal.gap', event.sequence, {
        firstAvailableSequence: event.firstAvailableSequence,
      });
    };

    const attachTerminal = (workspaceId: string, terminalId: string, afterSequence: number) => {
      terminalUnsubscribers.get(terminalId)?.();
      terminalUnsubscribers.delete(terminalId);
      const attached = terminalService.attach(
        workspaceId,
        terminalId,
        afterSequence,
        (event) => { publishTerminalEvent(workspaceId, terminalId, event); },
      );
      terminalUnsubscribers.set(terminalId, attached.unsubscribe);
      return attached;
    };

    const sendTerminalError = (requestId: string, error: unknown): void => {
      if (!(error instanceof TerminalError)) {
        request.log.error('Realtime terminal operation failed');
        sendJson(errorResult(requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      const code = error.code;
      const mapped = code === 'INVALID_WORKSPACE_ID' || code === 'INVALID_WORKSPACE_ROOT'
        || code === 'WORKSPACE_UNAVAILABLE' || code === 'TERMINAL_NOT_FOUND'
        ? 'RESOURCE_NOT_FOUND'
        : code === 'WORKSPACE_LIMIT' || code === 'GLOBAL_LIMIT'
          ? 'TERMINAL_LIMIT'
          : code === 'SERVICE_CLOSED'
            ? 'SERVER_CLOSING'
            : code === 'PTY_SPAWN_FAILED'
              ? 'TERMINAL_SPAWN_FAILED'
              : code === 'TERMINAL_EXITED'
                ? 'TERMINAL_EXITED'
                : 'INVALID_COMMAND';
      sendJson(errorResult(requestId, mapped, error.message, code === 'SERVICE_CLOSED'));
    };

    const handleTerminalCommand = async (command: ParsedTerminalCommand & { ok: true }): Promise<void> => {
      const { requestId, type, workspaceId, terminalId } = command;
      if (!(TERMINAL_COMMAND_TYPES as readonly string[]).includes(type)) {
        sendJson(errorResult(requestId, 'UNSUPPORTED_COMMAND', 'Unsupported terminal command'));
        return;
      }

      const requireTerminalId = (): string | undefined => {
        if (typeof terminalId === 'string' && terminalId.length > 0) return terminalId;
        sendJson(errorResult(requestId, 'INVALID_COMMAND', 'Terminal command requires terminalId'));
        return undefined;
      };

      let payload: unknown;
      let payloadError: string | undefined;
      switch (type) {
        case 'terminal.create': {
          const parsed = TerminalCreatePayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = parsed.data ?? {};
          else payloadError = 'Invalid terminal.create payload';
          if (terminalId !== undefined) payloadError = 'terminal.create does not accept terminalId';
          break;
        }
        case 'terminal.list': {
          const parsed = TerminalListPayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = parsed.data ?? {};
          else payloadError = 'terminal.list does not accept a payload';
          if (terminalId !== undefined) payloadError = 'terminal.list does not accept terminalId';
          break;
        }
        case 'terminal.attach': {
          if (requireTerminalId() === undefined) return;
          const parsed = TerminalAttachPayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = parsed.data ?? {};
          else payloadError = 'Invalid terminal.attach payload';
          break;
        }
        case 'terminal.input': {
          if (requireTerminalId() === undefined) return;
          const parsed = TerminalInputPayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = parsed.data;
          else payloadError = 'Invalid terminal.input payload';
          break;
        }
        case 'terminal.resize': {
          if (requireTerminalId() === undefined) return;
          const parsed = TerminalResizePayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = parsed.data;
          else payloadError = 'Invalid terminal.resize payload';
          break;
        }
        case 'terminal.detach': {
          if (requireTerminalId() === undefined) return;
          const parsed = TerminalDetachPayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = {};
          else payloadError = 'terminal.detach does not accept a payload';
          break;
        }
        case 'terminal.close': {
          if (requireTerminalId() === undefined) return;
          const parsed = TerminalClosePayloadSchema.safeParse(command.payload);
          if (parsed.success) payload = {};
          else payloadError = 'terminal.close does not accept a payload';
          break;
        }
      }
      if (payloadError !== undefined) {
        sendJson(errorResult(requestId, 'INVALID_COMMAND', payloadError));
        return;
      }

      let workspace: Awaited<ReturnType<typeof findWorkspaceRoot>>;
      try {
        workspace = await findWorkspaceRoot(db, machineId, workspaceId);
      } catch {
        request.log.error('Realtime terminal workspace lookup failed');
        sendJson(errorResult(requestId, 'INTERNAL_ERROR', 'Internal server error', true));
        return;
      }
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }
      if (!workspace || !(await workspacePathIsCanonical(workspace.path))) {
        sendJson(errorResult(requestId, 'RESOURCE_NOT_FOUND', 'Workspace not found'));
        return;
      }
      if (!stillAuthorized(request)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
        return;
      }

      try {
        switch (type) {
          case 'terminal.create': {
            const data = payload as { cols?: number; rows?: number };
            const descriptor = await terminalService.create({
              workspaceId,
              workspaceRoot: workspace.path,
              cols: data.cols,
              rows: data.rows,
            });
            const attached = attachTerminal(workspaceId, descriptor.terminalId, 0);
            const ack = TerminalCreateAckDataSchema.parse({
              descriptor: attached.descriptor,
              latestSequence: attached.latest,
            });
            if (!sendJson({ requestId, ok: true, data: ack })) {
              terminalUnsubscribers.get(descriptor.terminalId)?.();
              terminalUnsubscribers.delete(descriptor.terminalId);
              return;
            }
            if (attached.gap !== null) {
              sendTerminalEvent(workspaceId, descriptor.terminalId, 'terminal.gap',
                Math.max(0, attached.gap.firstAvailableSequence - 1), attached.gap);
            }
            for (const chunk of attached.replay) {
              if (!sendTerminalEvent(workspaceId, descriptor.terminalId, 'terminal.output', chunk.sequence, { data: chunk.data })) break;
            }
            return;
          }
          case 'terminal.list': {
            const data = TerminalListAckDataSchema.parse({ terminals: terminalService.list(workspaceId) });
            sendJson({ requestId, ok: true, data });
            return;
          }
          case 'terminal.attach': {
            const id = terminalId as string;
            const data = payload as { afterSequence?: number };
            const attached = attachTerminal(workspaceId, id, data.afterSequence ?? 0);
            const ack = TerminalAttachAckDataSchema.parse({
              descriptor: attached.descriptor,
              latestSequence: attached.latest,
            });
            if (!sendJson({ requestId, ok: true, data: ack })) {
              terminalUnsubscribers.get(id)?.();
              terminalUnsubscribers.delete(id);
              return;
            }
            if (attached.gap !== null) {
              sendTerminalEvent(workspaceId, id, 'terminal.gap',
                Math.max(0, attached.gap.firstAvailableSequence - 1), attached.gap);
            }
            for (const chunk of attached.replay) {
              if (!sendTerminalEvent(workspaceId, id, 'terminal.output', chunk.sequence, { data: chunk.data })) break;
            }
            return;
          }
          case 'terminal.input': {
            const id = terminalId as string;
            if (!terminalUnsubscribers.has(id)) {
              sendJson(errorResult(requestId, 'TERMINAL_NOT_ATTACHED', 'Attach to the terminal before sending input'));
              return;
            }
            const data = payload as { data: string };
            const bytes = terminalService.write(workspaceId, id, data.data);
            const ack = TerminalInputAckDataSchema.parse({ terminalId: id, bytes });
            sendJson({ requestId, ok: true, data: ack });
            return;
          }
          case 'terminal.resize': {
            const id = terminalId as string;
            if (!terminalUnsubscribers.has(id)) {
              sendJson(errorResult(requestId, 'TERMINAL_NOT_ATTACHED', 'Attach to the terminal before resizing'));
              return;
            }
            const data = payload as { cols: number; rows: number };
            const descriptor = terminalService.resize(workspaceId, id, data.cols, data.rows);
            const ack = TerminalResizeAckDataSchema.parse({ terminalId: id, cols: descriptor.cols, rows: descriptor.rows });
            sendJson({ requestId, ok: true, data: ack });
            return;
          }
          case 'terminal.detach': {
            const id = terminalId as string;
            // 验证工作区与终端归属；重复 detach 仍为成功。
            try { terminalService.get(workspaceId, id); } catch (error) {
              if (error instanceof TerminalError && error.code === 'TERMINAL_NOT_FOUND') {
                sendJson(errorResult(requestId, 'RESOURCE_NOT_FOUND', 'Terminal not found'));
                return;
              }
              throw error;
            }
            terminalUnsubscribers.get(id)?.();
            terminalUnsubscribers.delete(id);
            const ack = TerminalDetachAckDataSchema.parse({ terminalId: id, detached: true });
            sendJson({ requestId, ok: true, data: ack });
            return;
          }
          case 'terminal.close': {
            const id = terminalId as string;
            try { terminalService.close(workspaceId, id); } catch (error) {
              if (!(error instanceof TerminalError) || error.code !== 'TERMINAL_NOT_FOUND') throw error;
              // close 回执幂等：终端已退出并从服务表回收时仍确认关闭。
            }
            const ack = TerminalCloseAckDataSchema.parse({ terminalId: id, closed: true });
            sendJson({ requestId, ok: true, data: ack });
            return;
          }
        }
      } catch (error) {
        sendTerminalError(requestId, error);
      }
    };

    const handleCommand = async (raw: unknown): Promise<void> => {
      const text = decodeMessage(raw);
      if (text === undefined) {
        sendJson(errorResult('', 'INVALID_COMMAND', 'Unsupported message encoding'));
        return;
      }
      if (Buffer.byteLength(text, 'utf8') > REALTIME_MAX_MESSAGE_BYTES) {
        sendJson(errorResult('', 'INVALID_COMMAND', 'Command too large'));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendJson(errorResult('', 'INVALID_COMMAND', 'Invalid JSON'));
        return;
      }
      if (isTerminalCommand(parsed)) {
        const terminalCommand = parseTerminalCommand(parsed);
        if (!terminalCommand.ok) {
          sendJson(errorResult(terminalCommand.requestId, terminalCommand.code, terminalCommand.message));
          return;
        }
        await handleTerminalCommand(terminalCommand);
        return;
      }
      // 工作区命令自带独立信封（workspaceId 而非 sessionId），先分流。
      // 分出标准是"带 workspaceId 或类型以 workspace. 开头"，这样格式错误的工作区命令
      // 也能得到明确的 INVALID_COMMAND，而不是落到会话路径上报 unhandled 命令。
      if (isWorkspaceCommand(parsed)) {
        const workspaceCommand = parseWorkspaceCommand(parsed);
        if (!workspaceCommand.ok) {
          sendJson(errorResult(workspaceCommand.requestId, workspaceCommand.code, workspaceCommand.message));
          return;
        }
        if (!(WORKSPACE_COMMAND_TYPES as readonly string[]).includes(workspaceCommand.type)) {
          sendJson(errorResult(workspaceCommand.requestId, 'UNSUPPORTED_COMMAND', 'Unsupported command'));
          return;
        }
        await handleWorkspaceCommand(workspaceCommand);
        return;
      }

      const command = parseCommand(parsed);
      if (!command.ok) {
        sendJson(errorResult(command.requestId, command.code, command.message));
        return;
      }
      if (command.type === 'agent.prompt' || command.type === 'agent.abort'
        || command.type === 'agent.setModel'
        || QUEUE_COMMAND_TYPES.has(command.type)) {
        await handleAgentCommand(command);
        return;
      }
      if (command.type === 'extension.uiRespond') {
        await handleExtensionUiRespond(command);
        return;
      }
      if (command.type !== 'stream.subscribe' && command.type !== 'stream.resume') {
        sendJson(errorResult(command.requestId, 'UNSUPPORTED_COMMAND', 'Unsupported command'));
        return;
      }

      const streamPayload = parseStreamPayload(command.payload);
      if (!streamPayload.ok) {
        sendJson(errorResult(command.requestId, 'INVALID_COMMAND', streamPayload.message));
        return;
      }
      if (command.type === 'stream.resume' && !streamPayload.hasLastSequence) {
        sendJson(errorResult(command.requestId, 'INVALID_COMMAND', 'stream.resume requires lastSequence'));
        return;
      }
      if (!subscriptions.has(command.sessionId) && subscriptions.size >= MAX_SESSIONS_PER_CONNECTION) {
        sendJson(errorResult(command.requestId, 'TOO_MANY_SUBSCRIPTIONS', 'Too many subscriptions'));
        return;
      }

      const lookup = await lookupOwnedSession(command.requestId, command.sessionId);
      if (!lookup.ok) return;
      const found = lookup.found;

      // 同步切换：订阅、读取游标与回放决策之间不能有 await，
      // 否则快照/回放与实时推送之间会漏事件。
      const stream = hub.stream(command.sessionId);
      const previous = subscriptions.get(command.sessionId);
      if (previous) {
        previous();
        subscriptions.delete(command.sessionId);
      }
      let admitted = false;
      const unsubscribe = stream.subscribe((entry) => {
        if (admitted) sendEntry(entry);
      });
      subscriptions.set(command.sessionId, unsubscribe);

      const cursor = stream.cursor;
      // 能力投影必须在同步切换区间内读取（无 await），与会话状态同源。
      // 会话未加载时为 undefined：快照显式缺省该字段，客户端据此判定 unknown。
      const runtimeState = coordinator?.runtimeState(command.sessionId);
      const runtime = runtimeState === undefined ? undefined : toSafeRuntimeProjection(runtimeState);
      // 扩展 UI 待答快照必须与 cursor 在同一同步区间读取，否则 ACK 里的 latestSequence
      // 与快照描述的不是同一时刻。replay 时客户端应以本字段为回放后的权威当前态。
      const extensionUiState = readExtensionUiSnapshot(command.sessionId);
      const entries = command.type === 'stream.resume'
        ? stream.replay({ epoch: streamPayload.epoch ?? cursor.epoch, sequence: streamPayload.lastSequence })
        : [];
      const mode = command.type === 'stream.subscribe'
        ? 'live'
        : entries === null ? 'snapshot' : entries.length > 0 ? 'replay' : 'live';

      const acknowledged = sendJson({
        requestId: command.requestId,
        ok: true,
        data: {
          sessionId: command.sessionId,
          mode,
          epoch: cursor.epoch,
          latestSequence: cursor.sequence,
          ...(extensionUiState === undefined ? {} : { extensionUi: extensionUiState }),
        },
      });
      if (!acknowledged) {
        unsubscribe();
        subscriptions.delete(command.sessionId);
        return;
      }
      admitted = true;

      if (mode === 'snapshot') {
        sendJson({
          protocolVersion: PROTOCOL_VERSION,
          eventId: randomUUID(),
          type: 'runtime.snapshot',
          timestamp: Date.now(),
          machineId,
          workspaceId: found.session.workspaceId,
          sessionId: command.sessionId,
          sequence: cursor.sequence,
          payload: {
            // 消息正文由 HTTP 快照分页接口提供，避免在同步切换中做异步文件读取。
            session: toSessionDto(found.session),
            state: found.session.status,
            epoch: cursor.epoch,
            latestSequence: cursor.sequence,
            snapshotUrl: `/api/v1/sessions/${command.sessionId}/snapshot`,
            // 新增可选同级字段：session 子对象形状保持不变，未加载时不发该字段。
            ...(runtime === undefined ? {} : { runtime }),
          },
        });
        return;
      }
      if (entries) {
        for (const entry of entries) {
          if (!sendEntry(entry)) break;
        }
      }
    };

    socket.on('message', (raw: unknown) => { void handleCommand(raw); });
  });

  return hub;
}
