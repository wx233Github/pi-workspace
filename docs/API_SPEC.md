# HTTP API 初始规范

本文件定义已接入的 HTTP 路由契约，覆盖 P2 文件与 Git、P4 模型与会话运行投影、P6 任务、工作流、运行资源统计与远端机器转发。请求与响应结构以共享 Zod schema 为准。P5 的 `start`、`doctor`、`init-admin`、`backup`、`restore` 是命令行能力，见 [`DEVELOPMENT.md`](DEVELOPMENT.md)。

统一前缀：`/api/v1`

## 通用约定

- JSON 请求/响应。
- 时间使用 UTC ISO 8601 字符串。
- ID 使用 UUID 字符串。
- 错误格式：

```json
{
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "Resource not found",
    "requestId": "uuid"
  }
}
```

错误信息不得包含密钥、完整环境变量或不必要的绝对路径。

## Health

### `GET /health`
返回进程健康状态，不泄露系统敏感信息。

### `GET /ready`
检查 SQLite、Pi SDK 初始化和必要目录是否可用。

## Projects

### `GET /projects`
列出当前 Machine 的 Project。

### `POST /projects`
请求字段：
- `name`
- `rootPath`

服务端必须验证目录存在、可访问，并要求用户明确授权。

### `GET /projects/:projectId`
返回 Project 元数据。

### `PATCH /projects/:projectId`
更新项目显示名称。请求体为 `{ "name": "新名称" }`，名称去除首尾空白后必须为 1–200 个字符且不含控制字符。响应返回更新后的 Project 白名单字段。

## Workspaces

### `GET /projects/:projectId/workspaces`
列出项目工作区。

### `POST /projects/:projectId/workspaces`
P0 只允许创建 primary workspace 或注册已存在的工作目录；Git Worktree 创建属于 P2。

## Sessions

### `GET /workspaces/:workspaceId/sessions`
列出该 Workspace 的 Session 索引。

### `POST /workspaces/:workspaceId/sessions`
创建 Pi Session，返回应用 Session ID、Pi Session ID 和初始状态。

### `GET /sessions/:sessionId`
返回 Session 元数据。

### `PATCH /sessions/:sessionId`
更新应用 Session 索引标题。请求体为 `{ "title": "新标题" }`，标题去除首尾空白后必须为 1–200 个字符且不含控制字符。响应返回更新后的 Session 白名单字段；此操作只更新 SQLite 元数据。

### `GET /sessions/:sessionId/snapshot`
返回恢复 UI 所需的快照。消息正文应从 Pi Session 读取并分页，不重复存入应用数据库。

### `GET /sessions/:sessionId/fork-entries`

返回 `{ entries }`。每项包含 `entryId`、`role`（`user` 或 `assistant`）、`preview`（最多 200 个字符）和 `timestamp`（毫秒）。接口按会话当前分支列出最近 200 条含文本的消息，按时间线从旧到新排列。

### `POST /sessions/:sessionId/fork`

在同一 Workspace 创建独立会话。请求体为 `{ entryId?, title? }`。省略 `entryId` 时复制整个会话，提供 `entryId` 时复制从根条目到所选消息的路径，包含所选消息。省略 `title` 时由源会话标题派生。成功返回 `201` 和 `{ session, state: "idle" }`。

两个分支接口都要求有效管理员会话、源会话属于当前 Machine，且工作区路径仍与登记值一致。创建接口还要求请求 `Origin` 与应用配置严格相等。源会话正在加载、运行、选模或处理另一项分支操作时返回 `409 SESSION_BUSY`，可以等会话空闲后重试。

## Files

文件接口要求管理员会话有效，Workspace 属于当前 Machine，且工作目录仍与登记的规范路径一致。所有 `path` 使用工作区相对路径。

### `GET /workspaces/:workspaceId/files`

查询参数 `path` 为可选字符串，缺省或空串表示根目录。响应为 `{ entries, truncated }`，条目包含 `name`、`kind` 和 `size`。`kind` 为 `file`、`directory`、`symlink` 或 `other`，普通文件的 `size` 以字节为单位，其余为 `null`。单次最多返回 2000 条，超限置 `truncated: true`。

### `GET /workspaces/:workspaceId/files/content`

