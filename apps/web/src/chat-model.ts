/**
 * 会话视图的纯逻辑：把 HTTP 快照与实时事件归约为可渲染的时间线。
 *
 * 不含 DOM、React 与网络调用，便于用 `node:test` 直接回归。
 *
 * 来源边界（与控制器一致）：HTTP 持久历史与实时增量之间没有共同水位，
 * 快照消息 `source: 'http'`、合并状态恒为 `unknown`。本模块因此只做两件确定的事：
 * 1. 实时事件按 `requestId` 归组，与本地提交的 Prompt 各自独立标识；
 * 2. 刷新历史时用本地事件序号切点保留刷新期间新到的事件，绝不按文本猜测去重。
 */
import type { ContextUsage, SessionUsage } from '@pi-workspace/protocol';
import type {
  AbortOutcome,
  ConnectionState,
  PromptOutcome,
  QueueOutcome,
  RuntimeProjection,
  ServerEvent,
} from './session-connection.ts';
import type { Snapshot, SnapshotPage } from './workspace-api.ts';

/** 快照消息的角色；服务端只产出这两种。 */
export type ChatRole = 'user' | 'assistant';

/** 已保存对话中的一条消息（只保留可安全渲染的文本字段）。 */
export type ChatMessage = {
  id: string;
  role: ChatRole;
  content: string;
  timestamp: number;
};

/** 本地 Prompt 的界面状态；由命令 ACK 决定，不由实时事件推断。 */
export type PromptUiStatus =
  | 'pending'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'duplicate'
  | 'busy'
  | 'unknown'
  | 'disconnected'
  | 'error';

/** 实时输出块的运行状态。 */
export type LiveStatus = 'running' | 'idle' | 'error' | 'aborted';

/** 运行状态：与连接状态分开，`unknown` 表示尚无可信依据。 */
export type RuntimeStatus = 'unknown' | 'running' | 'idle' | 'aborted' | 'error';

/**
 * 服务端已加载会话的运行能力投影；`unknown` 表示尚未记录或会话未加载。
 *
 * 只承载安全的模型标识、思考等级与用量指标，界面据此显示「真实状态」而非猜测。
 * 字段缺省表示该维度未知，界面不得以 0 代替。
 */
export type RuntimeState =
  | { status: 'unknown' }
  | {
      status: 'loaded';
      model?: { provider: string; id: string };
      thinkingLevel?: string;
      context?: ContextUsage;
      usage?: SessionUsage;
    };

/**
 * 实时块中的一条工具状态：只保留服务端显式给出的安全字段。
 *
 * args、结果与错误对象一律不进入视图，工具失败也只是本行的状态，不代表整轮 Agent 终止。
 */
export type LiveTool = {
  toolCallId: string;
  toolName: string;
  status: 'running' | 'completed' | 'failed';
  /** 服务端给出的耗时，仅在合法有限值且非负时透出。 */
  durationMs?: number;
};

/** 时间线条目：本地提交的用户消息，或一段实时输出。 */
export type TimelineEntry =
  | {
      kind: 'user';
      localId: string;
      text: string;
      status: PromptUiStatus;
      /** 命令 ACK 返回后才记录的真实 requestId；此前绝不猜测归属。 */
      requestId?: string;
    }
  | {
      kind: 'live';
      requestId: string;
      text: string;
      status: LiveStatus;
      errorMessage?: string;
      /** 本轮已观测到的工具状态；为空时界面不渲染工具区。 */
      tools: LiveTool[];
      firstLocalSeq: number;
      lastLocalSeq: number;
    };

/** 单个会话的视图状态。 */
export type SessionView = {
  sessionId: string | null;
  connection: ConnectionState;
  history: ChatMessage[];
  /** 结构不合法而被丢弃的快照消息数（不渲染原始内容）。 */
  rejectedCount: number;
  page: SnapshotPage | null;
  historyStatus: 'idle' | 'loading' | 'ready' | 'error';
  historyReason: 'open' | 'snapshot' | null;
  timeline: TimelineEntry[];
  /** 本地单调事件序号，仅用于刷新切点，与服务端 sequence 无关。 */
  liveSeq: number;
  runtime: RuntimeStatus;
  /** 服务端快照给出的运行能力投影，与上面的运行状态相互独立。 */
  runtimeState: RuntimeState;
  refreshing: boolean;
  refreshCut: number;
  olderLoading: boolean;
  notice: string | null;
  /** 最近一次历史交付的合并声明，恒为 unknown。 */
  merge: 'unknown' | null;
};

