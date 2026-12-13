/**
 * 会话持久任务队列面板（Composer 上方的紧凑任务区）。
 *
 * 职责边界：
 * - 只使用 HTTP 任务接口（`GET/POST /sessions/:sessionId/tasks`、`POST /tasks/:taskId/cancel`），
 *   不参与实时事件、不改写会话状态，也不回传 prompt；
 * - 一个面板实例只服务一个会话：外层按 sessionId 重建，切会话即中止在途请求，
 *   迟到的读取/提交/取消结果不会再写进新会话；
 * - `requestId` 与提交内容绑定并保留到成功为止，网络中断后原样重试不会产生第二个任务；
 * - 只在存在 `queued` / `running` 任务时轮询，全部终态后不再发请求。
 *
 * 服务端契约见 `apps/server/src/tasks-http.ts` 与 `packages/shared/src/index.ts`。
 */
import { useEffect, useRef, useState } from 'react';
import { MAX_NAME_LENGTH, MAX_TASK_PROMPT_LENGTH, type Task, type TaskStatus } from '@pi-workspace/shared';
import { WorkspaceApiError, type WorkspaceApi } from './workspace-api.ts';

/** 默认轮询间隔：仅在存在排队/运行中任务时生效。 */
const DEFAULT_POLL_INTERVAL_MS = 3000;

/**
 * 任务接口的错误文案。
 *
 * 未配置执行器是部署事实而不是故障码：给出可操作的说明，其余错误仍交给注入的收敛函数。
 */
export function taskErrorMessage(error: unknown, fallback: (error: unknown) => string): string {
  if (error instanceof WorkspaceApiError && error.code === 'TASK_EXECUTOR_UNAVAILABLE') {
    return '服务端未配置任务执行器，任务区暂不可用。';
  }
  return fallback(error);
}

/** 仍在推进的任务状态；其余状态都是终态，不再轮询也不能取消。 */
const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['queued', 'running']);

/** 任务是否仍在排队或运行中。 */
export function isTaskActive(task: Task): boolean {
  return ACTIVE_STATUSES.has(task.status);
}

/** 状态到界面文案；未知状态回落到原值，不伪造语义。 */
export function taskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '执行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'aborted':
      return '已中止';
    case 'interrupted':
      return '已中断';
    default:
      return status;
  }
}

/** 状态徽标色调；文字本身已表达状态，颜色只做辅助。 */
export function taskStatusTone(status: TaskStatus): 'ok' | 'warn' | 'bad' | 'muted' {
  switch (status) {
    case 'completed':
      return 'ok';
    case 'running':
      return 'warn';
    case 'failed':
    case 'interrupted':
      return 'bad';
    default:
      return 'muted';
  }
}

/**
 * 取消请求返回后的提示文案。
 *
 * 服务端对已结束的任务幂等返回 200 与真实终态，只有真的停在 `aborted` 才算取消；
 * 其余终态如实说明「已结束」，不谎称取消成功。
 */
export function cancelNotice(task: Task): string {
  if (task.status === 'aborted') return `已取消任务「${task.title}」。`;
  return `任务「${task.title}」${taskStatusLabel(task.status)}。`;
}

/** 任务面板快照：控制器持有全部状态，组件只渲染。 */
export type TaskPanelState = {
  /** `null` 表示尚未读取成功，与「读取成功但没有任务」区分。 */
  tasks: Task[] | null;
  loading: boolean;
  /** 有提交在途：同步置位，连点不会发出第二条创建请求。 */
  submitting: boolean;
  /** 正在取消的任务 ID。 */
  cancelling: ReadonlySet<string>;
  error: string | null;
  notice: string | null;
};

/** 初始快照；控制器每次派生新对象，组件不做就地修改。 */
export const EMPTY_TASK_PANEL_STATE: TaskPanelState = {
  tasks: null,
  loading: false,
  submitting: false,
  cancelling: new Set<string>(),
  error: null,
  notice: null,
};

export type TaskQueueOptions = {
  api: WorkspaceApi;
  sessionId: string;
  /** 错误文案的收敛函数；由调用方注入，避免面板与页面模块互相引用。 */
  errorMessage: (error: unknown) => string;
  onChange: (state: TaskPanelState) => void;
  /** 幂等键生成器；测试注入固定值。 */
  newRequestId?: () => string;
  pollIntervalMs?: number;
};

/**
 * 单会话任务队列控制器。
 *
 * 所有请求都挂在实例上：`dispose()` 之后在途请求被中止，任何迟到的响应都不再回调，
 * 因此切会话不需要额外的代际戳。
 */
