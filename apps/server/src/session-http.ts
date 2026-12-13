import { randomUUID } from 'node:crypto';
import { realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  MAX_NAME_LENGTH,
  SessionCreateBodySchema,
  SessionForkBodySchema,
  SessionForkEntriesResultSchema,
  SessionParamsSchema,
  SessionRenameBodySchema,
  SnapshotQuerySchema,
  WorkspaceParamsSchema,
  type Session,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import {
  createSessionFile,
  forkSessionFile,
  readForkEntryPoints,
  readSessionMessages,
  SessionFileError,
} from './adapters/pi/session-files.ts';
import { projects, sessions, workspaces, parseSessionRow, type StorageDatabase } from './storage.ts';

/** 对外暴露的 Session 白名单字段，刻意不含 piSessionFile 等本机绝对路径。 */
export type SessionDto = Readonly<Session>;

/** 将 Session 行映射为对外白名单 DTO；投影前先按行 schema 校验。实时模块复用，避免重复定义字段。 */
export function toSessionDto(row: typeof sessions.$inferSelect): SessionDto {
  const parsed = parseSessionRow(row);
  return {
    id: parsed.id,
    workspaceId: parsed.workspaceId,
    piSessionId: parsed.piSessionId,
    title: parsed.title,
    status: parsed.status,
    modelProvider: parsed.modelProvider,
    modelId: parsed.modelId,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    lastActiveAt: parsed.lastActiveAt,
  };
}

const DEFAULT_TITLE = 'New session';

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

/** 分支流程内部的 HTTP 错误；由 handle 统一映射为固定安全响应，不透出内部文案。 */
class SessionHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'SessionHttpError';
    this.status = status;
    this.code = code;
  }
}

/** 统一兜底：已知分支错误按声明状态返回，任何未预期异常都收敛为安全的 500。 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (error) {
      if (error instanceof SessionHttpError) {
        return sendError(reply, request, error.status, error.code, error.message);
      }
      request.log.error('Session request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/** 校验工作区属于本机（经 Project.machineId），返回白名单字段。 */
async function findWorkspace(
  db: StorageDatabase,
  machineId: string,
  workspaceId: string,
): Promise<{ id: string; path: string } | undefined> {
  const rows = await db
    .select({ id: workspaces.id, path: workspaces.path })
    .from(workspaces)
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(and(eq(workspaces.id, workspaceId), eq(projects.machineId, machineId)))
    .limit(1);
  return rows[0];
}

/** 校验会话存在且其工作区属于本机；实时订阅复用它做资源归属检查。 */
export async function findSession(
  db: StorageDatabase,
  machineId: string,
  sessionId: string,
): Promise<{ session: typeof sessions.$inferSelect; path: string } | undefined> {
  const rows = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  const session = rows[0];
  if (!session) return undefined;
  const workspace = await findWorkspace(db, machineId, session.workspaceId);
  if (!workspace) return undefined;
  return { session, path: workspace.path };
}

/**
 * 文件操作前重新确认工作区路径仍是登记时的规范绝对路径：
 * 目录存在、是目录，且 realpath 与存储值完全一致（拒绝事后被替换为符号链接等）。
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
 * 会话级互斥端口：由 main 注入协调器的 forkExclusive。
 *
 * 业务路由只依赖这个结构化类型，不 import 协调器或 Pi SDK；
 * 未注入时（测试、未配置模型运行时的部署）直接执行任务，路由生命周期不变。
 */
export type SessionForkGate = {
  exclusive<T>(
    sessionId: string,
    task: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: 'busy' | 'closed' }>;
};

/** 无运行者时的直接执行实现：没有并发执行就没有需要互斥的 flight。 */
const DEFAULT_FORK_GATE: SessionForkGate = {
  exclusive: async (_sessionId, task) => ({ ok: true, value: await task() }),
};

/** 分支标题后缀：默认标题取源标题 + 后缀，并截断到共享标题上限内。 */
const FORK_TITLE_SUFFIX = '分支';

/** 派生默认分支标题；源标题可能已接近上限，先截断再加后缀。 */
function deriveForkTitle(sourceTitle: string): string {
  return `${sourceTitle.slice(0, MAX_NAME_LENGTH - FORK_TITLE_SUFFIX.length)}${FORK_TITLE_SUFFIX}`;
}

/** 把适配器错误收敛为固定 HTTP 错误；不透出适配器原文与本机路径。 */
function toSessionFileHttpError(error: SessionFileError): SessionHttpError {
  if (error.code === 'ENTRY_NOT_FOUND') {
    return new SessionHttpError(404, 'ENTRY_NOT_FOUND', 'Fork entry not found');
  }
  if (error.code === 'INVALID_ENTRY') {
    return new SessionHttpError(400, 'INVALID_INPUT', 'Invalid request body');
  }
  return new SessionHttpError(409, 'SESSION_FILE_INVALID', 'Session file is missing or invalid');
}

