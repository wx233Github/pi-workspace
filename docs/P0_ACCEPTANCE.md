# P0 验收状态

## 1. 用途与口径

本文件记录 P0 最终验收场景的当前状态；任务定义以 [`P0_TASKS.md`](P0_TASKS.md) 为准，未执行项标为待验。

- 「已验」：有可复核的自动化结果或 root 独立复验记录。
- 「部分」：主路径有证据，但存在明确未覆盖的环节。
- 「待验」：没有当前有效证据；历史运行、旧版本结果或重复全量记录不计入当前状态。

全量测试预算已用完，迁移后的验证按受影响的文件或用例定向执行。

P0 最终验收场景已完成。共享契约、应用自有持久化边界、浏览器工具事件与密钥边界均有当前定向验证记录。生产部署、真实外部 Provider 与真实执行工具仍按下表限制记录。

## 2. 最终验收场景

| 序号 | 场景 | 状态 | 证据 | 限制 |
|---|---|---|---|---|
| 1 | 全新启动服务 | 已验 | `apps/server/test/startup.test.mjs` 覆盖回环监听、SIGTERM 关闭、迁移、凭据缺失拒绝启动 | 未在真实部署环境复跑 |
| 2 | 空库管理员登录 | 已验 | 浏览器主流程覆盖错误密码拒绝与正确密码登录；`admin-auth.test.mjs` | 使用临时数据目录与假模型 Provider |
| 3 | 添加项目并明确授权 | 已验 | 浏览器主流程；`project-http.test.mjs`、`project-registration.test.mjs` | 路径授权只限制 API 访问范围，不等于沙箱 |
| 4 | 创建 Pi Session | 已验 | 浏览器主流程；`session-http.test.mjs` | 使用隔离的会话私有目录 |
| 5 | 发送 Prompt | 已验 | 浏览器主流程 1 passed（12.5 秒，含 Prompt/Abort）；`realtime-agent.test.mjs` | 使用本地假 Provider，不调用真实模型 API |
| 6 | 实时看到文本和工具事件 | 已验 | 文本流主流程已验；新增浏览器 E2E 使用真实 Pi SDK 与无副作用探针工具，浏览器收到 WebSocket `tool.started`/`tool.completed`，页面显示工具执行中和已完成，Provider 请求含探针白名单与真实工具结果消息 | 生产会话仍使用 `tools: []`；探针验证工具事件链路，不启用文件或 Shell 工具 |
| 7 | 发送 Steer 或 Follow-up | 已验 | 浏览器 E2E 验证真实 SDK 消费两类队列输入、切换会话清除旧 pending，以及旧 ACK 不会清除新 requestId 的 pending | 使用本地假 Provider；没有启用生产工具 |
| 8 | 执行 Abort | 已验 | 浏览器主流程 1 passed；`realtime-agent.test.mjs` 中止用例 | 假 Provider 的慢速响应 |
| 9 | 刷新浏览器并恢复 Session | 已验 | 浏览器主流程 reload 后历史可读 | 同源开发代理 |
| 10 | 断开浏览器网络不终止 Agent | 已验 | `realtime-agent.test.mjs` 断线用例；浏览器断线与重连用例 | 断线通过关闭产品 WebSocket 模拟 |
| 11 | 重启服务后历史恢复、未完成任务标记 interrupted | 已验 | 浏览器 E2E「服务重启恢复」1 passed（8.9 秒）：实际 SIGTERM 隔离服务子进程并等其退出，同一 `data/` 与原端口重启后重载页面并重新登录，历史可读、会话状态为 interrupted、无 Prompt 重发、Provider 调用数不增 | 隔离本地数据目录与假模型 Provider |
| 12 | 日志、响应与前端状态不泄漏 API Key | 已验 | `http.test.mjs` 捕获生产 Pino 请求日志并验证凭据脱敏；`startup.test.mjs` 使用真实服务子进程验证启动失败不输出 marker Key；`text-model-config.test.mjs` 以真实 Pi SDK 和本地 fetch 替身串起部署配置、Authorization 请求头、事件映射与 Pi JSONL 落盘，逐面断言 marker Key 未进入 URL、事件或会话文件 | 使用 marker Key 和本地拦截请求；未连接真实外部 Provider。HTTP/前端 DTO 只暴露会话状态字段 |

## 3. 其他验证记录

