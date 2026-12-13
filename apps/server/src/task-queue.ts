import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEFAULT_TASK_LIST_LIMIT,
  MAX_ID_LENGTH,
  MAX_TASK_LIST_LIMIT,
  TaskCreateBodySchema,
  TaskSchema,
  TaskStatusSchema,
  safeToken,
  type Task,
  type TaskStatus,
} from '@pi-workspace/shared';
import { projects, sessions, tasks, workspaces, type StorageDatabase } from './storage.ts';

/** 全局并发上限：最多 2 个任务同时执行。 */
const MAX_PARALLEL = 2;
/** 单次调度的候选扫描上限，只读取每个会话的头部任务，绝不整表拉取。 */
const MAX_CANDIDATES = 32;

/** 任务状态取值，对齐 docs/DATA_MODEL。 */
export { TaskStatusSchema };
export type { Task, TaskStatus };

const TERMINAL_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'aborted', 'interrupted']);

/** 任务队列对外可判别的错误码；HTTP 层按码映射状态码。 */
export type TaskQueueErrorCode =
  | 'invalid_input'
  | 'session_not_found'
  | 'task_not_found'
  | 'request_conflict'
  | 'closed'
  | 'storage_failure';

export class TaskQueueError extends Error {
  readonly code: TaskQueueErrorCode;

  constructor(code: TaskQueueErrorCode, message: string) {
    super(message);
    this.name = 'TaskQueueError';
    this.code = code;
  }
}

/**
 * 结构化执行器：队列不直接依赖 Pi SDK 或协调器。
 *
 * prompt 的返回值决定任务终态；busy 表示目标会话当前被手工 Prompt 占用，
 * 任务退回 queued 稍后重试。
 */
export type TaskExecutionOutcome = 'completed' | 'busy' | 'cancelled' | 'failed' | 'closed';

export type TaskExecutor = {
  prompt(input: {
    sessionId: string;
    requestId: string;
    text: string;
  }): Promise<TaskExecutionOutcome>;
  /**
   * 只中止该会话中 requestId 对应的执行。
   *
   * 实现方不得退化为纯 session abort：否则会误杀同会话的手工 Prompt
   * 或别的任务。加载期、持久化预检期与运行期都必须按 requestId 精确关联。
   */
  abort(sessionId: string, requestId: string): Promise<unknown>;
};

export type EnqueueTaskInput = {
  sessionId: string;
  requestId: string;
  title: string;
  prompt: string;
  /** 工作流聚合 ID；没有工作流时省略。 */
  workflowId?: string | null;
  /** 前置任务；仅当前置 completed 时才运行，前置失败则本任务 aborted。 */
  dependsOnTaskId?: string | null;
};

export type EnqueueTaskResult = {
  task: Task;
  /** true 表示同 requestId 同载荷的幂等重放，没有新建任务。 */
  deduped: boolean;
};

export type TaskQueueOptions = {
  db: StorageDatabase;
  machineId: string;
  executor: TaskExecutor;
  /** 注入时钟，默认 Date.now。 */
  now?: () => number;
  /** 调度轮询间隔，默认 250ms；定时器 unref，不阻止进程退出。 */
  tickIntervalMs?: number;
};

/**
 * 入队载荷：复用 shared 的任务创建 schema（requestId/title/prompt 同一份边界），
 * 再补会话归属与工作流内部字段；不接受任何路径。
 */
const EnqueueInputSchema = TaskCreateBodySchema.extend({
  sessionId: safeToken(MAX_ID_LENGTH),
  workflowId: safeToken(MAX_ID_LENGTH).nullish(),
  dependsOnTaskId: safeToken(MAX_ID_LENGTH).nullish(),
});

/** 数据库内部行：shared 白名单字段 + 队列载荷字段。 */
const TaskRowSchema = TaskSchema.extend({
  prompt: z.string().nullable(),
  requestId: z.string().nullable(),
  workflowId: z.string().nullable(),
  dependsOnTaskId: z.string().nullable(),
});

type TaskRow = z.infer<typeof TaskRowSchema>;

/** runTask 的收尾语义：kick 立即调度下一个；defer 等轮询重试；fault 已停止调度。 */
type RunOutcome = 'kick' | 'defer' | 'fault';

/** 前置门控结论。 */
type GateOutcome = 'ready' | 'blocked' | 'fault';