查询参数 `path` 必填。响应为 `{ file: { path, text, size } }`。文本读取上限为 2 MiB，超限返回 `413 FILE_TOO_LARGE`，检测到二进制返回 `415 BINARY_FILE`。

### `GET /workspaces/:workspaceId/files/search`

查询参数 `q` 必填，去除首尾空白后为 1–200 个字符。可选 `limit` 为 1–500 的整数字符串，缺省最多返回 500 条。服务端遍历工作区，按文件或目录名称进行大小写不敏感的子串匹配，点文件与点目录参与搜索，符号链接作为条目返回。

响应包含 `query`、`hits`、`truncated`、`limitReached`、`scannedNodes`、`skippedDirectories` 和 `unreadableDirectories`。命中条目包含相对 `path`、`kind` 和 `size`。`limitReached` 为 `none`、`results`、`nodes` 或 `time`，调用方同时展示截断和跳过目录信息。

文件接口的公共错误包括 `400 INVALID_INPUT`、`400 INVALID_PATH`、`404 RESOURCE_NOT_FOUND` 和 `409 WORKSPACE_UNAVAILABLE`。平台缺少安全文件描述符相对访问能力时返回 `501 UNSUPPORTED_PLATFORM`。

## Git 读取

Git 接口要求管理员会话有效，工作区属于当前 Machine。仓库顶层位于授权工作区内，Git 目录和共享 Git 目录按本机已授权 Workspace 集合校验。

### `GET /workspaces/:workspaceId/git/status`

响应为 `{ status: { repository, entries, truncated } }`。`repository` 包含 `branch`、`headOid` 和 `detached`。条目包含 `path`、`indexStatus`、`worktreeStatus`、`kind` 以及重命名时的可选 `originalPath`。最多返回 1000 条，输出或条目超限时置 `truncated: true`。未跟踪目录沿用 Git 的折叠行为。

### `GET /workspaces/:workspaceId/git/diff`

查询参数 `path` 必填，按字面量匹配仓库相对路径。可选 `staged` 接受 `true` 或 `false`，缺省为 `false`。响应为 `{ diff: { path, staged, binary, truncated, patch } }`。补丁输出上限为 256 KiB，超限返回已读取部分并置 `truncated: true`。已删除目录中的文件仍可读取暂存区删除补丁。

Git 不可用返回 `503 GIT_UNAVAILABLE`，超时返回 `504 GIT_TIMEOUT`。目录变化、仓库越界或元数据越界返回对应的 `409` 错误。Git filter 的宿主机执行行为见安全规范。

## Git 写入

写接口要求管理员会话有效，工作区属于当前 Machine，且请求头 `Origin` 与配置的应用 Origin 严格相等，否则返回 `403 ORIGIN_FORBIDDEN`。三条路由均只接受 `workspaceId` 与仓库相对路径或 ref 名称；工作目录、分支起点、提交作者和 force 由服务端决定。

同一仓库上的写操作经服务端写队列串行执行，互斥键为仓库共享的 Git 目录，主工作区与关联工作树因此共用同一把锁。`git-write` 的提交、创建分支与切换分支，以及 Worktree 创建与删除都经该队列。排队等待超过 60 秒返回 `429 GIT_BUSY`，Worktree 路由返回 `429 WORKTREE_BUSY`。

### `POST /workspaces/:workspaceId/git/commits`

请求体为 `{ message, paths }`。`message` 去除首尾空白后为 1–4000 个字符，允许换行，拒绝其余控制字符。`paths` 为 1–100 条仓库相对路径，逐条按字面量匹配。

提交范围与 `paths` 严格一致：已跟踪路径由 `git commit --only` 直接取工作区版本生成提交，索引中与本次无关的暂存内容原样保留，不进入本次提交。尚未被 Git 跟踪且当前存在于工作区的路径，先以 `git add --intent-to-add` 在索引中登记空占位。提交执行仓库自身的 hooks 与 filter，不使用 `--no-verify`，也不覆盖 `core.hooksPath`。

响应为 `{ commit: { oid, branch, summary, paths } }`。`branch` 为 `null` 表示分离 HEAD。

