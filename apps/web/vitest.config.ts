import { defineConfig } from 'vitest/config';

/**
 * Web 端单元测试配置。
 *
 * 现有测试只覆盖不依赖 DOM 的纯逻辑模块（chat-model、replay-clock 等），
 * 因此用默认 node 环境，不引入 jsdom 与 React 插件。
 *
 * testTimeout/hookTimeout 显式放宽到 30s：这些用例原本跑在 node:test 上，
 * 而 node:test 默认不设超时，Vitest 默认 5s 会把原本合法的慢用例误判为超时。
 */
export default defineConfig({
  test: {
    include: ['test/**/*.test.mjs'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
