/**
 * 显式顺序工作流面板（Composer 上方的折叠区）。
 *
 * 职责边界：
 * - 只使用 HTTP 工作流接口（`POST /workflows`、`GET /workflows/:id`、
 *   `POST /workflows/:id/cancel`），不参与实时事件，也不改写会话状态；
 * - 步骤在客户端显式排序：新增追加到末尾，删除按位置移除，服务端按该顺序串行执行；
 * - `requestId` 与步骤内容绑定：内容不变就复用，断网重试仍是同一个工作流；
 *   内容改变才换新键，成功后才释放，避免重复创建；
 * - 只在存在排队/运行中步骤时轮询，全部终态后不再发请求；取消会作废在途读取，
 *   迟到的旧快照不能把已取消的步骤改回运行中；
 * - 卸载时中止全部在途请求并清掉定时器，任何迟到响应都不再回调组件。
 *
 * 服务端契约见 `apps/server/src/workflows-http.ts` 与 `packages/shared/src/index.ts`。
 */
import { useEffect, useRef, useState } from 'react';
import {
  MAX_NAME_LENGTH,
  MAX_TASK_PROMPT_LENGTH,
  MAX_WORKFLOW_STEPS,
  type Task,
  type WorkflowCreateBody,
  type WorkflowResult,
  type WorkflowStep,
} from '@pi-workspace/shared';
import { WorkspaceApiError } from './workspace-api.ts';
import { formatTaskMoment, isTaskActive, taskStatusLabel, taskStatusTone } from './task-panel.tsx';

/** 默认轮询间隔：仅在存在排队/运行中步骤时生效。 */
const DEFAULT_POLL_INTERVAL_MS = 3000;

/** 请求级选项；与 WorkspaceApi 的 RequestOptions 结构一致。 */
export type WorkflowRequestOptions = { signal?: AbortSignal };

/**
 * 面板依赖的结构化窄接口。
 *
 * `WorkspaceApi` 加上三个工作流方法后可直接满足该形状；测试注入假实现即可。
 */
export type WorkflowApi = {
  createWorkflow(body: WorkflowCreateBody, options?: WorkflowRequestOptions): Promise<WorkflowResult>;
  getWorkflow(workflowId: string, options?: WorkflowRequestOptions): Promise<WorkflowResult>;
  cancelWorkflow(workflowId: string, options?: WorkflowRequestOptions): Promise<WorkflowResult>;
};

/** 会话选项；label 由调用方提供，面板只做纯文本展示。 */
export type WorkflowSessionOption = { sessionId: string; label: string };

/** 编辑器中的一步；与提交契约同形，title 提交前会去掉首尾空白。 */
export type WorkflowStepDraft = WorkflowStep;

/**
 * 工作流错误文案。
 *
 * 未配置执行器是部署事实而不是故障码：给出可操作的说明，其余错误交给注入的收敛函数；
 * 未注入时用状态码/通用文案兜底，不回显服务端原始信息。
 */
export function workflowErrorMessage(
  error: unknown,
  fallback?: (error: unknown) => string,
): string {
  if (error instanceof WorkspaceApiError) {
    if (error.code === 'TASK_EXECUTOR_UNAVAILABLE') return '服务端未配置任务执行器，工作流暂不可用。';
    if (fallback) return fallback(error);
    return `请求失败（${error.code}）。`;
  }
  return fallback ? fallback(error) : '请求失败，请检查服务是否在运行。';
}

/** 去掉标题首尾空白；prompt 按原样提交，与任务创建契约一致。 */
export function normalizeWorkflowSteps(steps: WorkflowStepDraft[]): WorkflowStep[] {
  return steps.map((step) => ({
    sessionId: step.sessionId,
    title: step.title.trim(),
    prompt: step.prompt,
  }));
}

/**
 * 校验步骤列表；返回第一条可操作的错误，合法时返回 `null`。
 *
 * 服务端仍会重新校验，这里只拦明显无效的提交，避免白跑一次请求。
 */
export function validateWorkflowSteps(steps: WorkflowStep[]): string | null {
  if (steps.length === 0) return '至少需要一个步骤。';
  if (steps.length > MAX_WORKFLOW_STEPS) return `一个工作流最多 ${MAX_WORKFLOW_STEPS} 个步骤。`;
  for (const [index, step] of steps.entries()) {
    const at = `第 ${index + 1} 步`;
    if (step.sessionId.length === 0) return `${at}还没有选择会话。`;
    if (step.title.trim().length === 0) return `${at}缺少标题。`;
    if (step.prompt.trim().length === 0) return `${at}缺少 Prompt。`;
  }
  return null;
}

