import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { MAX_ID_LENGTH, RuntimeStatsSchema, safeToken, type RuntimeStats } from '@pi-workspace/shared';
import {
  RuntimeProjectionSchema,
  SessionUsageSchema,
  type RuntimeProjection,
} from '@pi-workspace/protocol';
import type { AdminAuthGuard } from './admin-auth.ts';
import { projects, sessions, workspaces, type StorageDatabase } from './storage.ts';

/**
 * 只读运行资源统计 HTTP 路由。
 *
 * 进程指标来自 Node 的 process 采样，会话用量来自执行器协调器提供的
 * 已加载会话投影；路由负责管理员守卫、机器归属过滤、出口校验与错误收敛，
 * 不返回会话文件路径、工作区路径、环境变量或机器标识。
 */

/** 一条已加载会话的运行时来源；`state` 复用 protocol 的安全投影类型。 */
export interface RuntimeStatsSource {
  sessionId: string;
  state: RuntimeProjection;
}

/** 统计路由依赖：存储、本机标识、管理员守卫与运行时来源。 */
export interface RuntimeStatsHttpOptions {
  /** 应用元数据存储，用于确认会话属于本机。 */
  db: StorageDatabase;
  /** 本机 Machine ID；其他机器的会话一律剔除。 */
  machineId: string;
  /** 管理员会话守卫；未认证直接 401。 */
  guard: AdminAuthGuard['guard'];
  /** 当前已加载会话的运行投影；未配置执行器时返回空数组。 */
  runtimeStates: () => readonly RuntimeStatsSource[] | Promise<readonly RuntimeStatsSource[]>;
}

/**
 * 运行时来源的入口校验。
 *
 * 投影是 strictObject，多出任何字段都视为不可信来源；失败收敛为 500，
 * 不把注入内容回传客户端。
 */
const SourceEntrySchema = z.strictObject({
  sessionId: safeToken(MAX_ID_LENGTH),
  state: RuntimeProjectionSchema,
});

/** 与其余路由一致的安全错误响应，不含密钥、内部路径或底层 message。 */
function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

/** 采样进程累计指标；CPU 为自进程启动起的微秒累计值，不折算百分比。 */
function sampleProcess(): RuntimeStats['process'] {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    uptimeSeconds: process.uptime(),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    cpuUserMicros: cpu.user,
    cpuSystemMicros: cpu.system,
  };
}

/** 经 Session → Workspace → Project 关联确认哪些会话属于本机。 */
async function ownedSessionIds(
  db: StorageDatabase,
  machineId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(and(inArray(sessions.id, ids), eq(projects.machineId, machineId)));
  return new Set(rows.map((row) => row.id));
}

/**
 * 组装统计响应。
 *
 * 先校验来源，再按本机归属过滤；未知会话与其他机器的会话直接丢弃，
 * 不报错也不回显，避免暴露其它机器的资源存在性。
 */
async function collect(options: RuntimeStatsHttpOptions): Promise<RuntimeStats> {
  const entries = SourceEntrySchema.array().parse(await options.runtimeStates());
  const sampledAt = Date.now();
  if (entries.length === 0) {
    return { sampledAt, process: sampleProcess(), sessions: [] };
  }

  const owned = await ownedSessionIds(
    options.db,
    options.machineId,
    entries.map((entry) => entry.sessionId),
  );
  const sessionStats = entries
    .filter((entry) => owned.has(entry.sessionId))
    .map((entry) => ({
      sessionId: entry.sessionId,
      // 用量单字段再走一遍协议 schema，保证出口字段集合与实时投影一致。
      ...(entry.state.usage === undefined
        ? {}
        : { usage: SessionUsageSchema.parse(entry.state.usage) }),
    }));
  return { sampledAt, process: sampleProcess(), sessions: sessionStats };
}

/**
 * 构建统计并响应；来源或数据库的异常一律收敛为固定 500。
 *
 * 日志只写固定文案，不透出底层错误，避免路径或环境信息进入日志。
 */
async function respond(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RuntimeStatsHttpOptions,
): Promise<RuntimeStats | FastifyReply> {
  try {
    return RuntimeStatsSchema.parse(await collect(options));
  } catch {
    request.log.error('Runtime stats query failed');
    return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

/**
 * 注册运行资源统计路由。
 *
 * - `GET /api/v1/runtime/stats`：进程采样与已加载会话的累计用量。
 *
 * @param app Fastify 实例。
 * @param options 存储、本机标识、管理员守卫与运行时来源。
 */
export function registerRuntimeStatsHttp(
  app: FastifyInstance,
  options: RuntimeStatsHttpOptions,
): void {
  app.get('/api/v1/runtime/stats', { preHandler: options.guard }, (request, reply) =>
    // 出口再做一次运行时校验：来源由调用方注入，未来改动可能带出额外字段。
    respond(request, reply, options));
}
