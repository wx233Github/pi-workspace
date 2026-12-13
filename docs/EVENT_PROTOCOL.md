# 实时事件协议

## 1. 传输

- HTTP：普通资源 CRUD、查询和快照。
- WebSocket：Agent 命令、Agent 事件、实时状态。
- P0 不并行维护 SSE 协议。
- WebSocket 连接建立后先完成认证与协议版本协商。

## 2. 通用信封

```ts
type WorkspaceEvent<T = unknown> = {
  protocolVersion: 1;
  eventId: string;
  type: string;
  timestamp: number;       // Unix milliseconds
  sequence: number;        // per stream, monotonic
  machineId: string;
  projectId?: string;
  workspaceId?: string;
  sessionId?: string;
  taskId?: string;
  payload: T;
};
```

事件序号作用域必须明确。建议第一版按 `sessionId` 维护 Agent 事件序号，系统级事件使用独立 system stream。

## 3. 客户端命令

```ts
type ClientCommand<T = unknown> = {
  protocolVersion: 1;
  requestId: string;
  type: string;
  sessionId?: string;
  workspaceId?: string;
  payload: T;
};
```

服务端响应：

```ts
type CommandResult<T = unknown> = {
  requestId: string;
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
};
```

## 4. P0 命令

| 命令 | 作用 |
|---|---|
| `session.create` | 创建 Pi Session |
| `session.open` | 加载已有 Session |
| `session.snapshot` | 获取当前状态和消息快照 |
| `agent.prompt` | 发送新 Prompt |
| `agent.steer` | 调整当前执行 |
| `agent.followUp` | 排队后续指令 |
| `agent.abort` | 中止当前执行 |
| `agent.setModel` | 在会话空闲时选择已配置 Provider 下的模型 |
| `stream.subscribe` | 订阅事件流 |
| `stream.resume` | 从 sequence 恢复 |

每个命令都必须做身份、资源归属、状态和 payload 校验。

### 会话模型选择（P4）

`agent.setModel` 使用 Session 命令信封，载荷为 `{ provider, id }`，仅接受内置模型目录中、部署方已配置凭据的 Provider 下的模型。成功回执的 `data` 为 `{ sessionId, runtime }`，其中 `runtime` 为安全运行投影，可包含模型标识、思考等级、上下文估算和累计用量。

选模与 Prompt 互斥。会话正在加载、运行、执行 Prompt 预检或另一次选模时返回 `AGENT_BUSY`。模型不可选时返回 `MODEL_UNAVAILABLE`，服务正在关闭时返回 `SERVICE_CLOSED`，选模失败时返回 `MODEL_SELECTION_FAILED`。客户端保留当前显示并给出错误反馈，用户可重新选择或重试。

选择成功后由 Pi SDK 将选择写入原生会话文件。重新加载时优先恢复同一已配置 Provider 下仍存在的持久化模型，其余情况使用部署默认模型。`GET /models/active` 始终返回部署默认值。

成功选择同时发布 `runtime.updated`，载荷为 `{ runtime }`。该事件使用 Session 事件流的单调序号，进入有界日志并支持断线回放，全部已订阅客户端均可接收。客户端按流序处理该事件并更新运行能力投影，已加载的消息历史保持当前状态。

### 会话上下文与用量（P4）

`runtime` 可包含 `context` 与 `usage`。旧载荷可省略这两个字段，客户端将缺省维度显示为尚未记录。

- `context` 包含 `tokens`、`contextWindow` 与 `percent`，由 SDK 提供当前分支的上下文占用估算。前两项的单位为 token，`percent` 为百分数，可超过 100。压缩后尚无新响应时，`tokens` 与 `percent` 可为 `null`，窗口容量仍可用。
- `usage` 包含累计 `input`、`output`、`cacheRead`、`cacheWrite`、`total` 与 `costUsd`。Token 数和费用来自 SDK 对整个会话文件中已报告用量的汇总，包含压缩和分支摘要用量。`costUsd` 单位为美元，汇总各条用量记录中的费用，界面按估算费用展示。

服务端在 Prompt 开始和结束时发布状态更新，选模回执与运行快照也可携带上述字段。逐段文本增量沿用当前状态，避免每个增量都扫描会话统计。投影仅暴露上述字段，原始消息、会话文件路径和凭据保留在服务端。

### 扩展交互（P4）

`extension.uiRequest` 在会话流中发布待答请求，包含扩展请求 `requestId` 与 `method`（`select`、`confirm`、`input` 或 `editor`）。`extension.uiNotify` 发布文本通知，`extension.uiSettled` 通知客户端结束该请求。超时、取消、替换或服务关闭均会结束待答请求。

