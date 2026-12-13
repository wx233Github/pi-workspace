# Pi Workspace

Pi Workspace 是一个自托管 AI Coding Workspace。它以 Pi Coding Agent 为执行引擎，提供项目、Workspace、Session、文件、Git、终端、任务队列和多机器运行管理能力，支持本地与 VPS 部署。

## 当前状态

P0 至 P6 已完成。服务端、前端、Pi SDK 集成、SQLite 持久化、实时通信、文件与 Git、终端、Pi 生态、Docker/Caddy 部署、任务队列和远端机器转发均已实现，并有定向测试与浏览器验收记录。

验收记录见 [`docs/P0_ACCEPTANCE.md`](docs/P0_ACCEPTANCE.md)、[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) 和 [`docs/SECURITY.md`](docs/SECURITY.md)。

## 界面验收

![任务队列桌面深色界面](docs/screenshots/p6-tasks-desktop-dark.png)

![任务队列窄屏界面](docs/screenshots/p6-tasks-narrow-390.png)

![多机器窄屏界面](docs/screenshots/p6-machines-narrow-390.png)

## 快速开始

### 本地开发

需要 Node.js `24.23.0`、pnpm `12.26.0` 和 Git。完整步骤见 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

首次启动前，先按开发指南初始化管理员凭据，并在同一个 shell 中设置 `PI_WORKSPACE_ORIGIN`。文本执行需要同时配置 `PI_TEXT_MODEL_PROVIDER`、`PI_TEXT_MODEL_MODEL` 和 `PI_TEXT_MODEL_API_KEY`；未配置模型时服务仍可启动，但 `/ready` 返回 `503`。

### 容器部署

生产部署使用 `compose.yaml` 中的 API 与 Caddy 反向代理，支持 TLS、健康检查、备份恢复和运维 `doctor` 命令。部署前置条件、目录权限、环境变量和验证命令见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 文档索引

- [`AGENTS.md`](AGENTS.md)：AI Agent 开发约束与项目规则
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：系统架构、模块边界、运行模型
- [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md)：核心实体、关系与持久化边界
- [`docs/EVENT_PROTOCOL.md`](docs/EVENT_PROTOCOL.md)：WebSocket 命令与事件协议
- [`docs/API_SPEC.md`](docs/API_SPEC.md)：HTTP API 初始契约
- [`docs/SECURITY.md`](docs/SECURITY.md)：威胁模型与安全要求
- [`docs/UI_DESIGN.md`](docs/UI_DESIGN.md)：Codex 风格 UI 设计基线
- [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)：开发环境、质量门禁、目录约定
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)：Docker、Caddy、TLS、备份恢复与运维命令
- [`docs/ROADMAP.md`](docs/ROADMAP.md)：阶段路线图
- [`docs/P0_TASKS.md`](docs/P0_TASKS.md)：P0 可执行任务和验收清单
- [`docs/P0_ACCEPTANCE.md`](docs/P0_ACCEPTANCE.md)：P0 验收状态、证据与未验证限制

## 技术栈

- pnpm Monorepo
- React + Vite + TypeScript
- Fastify
- `@earendil-works/pi-coding-agent` SDK
- WebSocket
- SQLite + Drizzle
- `node-pty` + xterm.js
- Git CLI

Pi SDK 与 CLI RPC 均是可行集成方式。第一版采用 SDK；通过 `PiAgentPort` 隔离 SDK，未来如需进程隔离可增加 RPC Adapter，而不改变前端协议。

SDK 包名、API 与事件结构必须以项目锁定版本的官方文档及 TypeScript 类型为准，不复制过时示例。

## 已知限制

- 未使用真实模型 API Key 或真实外部 Provider 跑端到端验收；相关测试使用本地假 Provider。
- 未验证生产 VPS、多用户和真实外部 Provider 场景。
- 生产会话当前不启用文件或 Shell 工具；项目路径授权不等于恶意代码沙箱。
- 容器隔离是部署边界，不应被理解为已经完成的通用恶意代码沙箱。