/** 视图动作。所有带 `sessionId` 的动作在会话已切换时被忽略。 */
export type ViewAction =
  | { type: 'open'; sessionId: string | null }
  | { type: 'connection'; sessionId: string; state: ConnectionState }
  | { type: 'history'; sessionId: string; reason: 'open' | 'snapshot'; snapshot: Snapshot }
  | { type: 'event'; sessionId: string; event: ServerEvent }
  | { type: 'prompt-submitted'; sessionId: string; localId: string; text: string }
  | { type: 'prompt-settled'; sessionId: string; localId: string; outcome: PromptOutcome }
  | { type: 'abort-settled'; sessionId: string; outcome: AbortOutcome }
  | { type: 'queue-settled'; sessionId: string; mode: 'steer' | 'followUp'; outcome: QueueOutcome }
  | { type: 'runtime'; sessionId: string; value: RuntimeProjection | undefined }
  | { type: 'refresh-begin'; sessionId: string }
  | { type: 'refresh-done'; sessionId: string; snapshot: Snapshot }
  | { type: 'refresh-failed'; sessionId: string; message: string }
  | { type: 'older-begin'; sessionId: string }
  | { type: 'older-done'; sessionId: string; snapshot: Snapshot }
  | { type: 'older-failed'; sessionId: string; message: string }
  | { type: 'notice'; sessionId: string | null; message: string | null };

/** 纯对象判定（拒绝数组与 null）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 初始视图。 */
export function initialView(): SessionView {
  return {
    sessionId: null,
    connection: { status: 'idle' },
    history: [],
    rejectedCount: 0,
    page: null,
    historyStatus: 'idle',
    historyReason: null,
    timeline: [],
    liveSeq: 0,
    runtime: 'unknown',
    runtimeState: { status: 'unknown' },
    refreshing: false,
    refreshCut: 0,
    olderLoading: false,
    notice: null,
    merge: null,
  };
}

/**
 * 计算快照分页中第一条消息的绝对下标。
 *
 * 服务端分页语义：`before` 为结束下标（不含），`total` 为消息总数，
 * 因此本页第一条的绝对下标是 `end - 本页条数`。用它生成稳定消息 ID，
 * 让「加载更早」前插时不会与已有消息撞号。
 */
export function pageOffset(snapshot: Snapshot): number {
  const end = snapshot.page.before ?? snapshot.page.total;
  return Math.max(0, end - snapshot.messages.length);
}

/**
 * 校验并解析快照消息；结构不合法的条目只计数，不保留任何原始内容。
 *
 * @param messages 服务端返回的 `unknown[]`
 * @param offset 本页第一条消息的绝对下标
 */
export function parseSnapshotMessages(
  messages: unknown[],
  offset = 0,
): { messages: ChatMessage[]; rejected: number } {
  const parsed: ChatMessage[] = [];
  let rejected = 0;
  messages.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      rejected += 1;
      return;
    }
    const { role, content } = raw;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
      rejected += 1;
      return;
    }
    const timestamp = typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : 0;
    parsed.push({ id: `m${offset + index}`, role, content, timestamp });
  });
  return { messages: parsed, rejected };
}

/** 从实时事件中取出 requestId；缺失或非法时返回 undefined。 */
function eventRequestId(event: ServerEvent): string | undefined {
  if (!isPlainObject(event.payload)) return undefined;
  const { requestId } = event.payload;
  return typeof requestId === 'string' && requestId.length > 0 ? requestId : undefined;
}

/**
 * 亚终态：`idle`。它是收尾但仍可被失败/中止覆盖的状态。
 * 服务端合法顺序 `agent.idle` → `agent.error`（run 收尾先发 idle，
 * 随后因抛出且没有 failed 事件而补发 error）要求空闲可升级，因此不能在这里拦。
 */
