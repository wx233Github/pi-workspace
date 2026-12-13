import { defineConfig } from 'vitest/config';

/**
 * Server 端单元与集成测试配置。
 *
 * 用例会真实启动 Fastify、拉起子进程与本地假模型服务，所以超时沿用
 * 迁移前的实际行为：node:test 默认不设超时，这里统一给到 30s，
 * 单个用例自己声明的 `{ timeout }` 仍然优先。
 */
export default defineConfig({
  test: {
    include: ['test/**/*.test.mjs'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
