import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ActiveModelResultSchema,
  ModelCatalogSchema,
  type ModelCatalog,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';

/**
 * 只读模型目录 HTTP 路由。
 *
 * 目录由适配器构建并经共享 schema 校验，路由只负责管理员守卫与错误收敛；
 * 不返回 API Key、baseUrl、headers 或本机环境状态。
 */

/** 模型路由依赖：管理员守卫与按需构建的目录来源。 */
export interface ModelsHttpOptions {
  /** 管理员会话守卫；未认证直接 401。 */
  guard: AdminAuthGuard['guard'];
  /** 按需构建模型目录；允许异步，便于复用适配器的离线运行时创建。 */
  catalog: () => ModelCatalog | Promise<ModelCatalog>;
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
 * 构建目录并响应；任何异常一律收敛为固定 500。
 *
 * 日志只写固定文案，不透出底层错误，避免 SDK/环境变量信息进入日志。
 */
async function respond<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  build: () => T | Promise<T>,
): Promise<T | FastifyReply> {
  try {
    return await build();
  } catch {
    request.log.error('Model catalog query failed');
    return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

/**
 * 注册模型查询路由。
 *
 * - `GET /api/v1/models`：模型目录与部署配置状态。
 * - `GET /api/v1/models/active`：仅当前生效模型，未配置时为 null。
 *
 * @param app Fastify 实例。
 * @param options 管理员守卫与目录来源。
 */
export function registerModelsHttp(app: FastifyInstance, options: ModelsHttpOptions): void {
  app.get('/api/v1/models', { preHandler: options.guard }, (request, reply) =>
    // 出口再做一次运行时校验：目录来自适配器，但注入方或未来改动可能带出额外字段。
    respond(request, reply, async () => ModelCatalogSchema.parse(await options.catalog())));

  app.get('/api/v1/models/active', { preHandler: options.guard }, (request, reply) =>
    respond(request, reply, async () => ActiveModelResultSchema.parse({
      active: ModelCatalogSchema.parse(await options.catalog()).active,
    })));
}