- 迁移前的独立复验中，协调器与 `realtime-agent` 共 53 项通过。
- 浏览器 E2E 最终精准重跑：视觉审查 1 passed（4.7 秒）、恢复延迟 1 passed（11.3 秒）、服务重启恢复 1 passed（8.9 秒）、运行中指令 1 passed（10.2 秒），四条命令均 exit 0。视觉截图已更新，root 已查看桌面深色、桌面浅色和移动抽屉截图。
- 本轮服务端定向验证：`startup.test.mjs` 中启动与迁移相关 2 项通过，启动失败密钥日志用例 1 项通过，`storage.test.mjs` 5 项通过，`text-model-config.test.mjs` 8 项通过。覆盖 SQLite 新建目录权限、数据库文件 `0600`、既有宽权限数据库重开后收紧，以及真实 SDK 请求密钥链路与 Pi JSONL 检查。
- `realtime-agent.test.mjs` 与 `text-session.test.mjs` 定向复验共 28 项通过。新增工具事件浏览器 E2E 精准执行 1 项通过（11.0 秒，命令退出码 0）。场景使用独立服务子进程、真实浏览器、真实 Pi SDK、本地假 Provider 和只回显参数的探针工具；通过页面状态、WebSocket 帧及 Provider 第二回合工具结果消息三层断言。
- 浏览器 E2E 历史记录：主流程 1 passed（12.5 秒），视觉用例 1 passed（5.9 秒，当时移动抽屉截图为动画中途状态，已被上述终态重跑取代）。
- 日志与密钥边界直接证据：HTTP 测试从真实日志输出断言凭据脱敏；启动测试从生产子进程 stdout/stderr 断言 marker Key 不输出；SDK 链路测试证明 Key 只进入出站 Authorization 头，没有进入 URL、映射事件或 Pi JSONL。结论使用本地 marker Key 和假 Provider，不覆盖真实外部 Provider 的服务端处理。
- SDK 生命周期（仅 SDK 能力）：集成者于 2026-12-11 本轮独立精准执行 `node --test apps/server/test/sdk-lifecycle.test.mjs`，exit 0，3 pass / 0 fail，约 2641.6 ms。用例覆盖 `newSession`/`switchSession` 替换 `AgentSession` 后旧订阅静默、新订阅重新绑定，以及 `dispose` 中止活动请求，对应 SDK 的 `AgentSessionRuntime`。该结果只证明 SDK 自身行为；生产应用当前没有 `new`/`switch` 替换入口，每个会话只持有单个 `AgentSession`，会话关闭时调用 `dispose`。
- Vitest 迁移后，集成者用 Vitest 5.1.2 定向复验 `sdk-lifecycle.test.mjs`（3 项）、`pi-session.test.mjs` 和 `realtime-workspace-guard.test.mjs`（合计 4 项），以及 `http.test.mjs`（2 项），全部通过。工作区路径检查用例依次清理 WebSocket、HTTP 应用、存储和临时目录。
- Tailwind 与 shadcn/ui 的 Radix 折叠组件已接入资源树。本轮全仓 `pnpm lint`、`pnpm typecheck` 和 `pnpm build` 均通过。`packages/shared` 与 `packages/protocol` 的 HTTP/实时契约解析及应用自有持久化校验已接入。
- 协议差异：`session.create`、`session.open`、`session.snapshot` 目前由 HTTP 路由等价提供，未实现为 WebSocket 命令；本文件只记录差异，不据此扩展 WebSocket 业务。

## 4. 可复核命令

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm test:e2e
```

- `pnpm test` 通过 Vitest 运行工作区单元与集成用例。浏览器 E2E 使用 `pnpm test:e2e`。
- `pnpm test:e2e` 需要已安装的 Playwright Chromium；`e2e/playwright.config.mjs` 在设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 时使用指定二进制。
- 浏览器用例启动真实服务端子进程、假模型 Provider 与 Vite 开发代理，不使用生产静态托管。

## 5. 未验证项与限制

- 未使用真实模型 API Key 或真实外部 Provider 跑端到端；模型调用使用本地假 Provider，SDK 使用 marker Key 验证应用边界。
- 未验证生产部署（TLS 反向代理、VPS、持久卷）与多用户场景。
- 生产会话使用 `tools: []`。独立 E2E 场景用无副作用探针工具验证 SDK 到浏览器的工具事件链路，文件与 Shell 工具仍未启用。
- 服务重启的浏览器历史恢复与 interrupted 状态已有隔离本地环境的端到端证据（第 11 行），生产部署与真实数据目录未验。
- 请求日志、启动失败输出和 marker Key 的 SDK 调用链路均有定向取证；真实外部 Provider、TLS/VPS 部署和真实 API Key 生命周期未验证。
- 安全边界：项目目录授权只限制 API 访问范围，不等于沙箱。
