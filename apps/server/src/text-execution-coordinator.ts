import { MAX_MODEL_ID_LENGTH } from '@pi-workspace/shared';
import { RuntimeProjectionSchema, RuntimeUpdatedPayloadSchema } from '@pi-workspace/protocol';
import type { RealtimeHub } from './realtime.ts';
import { SessionRuntime } from './session-runtime.ts';
import type { SessionState } from './session-state.ts';
import {
  TextSessionModelError,
  toRuntimeProjection,
  type TextSession,
  type TextSessionEvent,
  type TextSessionQueuedDisposition,
  type TextSessionState,
} from './adapters/pi/text-session.ts';

/** 失败时推送给客户端的固定安全文案；不透传适配器或 Provider 原始错误。 */
const TEXT_FAILED_MESSAGE = 'Text execution failed';

/** 运行时投影失败时写入的固定日志：不含模型、统计或 SDK 原文。 */
const RUNTIME_PROJECTION_WARNING = 'Text execution runtime projection failed';

/** 单个会话默认记住的最近 requestId 数量（有界去重窗口）。 */
const DEFAULT_RECENT_REQUESTS = 128;

/** 关闭宽限上限：更长的等待对进程退出没有实际收益，统一拒绝。 */
const MAX_SHUTDOWN_GRACE_MS = 60_000;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 应用层文本执行事件：只包含稳定、可序列化且不含内部对象的字段。 */
export type TextExecutionEvent =
  | { type: 'agent.started'; sessionId: string; requestId: string }
  | { type: 'message.delta'; sessionId: string; requestId: string; delta: string }
  | { type: 'tool.started'; sessionId: string; requestId: string; toolCallId: string; toolName: string }
  | { type: 'tool.updated'; sessionId: string; requestId: string; toolCallId: string; toolName: string }
  | { type: 'tool.completed'; sessionId: string; requestId: string; toolCallId: string; toolName: string; durationMs?: number }
  | { type: 'tool.failed'; sessionId: string; requestId: string; toolCallId: string; toolName: string; durationMs?: number }
  | { type: 'agent.aborted'; sessionId: string; requestId: string }
  | { type: 'agent.error'; sessionId: string; requestId: string; message: string }
  | { type: 'agent.idle'; sessionId: string; requestId: string };

/** 适配器侧的工具事件子集，用于在转发时只搬运安全状态字段。 */
type TextToolEvent = Extract<TextSessionEvent, { type: `tool_${string}` }>;

/** 工具事件 → 应用事件；durationMs 仅在适配器确实给出时透出。 */
function toToolExecutionEvent(
  sessionId: string,
  requestId: string,
  event: TextToolEvent,
): TextExecutionEvent {
  const base = { sessionId, requestId, toolCallId: event.toolCallId, toolName: event.toolName };
  switch (event.type) {
    case 'tool_started':
      return { type: 'tool.started', ...base };
    case 'tool_updated':
      return { type: 'tool.updated', ...base };
    case 'tool_completed':
      return { type: 'tool.completed', ...base, ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }) };
    case 'tool_failed':
      return { type: 'tool.failed', ...base, ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }) };
  }
}

/**
 * 一次 Prompt 的处理结果。
 *
 * 正常路径返回该结果对象；但 trust-boundary 校验失败会抛 RangeError/TypeError，
 * 终态持久化失败也会向上抛出（不吞），由调用方统一收敛为安全错误。
 */
export type PromptResult = {
  sessionId: string;
  requestId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'duplicate' | 'busy' | 'not_found' | 'closed';
};

/**
 * 一次队列命令（steer / followUp）的处理结果。
 *
 * queued  已注入 SDK 队列并在运行中被消费；
 * handled SDK 扩展消费了该输入（当前无扩展，保留以对齐 SDK 语义）；
 * not_running 会话已加载但当前没有真实运行，未注入也未执行；
 * failed  注入 SDK 时抛错（可能在入队后），该 requestId 已计入去重，不自动重试；
 * duplicate 该 requestId 已执行过或与当前运行占位冲突；
 * not_found / closed 资源不存在、无权限或服务正在关闭。
 */
export type QueueResult = {
  sessionId: string;
  requestId: string;
  status: 'queued' | 'handled' | 'not_running' | 'failed' | 'duplicate' | 'not_found' | 'closed';
};

/**
 * 一次会话选模的结果。
 *
 * changed 携带切换后的安全只读状态，由调用方（实时层）广播 runtime 事件；
 * busy 会话正在运行、加载或另一次选模中；
 * closed 服务正在关闭；
 * unavailable 模型未知或不属于部署 Provider，会话保持原状；
 * failed 加载失败或 SDK 切换失败，失败后会话已卸载，下一次操作从磁盘重载。
 */
export type ModelSelectionResult =
  | { status: 'changed'; runtime: TextSessionState }
  | { status: 'busy' | 'closed' | 'unavailable' | 'failed' };

/**
 * 关闭选项。
 *
 * graceMs 为在途执行的自然收尾宽限期：0（默认）立即中止，保持既有调用语义；
 * 生产入口注入部署配置值，超时后再走 abort -> interrupted -> dispose 链路。
 */
export interface CloseOptions {
  graceMs?: number;
}

/** 预加载回调：既负责鉴权，也返回已存在的纯文本会话；不允许或不存在时返回 undefined。 */
export type TextSessionLoader = (sessionId: string) => Promise<TextSession | undefined>;