const SETTLED_STATUSES: ReadonlySet<LiveStatus> = new Set(['idle']);
/** 不可再被改写的终态：失败与中止。 */
const FINAL_STATUSES: ReadonlySet<LiveStatus> = new Set(['error', 'aborted']);

/**
 * 由实时块推导全局运行状态。
 *
 * 只要有块在运行就是「运行中」；否则取最后一段块的终态。
 * 由此单个 requestId 的终态不会被另一个 requestId 的迟到事件改写，
 * 也不会因为某条 delta 把整体重新标记为运行中。
 */
function deriveRuntime(timeline: TimelineEntry[]): RuntimeStatus {
  let latest: Extract<TimelineEntry, { kind: 'live' }> | undefined;
  for (const entry of timeline) {
    if (entry.kind !== 'live') continue;
    if (entry.status === 'running') return 'running';
    latest = entry;
  }
  if (!latest) return 'unknown';
  if (latest.status === 'idle') return 'idle';
  return latest.status === 'error' ? 'error' : 'aborted';
}

/** 只承载工具状态的实时事件；它们按原 activeRequestId 归组到已有块。 */
const TOOL_EVENTS: ReadonlySet<string> = new Set([
  'tool.started',
  'tool.updated',
  'tool.completed',
  'tool.failed',
]);

/** 工具事件最多保留的条数，避免异常事件流无限增长。 */
const MAX_TOOLS_PER_BLOCK = 50;

/** 工具标识的最大长度，与协议令牌上限一致，避免无界字段进入视图。 */
const MAX_TOOL_TOKEN = 128;

/** 块是否已结束（失败/中止为终态，空闲为已收尾但可升级）。 */
function isTerminalOrSettled(status: LiveStatus): boolean {
  return FINAL_STATUSES.has(status) || SETTLED_STATUSES.has(status);
}

/**
 * 把一条工具事件合并进工具状态列表。
 *
 * 只读取 toolCallId/toolName/status/durationMs 四个安全字段；缺少标识的事件返回 undefined（忽略）。
 * 终态（completed/failed）不会被后续事件回退为运行中，服务端可能补发的终态更新除外。
 */