/**
 * 持久任务队列。
 *
 * 状态机：queued → running → completed | failed | aborted | interrupted。
 * 同 requestId 幂等；最多 2 个任务并行，同一会话同时只运行一个；
 * 所有状态变更先落库再执行副作用。
 */
export class TaskQueue {
  private readonly db: StorageDatabase;
  private readonly machineId: string;
  private readonly executor: TaskExecutor;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  /** 正在执行的任务；键为任务 ID，值为其 runTask 的收敛结果。 */
  private readonly active = new Map<string, Promise<RunOutcome>>();
  private readonly activeSessions = new Set<string>();
  /** 已请求取消、但仍等待执行器收敛的任务。 */
  private readonly cancelRequested = new Set<string>();
  /** 入队/取消等写操作的 Promise；drain 必须等这些 DB 写结束，避免关闭后被写。 */
  private readonly mutations = new Set<Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private stopped = false;
  /** 持久化故障后停止调度，避免在存储不可写时继续发起执行。 */
  private faulted = false;
  private ticking = false;
  private rekick = false;
  /** 当前 tick 的 Promise，drain 必须等它及其后续写库真正结束。 */
  private currentTick: Promise<void> | undefined;
  /** tick 代次；每个 kick 递增，供 drain 判断在等待期间是否又排了新调度。 */
  private kickSeq = 0;

  constructor(options: TaskQueueOptions) {
    this.db = options.db;
    this.machineId = parseToken(options.machineId, 'machineId');
    this.executor = options.executor;
    this.now = options.now ?? Date.now;
    const interval = options.tickIntervalMs ?? 250;
    if (!Number.isSafeInteger(interval) || interval < 1) throw new RangeError('Invalid tickIntervalMs');
    this.tickIntervalMs = interval;
  }

