# Pi Workspace — Agent 开发规范

## 项目目标

Pi Workspace 是一个独立开发的、自托管 AI Coding Workspace。支持本地电脑与 VPS 部署，提供项目、Workspace、Pi Session、Agent、文件、Git、终端和 Pi 生态管理能力。

产品原则：
1. Pi 是 Agent 引擎；本项目负责工作空间、编排、可视化和运行管理。
2. Local 与 VPS 使用同一代码库、同一运行模型，不维护两套产品实现。
3. 浏览器断线不应自动终止服务端 Agent 或 PTY。
4. Pi 原生会话格式由 Pi 管理；应用数据库只保存应用元数据和索引。
5. 第一版是单机自托管应用；预留 Machine 抽象，不实现分布式控制平面。
6. 安全边界优先于便利性。该产品具有真实 Shell 执行能力，不得宣称普通工作目录限制等同于沙箱。

## 技术基线

- Monorepo：pnpm workspaces
- Runtime：Node.js LTS，版本以 `.nvmrc` / `engines` 锁定
- Language：TypeScript strict
- Frontend：React + Vite
- Styling：Tailwind CSS + shadcn/ui（Radix primitives）
- Backend：Fastify
- Agent：`@earendil-works/pi-coding-agent` 官方 SDK
- Realtime：WebSocket；HTTP 用于 CRUD。SSE 暂不作为第二套主通道
- Database：SQLite + Drizzle ORM
- Terminal：node-pty + xterm.js
- Git：调用系统 Git CLI
- Validation：Zod
- Tests：Vitest + Playwright
- Package manager：pnpm，提交 lockfile

具体依赖版本必须在初始化时核对官方兼容矩阵并锁定，不得随意写 `latest` 作为生产依赖。

## 架构边界

### 依赖方向

`apps/web -> packages/shared, packages/protocol, packages/ui`

`apps/server -> packages/shared, packages/protocol`

`apps/server/modules -> apps/server/core + ports`

`apps/server/adapters/pi -> Pi SDK`

业务模块不得直接 import Pi SDK。只有 `adapters/pi` 可以依赖 Pi SDK。

前端不得依赖后端内部实现或 Pi SDK 类型。所有跨边界数据使用 `packages/shared` 与 `packages/protocol` 中的 DTO/schema。

### 核心实体

Machine -> Project -> Workspace -> Session

- Machine：运行本应用的机器；第一版仅一个本机 Machine。
- Project：逻辑项目/仓库。
- Workspace：具体工作目录，可以是主工作目录或 Git Worktree。
- Session：Pi 对话上下文，绑定一个明确 Workspace。
- Agent Runtime：当前进程内管理的运行实例，不等同于 Session。
- Task：用户目标/任务记录，可关联一个或多个 Session；第一版只实现轻量任务元数据，不做多 Agent 编排。

禁止把 Project、Workspace、Session、Task 合并成一个实体。

## Agent 与生命周期规则

- Agent 生命周期由服务端 Runtime Manager 管理，不由 WebSocket 生命周期管理。
- WebSocket 断开只解绑客户端订阅，不调用 `dispose()`、shutdown 或 abort。
- 只有明确的用户 Abort、服务关闭策略或运行时错误才能停止执行。
- SDK 事件必须在 Adapter 内映射为稳定的应用事件。
- Pi Session 的创建、切换、Fork、恢复等操作，必须按当前安装版本官方 SDK 文档实现。
- Session 被替换后，必须重新绑定事件订阅；不能继续监听旧 AgentSession 对象。
- `dispose()` 的语义必须经版本文档和测试确认，禁止将其用作普通断线清理。
- 运行时状态不能只相信 SQLite 标记；启动恢复时要核对真实运行进程/运行时状态。
- 不得假设内存中的 AgentSession 能跨进程重启原样恢复。重启后按 Pi 持久化 Session 恢复上下文，并把正在执行中的任务标记为 interrupted，除非有可靠证据证明执行仍在继续。

## 实时协议规则

- 所有事件包含 `eventId`、`type`、`timestamp`、`sequence`、必要的资源 ID 和 `payload`。
- `sequence` 在同一事件流作用域内单调递增。
- 事件 schema 必须有版本字段或协议版本协商。
- 事件重放有界；超出保留窗口时发送 snapshot，而不是假装完整重放。
- 客户端命令必须有 `requestId`，服务端返回明确成功或错误结果。
- 输入数据必须在服务端验证；客户端类型不能代替运行时验证。

## 安全规则

- 默认监听 `127.0.0.1`。公网部署必须通过 TLS 反向代理和认证。
- WebSocket 必须验证身份、Origin，并执行权限检查。
- 文件操作必须 canonicalize real path，防止 `..`、符号链接和路径穿越逃逸。
- Shell/PTY 是高权限功能。必须显式授权 Workspace，限制环境变量泄漏，并记录操作元数据。
- 不要把 API Key 返回前端、写入日志或放入 URL。
- Cookie 使用 HttpOnly、Secure（HTTPS）、SameSite；状态变更请求实施 CSRF 防护。
- 不可信仓库/代码不应在宿主机直接执行。容器隔离属于后续独立安全能力，不能把普通路径白名单称为沙箱。
- 不得将本机配置目录、SSH 私钥、云凭证或宿主机根目录暴露给浏览器。
- 错误响应不得泄露密钥、绝对路径中的敏感部分或完整环境变量。

## 代码质量

- TypeScript `strict: true`。
- 禁止无理由 `any`；外部输入从 `unknown` 开始校验。
- 所有 API、WebSocket command/event、持久化边界使用 Zod schema。
- 业务模块通过接口/port 依赖基础设施，不直接调用任意 shell 字符串。
- 子进程使用参数数组和明确 `cwd`，避免拼接 shell 命令。
- 所有异步资源必须有清理策略：事件订阅、PTY、子进程、文件 watcher、WebSocket。
- 不吞异常；错误必须分类、记录并向调用方返回安全信息。
- 不添加未请求的依赖；新增依赖需说明用途、许可证和维护状态。

## 测试要求

每个模块至少覆盖：
- 正常路径
- 无效输入/权限拒绝
- 资源不存在
- 并发或重复调用
- 中断与清理
- 断线重连（适用时）

P0 必须有真实 Pi SDK 集成测试（可使用测试 Provider 或隔离测试配置），并有浏览器端到端测试。

## 开发流程

开发本项目时，固定使用 GPT-6.2 Sol 进行推理和开发决策，使用 DeepSeek-V4.1-Flash 执行开发任务。此分工仅约束开发代理，不写入应用运行时的模型配置或路由逻辑。

1. 先阅读 `docs/` 中相关规范。
2. 修改前确认模块边界和数据模型，不擅自改变协议。
3. 先写/更新测试，再实现。
4. 完成后运行 lint、typecheck、unit tests、integration tests（可用时）和 build。
5. 报告变更文件、验证命令、结果及未验证项。
6. 不得声称执行过未实际运行的测试。
7. 若规范与当前官方 Pi SDK API 不一致，以已锁定依赖版本的官方文档和类型定义为准，并更新文档与测试。

## 当前阶段边界

当前执行 P2 Files 与 Git：在已授权 Workspace 中实现文件树、查看、搜索、变更监听、Git 操作、Diff Review 和 Worktree 管理。

P2 保留现有三栏与移动端抽屉结构；Terminal 属于 P3，Provider/Model 与 MCP 管理属于 P4，多 Agent 和远程机器管理属于 P6。