export class TaskQueue {
  private readonly api: WorkspaceApi;
  private readonly sessionId: string;
  private readonly errorMessage: (error: unknown) => string;
  private readonly onChange: (state: TaskPanelState) => void;
  private readonly newRequestId: () => string;
  private readonly pollIntervalMs: number;

  private state: TaskPanelState = EMPTY_TASK_PANEL_STATE;
  private disposed = false;
  private readAbort: AbortController | null = null;
  private submitAbort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readSeq = 0;
  private submitSeq = 0;
  /** 在途提交标记：必须在 await 之前同步置位，否则连点会发第二条请求。 */
  private pendingSubmit = false;
  /** 已提交但尚未成功的草稿：requestId 与内容一起保留，重试复用同一个幂等键。 */
  private draft: { requestId: string; title: string; prompt: string } | null = null;
  private readonly activeCancel = new Map<string, AbortController>();
  private readonly cancelSeqs = new Map<string, number>();

  constructor(options: TaskQueueOptions) {
    this.api = options.api;
    this.sessionId = options.sessionId;
    this.errorMessage = (error) => taskErrorMessage(error, options.errorMessage);
    this.onChange = options.onChange;
    this.newRequestId = options.newRequestId ?? (() => crypto.randomUUID());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  /** 当前快照。 */
  getState(): TaskPanelState {
    return this.state;
  }

  /** 首次读取任务列表，并按需启动轮询。 */
  async start(): Promise<void> {
    await this.refresh();
  }

  /** 释放：中止全部在途请求、停止轮询，之后不再回调。 */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.readAbort?.abort();
    this.readAbort = null;
    this.submitAbort?.abort();
    this.submitAbort = null;
    for (const controller of this.activeCancel.values()) controller.abort();
    this.activeCancel.clear();
  }