  /**
   * 启动调度：立即扫一轮，之后按 tickIntervalMs 轮询。
   * 启动时只恢复 queued，不重试遗留 running（由 recoverInterruptedRuns 收敛为 interrupted）。
   */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const timer = setInterval(() => void this.tick(), this.tickIntervalMs);
    timer.unref();
    this.timer = timer;
    this.kick();
  }

  /** 同步停掉新调度；可重复调用，不清空 queued 任务。 */
  stopDispatch(): void {
    this.stopped = true;
    this.clearTimer();
  }

  /**
   * 等待在途执行器与调度循环自然收敛；不取消任务，取消由外层协调器负责。
   * 在 stopDispatch 之后调用才有确定终点。
   */
  async drain(): Promise<void> {
    for (;;) {
      const seq = this.kickSeq;
      if (this.currentTick) await Promise.allSettled([this.currentTick]);
      await Promise.allSettled([...this.active.values()]);
      await Promise.allSettled([...this.mutations]);
      // 期间可能又触发了一次 tick、写操作或仍存在活动任务：继续等，不能只看某一帧快照。
      if (this.active.size === 0 && this.mutations.size === 0 && this.kickSeq === seq) return;
    }
  }

  /** 关闭：先停止新调度，再等待在途执行结束。 */
  async close(): Promise<void> {
    this.stopDispatch();
    await this.drain();
  }

  /**
   * 入队一条任务。
   *
   * 同 requestId 同载荷返回既有任务（deduped=true）；载荷不同抛 request_conflict。
   * @throws {TaskQueueError} invalid_input / session_not_found / task_not_found / request_conflict / closed / storage_failure
   */
  async enqueue(raw: unknown): Promise<EnqueueTaskResult> {
    return this.trackMutation(this.enqueueInternal(raw));
  }

  private async enqueueInternal(raw: unknown): Promise<EnqueueTaskResult> {
    const input = parseEnqueueInput(raw);
    if (this.stopped) throw new TaskQueueError('closed', 'Task queue is closed');
    // 存储故障后调度已停：不再接收永远得不到调度的新任务。
    if (this.faulted) throw new TaskQueueError('storage_failure', 'Task storage failure');
    const workflowId = input.workflowId ?? null;
    const dependsOnTaskId = input.dependsOnTaskId ?? null;

    const existing = await this.readByRequestId(input.requestId);
    if (existing) {
      // 同 requestId 但会话不可见时按冲突处理，不回传他机任务。
      const owned = await this.sessionWorkspace(existing.sessionId);
      if (!owned || !samePayload(existing, input, workflowId, dependsOnTaskId)) {
        throw new TaskQueueError('request_conflict', 'Request ID already used');
      }
      return { task: toTask(existing), deduped: true };
    }

    if (!(await this.sessionWorkspace(input.sessionId))) {
      throw new TaskQueueError('session_not_found', 'Session not found');
    }
    // 前置必须存在且归属本机；缺失时不允许创建永远无法运行的任务。
    if (dependsOnTaskId !== null && !(await this.readTask(dependsOnTaskId))) {
      throw new TaskQueueError('task_not_found', 'Dependency task not found');
    }

    const row = {
      id: randomUUID(),
      sessionId: input.sessionId,
      title: input.title,
      status: 'queued',
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
      summary: null,
      prompt: input.prompt,
      requestId: input.requestId,
      workflowId,
      dependsOnTaskId,
    };
    try {
      const inserted = await this.db.insert(tasks).values(row).returning();
      return { task: toTask(parseTaskRow(inserted[0])), deduped: false };
    } catch (error) {
      if (!isUniqueViolation(error)) throw new TaskQueueError('storage_failure', 'Task storage failure');
      // 并发插入同 requestId：读回后按载荷决定幂等返回还是冲突。
      const raced = await this.readByRequestId(input.requestId);
      if (raced && samePayload(raced, input, workflowId, dependsOnTaskId)) {
        return { task: toTask(raced), deduped: true };
      }
      throw new TaskQueueError('request_conflict', 'Request ID already used');
    }
  }

  /**
   * 列出某个会话最近 limit 条任务，返回按 createdAt、rowid 升序（完整 FIFO 顺序的有界窗口）。
   * @throws {TaskQueueError} invalid_input / session_not_found / storage_failure
   */
  async list(sessionId: string, limit: number = DEFAULT_TASK_LIST_LIMIT): Promise<Task[]> {
    const id = parseToken(sessionId, 'sessionId');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TASK_LIST_LIMIT) {
      throw new TaskQueueError('invalid_input', 'Invalid limit');
    }
    try {
      if (!(await this.sessionWorkspace(id))) {
        throw new TaskQueueError('session_not_found', 'Session not found');
      }
      // 取最近 limit 条再反转，返回仍按持久 FIFO（createdAt、rowid）升序。
      const rows = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.sessionId, id))
        .orderBy(desc(tasks.createdAt), desc(sql`${tasks}.rowid`))
        .limit(limit);
      return rows.reverse().map((row) => toTask(parseTaskRow(row)));
    } catch (error) {
      throw asQueueError(error);
    }
  }

  /**
   * 读取单个任务（仅本机归属）。
   * @throws {TaskQueueError} invalid_input / task_not_found / storage_failure
   */
  async get(taskId: string): Promise<Task> {
    const id = parseToken(taskId, 'taskId');
    try {
      const task = await this.readTask(id);
      if (!task) throw new TaskQueueError('task_not_found', 'Task not found');
      return toTask(task);
    } catch (error) {
      throw asQueueError(error);
    }
  }

  /**
   * 取消任务。queued 立即落 aborted；running 先落 aborted 再尽力中止执行器；
   * 已终态按幂等返回当前任务。
   * @throws {TaskQueueError} invalid_input / task_not_found / storage_failure
   */
  async cancel(taskId: string): Promise<Task> {
    return this.trackMutation(this.cancelInternal(taskId));
  }

  private async cancelInternal(taskId: string): Promise<Task> {
    const id = parseToken(taskId, 'taskId');
    let task: TaskRow | undefined;
    try {
      task = await this.readTask(id);
    } catch (error) {
      throw asQueueError(error);
    }
    if (!task) throw new TaskQueueError('task_not_found', 'Task not found');
    if (TERMINAL_STATUSES.has(task.status)) return toTask(task);

    try {
      const updated = await this.db
        .update(tasks)
        .set({ status: 'aborted', finishedAt: this.now() })
        .where(and(eq(tasks.id, id), inArray(tasks.status, ['queued', 'running'])))
        .returning({ id: tasks.id });
      if (updated.length === 0) {
        // 读与写之间任务已自行结束：按幂等语义返回真实终态。
        this.cancelRequested.delete(id);
        return await this.get(id);
      }
    } catch (error) {
      this.fault();
      throw asQueueError(error);
    }
    // 取消窗口竞态：读到的 queued 可能已被派发成 running（甚至已调用执行器）。
    // 只要该任务仍在内存执行，就必须留下取消标记，并带 requestId 精确中止。
    if (this.active.has(id) && task.requestId !== null) {
      this.cancelRequested.add(id);
      try {
        await this.executor.abort(task.sessionId, task.requestId);
      } catch {
        // 中止是尽力而为；执行器结果照常由 runTask 收敛，任务已落 aborted。
      }
    }
    return await this.get(id);
  }

  private kick(): void {
    // 未 start 时只入队不派发；start 会自己触发第一轮扫描。
    if (!this.started || this.stopped || this.faulted) return;
    if (this.ticking) {
      this.rekick = true;
      return;
    }
    this.kickSeq += 1;
    this.currentTick = this.tick();
    void this.currentTick;
  }

  private trackMutation<T>(promise: Promise<T>): Promise<T> {
    this.mutations.add(promise);
    void promise.finally(() => this.mutations.delete(promise)).catch(() => {});
    return promise;
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped || this.faulted) return;
    this.ticking = true;
    try {
      for (;;) {
        if (this.stopped || this.faulted || this.active.size >= MAX_PARALLEL) break;
        let candidates: TaskRow[];
        try {
          candidates = await this.loadCandidates();
        } catch {
          this.fault();
          break;
        }
        const ready: TaskRow[] = [];
        for (const candidate of candidates) {
          // await loadCandidates/gate 期间可能已 stopDispatch：不再继续构建待派发集合。
          if (this.stopped || this.faulted) break;
          if (this.active.size + ready.length >= MAX_PARALLEL) break;
          if (this.activeSessions.has(candidate.sessionId)) continue;
          if (ready.some((row) => row.sessionId === candidate.sessionId)) continue;
          let gate: GateOutcome;
          try {
            gate = await this.gate(candidate);
          } catch {
            this.fault();
            return;
          }
          if (gate === 'fault') return;
          if (gate === 'ready') ready.push(candidate);
        }
        // 候选都被门控挡下或刚被取消：没有可派发任务就结束本轮，等下次轮询。
        if (ready.length === 0) break;
        for (const row of ready) {
          // 派发前同步再检：关闭/故障后不得启动新任务（已有运行照常收尾）。
          if (this.stopped || this.faulted) break;
          this.dispatch(row);
        }
      }
    } finally {
      this.ticking = false;
      if (this.rekick) {
        this.rekick = false;
        this.kick();
      }
    }
  }

  /** 只加载每个会话的头部 queued 任务，用相关子查询一次取到候选上限。 */
  private async loadCandidates(): Promise<TaskRow[]> {
    // 子查询必须给同表起别名；drizzle 的 alias() 不能内联进相关子查询的 FROM，
    // 这里直接写稳定的表名 tasks（与 storage.ts 的表定义一一对应）。
    const headOfSession = sql`${tasks.id} = (
      select "t2"."id" from "tasks" as "t2"
      where "t2"."session_id" = ${tasks.sessionId} and "t2"."status" = 'queued'
      order by "t2"."created_at" asc, "t2".rowid asc
      limit 1
    )`;
    // 只挑本机归属的会话任务：他机 queued 不得被本机派发或改成 failed。
    const rows = await this.db
      .select()
      .from(tasks)
      .innerJoin(sessions, eq(tasks.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .innerJoin(projects, eq(workspaces.projectId, projects.id))
      .where(and(
        eq(tasks.status, 'queued'),
        eq(projects.machineId, this.machineId),
        headOfSession,
      ))
      // 同一 createdAt 用 rowid 兜底，保证持久插入序（UUID 排序会打乱依赖链）。
      .orderBy(asc(tasks.createdAt), asc(sql`${tasks}.rowid`))
      .limit(MAX_CANDIDATES);
    return rows.map((row) => parseTaskRow(row.tasks));
  }

  /** 前置门控：仅当依赖 completed 时放行；依赖已失败则把本任务落 aborted。 */
  private async gate(candidate: TaskRow): Promise<GateOutcome> {
    if (candidate.dependsOnTaskId === null) return 'ready';
    const upstream = await this.readTask(candidate.dependsOnTaskId);
    if (!upstream) return (await this.abortQueued(candidate.id)) ? 'blocked' : 'fault';
    if (upstream.status === 'completed') return 'ready';
    if (TERMINAL_STATUSES.has(upstream.status)) {
      return (await this.abortQueued(candidate.id)) ? 'blocked' : 'fault';
    }
    return 'blocked';
  }

  private dispatch(row: TaskRow): void {
    if (this.stopped || this.faulted) return;
    this.activeSessions.add(row.sessionId);
    const run = this.runTask(row);
    this.active.set(row.id, run);
    // runTask 自身不抛错；这里仍兜底异常路径，避免单个任务让 active 永不清空。
    void run.then(
      (outcome) => this.finishDispatch(row, outcome),
      () => this.finishDispatch(row, 'fault'),
    );
  }

  private finishDispatch(row: TaskRow, outcome: RunOutcome): void {
    this.active.delete(row.id);
    this.activeSessions.delete(row.sessionId);
    this.cancelRequested.delete(row.id);
    if (outcome === 'fault') this.fault();
    if (outcome !== 'defer') this.kick();
  }

  /** 执行入口：重验归属与工作区，先持久 running，再调用执行器并收敛终态。 */
  private async runTask(row: TaskRow): Promise<RunOutcome> {
    if (this.stopped) return 'defer';
    if (this.faulted) return 'fault';
    if (row.prompt === null || row.requestId === null) {
      // 历史 queued 记录没有可执行载荷：不能凭空执行，直接落 failed。
      return (await this.failBeforeStart(row.id)) ? 'kick' : 'fault';
    }
    let workspacePath: string;
    try {
      const owned = await this.sessionWorkspace(row.sessionId);
      if (!owned) return (await this.failBeforeStart(row.id)) ? 'kick' : 'fault';
      workspacePath = owned;
    } catch {
      this.fault();
      return 'fault';
    }
    // 执行入口再验一次 canonical 工作区：目录存在、是目录、realpath 与库内值一致。
    if (!(await workspacePathIsCanonical(workspacePath))) {
      return (await this.failBeforeStart(row.id)) ? 'kick' : 'fault';
    }
    // 归属/工作区校验期间可能已 stopDispatch：不得把任务推进到 running，保持 queued。
    if (this.stopped) return 'defer';
    if (this.faulted) return 'fault';

    try {
      const updated = await this.db
        .update(tasks)
        .set({ status: 'running', startedAt: this.now(), finishedAt: null, summary: null })
        .where(and(eq(tasks.id, row.id), eq(tasks.status, 'queued')))
        .returning({ id: tasks.id });
      // 已被取消：不调用执行器。
      if (updated.length === 0) return 'kick';
    } catch {
      this.fault();
      return 'fault';
    }
    // 持久 running 与调用执行器之间仍可能收到取消：必须重查标记，不能把已取消任务发给执行器。
    if (this.cancelRequested.has(row.id)) {
      return (await this.settle(row.id, 'aborted')) ? 'kick' : 'fault';
    }

    let outcome: TaskExecutionOutcome;
    try {
      outcome = await this.executor.prompt({
        sessionId: row.sessionId,
        requestId: row.requestId,
        text: row.prompt,
      });
    } catch {
      outcome = this.cancelRequested.has(row.id) ? 'cancelled' : 'failed';
    }
    // 取消已先行落库时，执行器的成功结果不再覆盖终态。
    if (this.cancelRequested.delete(row.id)) {
      return (await this.settle(row.id, 'aborted')) ? 'kick' : 'fault';
    }
    if (outcome === 'busy') {
      return (await this.requeue(row.id)) ? 'defer' : 'fault';
    }
    const status: TaskStatus = outcome === 'completed'
      ? 'completed'
      : outcome === 'cancelled'
        ? 'aborted'
        : outcome === 'closed'
          ? 'interrupted'
          : 'failed';
    return (await this.settle(row.id, status)) ? 'kick' : 'fault';
  }

  private async failBeforeStart(taskId: string): Promise<boolean> {
    try {
      await this.db
        .update(tasks)
        .set({ status: 'failed', finishedAt: this.now() })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, 'queued')));
      return true;
    } catch {
      this.fault();
      return false;
    }
  }

  private async abortQueued(taskId: string): Promise<boolean> {
    try {
      await this.db
        .update(tasks)
        .set({ status: 'aborted', finishedAt: this.now() })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, 'queued')));
      return true;
    } catch {
      this.fault();
      return false;
    }
  }

  /** 终态写入失败时保留 running 记录给启动恢复，并停止调度。 */
  private async settle(taskId: string, status: TaskStatus): Promise<boolean> {
    try {
      await this.db
        .update(tasks)
        .set({ status, finishedAt: this.now() })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')));
      return true;
    } catch {
      this.fault();
      return false;
    }
  }

  /** 手工 Prompt 占用目标会话：退回 queued，等下一轮轮询重试。 */
  private async requeue(taskId: string): Promise<boolean> {
    try {
      await this.db
        .update(tasks)
        .set({ status: 'queued', startedAt: null, finishedAt: null })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')));
      return true;
    } catch {
      this.fault();
      return false;
    }
  }

  private fault(): void {
    if (this.faulted) return;
    this.faulted = true;
    this.clearTimer();
    console.error('Task queue storage failure; dispatch stopped');
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 会话当前是否归属本机，返回其工作区路径。 */
  private async sessionWorkspace(sessionId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ path: workspaces.path })
      .from(sessions)
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .innerJoin(projects, eq(workspaces.projectId, projects.id))
      .where(and(eq(sessions.id, sessionId), eq(projects.machineId, this.machineId)))
      .limit(1);
    return rows[0]?.path;
  }

  private async readTask(taskId: string): Promise<TaskRow | undefined> {
    const rows = await this.db
      .select()
      .from(tasks)
      .innerJoin(sessions, eq(tasks.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .innerJoin(projects, eq(workspaces.projectId, projects.id))
      .where(and(eq(tasks.id, taskId), eq(projects.machineId, this.machineId)))
      .limit(1);
    const row = rows[0];
    return row ? parseTaskRow(row.tasks) : undefined;
  }

  private async readByRequestId(requestId: string): Promise<TaskRow | undefined> {
    const rows = await this.db
      .select()
      .from(tasks)
      .where(eq(tasks.requestId, requestId))
      .limit(1);
    const row = rows[0];
    return row ? parseTaskRow(row) : undefined;
  }
}

/** 创建任务队列；executor 由部署方按需注入，队列本身不依赖 Pi SDK。 */
export function createTaskQueue(options: TaskQueueOptions): TaskQueue {
  return new TaskQueue(options);
}

function parseToken(value: unknown, label: string): string {
  try {
    return safeToken(MAX_ID_LENGTH).parse(value);
  } catch {
    throw new TaskQueueError('invalid_input', `Invalid ${label}`);
  }
}

function parseEnqueueInput(raw: unknown): z.infer<typeof EnqueueInputSchema> {
  const parsed = EnqueueInputSchema.safeParse(raw);
  if (!parsed.success) throw new TaskQueueError('invalid_input', 'Invalid task input');
  return parsed.data;
}

/** 数据库行当作不可信输入校验；历史/异常行统一收敛为 storage_failure。 */
function parseTaskRow(row: unknown): TaskRow {
  const parsed = TaskRowSchema.safeParse(row);
  if (!parsed.success) throw new TaskQueueError('storage_failure', 'Task storage failure');
  return parsed.data;
}

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    sessionId: row.sessionId,
    title: row.title,
    status: row.status,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    summary: row.summary,
  };
}

/** 幂等重放要求 requestId 之外的全部显式载荷一致。 */
function samePayload(
  existing: TaskRow,
  input: z.infer<typeof EnqueueInputSchema>,
  workflowId: string | null,
  dependsOnTaskId: string | null,
): boolean {
  return existing.sessionId === input.sessionId
    && existing.title === input.title
    && existing.prompt === input.prompt
    && existing.workflowId === workflowId
    && existing.dependsOnTaskId === dependsOnTaskId;
}

function asQueueError(error: unknown): TaskQueueError {
  return error instanceof TaskQueueError
    ? error
    : new TaskQueueError('storage_failure', 'Task storage failure');
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; message?: unknown; cause?: unknown };
  const cause = typeof record.cause === 'object' && record.cause !== null
    ? record.cause as { code?: unknown; message?: unknown }
    : undefined;
  const text = [record.code, record.message, cause?.code, cause?.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  return /unique constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(text);
}

/**
 * 工作区仍必须是登记时的规范绝对路径：目录存在且 realpath 与库内值一致，
 * 拒绝事后被替换为符号链接等。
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