客户端通过 `extension.uiRespond` 应答。命令信封的 `requestId` 关联回执，载荷中的 `requestId` 关联待答请求。服务端复核会话归属、工作区路径、登录状态与连接订阅，并校验应答类型。有效应答的回执仅返回 `{ sessionId }`。应答内容仅交给对应扩展，实时日志与回执均不包含该内容。

订阅与恢复回执中的 `extensionUi` 表示 `latestSequence` 时刻的待答状态。对象表示有待答请求，`null` 表示没有待答请求，旧服务端可省略该字段。客户端以该状态为准，随后只应用超过 `latestSequence` 的扩展交互事件。断线期间未确认的应答需由用户按重连后显示的请求重新提交。

## 5. 标准事件类型

应用层事件（不是 Pi SDK 原始事件）：
- `agent.started`
- `agent.idle`
- `agent.aborted`
- `agent.error`
- `message.started`
- `message.delta`
- `message.completed`
- `thinking.delta`
- `tool.started`
- `tool.updated`
- `tool.completed`
- `tool.failed`
- `session.created`
- `session.updated`
- `session.interrupted`
- `runtime.snapshot`
- `runtime.updated`

P0 只实现实际 UI 所需的事件。未实现事件不能发空壳或伪造事件。

## 6. 事件映射

Pi Adapter 将 SDK 事件映射为应用协议：
- 保留必要的内容、工具名称、状态和关联 ID。
- 不把 SDK 内部对象直接 JSON.stringify 发给浏览器。
- 对大块输出做合理分片和背压处理。
- 对错误做分类和脱敏。
- 事件 schema 必须可版本化。

## 7. 重连和恢复

客户端连接时提交：
- `sessionId`
- `lastSequence`
- `protocolVersion`

服务端：
1. 验证 Session 访问权限。
2. 检查事件日志是否覆盖 `lastSequence + 1`。
3. 若覆盖，按序重放事件。
4. 若不覆盖，发送 `runtime.snapshot`，然后开始实时推送。
5. 不保证无限期事件重放；事件日志采用有界保留。

Snapshot 至少包含：
- session 状态
- 当前 model/provider（若可用）
- 消息历史摘要或可分页消息数据
- 当前运行状态
- 最新 sequence

## 8. 工作区事件流

Agent 事件以 Session 为序号作用域。文件、Git 与 Worktree 视图共用另一条作用域：每个工作区一条独立事件流，序号按 `workspaceId` 单调递增，与 Session 流不共享序号，也不能互相重放。工作区可能同时被多个 Session 和多个浏览器标签观察，因此工作区事件信封带 `workspaceId` 与可选的 `projectId`，不带 `sessionId`。

工作区命令使用独立信封，用 `workspaceId` 定位资源：

```ts
type WorkspaceCommand<T = unknown> = {
  protocolVersion: 1;
  requestId: string;
  type: string;
  workspaceId: string;
  payload?: T;
};
```

### 8.1 工作区命令

| 命令 | 作用 | 载荷 |
|---|---|---|
| `workspace.subscribe` | 订阅工作区事件流 | 可选；可含 `epoch` 与 `lastSequence`，两者只做格式校验，不参与续订判定 |
| `workspace.resume` | 从 `lastSequence` 续订 | 必填 `lastSequence`，可选 `epoch` |
| `workspace.unsubscribe` | 退订工作区 | 不接受载荷 |

每个命令都返回带同一 `requestId` 的命令结果。订阅与续订成功时 `data` 为 `{ workspaceId, mode, epoch, latestSequence }`，`mode` 取 `live`、`replay` 或 `snapshot`。`epoch` 标识该工作区事件流的一次生命周期，客户端保存它与最后一个已处理序号用于续订。事件采用有界保留，窗口容量由服务端配置。

`workspace.resume` 必须携带 `lastSequence`，缺失时返回 `INVALID_COMMAND`，message 为 `workspace.resume requires lastSequence`。`epoch` 可选，缺省取服务端当前流的 `epoch`。续订的 `mode` 判定如下：

- `live`：`epoch` 与当前流相同且 `lastSequence` 恰好等于当前游标，表示客户端已是最新，随后没有补发。
- `replay`：保留窗口完整覆盖 `lastSequence` 之后的历史，服务端先回执，再按序补发这些事件。
- `snapshot`：其余情况，服务端先回执，随后发送一帧 `workspace.snapshot`，客户端据此整体重取。这些情况包括 `epoch` 与当前流不符、`lastSequence` 早于保留窗口或大于当前游标、本进程从未建立该工作区的事件流、监听已失效，以及服务端重启后携带旧 `epoch` 续订。

`workspace.subscribe` 始终回执 `live`，从当前游标开始实时推送，不回放历史。