/**
 * 取消请求返回后的提示文案。
 *
 * 服务端从后往前提交取消并返回最新状态；取消可能因步骤已失败/中断而幂等返回终态，
 * 因此只有确实出现 aborted 才说「已取消」，否则按事实说「已结束」。
 */
export function workflowCancelNotice(result: WorkflowResult): string {
  const active = result.tasks.filter(isTaskActive).length;
  if (active > 0) return `取消请求已返回，仍有 ${active} 个步骤未结束。`;
  if (result.tasks.every((task) => task.status === 'completed')) return '工作流在取消前已经全部完成。';
  // 幂等取消可能拿到 failed/interrupted 等本来就不是 aborted 的终态：不能谎称已取消。
  if (!result.tasks.some((task) => task.status === 'aborted')) return '工作流已结束。';
  return '工作流已取消，未完成的步骤已结束。';
}

/** 面板快照：控制器持有全部请求状态，组件只渲染。 */
export type WorkflowPanelState = {
  /** 当前工作流；`null` 表示尚未创建，与「创建后没有步骤」区分（后者不会发生）。 */
  workflow: WorkflowResult | null;
  /** 有创建在途：同步置位，连点不会发出第二条请求。 */
  submitting: boolean;
  /** 有取消在途。 */
  cancelling: boolean;
  error: string | null;
  notice: string | null;
};

/** 初始快照；控制器每次派生新对象，组件不做就地修改。 */
export const EMPTY_WORKFLOW_PANEL_STATE: WorkflowPanelState = {
  workflow: null,
  submitting: false,
  cancelling: false,
  error: null,
  notice: null,
};

export type WorkflowControllerOptions = {
  api: WorkflowApi;
  /** 错误文案的收敛函数；由调用方注入，避免面板与页面模块互相引用。 */
  errorMessage?: (error: unknown) => string;
  onChange: (state: WorkflowPanelState) => void;
  /** 幂等键生成器；测试注入固定 UUID。 */
  newRequestId?: () => string;
  pollIntervalMs?: number;
};

/**
 * 单工作流控制器。
 *
 * 所有请求都挂在实例上：`dispose()` 之后在途请求被中止，任何迟到的响应都不再回调。
 */
export class WorkflowController {
  private readonly api: WorkflowApi;
  private readonly errorMessage: (error: unknown) => string;
  private readonly onChange: (state: WorkflowPanelState) => void;
  private readonly newRequestId: () => string;
  private readonly pollIntervalMs: number;

  private state: WorkflowPanelState = EMPTY_WORKFLOW_PANEL_STATE;
  private disposed = false;
  private readAbort: AbortController | null = null;
  private submitAbort: AbortController | null = null;
  private cancelAbort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readSeq = 0;
  private submitSeq = 0;
  /** 在途提交标记：必须在 await 之前同步置位，否则连点会发第二条请求。 */
  private pendingSubmit = false;
  /** 已提交但尚未成功的草稿：requestId 与内容一起保留，重试复用同一个幂等键。 */
  private draft: { requestId: string; content: string; steps: WorkflowStep[] } | null = null;

  constructor(options: WorkflowControllerOptions) {
    this.api = options.api;
    this.errorMessage = (error) => workflowErrorMessage(error, options.errorMessage);
    this.onChange = options.onChange;
    this.newRequestId = options.newRequestId ?? (() => crypto.randomUUID());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  /** 当前快照。 */
  getState(): WorkflowPanelState {
    return this.state;
  }

  /** 释放：中止全部在途请求、停止轮询，之后不再回调。 */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.readAbort?.abort();
    this.readAbort = null;
    this.submitAbort?.abort();
    this.submitAbort = null;
    this.cancelAbort?.abort();
    this.cancelAbort = null;
  }