function applyToolEvent(
  tools: LiveTool[],
  type: string,
  payload: Record<string, unknown>,
): LiveTool[] | undefined {
  const toolCallId = payload.toolCallId;
  const toolName = payload.toolName;
  if (typeof toolCallId !== 'string' || toolCallId.length === 0 || toolCallId.length > MAX_TOOL_TOKEN) {
    return undefined;
  }
  if (typeof toolName !== 'string' || toolName.length === 0 || toolName.length > MAX_TOOL_TOKEN) {
    return undefined;
  }
  const status: LiveTool['status'] = type === 'tool.completed'
    ? 'completed'
    : type === 'tool.failed' ? 'failed' : 'running';
  const durationMs = typeof payload.durationMs === 'number'
    && Number.isFinite(payload.durationMs) && payload.durationMs >= 0
    ? payload.durationMs
    : undefined;

  const at = tools.findIndex((tool) => tool.toolCallId === toolCallId);
  const previous = at >= 0 ? tools[at] : undefined;
  // 已完成/失败的行只接受同一工具的终态更正，运行中状态不得覆盖终态。
  if (previous && previous.status !== 'running' && status === 'running') return undefined;
  const next: LiveTool = {
    toolCallId,
    toolName,
    status,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
  const merged = at >= 0 ? tools.map((tool, i) => (i === at ? next : tool)) : [...tools, next];
  // ponytail: 有界保留，超出后丢弃最早的工具行；需要完整工具历史时改成分页拉取。
  return merged.length <= MAX_TOOLS_PER_BLOCK ? merged : merged.slice(merged.length - MAX_TOOLS_PER_BLOCK);
}

/**
 * 归约单条实时事件。
 *
 * 事件按 `requestId` 归组，不与本地提交的 Prompt 建立归属关系：
 * 同一会话可能被多个浏览器订阅，用「第一个 agent.started」猜测归属会张冠李戴。
 * 未知事件类型直接忽略，不进入时间线。
 *
 * 终态优先（两个方向都要成立）：
 * - 失败/中止进入后，同 requestId 的 delta/idle/error/aborted 一律忽略，不得回退成空闲；
 * - 空闲之后仍允许升级为失败/中止（服务端 `agent.idle` → `agent.error` 是合法顺序）；
 * - 迟到的旧终态只被同一 requestId 的守卫拦住，不影响新 request 的运行状态。
 */
function applyEvent(state: SessionView, event: ServerEvent): SessionView {
  const requestId = eventRequestId(event);
  if (!requestId) return state;
  const payload = event.payload as Record<string, unknown>;
  const index = state.timeline.findIndex((entry) => entry.kind === 'live' && entry.requestId === requestId);
  const existing = index >= 0 ? state.timeline[index] : undefined;
  const previous = existing?.kind === 'live' ? existing : undefined;

  // 工具事件只补充「已有块」的工具状态：
  // - 没有对应块时直接忽略（工具事件不构成一轮运行的开始，也不得凭空造块）；
  // - 块已结束（idle/失败/中止）时只允许更新已有工具行，迟到的 tool.started 不得新增行；
  // - 推进本地序号，让刷新切点按真实到达顺序保留这些更新。
  if (TOOL_EVENTS.has(event.type)) {
    if (!previous) return state;
    const current = previous.tools;
    const tools = applyToolEvent(current, event.type, payload);
    if (tools === undefined) return state;
    if (isTerminalOrSettled(previous.status)) {
      // 新增与否按 toolCallId 判定：有界淘汰会挤掉旧行、长度不变，不能用长度推断。
      const known = current.some((tool) => tool.toolCallId === payload.toolCallId);
      if (!known) return state;
    }
    const localSeq = state.liveSeq + 1;
    const block: TimelineEntry = { ...previous, tools, lastLocalSeq: localSeq };
    const timeline = state.timeline.slice();
    timeline[index] = block;
    return { ...state, timeline, liveSeq: localSeq, runtime: deriveRuntime(timeline) };
  }
  // 真正的终态（失败/中止）不再接受任何事件；空闲只接受升级为失败/中止，
  // 迟到 delta 不得把已结束的块重开为输出中。
  if (previous && FINAL_STATUSES.has(previous.status)) return state;
  if (previous && SETTLED_STATUSES.has(previous.status)
    && event.type !== 'agent.error' && event.type !== 'agent.aborted') return state;

  const localSeq = state.liveSeq + 1;
  let status: LiveStatus;
  let text = previous?.text ?? '';
  let errorMessage: string | undefined;

  switch (event.type) {
    case 'agent.started':
      status = 'running';
      break;
    case 'message.delta': {
      // 到这里块尚未结束（结束态已在上方守卫拦下）。
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      text += delta;
      status = 'running';
      break;
    }
    case 'agent.idle':
      if (previous?.status === 'idle') return state;
      status = 'idle';
      break;
    case 'agent.error':
      status = 'error';
      errorMessage = typeof payload.message === 'string' && payload.message.length > 0
        ? payload.message
        : '执行失败';
      break;
    case 'agent.aborted':
      status = 'aborted';
      break;
    default:
      return state;
  }

  const block: TimelineEntry = {
    kind: 'live',
    requestId,
    text,
    status,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    tools: previous?.tools ?? [],
    firstLocalSeq: previous?.firstLocalSeq ?? localSeq,
    lastLocalSeq: localSeq,
  };
  const timeline = state.timeline.slice();
  if (index >= 0) timeline[index] = block;
  else timeline.push(block);
  return { ...state, timeline, liveSeq: localSeq, runtime: deriveRuntime(timeline) };
}

/** 命令 ACK 的 Prompt 结果映射为界面状态。 */
function toPromptStatus(status: PromptOutcome['status']): PromptUiStatus {
  switch (status) {
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'duplicate':
    case 'busy':
    case 'unknown':
    case 'disconnected':
    case 'error':
      return status;
    default:
      return 'error';
  }
}

/** 命令 ACK 的安全反馈文案。 */
export function promptNotice(outcome: PromptOutcome): string {
  switch (outcome.status) {
    case 'completed':
      return '本轮执行完成。';
    case 'failed':
      return '本轮执行失败，可重新发送。';
    case 'cancelled':
      return '本轮执行已中止。';
    case 'duplicate':
      return '该请求已处理过，本次未重复执行。';
    case 'busy':
      return '上一轮仍在运行，本条未执行。';
    case 'disconnected':
      return '连接已断开，本次提交未确认。';
    case 'unknown':
      return '连接状态待确认，本次提交未发送。';
    case 'error':
      return outcome.error
        ? `提交失败（${outcome.error.code}）。`
        : '提交失败。';
    default:
      return '提交结果未知。';
  }
}

/**
 * 运行中指令（Steer / Follow-up）的 ACK 反馈文案。
 *
 * `queued`/`handled` 只说明服务端已接收并注入，绝不表述为「已执行」或「模型已开始」。
 */
export function queueNotice(mode: 'steer' | 'followUp', outcome: QueueOutcome): string {
  const name = mode === 'steer' ? '调整本轮' : '本轮后继续';
  switch (outcome.status) {
    case 'queued':
      return `${name}已排队，交给当前运行处理；排队不等同执行完成。`;
    case 'handled':
      return `${name}已交给当前运行处理。`;
    case 'not_running':
      return `${name}未入队：当前没有正在运行的执行。`;
    case 'duplicate':
      return `${name}该请求已处理过，本次未重复发送。`;
    case 'failed':
      return `${name}入队失败，本条未执行；可修改后再发。`;
    case 'disconnected':
      return `连接已断开，${name}的接收结果待确认。`;
    case 'unknown':
      return `连接状态待确认，${name}的接收结果待确认。`;
    case 'error':
      return outcome.error
        ? `${name}失败（${outcome.error.code}），本条未入队。`
        : `${name}失败，本条未入队。`;
    default:
      return `${name}结果未知，本条未入队。`;
  }
}

/** 合并两段消息并按 ID 去重（前插分页用）。 */
function mergeOlder(current: ChatMessage[], older: ChatMessage[]): ChatMessage[] {
  const seen = new Set(current.map((message) => message.id));
  const head = older.filter((message) => !seen.has(message.id));
  return [...head, ...current];
}

/** 会话视图归约器。 */
export function viewReducer(state: SessionView, action: ViewAction): SessionView {
  switch (action.type) {
    case 'open':
      return {
        ...initialView(),
        sessionId: action.sessionId,
        historyStatus: action.sessionId ? 'loading' : 'idle',
      };

    case 'connection': {
      if (action.sessionId !== state.sessionId) return state;
      // 快照重读期间运行状态不可信，必须回到待确认。
      const runtime = action.state.status === 'unknown' ? 'unknown' : state.runtime;
      // 连接直接失败时不能让历史读取永远停在「读取中」。
      const historyStatus = action.state.status === 'error' && state.historyStatus === 'loading'
        ? 'error'
        : state.historyStatus;
      return { ...state, connection: action.state, runtime, historyStatus };
    }

    case 'history': {
      if (action.sessionId !== state.sessionId) return state;
      const parsed = parseSnapshotMessages(action.snapshot.messages, pageOffset(action.snapshot));
      const base = {
        ...state,
        history: parsed.messages,
        rejectedCount: parsed.rejected,
        page: action.snapshot.page,
        historyStatus: 'ready' as const,
        historyReason: action.reason,
        merge: 'unknown' as const,
      };
      if (action.reason === 'snapshot') {
        // 新纪元：旧实时输出与在途刷新/分页一律作废，等控制器交付缓冲帧。
        return {
          ...base,
          timeline: [],
          runtime: 'unknown',
          refreshing: false,
          olderLoading: false,
          refreshCut: 0,
        };
      }
      // 首次打开（或断线后重新订阅）同样没有可信的运行状态依据，不能直接显示空闲。
      return { ...base, runtime: 'unknown' };
    }

    case 'event': {
      if (action.sessionId !== state.sessionId) return state;
      return applyEvent(state, action.event);
    }

    case 'prompt-submitted': {
      if (action.sessionId !== state.sessionId) return state;
      return {
        ...state,
        notice: null,
        timeline: [
          ...state.timeline,
          { kind: 'user', localId: action.localId, text: action.text, status: 'pending' },
        ],
      };
    }

    case 'prompt-settled': {
      if (action.sessionId !== state.sessionId) return state;
      const status = toPromptStatus(action.outcome.status);
      return {
        ...state,
        notice: promptNotice(action.outcome),
        timeline: state.timeline.map((entry) => (
          entry.kind === 'user' && entry.localId === action.localId
            ? { ...entry, status, requestId: action.outcome.requestId }
            : entry
        )),
      };
    }

    case 'abort-settled': {
      if (action.sessionId !== state.sessionId) return state;
      if (action.outcome.status === 'ok') {
        return {
          ...state,
          notice: action.outcome.aborted ? '已请求中止当前执行。' : '当前没有可中止的执行。',
        };
      }
      if (action.outcome.status === 'disconnected') {
        return { ...state, notice: '连接已断开，中止请求未发送。' };
      }
      return {
        ...state,
        notice: action.outcome.error
          ? `中止失败（${action.outcome.error.code}）。`
          : '中止失败。',
      };
    }

    case 'queue-settled': {
      if (action.sessionId !== state.sessionId) return state;
      // 队列结果只给反馈：不写时间线、不改运行状态。
      return { ...state, notice: queueNotice(action.mode, action.outcome) };
    }

    case 'runtime': {
      if (action.sessionId !== state.sessionId) return state;
      const value = action.value;
      // 每帧都按投影重建状态：后续帧省略 context/usage 时旧指标自然清除，不会被沿用。
      const runtimeState: RuntimeState = value?.model || value?.thinkingLevel || value?.context || value?.usage
        ? {
            status: 'loaded',
            ...(value.model === undefined ? {} : { model: value.model }),
            ...(value.thinkingLevel === undefined ? {} : { thinkingLevel: value.thinkingLevel }),
            ...(value.context === undefined ? {} : { context: value.context }),
            ...(value.usage === undefined ? {} : { usage: value.usage }),
          }
        : { status: 'unknown' };
      return { ...state, runtimeState };
    }

    case 'refresh-begin': {
      if (action.sessionId !== state.sessionId || state.refreshing) return state;
      // 刷新会整段替换历史，在途的更早消息分页随之失去意义。
      return {
        ...state,
        refreshing: true,
        refreshCut: state.liveSeq,
        olderLoading: false,
        notice: null,
      };
    }

    case 'refresh-done': {
      if (action.sessionId !== state.sessionId || !state.refreshing) return state;
      const parsed = parseSnapshotMessages(action.snapshot.messages, pageOffset(action.snapshot));
      // 刷新期间新到的事件必须保留：只清掉切点之前就已收到的实时块。
      const kept = state.timeline.filter((entry) => (
        entry.kind === 'user' ? entry.status === 'pending' : entry.lastLocalSeq > state.refreshCut
      ));
      return {
        ...state,
        history: parsed.messages,
        rejectedCount: parsed.rejected,
        page: action.snapshot.page,
        historyStatus: 'ready',
        historyReason: state.historyReason ?? 'open',
        timeline: kept,
        refreshing: false,
        refreshCut: 0,
        notice: '已刷新已保存的对话。',
        merge: 'unknown',
      };
    }

    case 'refresh-failed': {
      if (action.sessionId !== state.sessionId || !state.refreshing) return state;
      return { ...state, refreshing: false, refreshCut: 0, notice: action.message };
    }

    case 'older-begin': {
      if (action.sessionId !== state.sessionId || state.olderLoading) return state;
      return { ...state, olderLoading: true, refreshing: false, notice: null };
    }

    case 'older-done': {
      if (action.sessionId !== state.sessionId || !state.olderLoading) return state;
      const parsed = parseSnapshotMessages(action.snapshot.messages, pageOffset(action.snapshot));
      return {
        ...state,
        history: mergeOlder(state.history, parsed.messages),
        rejectedCount: state.rejectedCount + parsed.rejected,
        page: action.snapshot.page,
        olderLoading: false,
        notice: null,
      };
    }

    case 'older-failed': {
      if (action.sessionId !== state.sessionId || !state.olderLoading) return state;
      return { ...state, olderLoading: false, notice: action.message };
    }

    case 'notice': {
      if (action.sessionId !== null && action.sessionId !== state.sessionId) return state;
      return { ...state, notice: action.message };
    }

    default:
      return state;
  }
}
