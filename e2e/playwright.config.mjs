/**
 * E2E 配置：单个 chromium project，串行执行，不用 webServer（避免固定端口冲突）。
 *
 * 浏览器二进制从 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 读取；未设置时留给框架按自身版本匹配
 * （本机已缓存的是 chromium-1243，需要显式指定才能与 @playwright/test 1.66.0 的 1259 对上）。
 * 进程启动与清理全部在 spec 内完成，故此处不配置 webServer。
 */
import { defineConfig } from '@playwright/test';

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim();

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  outputDir: '../test-results/e2e/artifacts',
  use: {
    headless: true,
    locale: 'zh-CN',
    // 视频与 trace 只在首次重跑时保留，失败时由 report 目录给出。
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        // 显式二进制（本机 1243）；未设置时交给 Playwright 原生匹配。
        launchOptions: executablePath ? { executablePath } : {},
      },
    },
  ],
});