提交失败时不回滚索引。失败分为三类状态码：超时返回 `504 GIT_TIMEOUT`，输出超过上限被截断返回 `502 GIT_OUTPUT_TRUNCATED`，被 pre-commit hook 拒绝、无实际改动或索引被占用返回 `409 GIT_CONFLICT`。登记阶段改过索引后，这三类失败的错误体都带 `detail: "index.intent-to-add:<路径列表>"`，列出在索引中保留空占位的路径。这些路径的下一次 `add` 会覆盖占位，提交时不会带上错误内容。服务端不回滚的原因见安全规范。

### `POST /workspaces/:workspaceId/git/branches`

请求体为 `{ name }`。分支名按 `git check-ref-format` 的可读子集校验，不合法返回 `400 INVALID_REF_NAME`。起点固定为当前 HEAD，不切换分支。

已存在返回 `409 GIT_REF_EXISTS`，仓库尚无提交返回 `409 GIT_CONFLICT`。成功返回 `201` 与 `{ branch: { name, headOid, created: true } }`，其中 `headOid` 读自 `refs/heads/<name>`。

### `POST /workspaces/:workspaceId/git/checkout`

请求体为 `{ name }`。切换到已存在的本地分支，等价于 `git switch --no-guess`。分支不存在返回 `404 REF_NOT_FOUND`；本地改动与目标分支冲突或存在未完成操作时 Git 拒绝切换且不改动工作区，返回 `409 GIT_CONFLICT`。

成功返回 `200` 与 `{ repository: { branch, headOid, detached } }`，字段与只读 `status` 的 `repository` 同构。

写接口的超时上限为 30 秒，超时返回 `504 GIT_TIMEOUT`。输出上限为 256 KiB，超限返回 `502 GIT_OUTPUT_TRUNCATED`。写操作不提供部分成功，任一步失败都返回错误。

## Worktree

Worktree 路由要求管理员会话有效；写路由额外要求 `Origin` 严格相等。工作树落点固定为已授权主工作区内的 `<主仓库>/.worktrees/<name>`，linked worktree 的 Git 元数据位于 `<主仓库>/.git/worktrees/<name>`，两者都在授权范围内。

Git 子进程在 `git worktree` 只读查询之外遵守与 Git 读写接口相同的参数数组、固定工作目录与受限环境约束。

### `GET /projects/:projectId/worktrees`

列出该项目已登记的工作树。响应为 `{ worktrees }`，条目包含 `workspaceId`、`projectId`、`name`、`branch`、`kind`（固定为 `worktree`）、`headOid`、`createdAt` 与 `updatedAt`。

`headOid` 取自 `git worktree list --porcelain -z`，目录已不在 Git 记录中时为 `null`。项目没有主工作区时返回空数组。列表只包含应用登记的工作树，不包含主工作区与仓库外手工创建的工作树。

### `POST /workspaces/:workspaceId/worktrees`

`workspaceId` 必须是主工作区，否则返回 `409 WORKSPACE_NOT_PRIMARY`。请求体为 `{ branch, name? }`。`branch` 按与分支路由相同的 ref 规则校验，`name` 为单段目录名，最长 64 个字符，只允许字母、数字、点、下划线与短横线且不以 `.lock` 结尾；`name` 缺省时由 `branch` 派生，将 `/` 替换为 `-`；派生或给定值不合法时返回 `400 INVALID_INPUT`。

创建前经文件描述符相对访问打开目标父容器 `.worktrees`：容器逐级 `O_NOFOLLOW` 校验，任一级分量被符号链接替换时打开失败，`.worktrees` 不安全返回 `409 WORKTREE_ROOT_UNSAFE`。随后用该容器句柄预检目标目录名，目标已存在（含符号链接）一律返回 `409 WORKTREE_PATH_EXISTS`，不读取目录内容也不复用已有目录。通过预检后目标由 Git 自行创建，Git 子进程经固定为 fd 3 的容器句柄访问落点，授权校验与写入使用同一个已打开目录对象。目标路径无法安全判定时返回 `409 WORKTREE_STATE_UNKNOWN`；平台缺少安全文件描述符相对访问能力时返回 `501 UNSUPPORTED_PLATFORM`。创建完成后复核实际落点，容器在创建期间被移出原位导致落点偏离时返回 `409 WORKTREE_PATH_REPLACED`，保留现场交人工核对。文件描述符绑定目录 inode，同权限进程并发 rename 目录本身不在该机制的防护范围内，边界说明见安全规范。

