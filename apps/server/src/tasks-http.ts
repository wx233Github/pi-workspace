import { realpath, stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  SessionParamsSchema,
  SessionTaskListSchema,
  TaskCancelBodySchema,
  TaskCancelResultSchema,
  TaskCreateBodySchema,
  TaskCreateResultSchema,
  TaskListQuerySchema,
  TaskParamsSchema,
  type Task,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { findSession } from './session-http.ts';
import type { StorageDatabase } from './storage.ts';
import { TaskQueueError, type TaskQueue } from './task-queue.ts';

/** 对外暴露的任务白名单字段，刻意不含 prompt、requestId 与本机路径。 */
export type TaskDto = Readonly<Task>;

/** 将队列返回的任务投影为白名单 DTO；任何多余字段都不进入响应。 */
function toTaskDto(task: Task): TaskDto {
  return {
    id: task.id,
    sessionId: task.sessionId,
    title: task.title,
    status: task.status,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    summary: task.summary,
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

/** 任务队列错误到固定 HTTP 错误的映射；未知 code 交给 500 兜底。 */
function queueErrorToHttp(error: TaskQueueError): { status: number; code: string; message: string } | undefined {
  switch (error.code) {
    case 'invalid_input':
      return { status: 400, code: 'INVALID_INPUT', message: 'Invalid request body' };
    case 'session_not_found':
      return { status: 404, code: 'RESOURCE_NOT_FOUND', message: 'Session not found' };
    case 'task_not_found':
      return { status: 404, code: 'RESOURCE_NOT_FOUND', message: 'Task not found' };
    case 'request_conflict':
      return { status: 409, code: 'REQUEST_ID_CONFLICT', message: 'Request ID was already used with a different payload' };
    case 'closed':
      return { status: 503, code: 'SERVICE_CLOSED', message: 'Service is closing' };
    default:
      return undefined;
  }
}

/** 统一兜底：已知队列错误按声明状态返回，任何未预期异常都收敛为安全的 500。 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (error) {
      if (error instanceof TaskQueueError) {
        const mapped = queueErrorToHttp(error);
        if (mapped) return sendError(reply, request, mapped.status, mapped.code, mapped.message);
      }
      request.log.error('Task request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/**
 * 入队前重新确认工作区路径仍是登记时的规范绝对路径：
 * 目录存在、是目录，且 realpath 与存储值完全一致。
 * 队列在每次执行前还会再验一次，这里只负责尽早拒绝已失效的会话。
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

export type TasksHttpOptions = {
  /** 已打开的存储数据库，用于会话归属与 canonical 预检。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID。 */
  machineId: string;
  /** 管理员认证守卫，与其余路由复用。 */
  guard: AdminAuthGuard['guard'];
  /** 已规范化的外部 Origin，状态变更请求需严格相等。 */
  allowedOrigin: string;
  /** 任务队列；未配置文本模型执行器时缺省，相关路由回 503。 */
  queue?: TaskQueue;
};

/**
 * 注册持久任务队列 HTTP 路由：
 * - GET  /api/v1/sessions/:sessionId/tasks  列出会话任务（createdAt 升序）
 * - POST /api/v1/sessions/:sessionId/tasks  入队任务（requestId 幂等去重）
 * - POST /api/v1/tasks/:taskId/cancel       取消排队或运行中的任务
 *
 * 浏览器只提交已知 sessionId 与文本内容；prompt 只入队，不回传、不落 DTO。
 * 未注入队列（无执行器）时三条路由统一 503，避免暴露半可用状态。
 */
export function registerTasksHttp(app: FastifyInstance, options: TasksHttpOptions): void {
  const { db, machineId, guard, allowedOrigin, queue } = options;

  /** 未配置队列时统一返回 503；返回 true 表示已响应。 */
  function rejectWithoutQueue(reply: FastifyReply, request: FastifyRequest): boolean {
    if (queue) return false;
    sendError(reply, request, 503, 'TASK_EXECUTOR_UNAVAILABLE', 'Task executor is not configured');
    return true;
  }

  const listTasks = handle(async (request, reply) => {
    const params = SessionParamsSchema.safeParse(request.params);
    const query = TaskListQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    if (rejectWithoutQueue(reply, request)) return reply;
    const { sessionId } = params.data;
    // 归属先于查询：不存在或不属于本机一律 404，不泄露任务是否存在。
    const found = await findSession(db, machineId, sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    const tasks = await queue!.list(sessionId, query.data.limit);
    const result = SessionTaskListSchema.safeParse({ tasks: tasks.map(toTaskDto) });
    if (!result.success) throw new Error('Invalid task projection');
    return reply.code(200).send(result.data);
  });

  const createTask = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = SessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const body = TaskCreateBodySchema.safeParse(request.body);
    if (!body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request body');
    }
    if (rejectWithoutQueue(reply, request)) return reply;
    const { sessionId } = params.data;
    const found = await findSession(db, machineId, sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    if (!(await workspacePathIsCanonical(found.path))) {
      return sendError(reply, request, 409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
    }
    const { task, deduped } = await queue!.enqueue({
      sessionId,
      requestId: body.data.requestId,
      title: body.data.title,
      prompt: body.data.prompt,
    });
    const result = TaskCreateResultSchema.safeParse({ task: toTaskDto(task) });
    if (!result.success) throw new Error('Invalid task projection');
    // 幂等重放回 200，新建回 201；两者响应体同形。
    return reply.code(deduped ? 200 : 201).send(result.data);
  });

  const cancelTask = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = TaskParamsSchema.safeParse(request.params);
    const body = TaskCancelBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    if (rejectWithoutQueue(reply, request)) return reply;
    const task = await queue!.cancel(params.data.taskId);
    const result = TaskCancelResultSchema.safeParse({ task: toTaskDto(task) });
    if (!result.success) throw new Error('Invalid task projection');
    return reply.code(200).send(result.data);
  });

  app.get('/api/v1/sessions/:sessionId/tasks', { preHandler: guard }, listTasks);
  app.post('/api/v1/sessions/:sessionId/tasks', { preHandler: guard }, createTask);
  app.post('/api/v1/tasks/:taskId/cancel', { preHandler: guard }, cancelTask);
}