  /**
   * 读取任务列表。
   *
   * `quiet` 用于轮询：不显示加载态，但失败仍然报错，避免「看起来正常其实断了」。
   */
  async refresh(quiet = false): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.readSeq;
    this.readAbort?.abort();
    const controller = new AbortController();
    this.readAbort = controller;
    if (!quiet) this.patch({ loading: true, error: null });
    try {
      const tasks = await this.api.listTasks(this.sessionId, { signal: controller.signal });
      if (!this.ownsRead(seq)) return;
      this.patch({ tasks, loading: false, error: null });
      this.schedulePoll();
    } catch (error) {
      if (!this.ownsRead(seq)) return;
      // 不清空已有列表：读失败时保留上一次成功的结果，只把错误显示出来。
      this.patch({ loading: false, error: this.errorMessage(error) });
      // 已有列表时按瞬时故障继续轮询，否则一次网络抖动会让队列永久停摆；
      // 从未读成功过则不自动重试，避免会话失效后无限请求。
      if (this.state.tasks !== null) this.schedulePoll();
    }
  }

  /**
   * 入队任务；返回是否成功。
   *
   * 提交中再次调用直接返回 `false`（防连点）；成功后清空草稿，下次提交换新的 requestId。
   */
  async submit(title: string, prompt: string): Promise<boolean> {
    const trimmedTitle = title.trim();
    if (this.disposed || this.pendingSubmit) return false;
    if (trimmedTitle.length === 0 || prompt.trim().length === 0) return false;
    // 幂等键与内容绑定：内容不变就复用，断网重试仍是同一个任务；内容改变才换新键。
    if (this.draft === null || this.draft.title !== trimmedTitle || this.draft.prompt !== prompt) {
      this.draft = { requestId: this.newRequestId(), title: trimmedTitle, prompt };
    }
    const draft = this.draft;
    this.pendingSubmit = true;
    const seq = ++this.submitSeq;
    this.submitAbort?.abort();
    const controller = new AbortController();
    this.submitAbort = controller;
    this.patch({ submitting: true, error: null, notice: null });
    try {
      const task = await this.api.createTask(this.sessionId, draft, { signal: controller.signal });
      if (!this.ownsSubmit(seq)) return false;
      this.draft = null;
      this.mergeTask(task);
      // 只陈述「已入队」：是否开始执行由服务端状态决定，客户端不替它下结论。
      this.patch({ submitting: false, notice: `任务「${task.title}」已加入队列。` });
      // 立刻以服务端列表为准重读一次：本地合并只用于让新任务马上可见。
      void this.refresh(true);
      this.schedulePoll();
      return true;
    } catch (error) {
      if (!this.ownsSubmit(seq)) return false;
      // 结果不明确时保留草稿与 requestId，下一次重试不会重复建任务。
      this.patch({ submitting: false, error: this.errorMessage(error) });
      return false;
    } finally {
      // 只有当前提交能解锁；旧提交的收尾不会影响新提交。
      if (seq === this.submitSeq) this.pendingSubmit = false;
    }
  }

  /** 取消排队中或运行中的任务；同一任务只允许一个在途取消。 */
  async cancel(taskId: string): Promise<void> {
    const task = this.state.tasks?.find((item) => item.id === taskId);
    if (this.disposed || task === undefined || !isTaskActive(task) || this.activeCancel.has(taskId)) return;
    const controller = new AbortController();
    this.activeCancel.set(taskId, controller);
    const seq = (this.cancelSeqs.get(taskId) ?? 0) + 1;
    this.cancelSeqs.set(taskId, seq);
    this.patch({ cancelling: new Set(this.activeCancel.keys()), error: null, notice: null });
    try {
      const updated = await this.api.cancelTask(taskId, { signal: controller.signal });
      if (!this.ownsCancel(taskId, seq)) return;
      this.mergeTask(updated);
      // 取消前发出的 GET 可能还在路上，带回的 running 会覆盖刚拿到的终态：
      // 先作废在途读取，再以服务端列表重新对齐。
      this.invalidateRead();
      this.patch({ notice: cancelNotice(updated), loading: false });
      void this.refresh(true);
    } catch (error) {
      if (!this.ownsCancel(taskId, seq)) return;
      this.patch({ error: this.errorMessage(error) });
    } finally {
      if (this.cancelSeqs.get(taskId) === seq) {
        this.cancelSeqs.delete(taskId);
        this.activeCancel.delete(taskId);
        this.patch({ cancelling: new Set(this.activeCancel.keys()) });
      }
    }
  }

  /** 写入快照并通知；释放后不再通知。 */
  private patch(partial: Partial<TaskPanelState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...partial };
    this.onChange(this.state);
  }

  private ownsRead(seq: number): boolean {
    return !this.disposed && seq === this.readSeq;
  }

  /**
   * 作废在途读取：中止请求并递增序号，迟到的结果不再写入快照。
   *
   * 用于「某个写操作已经拿到比在途 GET 更新的状态」时，避免旧列表回滚新结果。
   */
  private invalidateRead(): void {
    this.readAbort?.abort();
    this.readAbort = null;
    this.readSeq += 1;
  }

  private ownsSubmit(seq: number): boolean {
    return !this.disposed && seq === this.submitSeq;
  }

  private ownsCancel(taskId: string, seq: number): boolean {
    return !this.disposed && this.cancelSeqs.get(taskId) === seq;
  }

  /**
   * 把单个任务并入列表：已存在则原地替换，不存在则按 `createdAt` 稳定插入。
   *
   * 同一毫秒的 createdAt 不参与任何次级比较：服务端按 rowid 决定先后，客户端没有
   * 这个信息，拿 ID（UUID）排序只会把列表排成服务端之外的顺序。因此同 createdAt
   * 时只保留既有顺序，权威顺序始终来自随后的 `refresh()`。
   */
  private mergeTask(task: Task): void {
    const tasks = this.state.tasks;
    if (tasks === null) return;
    const existing = tasks.findIndex((item) => item.id === task.id);
    if (existing >= 0) {
      const next = [...tasks];
      next[existing] = task;
      this.patch({ tasks: next });
      return;
    }
    // 插到第一个 createdAt 更大的任务之前：同 createdAt 的既有顺序原样保留。
    const at = tasks.findIndex((item) => item.createdAt > task.createdAt);
    const next = [...tasks];
    next.splice(at < 0 ? tasks.length : at, 0, task);
    this.patch({ tasks: next });
  }

  /** 只在存在排队/运行中任务时挂一个单次定时器；每轮读完后重新判定。 */
  private schedulePoll(): void {
    this.clearTimer();
    const tasks = this.state.tasks;
    if (this.disposed || tasks === null || !tasks.some(isTaskActive)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh(true);
    }, this.pollIntervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** 任务创建/开始时间的一行摘要；没有时间时留空。 */
export function formatTaskMoment(task: Task): string {
  const value = task.finishedAt ?? task.startedAt ?? task.createdAt;
  if (!Number.isFinite(value) || value <= 0) return '';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

/**
 * 会话任务区：明确标题 + Prompt 提交、状态列表与取消。
 *
 * 由外层按 sessionId 作为 key 重建，组件内部不保存跨会话状态；
 * 提交成功后才清空输入，失败保留原内容与幂等键。
 */
export function TaskPanel(props: {
  api: WorkspaceApi;
  sessionId: string;
  errorMessage: (error: unknown) => string;
}): React.JSX.Element {
  const { api, sessionId, errorMessage } = props;
  const [state, setState] = useState<TaskPanelState>(EMPTY_TASK_PANEL_STATE);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const queueRef = useRef<TaskQueue | null>(null);

  useEffect(() => {
    // 每次挂载新建实例：StrictMode 的双次挂载会释放旧实例，不会被误当成一次有效生命周期。
    const queue = new TaskQueue({ api, sessionId, errorMessage, onChange: setState });
    queueRef.current = queue;
    void queue.start();
    return () => {
      queueRef.current = null;
      queue.dispose();
    };
  }, [api, sessionId, errorMessage]);

  const submit = async (): Promise<void> => {
    const queue = queueRef.current;
    if (queue === null) return;
    if (await queue.submit(title, prompt)) {
      setTitle('');
      setPrompt('');
    }
  };

  const tasks = state.tasks;
  const activeCount = (tasks ?? []).filter(isTaskActive).length;
  const canSubmit = !state.submitting && title.trim().length > 0 && prompt.trim().length > 0;

  return (
    <section className="task-panel" aria-label="会话任务队列" data-testid="task-panel">
      <div className="task-head">
        <span className="section-title">任务队列</span>
        <span className="task-count" data-testid="task-count">
          {tasks === null
            ? (state.loading ? '读取中…' : '尚未读取')
            : `${tasks.length} 条${activeCount > 0 ? ` · ${activeCount} 个进行中` : ''}`}
        </span>
        <button
          className="btn ghost small"
          type="button"
          data-testid="task-refresh"
          disabled={state.loading}
          onClick={() => void queueRef.current?.refresh()}
        >
          刷新
        </button>
      </div>

      <form
        className="task-create"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          className="task-input"
          type="text"
          aria-label="任务标题"
          placeholder="任务标题"
          maxLength={MAX_NAME_LENGTH}
          value={title}
          data-testid="task-title"
          disabled={state.submitting}
          onChange={(event) => setTitle(event.target.value)}
        />
        <textarea
          className="task-prompt"
          aria-label="任务 Prompt"
          placeholder="要 agent 完成什么（提交后进入服务端队列，不占用当前对话）"
          maxLength={MAX_TASK_PROMPT_LENGTH}
          rows={2}
          value={prompt}
          data-testid="task-prompt"
          disabled={state.submitting}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            // 与 Composer 一致：Enter 提交，Shift+Enter 换行，输入法合成中不提交。
            if (event.key !== 'Enter' || event.shiftKey) return;
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit();
          }}
        />
        <div className="task-create-actions">
          <span className="hint">任务由服务端持久队列执行，刷新页面或断线都不会丢失。</span>
          <button className="btn primary" type="submit" data-testid="task-submit" disabled={!canSubmit}>
            {state.submitting ? '派发中…' : '派发任务'}
          </button>
        </div>
      </form>

      {state.error !== null && (
        <p className="inline-error" role="alert" data-testid="task-error">{state.error}</p>
      )}
      {state.notice !== null && (
        <p className="write-done" role="status" data-testid="task-notice">{state.notice}</p>
      )}

      {tasks !== null && tasks.length === 0 && <p className="hint">这个会话还没有任务。</p>}
      {tasks !== null && tasks.length > 0 && (
        <ul className="task-list" aria-label="任务列表" data-testid="task-list">
          {tasks.map((task) => (
            <li
              key={task.id}
              className="task-row"
              role="listitem"
              data-testid="task-row"
              data-task-id={task.id}
              // 状态以 DTO 原值暴露：e2e 不必解析中文文案，也不依赖服务端顺序。
              data-task-status={task.status}
              aria-label={`任务：${task.title}，状态：${taskStatusLabel(task.status)}`}
            >
              <span className={`status ${taskStatusTone(task.status)}`} data-testid="task-status">
                {taskStatusLabel(task.status)}
              </span>
              <span className="task-row-title" title={task.title}>{task.title}</span>
              {task.summary !== null && (
                <span className="task-row-summary" title={task.summary}>{task.summary}</span>
              )}
              <span className="task-row-meta">{formatTaskMoment(task)}</span>
              <button
                className="btn ghost small"
                type="button"
                data-testid="task-cancel"
                disabled={!isTaskActive(task) || state.cancelling.has(task.id)}
                title={isTaskActive(task) ? '取消这个任务' : '任务已结束'}
                onClick={() => void queueRef.current?.cancel(task.id)}
              >
                {state.cancelling.has(task.id) ? '取消中…' : '取消'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
