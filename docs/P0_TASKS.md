# P0 开发任务清单

## P0.0 — 仓库初始化

- [ ] 创建 Git 仓库和 pnpm workspace
- [ ] 添加 Node 版本约束和 package manager 版本
- [ ] 配置 TypeScript strict
- [ ] 配置 ESLint / Prettier
- [ ] 配置 Vitest
- [ ] 配置 Playwright
- [ ] 创建 `apps/web`
- [ ] 创建 `apps/server`
- [ ] 创建 `packages/shared`
- [ ] 创建 `packages/protocol`
- [ ] 建立 CI：install、lint、typecheck、test、build
- [ ] 添加 `.gitignore`、`.env.example`

验收：
- 全新 clone 后可按文档安装依赖。
- `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build` 可执行。
- CI 不依赖开发者本机状态。

## P0.1 — Server 基础

- [ ] Fastify 启动入口
- [ ] 配置 schema 与启动校验
- [ ] 默认绑定 `127.0.0.1`
- [ ] `GET /health`
- [ ] `GET /ready`
- [ ] 统一错误处理
- [ ] 结构化日志与 requestId
- [ ] graceful shutdown

验收：
- 配置错误时明确失败。
- Health 不泄露敏感信息。
- 收到 SIGTERM 后按策略关闭服务。

## P0.2 — SQLite

- [ ] Drizzle 初始化
- [ ] SQLite 数据目录初始化
- [ ] 开启外键约束
- [ ] migrations
- [ ] machines/projects/workspaces/sessions/tasks 最小表
- [ ] repository 层
- [ ] 数据库备份/损坏诊断策略文档

验收：
- 空数据库可迁移。
- 重复启动不重复破坏数据。
- 外键约束测试通过。

## P0.3 — Pi SDK Adapter

- [ ] 核对当前官方 Pi SDK 文档和锁定版本 API
- [ ] 安装并锁定 `@earendil-works/pi-coding-agent`
- [ ] 定义 `PiAgentPort`
- [ ] 实现 SDK Adapter
- [ ] 创建 Session
- [ ] 加载已有 Session
- [ ] Prompt
- [ ] Steer
- [ ] Follow-up
- [ ] Abort
- [ ] Model/Thinking 状态读取（SDK 支持时）
- [ ] SDK 事件到应用事件映射
- [ ] 订阅解绑与资源释放
- [ ] SDK Session 替换后重新订阅
- [ ] 错误分类与脱敏

验收：
- 通过 Adapter 完成一次真实 Pi 对话。
- 业务模块和前端不 import Pi SDK。
- 事件映射有单元测试。
- 使用锁定 SDK 版本验证，不照抄未核实示例。

## P0.4 — Session 持久化与恢复

- [ ] 为每个应用 Session 保存 Pi Session ID / file reference
- [ ] Pi Session 文件由 Pi SessionManager 管理
- [ ] Session 元数据写入 SQLite
- [ ] 历史 Session 可重新加载
- [ ] 服务启动时检查残留 running 状态
- [ ] 将无法确认仍在运行的任务标记为 interrupted
- [ ] 区分浏览器断线与服务端 Agent 终止
- [ ] 明确 SDK dispose/shutdown 语义并写测试

验收：
- 浏览器刷新后可重新打开历史会话。
- 服务重启后能恢复历史上下文。
- 不伪称可以恢复进程重启前尚未完成的模型请求。
- 浏览器断开不会调用 Agent abort/dispose。

## P0.5 — Event Bus 与 WebSocket

- [ ] 定义 protocol version
- [ ] 定义事件 envelope
- [ ] 定义 command envelope
- [ ] requestId 幂等处理
- [ ] WebSocket 身份校验接口（P0 先完成最小认证方案）
- [ ] Origin 校验
- [ ] Session 资源授权
- [ ] Agent 事件实时推送
- [ ] sequence 生成
- [ ] 有界事件缓存/日志
- [ ] 断线重连
- [ ] 事件重放或 snapshot fallback
- [ ] 慢客户端背压处理

验收：
- 断线重连后事件顺序正确。
- 事件缺失时返回 snapshot。
- 重复 requestId 不重复执行 Prompt。
- 无权限用户无法订阅其他 Session。

## P0.6 — 最小 Web UI

- [ ] React/Vite App Shell
- [ ] 基础 Design Tokens（深色/浅色）
- [ ] 管理员登录后，在浏览器中添加并确认授权首个项目目录
- [ ] 左侧 Project/Session 导航
- [ ] 中央消息列表
- [ ] 流式文本渲染
- [ ] 工具调用状态展示
- [ ] Prompt Composer
- [ ] Prompt / Steer / Follow-up / Abort 控件
- [ ] 连接状态
- [ ] 错误提示
- [ ] 刷新后恢复 Session
- [ ] 最小响应式适配

验收：
- 不需要打开终端即可通过浏览器完成对话。
- Agent 流式输出和工具事件可辨识。
- 断线时 UI 明确显示状态，重连后恢复。

## P0.7 — 安全与验证

- [ ] 默认 loopback bind 测试
- [ ] 未认证访问拒绝
- [ ] WebSocket Origin 校验
- [ ] 路径规范化工具和穿越测试
- [ ] API Key/Authorization 日志脱敏测试
- [ ] SQLite 文件权限说明
- [ ] 不可信代码执行风险文档
- [ ] Pi 集成测试使用隔离配置
- [ ] Playwright 端到端 smoke test
- [ ] 更新 README 与开发文档

验收：
- 所有 P0 安全用例通过。
- lint、typecheck、unit、integration、e2e、build 结果可复现。
- 未验证项目明确列出。

## P0 最终验收场景

1. 全新启动服务。
2. 从空数据库启动后，在浏览器中以管理员身份登录。
3. 在浏览器中添加 Pi Workspace 所在机器上的首个项目目录，明确确认授权，然后选择该 Project 与对应的 primary Workspace。
4. 创建 Pi Session。
5. 发送 Prompt。
6. 实时看到文本和工具事件。
7. 发送 Steer 或 Follow-up。
8. 执行 Abort。
9. 刷新浏览器并恢复 Session。
10. 再次断开浏览器网络，确认 Agent 不因连接断开而被终止。
11. 重启服务，确认历史会话可重新加载，未完成任务被正确标记为 interrupted。
12. 检查日志、响应和前端状态没有泄漏 API Key。

P0 完成定义：以上场景通过自动化或可复现的手工测试，所有测试结果和限制写入交付记录。