export interface TextExecutionCoordinatorOptions {
  /** 实时事件中枢：所有执行事件都发布到对应会话的事件流。 */
  hub: RealtimeHub;
  /** 按会话加载并鉴权纯文本会话；返回 undefined 表示不存在或无权限。 */
  load: TextSessionLoader;
  /**
   * 可选：持久化会话运行状态（running / idle / error / interrupted）。
   * 生产由 main 注入数据库写入；未注入时不写库，仅保留内存生命周期。
   */
  persistState?: (sessionId: string, state: SessionState, runtime?: TextSessionState) => Promise<void>;
  /** 每会话去重窗口大小，默认 128。 */
  recentCapacity?: number;
}

/**
 * 一次运行内仍在途的队列命令（steer / followUp）。
 *
 * runIdentity 只用于在 run 退出时筛出"属于本轮"的在途调用去等待；
 * 跨轮隔离由单飞机制保证（旧 run 未释放占位前，新 Prompt 一律 busy），不依赖签名比对。
 */
interface QueueCall {
  requestId: string;
  runIdentity: number;
  promise: Promise<QueueResult>;
}

interface SessionEntry {
  sessionId: string;
  text: TextSession;
  runtime: SessionRuntime;
  activeRequestId: string | undefined;
  /** 当前运行的签名；每次 run 递增，仅用于退出时筛选本轮的队列调用。 */
  runIdentity: number;
  /** 在持久化预检阶段（占位后、runtime 尚未 running）收到的取消请求，用于阻止随后 dispatch。 */
  cancelRequested: boolean;
  /** 当前运行期间已观测到的终止性事件（失败/中止），用于决定最终结果。 */
  terminalEvent: 'failed' | 'cancelled' | undefined;
  pending: Map<string, Promise<PromptResult>>;
  /** 在途队列命令；与 pending 分开保存，避免参与活跃占位判定。 */
  pendingQueue: Map<string, QueueCall>;
  recent: RecentRequestIds;
  unsubscribeText: () => void;
  unsubscribeState: () => void;
  closePromise: Promise<void> | undefined;
}

/**
 * 有界的最近 requestId 集合：FIFO 淘汰最旧项，避免去重表无限增长。
 * ponytail: 仅保留最近 N 个 requestId；超出窗口的极晚重复会被再次执行。
 * 需要更长幂等窗口时提高 recentCapacity，或改用持久化幂等键。
 */
class RecentRequestIds {
  private readonly ids = new Set<string>();
  private readonly order: string[] = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    if (this.ids.has(id)) return;
    this.ids.add(id);
    this.order.push(id);
    if (this.order.length > this.capacity) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.ids.delete(oldest);
    }
  }
}

function assertToken(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || CONTROL_CHARS.test(value)) {
    throw new RangeError(`Invalid ${name}`);
  }
  return value;
}

/** 事件 payload：只取该事件声明的安全字段，避免把内部对象序列化给客户端。 */
function toEventPayload(event: TextExecutionEvent): Record<string, unknown> {
  switch (event.type) {
    case 'message.delta':
      return { requestId: event.requestId, delta: event.delta };
    case 'agent.error':
      return { requestId: event.requestId, message: event.message };
    case 'tool.started':
    case 'tool.updated':
      return { requestId: event.requestId, toolCallId: event.toolCallId, toolName: event.toolName };
    case 'tool.completed':
    case 'tool.failed':
      return {
        requestId: event.requestId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      };
    default:
      return { requestId: event.requestId };
  }
}

/** 从 Promise.allSettled 结果中收集失败原因。 */
function rejectedReasons(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);
}

/** 收敛完成后传播失败：单个原因原样抛出，多个包成 AggregateError（消息安全）。 */
function throwCollected(results: PromiseSettledResult<unknown>[], message: string): void {
  const reasons = rejectedReasons(results);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, message);
}

/**
 * 纯文本执行协调器：把既有的 SessionRuntime、TextSession 与 RealtimeHub 连接起来。
 *
 * 只执行调用方显式提交的 Prompt，不创建 Shell、文件系统、网络或工具能力，
 * 也不发起任何自主/后台工作流；会话本身由注入的 load 回调提供（应为纯文本会话）。
 * 事件只做结构化映射，失败一律使用固定安全文案。
 */
export class TextExecutionCoordinator {
  private readonly hub: RealtimeHub;
  private readonly load: TextSessionLoader;
  private readonly persistState:
    | ((sessionId: string, state: SessionState, runtime?: TextSessionState) => Promise<void>)
    | undefined;
  private readonly recentCapacity: number;
  private readonly entries = new Map<string, SessionEntry>();
  private readonly loading = new Map<string, Promise<SessionEntry | undefined>>();
  /** 每个会话至多一条在途选模；与 prompt 的占位共同保证同一会话不并发切换/执行。 */
  private readonly selectionFlights = new Map<string, Promise<ModelSelectionResult>>();
  /**
   * 每个会话至多一个在途分支任务（fork 复制源文件 + 登记新会话行）。
   *
   * 存 Promise 而不是 Set：close 需要等待这些任务真正收敛后才能释放资源与关闭数据库。
   */
  private readonly forkFlights = new Map<string, Promise<void>>();
  /** 加载阶段（entry 尚未建立）收到取消的会话；加载完成后消费，避免遗留误取消下一 Prompt。 */
  private readonly loadingCancels = new Set<string>();
  private readonly subscribers = new Map<string, Set<(event: TextExecutionEvent) => void>>();
  private closing = false;

