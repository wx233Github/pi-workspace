# 核心数据模型

## 1. 实体关系

```text
Machine 1 ── N Project
Project 1 ── N Workspace
Workspace 1 ── N Session
Workspace 1 ── N Terminal (P3)
Session 1 ── N Task
Task 1 ── 0..1 Task (depends_on_task_id，显式顺序工作流的步骤链)
Workflow = 共享同一 workflow_id 的任务集合（无独立表）
```

第一版是单机部署，但保留 `machine_id`，避免未来迁移时重构所有外键。远端实例只存在于配置目录（见 Machine 小节的「远端机器目录」），不写入本机 `machines` 表。

## 2. 实体定义

### Machine
- `id`: UUID
- `name`
- `kind`: `local | server`；本机记录固定写入 `local`
- `created_at`
- `last_seen_at`

第一版只有一条本机 Machine 记录。远端机器不落库：`remote-machines.json` 里的条目只是配置别名，不会写入 `machines` 表，也不会改变该表的本机记录或本机 ID。

#### 远端机器目录（P6，非表）

可切换的远端实例由 `<数据目录>/remote-machines.json` 描述，启动时读取一次，是只读快照而不是数据库表：

- `version`：固定为 `1`
- `machines[]`：最多 8 条，字段 `id`、`name`、`origin`、`passwordEnv`
- `id` 为单段稳定标识，唯一且不能是保留值 `local`；`passwordEnv` 只保存环境变量名，不保存密码

目录项不包含在线状态、远端数据副本或凭据正文。每个实例保留自己的本机资源树（Project、Workspace、Session、Task），本机不登记远端资源，也不存在跨机器统一队列；浏览器按目录别名切换 API 根。

### Project
- `id`
- `machine_id`
- `name`
- `root_path`
- `repository_root` nullable
- `created_at`
- `updated_at`

Project 是逻辑项目，不等于一个 Session 或一个工作目录。

### Workspace
- `id`
- `project_id`
- `name`
- `path`
- `kind`: `primary | worktree`
- `git_branch` nullable
- `created_at`
- `updated_at`

Workspace path 必须在创建时验证并规范化。一个 Workspace 对应一份明确的执行目录。

### Session
- `id`: 应用内部 UUID
- `workspace_id`
- `pi_session_id`
- `pi_session_file`
- `title`
- `status`: `idle | running | error | interrupted`
- `model_provider` nullable
- `model_id` nullable
- `created_at`
- `updated_at`
- `last_active_at`

`pi_session_id` 与 Pi 文件路径用于关联 Pi 原生会话。不要自行重新定义 Pi JSONL 消息格式。

会话的模型选择由 Pi 原生会话文件保存。`model_provider` 与 `model_id` 记录最近一次开始执行时的模型投影，前端当前模型以服务端运行能力投影为准。空闲选模成功后，SQLite 中的记录模型会在下次开始执行时更新。

Fork 在同一 Workspace 新建 Session 索引和独立的 Pi 原生会话文件。分支来源由 Pi 文件头的 `parentSession` 记录，应用索引沿用现有字段。指定消息作为分支起点时，新文件包含从根条目到所选消息的路径。创建完成后，源会话和新会话可分别继续执行。

### Task
- `id`: UUID
- `session_id`
- `title`
- `status`: `queued | running | completed | failed | aborted | interrupted`
- `prompt`: 待执行文本，只入队，不进入对外 DTO
- `request_id`: 幂等键，全局唯一
- `workflow_id` nullable: 显式顺序工作流的 ID
- `depends_on_task_id` nullable: 前一步任务，用于串行门控
- `created_at`
- `started_at` nullable
- `finished_at` nullable
- `summary` nullable

任务先落库再执行，状态机为 `queued → running → 终态`。同一 `request_id` 与相同载荷幂等去重，载荷不同视为冲突。`depends_on_task_id` 指向的前一步只有在 `completed` 时才放行；前一步进入其他终态时，本任务落 `aborted`。队列最多并行 2 个任务，同一会话同时只运行一个。

进程重启时，残留的 `running` 任务在启动恢复中标记为 `interrupted`；`queued` 任务保留并在监听成功后继续调度。没有可执行载荷的历史 `queued` 记录直接落 `failed`。取消先落 `aborted` 再按会话与 `request_id` 精确中止执行；已终态的任务重复取消按幂等返回原状态。

工作流没有独立表：创建时以单条多行写入全部步骤，步骤共用 `workflow_id` 并按 `depends_on_task_id` 串成链。步骤的 `request_id` 由服务端按 `workflow:<workflowId>:<index>` 生成。

`prompt` 与 `request_id` 只用于调度与幂等，接口与前端都看不到。

### Runtime Lease
用于避免同一 Session 被意外重复执行：
- `session_id`
- `runtime_instance_id`
- `state`
- `acquired_at`
- `heartbeat_at`

Lease 不是分布式锁；当前尚未实现，单机阶段由进程内协调器保证会话互斥，启动恢复只清理残留状态。

## 3. SQLite 表

当前迁移创建的表：
- `machines`
- `projects`
- `workspaces`
- `sessions`
- `tasks`

另有 Drizzle 的迁移记录表。`session_tasks`、`runtime_leases` 与 `app_settings` 尚未实现：单机阶段的会话互斥由进程内协调器负责，任务并发与依赖由持久任务队列负责，启动恢复清理中断状态，不依赖租约表。

通用字段：
- 时间统一存 UTC ISO 8601 或 Unix milliseconds，整个项目保持一种格式。
- UUID 由应用生成。
- 外键约束开启。
- 对常用外键和 `updated_at` 建索引。
- 删除 Project/Workspace 前检查关联 Session 与未完成任务；采用明确的软删除或阻止策略，不能级联误删 Pi 会话文件。

## 4. 数据所有权

| 数据 | 权威来源 |
|---|---|
| Pi 对话消息 | Pi Session 文件/SDK |
| Pi Session 上下文 | Pi |
| Project/Workspace 元数据 | Workspace SQLite |
| Task 状态 | Workspace SQLite |
| 远端机器目录 | `<数据目录>/remote-machines.json`（部署方维护，只读快照） |
| 运行资源统计 | 进程采样与本机已加载会话的运行时投影（不持久化） |
| 文件内容 | 工作目录 |
| Git 状态 | Git 仓库 |
| Agent 当前执行对象 | Runtime Manager |
| 前端临时展开状态 | 浏览器状态管理 |

## 5. 一致性规则

- Session 必须引用有效 Workspace。
- 一个运行中的 Session 同一时间最多有一个活动 Agent Runtime。
- 一个 Agent Runtime 绑定一个 Session 和一个固定 `cwd`。
- 不允许运行中 Session 被静默切换到另一个 Workspace。
- Pi Session 路径必须位于预期 Pi 数据目录或明确授权目录。
- SQLite 记录与 Pi 文件不一致时，优先保留原始 Pi 数据并给出修复提示，不自动覆盖。