  /**
   * 创建工作流；返回是否成功。
   *
   * 提交中再次调用直接返回 `false`（防连点）；成功后清空草稿，下次提交换新的 requestId。
   * 失败时保留草稿与 requestId，结果不明确的原样重试不会产生第二个工作流。
   */
  async submit(steps: WorkflowStepDraft[]): Promise<boolean> {
    if (this.disposed || this.pendingSubmit) return false;
    const normalized = normalizeWorkflowSteps(steps);
    const invalid = validateWorkflowSteps(normalized);
    if (invalid !== null) {
      this.patch({ error: invalid, notice: null });
      return false;
    }
    const content = JSON.stringify(normalized);
    if (this.draft === null || this.draft.content !== content) {
      this.draft = { requestId: this.newRequestId(), content, steps: normalized };
    }
    const draft = this.draft;
    this.pendingSubmit = true;
    const seq = ++this.submitSeq;
    this.submitAbort?.abort();
    const controller = new AbortController();
    this.submitAbort = controller;
    this.patch({ submitting: true, error: null, notice: null });
    try {
      const result = await this.api.createWorkflow(
        { requestId: draft.requestId, steps: draft.steps },
        { signal: controller.signal },
      );
      if (!this.ownsSubmit(seq)) return false;
      this.draft = null;
      this.patch({
        workflow: result,
        submitting: false,
        error: null,
        notice: `工作流已创建：${result.tasks.length} 个步骤按顺序执行。`,
      });
      this.schedulePoll();
      return true;
    } catch (error) {
      if (!this.ownsSubmit(seq)) return false;
      this.patch({ submitting: false, error: this.errorMessage(error) });
      return false;
    } finally {
      // 只有当前提交能解锁；旧提交的收尾不会影响新提交。
      if (seq === this.submitSeq) this.pendingSubmit = false;
    }
  }

  /**
   * 取消整个工作流；同一时间只允许一个在途取消。
   *
   * 成功后作废在途 GET，再以服务端列表重新对齐，避免旧快照覆盖取消结果。
   */
  async cancel(): Promise<void> {
    const workflow = this.state.workflow;
    if (this.disposed || workflow === null || this.cancelAbort !== null) return;
    if (!workflow.tasks.some(isTaskActive)) return;
    const controller = new AbortController();
    this.cancelAbort = controller;
    this.patch({ cancelling: true, error: null, notice: null });
    try {
      const result = await this.api.cancelWorkflow(workflow.workflowId, { signal: controller.signal });
      if (this.disposed || this.cancelAbort !== controller) return;
      this.patch({ workflow: result, cancelling: false, notice: workflowCancelNotice(result) });
      this.invalidateRead();
      void this.refresh();
    } catch (error) {
      if (this.disposed || this.cancelAbort !== controller) return;
      this.patch({ cancelling: false, error: this.errorMessage(error) });
    } finally {
      if (this.cancelAbort === controller) this.cancelAbort = null;
    }
  }

  /**
   * 读取当前工作流。
   *
   * 读失败时保留已有步骤状态，只显示错误；已有工作流时按瞬时故障继续轮询，
   * 但 404 是永久事实（工作流已不存在），不再重试。
   */
  async refresh(): Promise<void> {
    const workflow = this.state.workflow;
    if (this.disposed || workflow === null) return;
    const seq = ++this.readSeq;
    this.readAbort?.abort();
    const controller = new AbortController();
    this.readAbort = controller;
    try {
      const result = await this.api.getWorkflow(workflow.workflowId, { signal: controller.signal });
      if (!this.ownsRead(seq)) return;
      this.patch({ workflow: result, error: null });
      this.schedulePoll();
    } catch (error) {
      if (!this.ownsRead(seq)) return;
      this.patch({ error: this.errorMessage(error) });
      if (error instanceof WorkspaceApiError && error.status === 404) return;
      this.schedulePoll();
    }
  }

