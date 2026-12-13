import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { asc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TaskCancelBodySchema,
  WorkflowCreateBodySchema,
  WorkflowParamsSchema,
  WorkflowResultSchema,
  type Task,
  type WorkflowStep,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { findSession } from './session-http.ts';
import { projects, sessions, tasks, workspaces, type StorageDatabase } from './storage.ts';
import { TaskQueueError, type TaskQueue } from './task-queue.ts';

/** 数据库任务行；工作流只做投影，不引入队列内部的完整行 schema。 */
type TaskRow = typeof tasks.$inferSelect;

/** 工作流行的机器归属：他机行只在冲突判定里用到，绝不进入响应。 */
type WorkflowRow = { row: TaskRow; machineId: string };

/** 对外暴露的任务白名单字段，刻意不含 prompt、requestId 与本机路径。 */
type TaskDto = Readonly<Task>;

/** 带 HTTP 语义的工作流错误；message 固定为安全文案，不含路径与内部细节。 */
class WorkflowError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkflowError';
    this.status = status;
    this.code = code;
  }
}

/** 步骤 requestId：由服务端按固定规则生成，客户端无法指定，也不进入任何响应。 */
function stepRequestId(workflowId: string, index: number): string {
  return `workflow:${workflowId}:${index}`;
}

/** 将队列/数据库任务投影为白名单 DTO；任何多余字段都不进入响应。 */
function toTask(row: TaskRow): TaskDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    title: row.title,
    status: row.status as Task['status'],
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    summary: row.summary,
  };
}