/** 调用适配器并把文件错误收敛为固定 HTTP 错误；其他异常交给 500 兜底。 */
async function withSessionFileErrors<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof SessionFileError) throw toSessionFileHttpError(error);
    throw error;
  }
}

/** 在会话级互斥 gate 下执行分支任务；busy/closed 映射为固定安全错误。 */
async function runExclusive<T>(
  gate: SessionForkGate,
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const outcome = await gate.exclusive(sessionId, task);
  if (outcome.ok) return outcome.value;
  throw outcome.reason === 'busy'
    ? new SessionHttpError(409, 'SESSION_BUSY', 'Session is busy')
    : new SessionHttpError(503, 'SERVICE_CLOSED', 'Service is closing');
}

export type SessionHttpOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID。 */
  machineId: string;
  /** 管理员认证守卫，与项目路由复用。 */
  guard: AdminAuthGuard['guard'];
  /** 已规范化的外部 Origin，状态变更请求需严格相等。 */
  allowedOrigin: string;
  /** 本应用数据目录；Pi 会话文件存放于其下 `sessions/` 私有子目录。 */
  dataDir: string;
  /** 可选会话互斥端口；由 main 注入协调器的 forkExclusive，缺省直接执行。 */
  forkGate?: SessionForkGate;
};

/**
 * 注册会话 HTTP 路由：
 * - GET  /api/v1/workspaces/:workspaceId/sessions  列出工作区会话索引
 * - POST /api/v1/workspaces/:workspaceId/sessions  创建 Pi 会话（新建会话文件 + 应用索引）
 * - GET  /api/v1/sessions/:sessionId               会话元数据
 * - GET  /api/v1/sessions/:sessionId/snapshot      供 UI 恢复的快照（消息从 Pi 文件分页读取）
 * - GET  /api/v1/sessions/:sessionId/fork-entries  可分支的文本消息入口（只读摘要）
 * - POST /api/v1/sessions/:sessionId/fork          复制整个会话或在该入口处分叉出新会话
 *
 * 浏览器只提交已知 workspaceId / sessionId；cwd 与文件路径均由服务端从存储解析，
 * 不接受调用方传入任意路径。
 */