  /** 写入快照并通知；释放后不再通知。 */
  private patch(partial: Partial<WorkflowPanelState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...partial };
    this.onChange(this.state);
  }

  private ownsRead(seq: number): boolean {
    return !this.disposed && seq === this.readSeq;
  }

  /** 作废在途读取：中止请求并递增序号，迟到的结果不再写入快照。 */
  private invalidateRead(): void {
    this.readAbort?.abort();
    this.readAbort = null;
    this.readSeq += 1;
  }

  private ownsSubmit(seq: number): boolean {
    return !this.disposed && seq === this.submitSeq;
  }

  /** 只在存在排队/运行中步骤时挂一个单次定时器；每轮读完后重新判定。 */
  private schedulePoll(): void {
    this.clearTimer();
    const workflow = this.state.workflow;
    if (this.disposed || workflow === null || !workflow.tasks.some(isTaskActive)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, this.pollIntervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** 面板顶栏摘要：创建前显示步骤数，创建后显示完成/活跃进度。 */
export function workflowSummary(workflow: WorkflowResult | null, stepCount: number): string {
  if (workflow === null) return `${stepCount}/${MAX_WORKFLOW_STEPS} 步`;
  const total = workflow.tasks.length;
  const done = workflow.tasks.filter((task) => task.status === 'completed').length;
  const active = workflow.tasks.filter(isTaskActive).length;
  return `${done}/${total} 步完成${active > 0 ? ` · ${active} 个进行中` : ''}`;
}

/** 新步骤的初始值：默认选第一个可用会话，没有会话时留空等用户选择。 */
function blankStep(sessionOptions: WorkflowSessionOption[]): WorkflowStepDraft {
  return { sessionId: sessionOptions[0]?.sessionId ?? '', title: '', prompt: '' };
}

/** 会话 ID 到展示名；选项里找不到时原样显示 ID，不伪造名称。 */
function sessionLabel(sessionOptions: WorkflowSessionOption[], sessionId: string): string {
  return sessionOptions.find((option) => option.sessionId === sessionId)?.label ?? sessionId;
}

/** 步骤是否填完整；只用于按钮可用性，真正提交仍由控制器校验。 */
function stepIsReady(step: WorkflowStepDraft): boolean {
  return step.sessionId.length > 0 && step.title.trim().length > 0 && step.prompt.trim().length > 0;
}

/**
 * 顺序工作流折叠区：编辑步骤、创建工作流、查看步骤状态与取消。
 *
 * 由外层按需挂载；组件内部不保存跨工作流状态。切换 API（或卸载）时释放控制器，
 * 在途请求随之中止，迟到的响应不会写进新实例。
 */
export function WorkflowPanel(props: {
  api: WorkflowApi;
  sessionOptions: WorkflowSessionOption[];
  errorMessage?: (error: unknown) => string;
}): React.JSX.Element {
  const { api, sessionOptions, errorMessage } = props;
  const [state, setState] = useState<WorkflowPanelState>(EMPTY_WORKFLOW_PANEL_STATE);
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<WorkflowStepDraft[]>(() => [blankStep(sessionOptions)]);
  const controllerRef = useRef<WorkflowController | null>(null);

  useEffect(() => {
    // 每次挂载新建实例：StrictMode 的双次挂载会释放旧实例，不会被误当成一次有效生命周期。
    const controller = new WorkflowController({ api, errorMessage, onChange: setState });
    controllerRef.current = controller;
    return () => {
      controllerRef.current = null;
      controller.dispose();
    };
  }, [api, errorMessage]);

  const submit = async (): Promise<void> => {
    const controller = controllerRef.current;
    if (controller === null) return;
    if (await controller.submit(steps)) {
      setSteps([blankStep(sessionOptions)]);
      setOpen(true);
    }
  };

  const updateStep = (index: number, partial: Partial<WorkflowStepDraft>): void => {
    setSteps((previous) =>
      previous.map((step, at) => (at === index ? { ...step, ...partial } : step)),
    );
  };

  const addStep = (): void => {
    setSteps((previous) =>
      previous.length >= MAX_WORKFLOW_STEPS ? previous : [...previous, blankStep(sessionOptions)],
    );
  };

  const removeStep = (index: number): void => {
    setSteps((previous) => (previous.length <= 1 ? previous : previous.filter((_, at) => at !== index)));
  };

  const workflow = state.workflow;
  const canSubmit =
    !state.submitting &&
    steps.length > 0 &&
    steps.length <= MAX_WORKFLOW_STEPS &&
    steps.every(stepIsReady);
  const running = workflow !== null && workflow.tasks.some(isTaskActive);

  return (
    <section className="task-panel" aria-label="顺序工作流" data-testid="workflow-panel">
      <div className="task-head">
        <button
          className="btn ghost small"
          type="button"
          aria-expanded={open}
          aria-controls="workflow-editor"
          data-testid="workflow-toggle"
          onClick={() => setOpen((value) => !value)}
        >
          工作流
        </button>
        <span className="task-count" data-testid="workflow-summary">
          {workflowSummary(workflow, steps.length)}
        </span>
        {running && (
          <button
            className="btn ghost small"
            type="button"
            data-testid="workflow-cancel"
            disabled={state.cancelling}
            onClick={() => void controllerRef.current?.cancel()}
          >
            {state.cancelling ? '取消中…' : '取消工作流'}
          </button>
        )}
      </div>

      {state.error !== null && (
        <p className="inline-error" role="alert" data-testid="workflow-error">{state.error}</p>
      )}
      {state.notice !== null && (
        <p className="write-done" role="status" data-testid="workflow-notice">{state.notice}</p>
      )}

      {open && (
        <form
          className="task-create"
          id="workflow-editor"
          data-testid="workflow-editor"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ul className="task-list" aria-label="工作流步骤">
            {steps.map((step, index) => (
              <li className="task-create" key={index} data-testid="workflow-step-editor">
                <div className="task-head">
                  <span className="section-title">第 {index + 1} 步</span>
                  <button
                    className="btn ghost small"
                    type="button"
                    data-testid="workflow-remove-step"
                    disabled={steps.length <= 1 || state.submitting}
                    aria-label={`删除第 ${index + 1} 步`}
                    onClick={() => removeStep(index)}
                  >
                    删除
                  </button>
                </div>
                <select
                  className="model-select"
                  aria-label={`第 ${index + 1} 步会话`}
                  data-testid="workflow-step-session"
                  value={step.sessionId}
                  disabled={state.submitting}
                  onChange={(event) => updateStep(index, { sessionId: event.target.value })}
                >
                  <option value="">选择会话</option>
                  {step.sessionId !== '' &&
                    !sessionOptions.some((option) => option.sessionId === step.sessionId) && (
                      <option value={step.sessionId}>{step.sessionId}</option>
                    )}
                  {sessionOptions.map((option) => (
                    <option key={option.sessionId} value={option.sessionId}>{option.label}</option>
                  ))}
                </select>
                <input
                  className="task-input"
                  type="text"
                  aria-label={`第 ${index + 1} 步标题`}
                  placeholder="步骤标题"
                  maxLength={MAX_NAME_LENGTH}
                  value={step.title}
                  data-testid="workflow-step-title"
                  disabled={state.submitting}
                  onChange={(event) => updateStep(index, { title: event.target.value })}
                />
                <textarea
                  className="task-prompt"
                  aria-label={`第 ${index + 1} 步 Prompt`}
                  placeholder="这一步要 agent 完成什么"
                  maxLength={MAX_TASK_PROMPT_LENGTH}
                  rows={2}
                  value={step.prompt}
                  data-testid="workflow-step-prompt"
                  disabled={state.submitting}
                  onChange={(event) => updateStep(index, { prompt: event.target.value })}
                />
              </li>
            ))}
          </ul>

          <div className="task-create-actions">
            <button
              className="btn ghost small"
              type="button"
              data-testid="workflow-add-step"
              disabled={steps.length >= MAX_WORKFLOW_STEPS || state.submitting}
              onClick={addStep}
            >
              增加步骤
            </button>
            <span className="hint">
              {sessionOptions.length === 0
                ? '没有可用会话，先创建或选择一个会话。'
                : `最多 ${MAX_WORKFLOW_STEPS} 步，按顺序串行执行。`}
            </span>
            <button className="btn primary" type="submit" data-testid="workflow-submit" disabled={!canSubmit}>
              {state.submitting ? '创建中…' : '创建工作流'}
            </button>
          </div>
        </form>
      )}

      {workflow !== null && (
        <ul className="task-list" aria-label="工作流步骤状态" data-testid="workflow-steps">
          {workflow.tasks.map((task: Task, index) => (
            <li
              key={task.id}
              className="task-row"
              role="listitem"
              data-testid="workflow-step-status"
              data-task-id={task.id}
              data-task-status={task.status}
              aria-label={`第 ${index + 1} 步：${task.title}，状态：${taskStatusLabel(task.status)}`}
            >
              <span className="task-row-meta">第 {index + 1} 步</span>
              <span className={`status ${taskStatusTone(task.status)}`}>{taskStatusLabel(task.status)}</span>
              <span className="task-row-title" title={task.title}>{task.title}</span>
              <span className="task-row-summary" title={sessionLabel(sessionOptions, task.sessionId)}>
                {sessionLabel(sessionOptions, task.sessionId)}
              </span>
              <span className="task-row-meta">{formatTaskMoment(task)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