/** 与其余路由一致的安全错误响应，不含密钥、内部路径或环境变量。 */
function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** 队列错误到安全 HTTP 错误的映射；未知 code 收敛为 500。 */
function queueErrorToHttp(error: TaskQueueError): WorkflowError {
  switch (error.code) {
    case 'invalid_input':
      return new WorkflowError(400, 'INVALID_INPUT', 'Invalid request');
    case 'task_not_found':
      return new WorkflowError(404, 'RESOURCE_NOT_FOUND', 'Task not found');
    case 'closed':
      return new WorkflowError(503, 'SERVICE_CLOSED', 'Service is closing');
    default:
      return new WorkflowError(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

/** 统一兜底：已知错误按声明状态返回，任何未预期异常都收敛为安全的 500。 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (error) {
      if (error instanceof WorkflowError) {
        if (error.status >= 500) request.log.error('Workflow request failed');
        return sendError(reply, request, error.status, error.code, error.message);
      }
      if (error instanceof TaskQueueError) {
        const mapped = queueErrorToHttp(error);
        if (mapped.status >= 500) request.log.error('Workflow request failed');
        return sendError(reply, request, mapped.status, mapped.code, mapped.message);
      }
      request.log.error('Workflow request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/**
 * 工作区仍必须是登记时的规范绝对路径：目录存在、是目录，且 realpath 与库内值一致。
 * 队列在每次执行前还会再验一次，这里只负责在建工作流前尽早拒绝失效会话。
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

/**
 * 读取某工作流的全部任务行（含机器归属），按 createdAt、rowid 升序即步骤顺序。
 * 不过滤机器：调用方按 machineId 过滤，冲突判定才需要看到他机行。
 */
async function readWorkflowRows(db: StorageDatabase, workflowId: string): Promise<WorkflowRow[]> {
  const rows = await db
    .select()
    .from(tasks)
    .innerJoin(sessions, eq(tasks.sessionId, sessions.id))
    .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(eq(tasks.workflowId, workflowId))
    // 同一 createdAt 用 rowid 兜底，保证按插入序还原步骤顺序。
    .orderBy(asc(tasks.createdAt), asc(sql`${tasks}.rowid`));
  return rows.map((entry) => ({ row: entry.tasks, machineId: entry.projects.machineId }));
}

/** 幂等重放要求 requestId 之外的全部步骤内容与顺序一致。 */
function matchesSteps(rows: WorkflowRow[], workflowId: string, steps: WorkflowStep[]): boolean {
  if (rows.length !== steps.length) return false;
  return rows.every((entry, index) => {
    const step = steps[index];
    return entry.row.requestId === stepRequestId(workflowId, index)
      && entry.row.sessionId === step.sessionId
      && entry.row.title === step.title
      && entry.row.prompt === step.prompt;
  });
}

/**
 * 创建显式顺序工作流：单条多行 INSERT 写入全部步骤，前置链按 steps 顺序生成。
 *
 * 同 requestId 同步骤幂等返回既有工作流；内容不同或已属他机一律冲突。
 * @throws {WorkflowError} 400/404/409/500
 */
async function createWorkflow(
  db: StorageDatabase,
  machineId: string,
  body: { requestId: string; steps: WorkflowStep[] },
): Promise<{ tasks: TaskDto[]; created: boolean }> {
  const { requestId, steps } = body;
  const existing = await readWorkflowRows(db, requestId);
  if (existing.length > 0) {
    // 他机占用同一 requestId 时按冲突处理，不回传他机任务，也不覆盖。
    const owned = existing.every((entry) => entry.machineId === machineId);
    if (!owned || !matchesSteps(existing, requestId, steps)) {
      throw new WorkflowError(409, 'REQUEST_ID_CONFLICT', 'Request ID was already used with a different workflow');
    }
    return { tasks: existing.map((entry) => toTask(entry.row)), created: false };
  }

  // 全部步骤先校验会话归属与 canonical 目录，任一步失败都不插入任何任务。
  for (const step of steps) {
    const found = await findSession(db, machineId, step.sessionId);
    if (!found) throw new WorkflowError(404, 'RESOURCE_NOT_FOUND', 'Session not found');
    if (!(await workspacePathIsCanonical(found.path))) {
      throw new WorkflowError(409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
    }
  }

  const createdAt = Date.now();
  const rows: (typeof tasks.$inferInsert)[] = [];
  let previousId: string | null = null;
  steps.forEach((step, index) => {
    const id = randomUUID();
    rows.push({
      id,
      sessionId: step.sessionId,
      title: step.title,
      status: 'queued',
      createdAt,
      startedAt: null,
      finishedAt: null,
      summary: null,
      prompt: step.prompt,
      requestId: stepRequestId(requestId, index),
      workflowId: requestId,
      dependsOnTaskId: previousId,
    });
    previousId = id;
  });

  try {
    // 单条多行 INSERT：SQLite 单语句本身原子，调度器要么看不到任何步骤，要么看到完整工作流。
    // 不用显式事务，避免长事务期间把队列的同步写阻塞成 SQLITE_BUSY。
    await db.insert(tasks).values(rows);
  } catch (error) {
    if (!isUniqueViolation(error)) throw new WorkflowError(500, 'INTERNAL_ERROR', 'Internal server error');
    // 并发请求抢先写入同一 requestId：读回后按内容决定幂等还是冲突，绝不留下半份工作流。
    const raced = await readWorkflowRows(db, requestId);
    const owned = raced.length > 0 && raced.every((entry) => entry.machineId === machineId);
    if (owned && matchesSteps(raced, requestId, steps)) {
      return { tasks: raced.map((entry) => toTask(entry.row)), created: false };
    }
    throw new WorkflowError(409, 'REQUEST_ID_CONFLICT', 'Request ID was already used with a different workflow');
  }

  // 读回落库结果，避免把手写插入值当作响应来源（与查询路径同一投影）。
  const stored = await readWorkflowRows(db, requestId);
  return { tasks: stored.map((entry) => toTask(entry.row)), created: true };
}

/**
 * 取消整个工作流：从最后一步往前调用队列取消，保证后继先停。
 * 已终态的步骤按幂等返回真实状态，重复取消不会报错。
 * @throws {WorkflowError} 404/503/500
 */
async function cancelWorkflow(
  db: StorageDatabase,
  machineId: string,
  queue: TaskQueue,
  workflowId: string,
): Promise<TaskDto[]> {
  const rows = (await readWorkflowRows(db, workflowId))
    .filter((entry) => entry.machineId === machineId);
  if (rows.length === 0) throw new WorkflowError(404, 'RESOURCE_NOT_FOUND', 'Workflow not found');

  const settled = new Map<string, TaskDto>();
  for (const entry of [...rows].reverse()) {
    try {
      const task = await queue.cancel(entry.row.id);
      settled.set(task.id, task);
    } catch (error) {
      if (error instanceof TaskQueueError) throw queueErrorToHttp(error);
      throw new WorkflowError(500, 'INTERNAL_ERROR', 'Internal server error');
    }
  }
  // 按步骤顺序回填，取消顺序不改变响应里的步骤顺序。
  return rows.map((entry) => settled.get(entry.row.id) ?? toTask(entry.row));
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

export type WorkflowsHttpOptions = {
  /** 已打开的存储数据库，用于工作流查询与会话归属校验。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID。 */
  machineId: string;
  /** 管理员认证守卫，与其余路由复用。 */
  guard: AdminAuthGuard['guard'];
  /** 已规范化的外部 Origin，状态变更请求需严格相等。 */
  allowedOrigin: string;
  /** 任务队列；未配置时创建与取消回 503，查询历史仍可用。 */
  queue?: TaskQueue;
};

/**
 * 注册显式顺序工作流 HTTP 路由：
 * - POST /api/v1/workflows                     单条语句原子创建全部步骤（requestId 幂等）
 * - GET  /api/v1/workflows/:workflowId         按机器归属查询工作流与步骤状态
 * - POST /api/v1/workflows/:workflowId/cancel  从后到前取消整个工作流
 *
 * 响应只含 workflowId 与白名单任务；prompt、步骤 requestId 与本机路径都不回传。
 */
export function registerWorkflowsHttp(app: FastifyInstance, options: WorkflowsHttpOptions): void {
  const { db, machineId, guard, allowedOrigin, queue } = options;

  const createRoute = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const body = WorkflowCreateBodySchema.safeParse(request.body);
    if (!body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request body');
    }
    if (!queue) {
      return sendError(reply, request, 503, 'TASK_EXECUTOR_UNAVAILABLE', 'Task executor is not configured');
    }
    const result = await createWorkflow(db, machineId, body.data);
    const payload = WorkflowResultSchema.safeParse({ workflowId: body.data.requestId, tasks: result.tasks });
    if (!payload.success) throw new Error('Invalid workflow projection');
    // 幂等重放回 200，新建回 201；两者响应体同形。
    return reply.code(result.created ? 201 : 200).send(payload.data);
  });

  const readRoute = handle(async (request, reply) => {
    const params = WorkflowParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { workflowId } = params.data;
    // 归属先于查询：不存在或不属于本机一律 404，不泄露工作流是否存在。
    const rows = (await readWorkflowRows(db, workflowId))
      .filter((entry) => entry.machineId === machineId);
    if (rows.length === 0) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Workflow not found');
    }
    const payload = WorkflowResultSchema.safeParse({
      workflowId,
      tasks: rows.map((entry) => toTask(entry.row)),
    });
    if (!payload.success) throw new Error('Invalid workflow projection');
    return reply.code(200).send(payload.data);
  });

  const cancelRoute = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = WorkflowParamsSchema.safeParse(request.params);
    const body = TaskCancelBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    if (!queue) {
      return sendError(reply, request, 503, 'TASK_EXECUTOR_UNAVAILABLE', 'Task executor is not configured');
    }
    const cancelled = await cancelWorkflow(db, machineId, queue, params.data.workflowId);
    const payload = WorkflowResultSchema.safeParse({ workflowId: params.data.workflowId, tasks: cancelled });
    if (!payload.success) throw new Error('Invalid workflow projection');
    return reply.code(200).send(payload.data);
  });

  app.post('/api/v1/workflows', { preHandler: guard }, createRoute);
  app.get('/api/v1/workflows/:workflowId', { preHandler: guard }, readRoute);
  app.post('/api/v1/workflows/:workflowId/cancel', { preHandler: guard }, cancelRoute);
}