export function registerSessionHttp(app: FastifyInstance, options: SessionHttpOptions): void {
  const { db, machineId, guard, allowedOrigin, dataDir } = options;
  const forkGate = options.forkGate ?? DEFAULT_FORK_GATE;
  const privateDir = join(dataDir, 'sessions');

  const listSessions = handle(async (request, reply) => {
    const params = WorkspaceParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { workspaceId } = params.data;
    const workspace = await findWorkspace(db, machineId, workspaceId);
    if (!workspace) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Workspace not found');
    }
    const rows = await db
      .select()
      .from(sessions)
      .where(eq(sessions.workspaceId, workspaceId))
      .orderBy(desc(sessions.updatedAt));
    return reply.code(200).send({ sessions: rows.map(toSessionDto) });
  });

  const createSession = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = WorkspaceParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const body = SessionCreateBodySchema.safeParse(request.body);
    if (!body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request body');
    }
    const { workspaceId } = params.data;
    const workspace = await findWorkspace(db, machineId, workspaceId);
    if (!workspace) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Workspace not found');
    }
    if (!(await workspacePathIsCanonical(workspace.path))) {
      return sendError(reply, request, 409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
    }
    const created = await createSessionFile({ privateDir, cwd: workspace.path });
    const now = Date.now();
    const row = {
      id: randomUUID(),
      workspaceId: workspace.id,
      piSessionId: created.sessionId,
      piSessionFile: created.sessionFile,
      title: body.data?.title ?? DEFAULT_TITLE,
      status: 'idle',
      modelProvider: null,
      modelId: null,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now,
    };
    try {
      await db.insert(sessions).values(row);
    } catch (error) {
      // 落库失败时清理已创建的会话文件，避免留下孤儿文件。
      await rm(created.sessionFile, { force: true });
      throw error;
    }
    return reply.code(201).send({ session: toSessionDto(row), state: row.status });
  });

  const getSession = handle(async (request, reply) => {
    const params = SessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { sessionId } = params.data;
    const found = await findSession(db, machineId, sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    return reply.code(200).send({ session: toSessionDto(found.session) });
  });

  const renameSession = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = SessionParamsSchema.safeParse(request.params);
    const body = SessionRenameBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const found = await findSession(db, machineId, params.data.sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    const rows = await db.update(sessions)
      .set({ title: body.data.title, updatedAt: Math.max(Date.now(), found.session.updatedAt + 1) })
      .where(eq(sessions.id, found.session.id))
      .returning();
    return reply.code(200).send({ session: toSessionDto(rows[0]) });
  });

  const getSnapshot = handle(async (request, reply) => {
    const params = SessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const query = SnapshotQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid pagination');
    }
    const { sessionId } = params.data;
    const found = await findSession(db, machineId, sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    if (!(await workspacePathIsCanonical(found.path))) {
      return sendError(reply, request, 409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
    }
    let messages: unknown[];
    try {
      messages = await readSessionMessages({
        privateDir,
        cwd: found.path,
        sessionId: found.session.piSessionId,
        sessionFile: found.session.piSessionFile,
      });
    } catch (error) {
      // 存储记录与 Pi 文件不一致时保留原文件，返回冲突而非生成替换会话。
      if (error instanceof SessionFileError) {
        return sendError(reply, request, 409, 'SESSION_FILE_INVALID', 'Session file is missing or invalid');
      }
      throw error;
    }
    const total = messages.length;
    const before = query.data.before ?? null;
    const end = before === null ? total : Math.min(before, total);
    const start = Math.max(0, end - query.data.limit);
    return reply.code(200).send({
      session: toSessionDto(found.session),
      messages: messages.slice(start, end),
      page: { limit: query.data.limit, total, before, nextBefore: start > 0 ? start : null },
    });
  });

  const listForkEntries = handle(async (request, reply) => {
    const params = SessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { sessionId } = params.data;
    // 先做一次归属校验：不存在或不属于本机一律 404，且不占用会话互斥位。
    const found = await findSession(db, machineId, sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    const result = await runExclusive(forkGate, sessionId, async () => {
      // 占位内重新查源并复核 canonical：期间源可能被删除或路径被替换。
      const source = await findSession(db, machineId, sessionId);
      if (!source) throw new SessionHttpError(404, 'RESOURCE_NOT_FOUND', 'Session not found');
      if (!(await workspacePathIsCanonical(source.path))) {
        throw new SessionHttpError(409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
      }
      const entries = await withSessionFileErrors(() => readForkEntryPoints({
        privateDir,
        cwd: source.path,
        sessionId: source.session.piSessionId,
        sessionFile: source.session.piSessionFile,
      }));
      // 适配器输出必须满足共享 DTO；不满足是内部契约违约，按 500 收敛。
      const parsed = SessionForkEntriesResultSchema.safeParse({ entries });
      if (!parsed.success) throw new Error('Invalid fork entries projection');
      return parsed.data;
    });
    return reply.code(200).send(result);
  });

  const forkSession = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = SessionParamsSchema.safeParse(request.params);
    const body = SessionForkBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { sessionId } = params.data;
    const found = await findSession(db, machineId, sessionId);
    if (!found) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Session not found');
    }
    const result = await runExclusive(forkGate, sessionId, async () => {
      // 占位内重新查源并复核 canonical：fork 只读源文件，绝不使用占位前的旧快照。
      const source = await findSession(db, machineId, sessionId);
      if (!source) throw new SessionHttpError(404, 'RESOURCE_NOT_FOUND', 'Session not found');
      if (!(await workspacePathIsCanonical(source.path))) {
        throw new SessionHttpError(409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
      }
      const forked = await withSessionFileErrors(() => forkSessionFile({
        privateDir,
        cwd: source.path,
        sessionId: source.session.piSessionId,
        sessionFile: source.session.piSessionFile,
        ...(body.data?.entryId === undefined ? {} : { entryId: body.data.entryId }),
      }));
      const now = Date.now();
      const row = {
        id: randomUUID(),
        workspaceId: source.session.workspaceId,
        // 新 Pi 身份由适配器生成：独立会话文件、同 workspace、parentSession 指向源文件。
        piSessionId: forked.sessionId,
        piSessionFile: forked.sessionFile,
        title: body.data?.title ?? deriveForkTitle(source.session.title),
        status: 'idle',
        modelProvider: null,
        modelId: null,
        createdAt: now,
        updatedAt: now,
        lastActiveAt: now,
      };
      try {
        await db.insert(sessions).values(row);
      } catch (error) {
        // 落库失败只回收本次新建文件；源会话与其文件保持原状。
        await rm(forked.sessionFile, { force: true });
        throw error;
      }
      return { session: toSessionDto(row), state: row.status };
    });
    return reply.code(201).send(result);
  });

  app.get(
    '/api/v1/workspaces/:workspaceId/sessions',
    { preHandler: guard },
    listSessions,
  );
  // 不挂 Fastify schema：params 与 body 一律由共享 Zod schema 校验。
  app.post(
    '/api/v1/workspaces/:workspaceId/sessions',
    { preHandler: guard },
    createSession,
  );
  app.get(
    '/api/v1/sessions/:sessionId',
    { preHandler: guard },
    getSession,
  );
  app.patch('/api/v1/sessions/:sessionId', { preHandler: guard }, renameSession);
  app.get(
    '/api/v1/sessions/:sessionId/snapshot',
    { preHandler: guard },
    getSnapshot,
  );
  app.get(
    '/api/v1/sessions/:sessionId/fork-entries',
    { preHandler: guard },
    listForkEntries,
  );
  app.post('/api/v1/sessions/:sessionId/fork', { preHandler: guard }, forkSession);
}
