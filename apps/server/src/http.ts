import Fastify from 'fastify';

/** 创建 HTTP 服务；就绪探针在依赖不可用时抛出异常。 */
export function createHttpServer(checkReady: () => Promise<void>) {
  const app = Fastify({ logger: { redact: ['req.headers.authorization', 'req.headers.cookie'] } });
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (request, reply) => {
    try {
      await checkReady();
      return { status: 'ready' };
    } catch {
      request.log.warn('Readiness check failed');
      return reply.code(503).send({ status: 'not_ready' });
    }
  });
  return app;
}