监听因 `root-changed`、`watch-error` 或最后一个订阅者离开而停止后，该工作区进入失效态，之后的续订一律得到 `snapshot`。监听的生命周期跟随订阅者而非连接：只要仍有连接订阅，工作区持续监听并记录事件，其他连接断开不影响该流，续订仍可能得到 `replay`。

`workspace.unsubscribe` 成功后返回 `{ workspaceId, unsubscribed: true }`。重复退订同样返回成功；连接断开时服务端释放该连接的全部工作区订阅，不影响其他连接与 Agent 运行状态。

### 8.2 工作区事件

| 事件 | 含义 | 载荷 |
|---|---|---|
| `workspace.changed` | 工作区内容可能变化，客户端重新读取 | `{ revision, reason }` |
| `workspace.snapshot` | 无法完整回放，客户端整体重取 | `{ epoch, latestSequence }` |

`workspace.changed` 只表达「该工作区可能变了」，不携带路径、条目类型或增删改判定，`revision` 在同一工作区内单调递增。`reason` 取以下值：

- `changed`：工作区内发生变动，包括指向工作区外的符号链接事件已被丢弃之后剩下的普通变动。
- `root-changed`：工作区根被替换或删除，或监听因目录数量、深度、扫描节点或时间预算触顶而停止。服务端停止监听该工作区，客户端重新订阅以恢复。
- `watch-error`：底层监听出错并已停止监听，客户端按错误处理并重新订阅。

`workspace.snapshot` 是控制帧，`sequence` 取当前流游标，不进入重放窗口。

## 9. 变更监听的资源约束

服务端对每个工作区目录各开一个非递归 watcher，不使用 `recursive: true`。Linux 上递归监听由 libuv 逐目录模拟，运行期新建目录会被自动加挂而绕过预算；逐目录显式登记后，每个目录都经过同一套计数与预算，新目录经合并窗口后的重扫补挂。

资源上限：

- 每连接最多订阅 8 个工作区，超出返回 `TOO_MANY_SUBSCRIPTIONS`。
- 同时监听的工作区根最多 64 个，超出返回 `TOO_MANY_WATCHES`。
- 单工作区最多监听 2000 个目录，全部工作区合计 4000 个目录。
- 建立监听时最多扫描 50000 个条目、耗时上限 2 秒、目录深度上限 32。

任一目录数、扫描节点或时间预算触顶即返回 `WORKSPACE_TOO_LARGE`，不建立部分监听。漏监听的子树会让客户端长期看不到变更，明确失败比静默漏变更更可靠。平台缺少安全文件描述符相对访问能力时返回 `UNSUPPORTED_PLATFORM`，服务端不降级为按路径访问或轮询。`WORKSPACE_TOO_LARGE` 与 `UNSUPPORTED_PLATFORM` 均不可重试。

变动通知的延迟上界为合并窗口：同一窗口内的连续变动合并为一次通知，默认窗口 200 毫秒；窗口内最多采样 64 条路径，超出置溢出标记并同样触发一次通知。

## 10. 并发与幂等

- `requestId` 在合理时间窗口内幂等，避免网络重试重复执行 Prompt。
- 对同一 Session 的 Prompt/Steer/Abort 做串行化或按 Pi API 语义排队。
- 事件消费者慢时实施背压；不能无限增长内存队列。
- WebSocket 断开只清理该连接，不改变 Agent 运行状态。

## 11. P6 任务、工作流与远端代理

任务与工作流只有 HTTP 接口（见 [`API_SPEC.md`](API_SPEC.md)），本协议不为它们新增命令或事件类型：任务状态由客户端重新读取获得，没有对应事件时不发空壳。运行资源统计同样只有 HTTP 接口。

远端机器代理复用本文件既有协议，不新增信封字段、命令或事件：

- `/api/v1/machines/:machineId/proxy/ws` 把本机连接桥接到远端 `/api/v1/ws`。两端各自完成协议版本协商、认证与资源归属校验；本机只额外校验本地会话、Origin 与机器存在性。
- 本机发往远端的帧按既有三类命令信封校验：Session 命令、Workspace 命令与 Terminal 命令。远端发来的帧只接受事件信封、终端事件信封与命令结果，其余帧按协议违规断开，不做转换。
- 握手完成前的本机命令有界暂存并保序补发。本地登录态失效时以 `4401` 关闭两端；远端握手认证失败时以 `1011` 关闭本机连接，远端 Cookie 失效最多重新登录一次。
- 代理不向远端发送 abort 或任何生命周期命令。断开只关闭两条连接，远端 Agent 的存活由远端运行时管理，与本机浏览器断线无关。
- 代理不改变各流的序号作用域：Session 流按 `sessionId`、工作区流按 `workspaceId` 各自单调，重连与回放仍以远端流为准。