分支已存在时检出该分支，否则以 `-b` 新建。仓库尚无提交返回 `409 NO_COMMIT`；Git 拒绝创建时按分支是否已存在返回 `409 BRANCH_IN_USE` 或 `409 BRANCH_EXISTS`，并保留现场，不强制删除目录，也不删除已有分支。

成功后核对 Git 已记录该工作树且元数据位于 `<主仓库>/.git/worktrees/<name>`，否则返回 `500 WORKTREE_INCONSISTENT`。数据库登记失败时，服务端尝试执行 `git worktree remove` 清理工作树目录与 Git 记录；清理成功时保留分支，清理失败时可能残留工作树目录，需人工核对。成功返回 `201` 与 `{ worktree }`，新建条目的 `headOid` 为 `null`，由列表接口回填。

### `DELETE /workspaces/:workspaceId/worktrees/:worktreeId`

`workspaceId` 必须是主工作区，`worktreeId` 必须属于同一 Project，否则返回 `404 RESOURCE_NOT_FOUND`。删除前按顺序执行以下检查，任一不通过即返回错误并保留现场：

- 工作树仍有关联 Session 时返回 `409 WORKSPACE_IN_USE`。
- Git 记录不存在但目录仍在（例如被手工 prune）时返回 `409 WORKTREE_UNMANAGED`，服务端不读目录内容也不删除。
- 工作树含未提交改动或未跟踪文件时返回 `409 WORKTREE_DIRTY`；状态无法判定时返回 `409 WORKTREE_STATE_UNKNOWN`。
- 登记的路径不在本仓库 `.worktrees/` 内时返回 `409 WORKTREE_OUTSIDE_REPOSITORY`。
- `git worktree remove` 失败时返回 `409 WORKTREE_REMOVE_FAILED`。

删除成功后清理该工作树在 Git 中的元数据并删除登记行，返回 `{ removed: true }`。删除工作树不删除其分支。

并发 Worktree 操作排队超时返回 `429 WORKTREE_BUSY`。Git 不可用与超时状态与 Git 接口一致，分别返回 `503 GIT_UNAVAILABLE` 与 `504 GIT_TIMEOUT`。

## Models

模型查询接口要求有效管理员会话，未登录返回 `401 UNAUTHENTICATED`。

### `GET /models`

返回 `{ models, providers, active }`。`models` 为已安装 Pi SDK 的内置聊天模型目录，每项包含 `provider`、`id`、`name`、`reasoning`、`contextWindow`、`maxTokens` 与 `input`。上下文窗口与最大输出长度的单位为 token。目录在服务启动时离线生成。

`providers` 每项包含 `id` 与 `credentialConfigured`。后者表示该 Provider 已通过应用的部署环境变量配置凭据，凭据有效性由实际模型调用确认。`active` 为部署配置指定的默认模型 `{ provider, id }`，未配置时为 `null`。

### `GET /models/active`

返回 `{ active }`，字段含义与模型目录接口一致。会话的实际运行模型由会话状态提供。

会话模型选择通过 WebSocket 命令 `agent.setModel` 完成，支持部署方已配置 Provider 下的内置模型。成功选择由 Pi SDK 保存到原生会话文件，后续加载按该文件恢复。命令与事件契约见实时事件协议。

响应仅包含上述白名单字段。API Key、Credential 原文、请求头和 Provider 服务地址保留在服务端。查询异常返回 `500 INTERNAL_ERROR`。

## Pi 生态资源

### `GET /resources`

要求有效管理员会话。返回 `{ resources }`，每项包含 `id`、`kind`（`skill`、`extension` 或 `mcp`）与可选的 `title`，最多返回 200 项。清单反映应用可发现的技能和部署方配置的扩展及 MCP。连接状态、绝对路径、服务地址、请求头与凭据保留在服务端。

## 任务（P6）

