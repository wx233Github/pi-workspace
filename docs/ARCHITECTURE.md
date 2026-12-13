# 系统架构

## 1. 目标与非目标

### 目标
- 本地与 VPS 使用同一应用和同一套数据模型。
- 提供完整 Coding Workspace 的可演进基础。
- 将 Pi Agent 引擎与 Web 产品解耦。
- 浏览器断线不影响服务端任务。
- 保持 Pi 原生会话、模型、工具、扩展和 Skills 能力。

### 第一版非目标
- 多租户 SaaS。
- 中央控制平面和多 VPS 集群。
- 多 Agent 自主协作编排。
- 将 Pi Agent 内核重写为 Go/Rust。
- 自研 Git 引擎或 Shell。
- 把不可信代码直接运行在宿主机并声称安全隔离。

## 2. 逻辑架构

```text
Browser
  ├── React UI
  ├── HTTP Client
  └── WebSocket Client
          │
          ▼
Fastify Application Server
  ├── Auth / Authorization
  ├── HTTP Routes
  ├── WebSocket Gateway
  ├── Application Services
  │     ├── Project Service
  │     ├── Workspace Service
  │     ├── Session Service
  │     ├── Agent Runtime Manager
  │     ├── File Service
  │     └── Git / Terminal Services (later phases)
  ├── Event Bus + Bounded Event Journal
  ├── PiAgentPort
  │     └── Pi SDK Adapter
  └── Infrastructure
        ├── SQLite
        ├── Filesystem
        └── Process Supervisor
```

## 3. Monorepo 结构

```text
pi-workspace/
├── apps/
│   ├── web/
│   └── server/
├── packages/
│   ├── shared/
│   ├── protocol/
│   ├── ui/
│   └── config/
├── docs/
├── scripts/
├── tests/
├── AGENTS.md
├── package.json
├── pnpm-workspace.yaml
└── pnpm-lock.yaml
```

### 依赖方向

- `web` 只依赖 `shared`、`protocol`、`ui`。
- `server` 依赖 `shared`、`protocol`。
- `modules` 依赖领域接口和 core，不直接依赖 Pi SDK。
- `adapters/pi` 是唯一允许依赖 Pi SDK 的应用模块。
- `infrastructure` 实现数据库、文件系统和进程相关接口。
- `shared` 不允许依赖 React、Fastify、Pi SDK 或 Node 专属实现。

## 4. 运行部署模型

### Local
- 服务绑定 `127.0.0.1`。
- Workspace root 由用户在本机明确授权。
- 数据保存在用户配置目录。
- 浏览器访问本机服务。

### VPS
- 应用仍默认绑定 `127.0.0.1`。
- Caddy/Nginx 提供 TLS 和反向代理。
- 用户通过认证访问。
- Agent、文件和终端均在 VPS 执行。
- 持久化数据目录必须挂载到宿主机或持久卷。

不维护 Local/VPS 两套业务实现；差异只来自配置、文件路径、服务监听和部署方式。

## 5. Agent 集成边界

定义 `PiAgentPort`，应用层只依赖该接口。建议能力：
- createSession
- loadSession
- prompt
- steer
- followUp
- abort
- setModel
- setThinkingLevel
- subscribe
- getSnapshot
- dispose（仅显式生命周期结束时）

Adapter 负责：
- Pi SDK 类型映射
- Pi 事件归一化
- SessionManager 与 Pi 会话文件交互
- SDK 版本差异隔离
- 资源加载、诊断和错误转换

第一版使用 `@earendil-works/pi-coding-agent` SDK。不要在应用层假设 SDK 事件字段；以锁定版本类型为准。

未来 RPC Adapter 可以通过子进程调用 `pi --mode rpc`，用于进程隔离或跨语言接入。它不是 P0 要求。

## 6. 运行时生命周期

- Agent Runtime 由服务端 Runtime Manager 持有。
- WebSocket 只是客户端订阅，不拥有 Agent 生命周期。
- 浏览器断开时取消该连接的订阅与资源，不 abort Agent。
- 用户 Abort 才调用 Agent abort。
- 服务器退出时执行可配置 graceful shutdown：停止接收新任务、等待宽限期、记录仍运行任务为 interrupted，再退出。
- 重启后根据 Pi 原生 Session 文件恢复上下文；不声称恢复未完成的模型请求。
- SDK Session 对象替换（如 new/switch/fork）后，重新绑定事件监听。

## 7. 持久化

SQLite 保存：
- machine/project/workspace/session 索引
- task 元数据
- 用户设置
- 运行状态与恢复标记
- 有界事件日志（如启用）

Pi JSONL 保存：
- 原生消息历史和 Pi Session 数据

文件系统保存：
- 项目文件
- Git 仓库与 Worktree
- Pi 配置和资源（由 Pi 管理）

避免重复维护完整消息正文。SQLite 中只保存必要的 Pi Session 路径、session ID、标题、索引和应用元数据。

## 8. 关键故障场景

| 场景 | 处理 |
|---|---|
| 浏览器刷新 | 重新拉取 snapshot，再订阅事件 |
| WebSocket 断线 | Agent 继续运行；客户端重连 |
| 事件序号缺口 | 重放可用事件；过期则 snapshot |
| Agent 异常 | 记录 error，释放订阅，保留 Session |
| 服务进程重启 | 检查运行状态；未完成任务标记 interrupted |
| Pi Session 文件缺失 | 返回可恢复错误，不伪造空历史 |
| SQLite 不可用 | 启动失败或进入只读诊断模式，不静默丢数据 |

## 9. 可观测性

统一结构化日志字段：
- timestamp
- level
- requestId
- machineId
- projectId
- workspaceId
- sessionId
- taskId
- component
- errorCode

严禁记录 API Key、Cookie、Authorization Header、完整环境变量和未经脱敏的敏感命令参数。