  constructor(options: TextExecutionCoordinatorOptions) {
    const capacity = options.recentCapacity ?? DEFAULT_RECENT_REQUESTS;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid recentCapacity');
    this.hub = options.hub;
    this.load = options.load;
    this.persistState = options.persistState;
    this.recentCapacity = capacity;
  }

  /**
   * 订阅某会话的应用层文本事件，返回解绑函数。
   * 解绑只移除本地监听，不影响正在执行的 Prompt；停止执行只能通过 abort 或 close。
   */
  subscribe(sessionId: string, listener: (event: TextExecutionEvent) => void): () => void {
    assertToken(sessionId, 'sessionId', 64);
    let set = this.subscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.subscribers.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.subscribers.delete(sessionId);
    };
  }

  /**
   * 提交一条纯文本 Prompt 并等待其执行结束。
   *
   * 同一会话内：相同 requestId 的在途请求复用同一结果，已完成的重复请求不再执行；
   * 不同 requestId 在途时返回 busy（显式单飞限制）。
   *
   * @param input.signal 内部精确取消信号（任务队列使用）：只取消本 requestId 的执行，
   *   不改变同一会话的其他请求；缺省时行为与既有调用完全一致。
   */
  async prompt(input: {
    sessionId: unknown;
    requestId: unknown;
    text: unknown;
    signal?: AbortSignal;
  }): Promise<PromptResult> {
    const sessionId = assertToken(input.sessionId, 'sessionId', 64);
    const requestId = assertToken(input.requestId, 'requestId', 128);
    if (typeof input.text !== 'string') throw new TypeError('Invalid text');
    const signal = input.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Invalid signal');
    // 关闭中不再为新请求加载资源；但同一 requestId 的在途请求可直接复用其结果。
    if (this.closing) {
      const inFlight = this.entries.get(sessionId)?.pending.get(requestId);
      if (inFlight) return inFlight;
      return { sessionId, requestId, status: 'closed' };
    }
    // 取消信号在入口已触发：不加载也不写库；同一 requestId 的在途请求仍按既有语义复用。
    if (signal?.aborted) {
      const inFlight = this.entries.get(sessionId)?.pending.get(requestId);
      if (inFlight) return inFlight;
      return { sessionId, requestId, status: 'cancelled' };
    }
    // 选模占位后，任何 Prompt 在第一个 await 前就直接 busy，不等待也不抢占。
    if (this.selectionFlights.has(sessionId)) return { sessionId, requestId, status: 'busy' };
    // 分支占位（forkExclusive）同样在第一个 await 前直接拒绝，避免与文件复制/登记并发。
    if (this.forkFlights.has(sessionId)) return { sessionId, requestId, status: 'busy' };

    let entry: SessionEntry | undefined;
    try {
      entry = await this.resolveEntry(sessionId);
    } catch {
      this.loadingCancels.delete(sessionId);
      return { sessionId, requestId, status: 'failed' };
    }
    if (!entry) {
      this.loadingCancels.delete(sessionId);
      // 关闭期间 load 会卸载会话并返回 undefined：按关闭处理，不能误报资源不存在。
      if (this.closing) return { sessionId, requestId, status: 'closed' };
      return { sessionId, requestId, status: 'not_found' };
    }

    // 同 requestId 的在途结果优先复用（即使关闭中也让调用方拿到其最终结果，不另起执行）。
    const inFlight = entry.pending.get(requestId);
    if (inFlight) return inFlight;
    if (this.closing) {
      this.loadingCancels.delete(sessionId);
      return { sessionId, requestId, status: 'closed' };
    }
    // resolveEntry 让出的微任务窗口内可能已被选模占位：此时不得与选模争抢。
    // 放在同 requestId 在途复用之后，保持既有复用优先级不被污染。
    if (this.selectionFlights.has(sessionId)) {
      this.loadingCancels.delete(sessionId);
      return { sessionId, requestId, status: 'busy' };
    }
    // resolveEntry 让出的微任务窗口内可能已被 fork 占位：不得与文件级分支并发。
    if (this.forkFlights.has(sessionId)) {
      this.loadingCancels.delete(sessionId);
      return { sessionId, requestId, status: 'busy' };
    }
    if (entry.recent.has(requestId)) {
      this.loadingCancels.delete(sessionId);
      return { sessionId, requestId, status: 'duplicate' };
    }
    // 取消发生在加载期间：加载完成后直接收敛，不写 running、不 dispatch 模型。
    // loadingCancels 只属于按会话 abort 的既有语义，signal 从不写入，也不在这里消费。
    if (signal?.aborted) {
      entry.recent.add(requestId);
      return { sessionId, requestId, status: 'cancelled' };
    }

    // 加载阶段的取消作为本次 run 的初始取消标记；统一走 run，登记 pending 后由 run 收敛。
    const cancelledDuringLoad = this.loadingCancels.delete(sessionId);
    const run = this.run(entry, requestId, input.text, cancelledDuringLoad, signal);
    entry.pending.set(requestId, run);
    try {
      return await run;
    } finally {
      entry.pending.delete(requestId);
    }
  }

  /** 中止某会话的活动请求；返回是否确有活动请求被中止。 */
  async abort(sessionId: string): Promise<boolean> {
    assertToken(sessionId, 'sessionId', 64);
    const entry = this.entries.get(sessionId);
    if (entry) {
      // 已在运行时沿用 SessionRuntime 的中止逻辑（模型调用/事件由适配器收敛）。
      if (entry.runtime.state === 'running') {
        await entry.runtime.abort();
        return true;
      }
      // 已占位但仍在持久化预检（runtime 尚未 running）：记取消，稍后阻止 dispatch。
      if (entry.activeRequestId !== undefined) {
        entry.cancelRequested = true;
        return true;
      }
      return false;
    }
    // entry 尚未建立但正在加载：记取消，加载完成后消费。
    if (this.loading.has(sessionId)) {
      this.loadingCancels.add(sessionId);
      return true;
    }
    return false;
  }

  /**
   * 向正在运行的活动 entry 注入一条运行中指令。
   *
   * 只在 SDK 真实运行中注入；不创建新会话、不转成 Prompt、不排到下一轮。
   * 该命令的 requestId 只用于 ACK 关联与去重，不覆盖活动占位、不改终态、不写运行状态。
   */
  async steer(input: { sessionId: unknown; requestId: unknown; text: unknown }): Promise<QueueResult> {
    return this.queueCommand('steer', input);
  }

  /** 向正在运行的活动 entry 注入一条后续指令；语义同 steer，投递时机晚于当前运行收尾。 */
  async followUp(input: { sessionId: unknown; requestId: unknown; text: unknown }): Promise<QueueResult> {
    return this.queueCommand('followUp', input);
  }

  /**
   * 读取已加载会话的真实运行能力投影。
   *
   * 会话未加载或适配器不提供状态时返回 undefined，让调用方明确表达 unknown，
   * 不以伪造的空值冒充"已加载但无模型"。
   */
  runtimeState(sessionId: string): TextSessionState | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry || typeof entry.text.getState !== 'function') return undefined;
    return entry.text.getState();
  }

  /**
   * 已加载会话的安全运行状态投影列表。
   *
   * 与 runtimeState 同口径：只返回确实提供 getState 的已加载会话；
   * 读取异常跳过该会话（只记固定日志），不向统计调用方抛错。
   *
   * @returns 每项为会话 ID 与适配器投影；不包含 SDK 对象或凭据。
   */
  runtimeStates(): Array<{ sessionId: string; state: TextSessionState }> {
    const result: Array<{ sessionId: string; state: TextSessionState }> = [];
    for (const entry of this.entries.values()) {
      if (typeof entry.text.getState !== 'function') continue;
      const state = this.readStateSafely(entry);
      if (state !== undefined) result.push({ sessionId: entry.sessionId, state });
    }
    return result;
  }

  /**
   * 切换某会话使用的模型；只允许部署 Provider 内由适配器解析的模型。
   *
   * 在任何 await 之前占住选模位（与 Prompt 共用单飞语义），加载会话通过既有
   * `load`（含工作区授权校验）完成；不写运行状态、不发自造事件，
   * 切换结果由调用方按约定广播 runtime 事件并投影到数据库。
   */
  async setModel(input: {
    sessionId: unknown;
    provider: unknown;
    id: unknown;
  }): Promise<ModelSelectionResult> {
    const sessionId = assertToken(input.sessionId, 'sessionId', 64);
    // 模型标识是展示标识，长度上限与 shared/protocol 的 200 对齐。
    const provider = assertToken(input.provider, 'provider', MAX_MODEL_ID_LENGTH);
    const id = assertToken(input.id, 'id', MAX_MODEL_ID_LENGTH);
    if (this.closing) return { status: 'closed' };
    // 分支占位期间源会话必须静止：拒绝选模，避免 fork 复制文件时内存模型被替换。
    if (this.forkFlights.has(sessionId)) return { status: 'busy' };

    // 同步占位前先拒绝真正在跑/已占位的会话；之后到达的 Prompt 一律 busy。
    const entry = this.entries.get(sessionId);
    if (
      entry !== undefined
      && (entry.runtime.state === 'running'
        || entry.activeRequestId !== undefined
        || entry.pending.size > 0
        // 防御外部 SDK 已在流式运行、而 runtime 状态尚未更新的窗口。
        || entry.text.isRunning())
    ) {
      return { status: 'busy' };
    }
    // 加载中的会话同样不可切换：其运行尚未建立，切换会与加载竞态。
    if (this.loading.has(sessionId) || this.selectionFlights.has(sessionId)) return { status: 'busy' };

    const selection = this.applyModelSelection(sessionId, provider, id);
    this.selectionFlights.set(sessionId, selection);
    try {
      return await selection;
    } finally {
      if (this.selectionFlights.get(sessionId) === selection) this.selectionFlights.delete(sessionId);
    }
  }

  /** 选模主体：加载、关闭/取消复核、调用适配器与失败卸载；不触碰占位清理。 */
  private async applyModelSelection(
    sessionId: string,
    provider: string,
    id: string,
  ): Promise<ModelSelectionResult> {
    let entry: SessionEntry | undefined;
    try {
      entry = await this.resolveEntry(sessionId);
    } catch {
      console.warn('Text model selection failed: session load error');
      return { status: 'failed' };
    }
    if (entry === undefined) {
      // 关闭期间 resolveEntry 会卸载并返回 undefined，按关闭处理而不是资源不存在。
      return { status: this.closing ? 'closed' : 'failed' };
    }
    if (this.closing) return { status: 'closed' };
    // 加载期间收到取消：不应用选模，保持会话原状并消费取消标记。
    if (this.loadingCancels.delete(sessionId)) return { status: 'failed' };
    // 选模占位期间不会有 Prompt 占位；这里复核防御加载与占位之间的竞态。
    if (
      // 加载让出的微任务窗口内可能已被 fork 占位（分支要求源会话静止）。
      this.forkFlights.has(sessionId)
      || entry.runtime.state === 'running'
      || entry.activeRequestId !== undefined
      || entry.pending.size > 0
      || entry.text.isRunning()
    ) {
      return { status: 'busy' };
    }

    try {
      const runtime = await entry.text.setModel({ provider, id });
      return { status: 'changed', runtime };
    } catch (error) {
      if (error instanceof TextSessionModelError) return { status: 'unavailable' };
      // SDK 可能已替换内存模型却没写成 transcript：卸载 entry，让下一次操作
      // 从磁盘记录重载，禁止继续用未持久化的暂态模型执行。closeEntry 不等待
      // selectionFlights，因此不会与本次选模互相等待。
      try {
        await this.closeEntry(entry);
      } catch {
        // 卸载失败不改变本次安全失败结果，最坏情况仍是原 entry（适配器已自锁）。
      }
      console.warn('Text model selection failed after SDK call');
      return { status: 'failed' };
    }
  }

  /**
   * 在会话级互斥 gate 下执行一次分支任务（复制源会话文件 + 登记新会话行）。
   *
   * 任何 await 之前同步占位，因此同 tick 到达的 Prompt、选模与并发的分支任务
   * 都会看到占位并直接得到 busy；运行中、已占位、加载中或选模中的会话不排队、不等待。
   * busy/closed 时 task 根本不执行，调用方可安全映射为 409/503。
   *
   * @param sessionId 已由调用方完成归属校验的会话 ID。
   * @param task 需要独占源会话文件的任务；抛错原样向上传播，占位仍会释放。
   * @returns 成功时携带 task 结果；未执行时给出一致的 busy/closed 原因。
   */
  async forkExclusive<T>(
    sessionId: string,
    task: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: 'busy' | 'closed' }> {
    assertToken(sessionId, 'sessionId', 64);
    if (this.closing) return { ok: false, reason: 'closed' };
    if (this.forkFlights.has(sessionId)) return { ok: false, reason: 'busy' };
    const entry = this.entries.get(sessionId);
    if (
      entry !== undefined
      && (entry.runtime.state === 'running'
        || entry.activeRequestId !== undefined
        || entry.pending.size > 0
        // 防御外部 SDK 已在流式运行、而 runtime 状态尚未更新的窗口。
        || entry.text.isRunning())
    ) {
      return { ok: false, reason: 'busy' };
    }
    // 加载或选模进行中同样拒绝：源会话尚未静止，复制会与加载/切换竞态。
    if (this.loading.has(sessionId) || this.selectionFlights.has(sessionId)) {
      return { ok: false, reason: 'busy' };
    }

    // 同步占位：必须在任何 await 之前登记，保证同 tick 的两个方向互斥。
    let release!: () => void;
    const placeholder = new Promise<void>((resolve) => { release = resolve; });
    this.forkFlights.set(sessionId, placeholder);
    try {
      return { ok: true, value: await task() };
    } finally {
      // 先摘除占位再放行等待者，避免 close 的等待恢复后仍看到旧占位。
      this.forkFlights.delete(sessionId);
      release();
    }
  }

  private async queueCommand(
    kind: 'steer' | 'followUp',
    input: { sessionId: unknown; requestId: unknown; text: unknown },
  ): Promise<QueueResult> {
    const sessionId = assertToken(input.sessionId, 'sessionId', 64);
    const requestId = assertToken(input.requestId, 'requestId', 128);
    if (typeof input.text !== 'string') throw new TypeError('Invalid text');

    const entry = this.entries.get(sessionId);
    // 未加载的 entry 不会因队列命令而新建会话。
    // 资源是否存在已由调用方（lookupOwnedSession）确认，这里只说明"尚无可注入的运行"，
    // 不得回报 not_found，否则会把真实存在的空闲会话误报为不存在。
    if (!entry) {
      return { sessionId, requestId, status: this.closing ? 'closed' : 'not_running' };
    }
    if (this.closing) return { sessionId, requestId, status: 'closed' };

    // 同 id 的在途队列命令直接复用，绝不重复入队。
    const inFlight = entry.pendingQueue.get(requestId);
    if (inFlight) return inFlight.promise;
    // 与当前运行占位同 id：属于原 Prompt，不得当作队列命令再执行一次。
    if (entry.activeRequestId === requestId) return { sessionId, requestId, status: 'duplicate' };
    if (entry.recent.has(requestId)) return { sessionId, requestId, status: 'duplicate' };
    // 只在真实运行中注入：占位存在但尚未进入 SDK 运行（预检/加载）同样拒绝。
    if (entry.activeRequestId === undefined || !entry.text.isRunning()) {
      return { sessionId, requestId, status: 'not_running' };
    }

    const call: QueueCall = {
      requestId,
      runIdentity: entry.runIdentity,
      promise: this.deliverQueuedInput(entry, kind, requestId, input.text),
    };
    entry.pendingQueue.set(requestId, call);
    try {
      return await call.promise;
    } finally {
      // 只删自己这一条，避免误删同 id 被后续覆盖的新调用；完成后回收，Map 不会无限增长。
      if (entry.pendingQueue.get(requestId) === call) entry.pendingQueue.delete(requestId);
    }
  }

  /**
   * 注入并确认队列命令的最终结果。
   *
   * 注入调用含 await，期间原运行可能自然结束或被中止；入队后若会话已不在运行，
   * 该消息不会被本轮消费，必须明确回 not_running 并由 run 退出时的收敛清除残留。
   */
  private async deliverQueuedInput(
    entry: SessionEntry,
    kind: 'steer' | 'followUp',
    requestId: string,
    text: string,
  ): Promise<QueueResult> {
    const { sessionId } = entry;
    let disposition: TextSessionQueuedDisposition;
    try {
      disposition = kind === 'steer' ? await entry.text.steer(text) : await entry.text.followUp(text);
    } catch {
      // SDK 可能在完成入队后才抛错：无法判定是否已入队，因此明确 failed 并计入去重，
      // 重试同 id 会得到 duplicate，避免重复注入。不透出原始异常。
      entry.recent.add(requestId);
      return { sessionId, requestId, status: 'failed' };
    }
    entry.recent.add(requestId);
    // 注入期间运行已收尾：该条已不可能被本轮消费，明确 not_running，不假装 queued。
    if (!entry.text.isRunning()) {
      return { sessionId, requestId, status: 'not_running' };
    }
    return { sessionId, requestId, status: disposition };
  }

  /**
   * 同步进入关闭态：立即拒绝新的 Prompt、队列命令、选模与分支，不等待任何资源收敛。
   *
   * 供进程入口在收到 SIGTERM 时调用，使「拒绝新执行」从信号到达就生效，
   * 而不是等 Fastify 的 onClose 才开始；随后仍由 close() 完成全部收敛。
   */
  beginShutdown(): void {
    this.closing = true;
  }

  /**
   * 拒绝新 Prompt，等待所有活动请求退出，并释放每个会话的事件订阅与文本会话。
   *
   * @param options.graceMs 在途执行的自然收尾宽限期；默认 0 表示立即中止（既有语义）。
   * @throws RangeError graceMs 不是 0..60000 之间的安全整数。
   */
  async close(options: CloseOptions = {}): Promise<void> {
    const graceMs = options.graceMs ?? 0;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > MAX_SHUTDOWN_GRACE_MS) {
      throw new RangeError('Invalid graceMs');
    }
    this.closing = true;
    // 先等所有在途 load 收敛：关闭后 resolveEntry 会卸载新会话，不再建立条目。
    await Promise.allSettled([...this.loading.values()]);
    this.loadingCancels.clear();
    // 再等在途选模收敛：它可能正在切换模型或卸载 entry，必须先于资源释放完成。
    await Promise.allSettled([...this.selectionFlights.values()]);
    // 再等在途分支任务收敛：fork 会复制源文件并登记新会话行，必须先于释放与 DB 关闭完成。
    await Promise.allSettled([...this.forkFlights.values()]);
    // 宽限期只覆盖在途 Prompt：新请求已被 closing 拒绝，等待有明确上限。
    if (graceMs > 0) await this.waitForIdle(graceMs);
    const entries = [...this.entries.values()];
    // 全体条目一并收敛，全部 settle 后再统一抛错，避免个别失败导致其余会话仍在写时提前释放资源。
    const results = await Promise.allSettled(entries.map((entry) => this.closeEntry(entry)));
    this.subscribers.clear();
    throwCollected(results, 'Coordinator close failed');
  }

  /**
   * 在限定时间内等待所有在途 Prompt 自然收尾；超时直接返回，由 closeEntry 走中止链路。
   *
   * 定时器在两条路径上都会清除，不留下额外引用或未处理的拒绝。
   */
  private async waitForIdle(graceMs: number): Promise<void> {
    const active = [...this.entries.values()].flatMap((entry) => [...entry.pending.values()]);
    if (active.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); });
    try {
      await Promise.race([Promise.allSettled(active), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async run(
    entry: SessionEntry,
    requestId: string,
    text: string,
    cancelledDuringLoad = false,
    signal?: AbortSignal,
  ): Promise<PromptResult> {
    const { sessionId } = entry;
    // 单飞以同步占位为准：任何 await 之前先占住 activeRequestId，后续并发请求直接 busy 且不清占位。
    if (entry.activeRequestId !== undefined) return { sessionId, requestId, status: 'busy' };
    entry.activeRequestId = requestId;
    // 每轮 run 换签名：之后到达的队列命令都归属于这一轮。
    entry.runIdentity += 1;
    const identity = entry.runIdentity;
    // 初始即带入加载期取消；不得在开头清零，否则会丢掉这次取消。
    entry.cancelRequested = cancelledDuringLoad;
    entry.terminalEvent = undefined;
    /**
     * 精确取消：只有当前占位仍是本 requestId 时才生效，避免误取消同会话的后续请求。
     * 运行中的 SDK 中止失败只记固定日志，不产生未处理的拒绝。
     */
    const onAbort = (): void => {
      if (entry.activeRequestId !== requestId) return;
      entry.cancelRequested = true;
      if (entry.runtime.state === 'running') {
        void entry.runtime.abort().catch(() => {
          console.warn('Text execution abort failed');
        });
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // 绑定前信号已触发：补一次检查，避免错过。
    if (signal?.aborted) onAbort();
    let result: PromptResult;
    try {
      result = await this.runBody(entry, requestId, text);
      return result;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      // 退出顺序：先等本轮队列调用收敛并清残余，最后放开占位。
      // 清理失败也必须释放占位，否则该会话会永久 busy；失败本身照常向上传播。
      try {
        await this.settleQueueCalls(entry, identity);
      } finally {
        entry.activeRequestId = undefined;
        entry.cancelRequested = false;
        entry.terminalEvent = undefined;
      }
    }
  }

  /** run 主体：持久化预检、模型执行与终态写入；不触碰占位清理。 */
  private async runBody(entry: SessionEntry, requestId: string, text: string): Promise<PromptResult> {
    const { sessionId } = entry;
    // 加载期已取消：无需写 running，直接落 idle、记去重、发安全终止事件并回 cancelled。
    if (entry.cancelRequested) {
      return await this.finishCancelled(entry, requestId);
    }
    // 先写运行态；写失败禁止发起模型执行，以可识别的 failed 结果返回。
    try {
      await this.persist(entry, 'running');
    } catch {
      return { sessionId, requestId, status: 'failed' };
    }
    // 写运行态期间可能已进入关闭：关闭期间不允许启动模型，收敛为 interrupted。
    if (this.closing) {
      await this.persist(entry, 'interrupted');
      return { sessionId, requestId, status: 'closed' };
    }
    // 持久化预检期间收到取消：不 dispatch，落 idle、回 cancelled 并记入去重窗口。
    if (entry.cancelRequested) {
      return await this.finishCancelled(entry, requestId);
    }

    // Prompt 正式开始：发布一次可回放的运行时投影（模型 + 载入时的累计用量）。
    this.publishRuntime(entry);
    const outcome = await this.execute(entry, requestId, text);
    // execute 已返回：SDK 终态与最新用量已写入会话，发布更新后的投影；失败/中止同样覆盖。
    this.publishRuntime(entry);
    if (outcome.status === 'busy' || outcome.status === 'closed') {
      // 未能真正启动模型（竞态/关闭）：把已写入的 running 收敛为 idle 或 interrupted。
      await this.persist(entry, this.closing ? 'interrupted' : 'idle');
      return { sessionId, requestId, status: outcome.status };
    }
    const finalState: SessionState = outcome.status === 'failed'
      ? 'error'
      : outcome.status === 'cancelled'
        ? (this.closing ? 'interrupted' : 'idle')
        : 'idle';
    // 终态持久化失败不吞：异常向上传播，由实时层转成安全错误。
    await this.persist(entry, finalState);
    return { sessionId, requestId, status: outcome.status };
  }

  /**
   * run 退出前收敛本轮所有队列调用，然后清掉 SDK 队列残留。
   *
   * 只等待签名属于本轮的队列调用；跨轮隔离由单飞机制保证（旧 run 未释放占位时新 Prompt 为 busy）。
   * 清残余放在全部 settle 之后，保证不会误删仍在入队途中的合法消息。
   */
  private async settleQueueCalls(entry: SessionEntry, identity: number): Promise<void> {
    for (;;) {
      const mine = [...entry.pendingQueue.values()].filter((call) => call.runIdentity === identity);
      if (mine.length === 0) break;
      await Promise.allSettled(mine.map((call) => call.promise));
    }
    // 运行已结束：此时队列里剩下的都是本轮未被 SDK 消费的残余，丢弃并只记条数。
    const dropped = entry.text.clearQueue();
    if (dropped > 0) {
      console.warn(`Text execution discarded ${dropped} unconsumed queued input(s)`);
    }
  }

  /** 取消已占位的请求：记去重、落 idle、发安全终止事件并回 cancelled（不 dispatch 模型）。 */
  private async finishCancelled(entry: SessionEntry, requestId: string): Promise<PromptResult> {
    const { sessionId } = entry;
    entry.cancelRequested = false;
    entry.recent.add(requestId);
    await this.persist(entry, 'idle');
    this.publish(sessionId, { type: 'agent.aborted', sessionId, requestId });
    return { sessionId, requestId, status: 'cancelled' };
  }

  /** 执行一次模型调用并归一化终止结果；不触碰持久化与占位清理。 */
  private async execute(
    entry: SessionEntry,
    requestId: string,
    text: string,
  ): Promise<{ status: PromptResult['status'] }> {
    const { sessionId } = entry;
    try {
      await entry.runtime.prompt(text);
      // SDK 可能先发 failed/cancelled 事件再正常 resolve Prompt，此时结果以事件为准。
      const status = entry.terminalEvent ?? 'completed';
      entry.recent.add(requestId);
      return { status };
    } catch (error) {
      // 事件已发出终止事件后 Prompt 又抛出：结果沿用事件，且不再追加第二个终止事件。
      const terminal = entry.terminalEvent;
      if (terminal) {
        entry.recent.add(requestId);
        return { status: terminal };
      }
      const message = error instanceof Error ? error.message : '';
      if (message.includes('already running')) return { status: 'busy' };
      if (message.includes('closing')) return { status: 'closed' };
      this.publish(sessionId, { type: 'agent.error', sessionId, requestId, message: TEXT_FAILED_MESSAGE });
      entry.recent.add(requestId);
      return { status: 'failed' };
    }
  }

  /**
   * 运行状态持久化；未注入回调时视为无操作。
   *
   * 每个状态边界都附带适配器安全投影的最新模型/思考等级与统计；
   * 读取失败只记固定日志并省略该参数，不阻断状态写入与执行。
   */
  private async persist(entry: SessionEntry, state: SessionState): Promise<void> {
    if (!this.persistState) return;
    await this.persistState(entry.sessionId, state, this.readStateSafely(entry));
  }

  /** 读取适配器只读状态；会话桩或 SDK 异常不得影响 Prompt 结果与清理。 */
  private readStateSafely(entry: SessionEntry): TextSessionState | undefined {
    try {
      return entry.text.getState();
    } catch {
      console.warn(RUNTIME_PROJECTION_WARNING);
      return undefined;
    }
  }

  /**
   * 发布一次可回放的运行时投影（runtime.updated）。
   *
   * 只允许在状态边界（Prompt 起止）调用，不在 delta/工具事件上重复扫描统计；
   * 读取或校验异常只记固定日志，绝不影响 Prompt 结果与资源清理。
   */
  private publishRuntime(entry: SessionEntry): void {
    try {
      const state = this.readStateSafely(entry);
      if (state === undefined) return;
      const runtime = RuntimeProjectionSchema.parse(toRuntimeProjection(state));
      this.hub.publish(entry.sessionId, {
        type: 'runtime.updated',
        payload: RuntimeUpdatedPayloadSchema.parse({ runtime }),
      });
    } catch {
      console.warn(RUNTIME_PROJECTION_WARNING);
    }
  }

  private async resolveEntry(sessionId: string): Promise<SessionEntry | undefined> {
    const existing = this.entries.get(sessionId);
    if (existing) return existing;

    let loading = this.loading.get(sessionId);
    if (!loading) {
      loading = (async () => {
        const text = await this.load(sessionId);
        if (!text) {
          this.loadingCancels.delete(sessionId);
          return undefined;
        }
        if (this.closing) {
          await text.dispose();
          this.loadingCancels.delete(sessionId);
          return undefined;
        }
        return this.createEntry(sessionId, text);
      })().finally(() => { this.loading.delete(sessionId); });
      this.loading.set(sessionId, loading);
    }
    return loading;
  }

  private createEntry(sessionId: string, text: TextSession): SessionEntry {
    const runtime = new SessionRuntime(text);
    const entry: SessionEntry = {
      sessionId,
      text,
      runtime,
      activeRequestId: undefined,
      runIdentity: 0,
      cancelRequested: false,
      terminalEvent: undefined,
      pending: new Map(),
      pendingQueue: new Map(),
      recent: new RecentRequestIds(this.recentCapacity),
      unsubscribeText: () => {},
      unsubscribeState: () => {},
      closePromise: undefined,
    };
    entry.unsubscribeText = text.subscribe((event) => { this.onText(entry, event); });
    entry.unsubscribeState = runtime.subscribe((state) => { this.onState(entry, state); });
    this.entries.set(sessionId, entry);
    return entry;
  }

  private async closeEntry(entry: SessionEntry): Promise<void> {
    entry.closePromise ??= (async () => {
      let runtimeError: unknown;
      try {
        await entry.runtime.close();
      } catch (error) {
        runtimeError = error;
      }
      // 等待尾部持久化：run 的终态写入可能在本轮 runtime 结束后才完成，必须先收敛再释放。
      // 队列命令同样在途：一并收敛，避免 dispose 后被异步续体写入。
      const results = await Promise.allSettled([
        ...entry.pending.values(),
        ...[...entry.pendingQueue.values()].map((call) => call.promise),
      ]);
      entry.pendingQueue.clear();
      entry.unsubscribeText();
      entry.unsubscribeState();
      try {
        await entry.text.dispose();
      } catch {
        // 释放阶段的错误不应阻断其余会话的清理。
      }
      this.entries.delete(entry.sessionId);
      // 清理完成后再传播失败（runtime 或尾部持久化），不被 allSettled 吞掉。
      const errors = [runtimeError, ...rejectedReasons(results)].filter((value) => value !== undefined);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Session close failed');
    })();
    return entry.closePromise;
  }

  private onText(entry: SessionEntry, event: TextSessionEvent): void {
    const requestId = entry.activeRequestId;
    if (requestId === undefined) return;
    switch (event.type) {
      case 'text_delta':
        this.publish(entry.sessionId, { type: 'message.delta', sessionId: entry.sessionId, requestId, delta: event.delta });
        return;
      // 工具事件只是运行中的进度信息，绝不能落到下面的终止分支。
      case 'tool_started':
      case 'tool_updated':
      case 'tool_completed':
      case 'tool_failed':
        this.publish(entry.sessionId, toToolExecutionEvent(entry.sessionId, requestId, event));
        return;
      case 'failed':
      case 'cancelled':
        break;
    }
    // 每轮运行最多一个终止事件：后续重复的 failed/cancelled 一律忽略。
    if (entry.terminalEvent !== undefined) return;
    if (event.type === 'failed') {
      entry.terminalEvent = 'failed';
      this.publish(entry.sessionId, { type: 'agent.error', sessionId: entry.sessionId, requestId, message: TEXT_FAILED_MESSAGE });
    } else {
      entry.terminalEvent = 'cancelled';
      this.publish(entry.sessionId, { type: 'agent.aborted', sessionId: entry.sessionId, requestId });
    }
  }

  private onState(entry: SessionEntry, state: 'idle' | 'running'): void {
    const requestId = entry.activeRequestId;
    if (requestId === undefined) return;
    if (state === 'running') {
      this.publish(entry.sessionId, { type: 'agent.started', sessionId: entry.sessionId, requestId });
    } else {
      this.publish(entry.sessionId, { type: 'agent.idle', sessionId: entry.sessionId, requestId });
    }
  }

  /** 发布到实时事件中枢，并同步通知本地订阅者；单个订阅者异常不拖垮执行。 */
  private publish(sessionId: string, event: TextExecutionEvent): void {
    this.hub.publish(sessionId, { type: event.type, payload: toEventPayload(event) });

    const listeners = this.subscribers.get(sessionId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // 应用层订阅者的异常不应影响文本执行。
      }
    }
  }
}