任务接口要求有效管理员会话，会话归属按本机 Machine 校验：会话不存在或不属于本机时返回 `404 RESOURCE_NOT_FOUND`。写接口额外要求请求头 `Origin` 与配置的应用 Origin 严格相等，否则返回 `403 ORIGIN_FORBIDDEN`。服务端未配置文本模型执行器时，三条任务路由统一返回 `503 TASK_EXECUTOR_UNAVAILABLE`。

任务 DTO 只含 `id`、`sessionId`、`title`、`status`、`createdAt`、`startedAt`、`finishedAt` 与 `summary`；`prompt`、`requestId` 与本机路径不回传。`status` 为 `queued`、`running`、`completed`、`failed`、`aborted` 或 `interrupted`。

### `GET /sessions/:sessionId/tasks`

查询参数 `limit` 为 1–200 的整数字符串，缺省为 100。响应为 `{ tasks }`，按 `createdAt` 升序；同一时间戳按持久插入序排列。

### `POST /sessions/:sessionId/tasks`

请求体为 `{ requestId, title, prompt }`。`requestId` 最长 128 个字符；`title` 去除首尾空白后为 1–200 个字符且不含控制字符；`prompt` 为 1–4000 个字符，允许换行。新建返回 `201`。同一 `requestId` 且标题与内容完全一致时按幂等重放返回 `200`；内容不同，或该 `requestId` 已被其他机器占用时返回 `409 REQUEST_ID_CONFLICT`。工作区路径已不是登记的规范路径时返回 `409 WORKSPACE_PATH_CHANGED`。

队列最多并行执行 2 个任务，同一会话同时只运行一个任务；任务先落库再执行，进程重启后 `queued` 任务继续调度，残留的 `running` 任务在启动恢复时标记为 `interrupted`。服务关闭期间新请求返回 `503 SERVICE_CLOSED`，未开始的任务保持 `queued` 留待下次启动。

### `POST /tasks/:taskId/cancel`

取消排队中或运行中的任务，返回 `{ task }`（取消后的终态）。已终态的任务按幂等语义返回当前状态，不报错。运行中的任务先落 `aborted`，再按会话与 `requestId` 精确中止对应执行；取消不影响同会话的其他执行。任务不属于本机或不存在时返回 `404 RESOURCE_NOT_FOUND`。

## 工作流（P6）

显式顺序工作流由任务组成：全部步骤写入 `tasks` 表，共用 `workflow_id`，并按 `depends_on_task_id` 串成依赖链。工作流没有独立表。创建是单条多行写入，调度器要么看到完整工作流，要么看不到任何步骤。

### `POST /workflows`

请求体为 `{ requestId, steps }`。`requestId` 必须是 UUID，并直接作为 `workflowId`。`steps` 为 1–16 条，顺序即执行顺序；每步为 `{ sessionId, title, prompt }`，字段边界与任务创建一致。服务端为每步生成 `workflow:<requestId>:<index>` 作为任务 `requestId`，客户端不能指定，也不在任何响应中回传。

创建前逐条校验会话归属与本机规范工作区路径，任一步失败即整体拒绝（`404 RESOURCE_NOT_FOUND` 或 `409 WORKSPACE_PATH_CHANGED`），不写入部分步骤。前一步进入终态但不为 `completed` 时，后一步落 `aborted`。同一 `requestId` 且步骤内容与顺序完全一致时幂等返回 `200`，内容不同或已被其他机器占用返回 `409 REQUEST_ID_CONFLICT`；新建返回 `201`。未配置执行器返回 `503 TASK_EXECUTOR_UNAVAILABLE`。

### `GET /workflows/:workflowId`

返回 `{ workflowId, tasks }`，步骤按创建顺序排列。工作流不存在或不属于本机返回 `404 RESOURCE_NOT_FOUND`。该查询在未配置执行器时仍可用。

### `POST /workflows/:workflowId/cancel`

从最后一步向前逐条取消，返回 `{ workflowId, tasks }`。已终态的步骤按幂等语义返回真实状态，重复取消不报错。未配置执行器返回 `503 TASK_EXECUTOR_UNAVAILABLE`。

## 运行资源统计（P6）

### `GET /runtime/stats`

要求有效管理员会话。返回 `{ sampledAt, process, sessions }`。

