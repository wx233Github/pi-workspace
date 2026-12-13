import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ResourceCatalogSchema,
  type ResourceSummary,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';

/**
 * 只读部署资源清单 HTTP 路由。
 *
 * 资源摘要由调用方组装（技能、扩展、MCP），路由只负责管理员守卫、出口校验与错误收敛；
 * 不在请求内读取配置、不加载技能、不探测端点，也不返回路径、URL、header 值或连接状态。
 */

/** 资源路由依赖：管理员守卫与清单来源。 */
export interface ResourcesHttpOptions {
  /** 管理员会话守卫；未认证直接 401。 */
  guard: AdminAuthGuard['guard'];
  /**
   * 已组装的安全资源摘要；允许异步，便于调用方复用启动时解析结果。
   *
   * 只允许 id/kind/title，任何多余字段都会被出口 schema 拒绝。
   */
  resources: () => readonly ResourceSummary[] | Promise<readonly ResourceSummary[]>;
}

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

/**
 * 构建清单并响应；任何异常一律收敛为固定 500。
 *
 * 日志只写固定文案，不透出底层错误，避免配置路径或端点信息进入日志。
 */
async function respond<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  build: () => T | Promise<T>,
): Promise<T | FastifyReply> {
  try {
    return await build();
  } catch {
    request.log.error('Resource catalog query failed');
    return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

/**
 * 注册部署资源清单路由。
 *
 * - `GET /api/v1/resources`：只读清单，未配置任何资源时返回空数组。
 *
 * @param app Fastify 实例。
 * @param options 管理员守卫与清单来源。
 */
export function registerResourcesHttp(app: FastifyInstance, options: ResourcesHttpOptions): void {
  app.get('/api/v1/resources', { preHandler: options.guard }, (request, reply) =>
    // 出口再做一次运行时校验：清单来自调用方，注入方或未来改动可能带出额外字段。
    respond(request, reply, async () => ResourceCatalogSchema.parse({
      resources: await options.resources(),
    })));
}