- `process` 包含 `uptimeSeconds`、`rssBytes`、`heapUsedBytes`、`cpuUserMicros` 与 `cpuSystemMicros`。CPU 是 Node `process.cpuUsage()` 的累计微秒值，分用户与系统两项，不是瞬时占用率，调用方不得换算成百分比。
- `sessions` 只包含当前本机已加载的会话，每项含 `sessionId` 与可选的 `usage`；`usage` 字段与实时运行投影的累计用量一致，缺省表示该会话尚未提供用量。

`usage` 是单个会话的累计历史用量，含压缩与 fork 继承的历史；跨会话不做合计，各项相加不等于进程总用量。未加载的会话不出现在列表中，未配置执行器时 `sessions` 为空数组。统计不返回路径、环境变量或机器标识。来源或数据库异常统一返回 `500 INTERNAL_ERROR`。

## 机器目录与远端转发（P6）

### `GET /machines`

要求有效管理员会话。返回 `{ machines }`，固定包含本机条目（`id` 为 `local`，`kind` 为 `local`），其后是部署方配置的远端条目（`kind` 为 `remote`），最多 8 个远端。目录是启动期只读快照，不探测远端可达性，因此不包含在线状态、远端 origin、凭据环境变量名或凭据。

目录条目只是配置别名：远端不写入本机 SQLite，不产生 `machines` 表记录，`local` 也不是本机 Machine 主键。每个实例保留自己的资源树，本接口不聚合其他实例的 Project、Session 或 Task，也不提供跨机器统一队列；浏览器按 `id` 切换请求的 API 根。

### `/machines/:machineId/proxy/*`

把白名单内的现有业务 API 转发到远端实例，方法为 `GET`、`POST`、`PATCH`、`PUT`、`DELETE`。允许的首段为 `projects`、`workspaces`、`sessions`、`tasks`、`workflows`、`models`、`resources`、`runtime`；认证、机器目录与实时升级不能经通配代理。路径拒绝百分号编码、`.`、`..`、双斜杠、反斜杠与任意 URL，非法路径返回 `400 INVALID_PROXY_PATH`，白名单外首段返回 `403 PROXY_PATH_FORBIDDEN`。查询串原样转发，长度上限 16 KiB；查询串中出现 `#`、反斜杠或控制字符同样按非法路径拒绝。

本地仍执行管理员会话校验；非 `GET` 请求还要求 `Origin` 与本机配置严格相等（`403 ORIGIN_FORBIDDEN`），并且只接受 JSON 请求体（否则 `415 UNSUPPORTED_MEDIA_TYPE`）。转发到远端时 Origin 覆盖为目标机器 origin，本地 Cookie、Authorization 与 Host 不进入远端请求。响应只回 JSON 状态码与正文，远端响应头（含 `set-cookie`）一律丢弃。

远端返回 4xx/5xx 时保留状态码，`error.code` 只接受 `^[A-Z][A-Z0-9_]{0,63}$` 形态，否则统一为 `UPSTREAM_ERROR`，`message` 固定为 `Remote request failed`，`requestId` 使用本机请求 ID；远端错误正文与文案不回浏览器。不可达、非 JSON 响应或远端重定向返回 `502 UPSTREAM_UNAVAILABLE`；超时返回 `504 UPSTREAM_TIMEOUT`；远端认证失败返回 `502 UPSTREAM_UNAUTHORIZED`；机器不存在返回 `404 MACHINE_NOT_FOUND`。

### `GET /machines/:machineId/proxy/ws`

把本机 WebSocket 连接到远端 `/api/v1/ws`，复用 [`EVENT_PROTOCOL.md`](EVENT_PROTOCOL.md) 的既有信封，不新增事件或命令类型。握手前校验本机 `Origin`、管理员会话与机器存在性，失败分别返回 `403`、`401`、`404`。本地命令在远端握手完成前有界暂存并保序补发，每条转发前复检登录态，登出后旧连接以 `4401` 关闭两端。断开只关两条连接，不向远端发送 abort。

## WebSocket

路径：`/api/v1/ws`

连接建立后先认证，再处理 `docs/EVENT_PROTOCOL.md` 定义的命令。

## 版本策略

- 破坏性变更升级 API 主版本。
- 新增可选字段尽量保持向后兼容。
- 前后端使用共享 schema，但服务端仍必须运行时校验。
