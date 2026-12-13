# 开发指南

## 1. 环境

建议使用当前受支持的 Node.js LTS。项目初始化时确认 Pi SDK 的 Node 版本要求，再锁定 `.nvmrc`、`engines` 和 CI 版本。

需要：
- Node.js LTS
- pnpm
- Git
- 支持的操作系统构建工具（node-pty 后续阶段需要）
- SQLite（使用项目选定的 Node driver）

## 2. Monorepo

建议目录：
- `apps/web`
- `apps/server`
- `packages/shared`
- `packages/protocol`
- `packages/ui`
- `packages/config`

所有包使用 workspace dependency，不使用本地相对路径跨包 import。

## 3. 脚本约定

根 package scripts 至少提供：
- `dev`
- `build`
- `typecheck`
- `lint`
- `test`
- `test:watch`
- `test:e2e`
- `format`

CI 必须执行 lint、typecheck、unit tests、build。P0 另执行 Pi 集成测试和 Playwright smoke test。

## 4. 配置

- 提供 `.env.example`，不得包含真实密钥。
- 生产配置由环境变量和受保护配置文件组成。
- 配置启动时校验，缺失必需配置时快速失败。
- 不允许在前端构建产物中嵌入服务端密钥。
- `data/`、SQLite 数据库、Pi Session、日志、备份和凭证目录加入 `.gitignore`。

### 本地启动（浏览器闭环）

1. 在项目根目录使用 `.nvmrc` 和 `package.json` 指定的 Node.js 和 pnpm 版本，运行 `pnpm install --frozen-lockfile`。
2. 首次启动前，在 Bash 中初始化管理员。密码通过标准输入传入，终端不回显；已有凭据文件时命令会失败并保留原文件。

   ```bash
   if IFS= read -r -s -p '管理员密码（至少 12 个字符）：' pi_workspace_admin_password; then
     printf '\n'
     printf '%s\n' "$pi_workspace_admin_password" | pnpm --filter @pi-workspace/server init-admin
   fi
   unset pi_workspace_admin_password
   ```

   凭据写入数据目录下的 `admin.credentials`，文件权限为 `0600`；启动时发现组或其他用户有权限会拒绝读取。
3. 设置浏览器入口 Origin。开发模式下浏览器访问 Vite，服务端要求 `PI_WORKSPACE_ORIGIN` 与浏览器地址完全一致，协议、主机和端口都要相同：

   ```bash
   export PI_WORKSPACE_ORIGIN=http://127.0.0.1:5173
   ```
4. 在项目根目录启动服务端与前端开发服务器：

   ```bash
   pnpm dev
   ```

   根脚本并行启动 `apps/server`（`node --watch src/main.ts`，默认监听 `127.0.0.1:3000`）与 `apps/web`（Vite，默认 `5173`）。打开 `http://127.0.0.1:5173`，用第 2 步的密码登录。
5. 检查服务状态。`http://127.0.0.1:3000/health` 返回 `{"status":"ok"}` 表示 HTTP 进程在运行；`/ready` 在 SQLite 与文本模型运行时都可用时返回 200，模型未配置时返回 503。

数据默认保存在项目根目录下的 `data/`。自定义 `PI_WORKSPACE_DATA_DIR` 时，初始化与启动必须使用同一个目录。

### 开发端口

- `apps/web/vite.config.ts` 把 `/api`（含 WebSocket）代理到 `http://127.0.0.1:3000`。开发流程使用默认 `PI_WORKSPACE_PORT=3000`；修改端口后需同步修改代理目标。
- Vite 配置未声明 `port` 或 `strictPort`：默认使用 `5173`，被占用时自动选择下一个可用端口。以 Vite 输出的实际地址为准；若不是 `5173`，把 `PI_WORKSPACE_ORIGIN` 改成该地址并重启 `pnpm dev`，因为服务端只在启动时读取 Origin。
- 浏览器地址使用 `127.0.0.1` 时 Origin 也必须是 `127.0.0.1`；`localhost` 与 `127.0.0.1` 属于不同 Origin，不能混用。

### 文本模型配置

文本执行只读取部署方提供的环境变量，不读取 `~/.pi` 的个人凭据或模型配置，也没有默认模型回退。以下三项必须同时提供：

```bash
export PI_TEXT_MODEL_PROVIDER='<SDK 内置 provider>'
export PI_TEXT_MODEL_MODEL='<SDK 内置模型 id>'
export PI_TEXT_MODEL_API_KEY='<部署方提供的 API Key>'
```

- 三项全缺：服务正常启动，`/ready` 返回 503；`agent.prompt` 返回 `UNSUPPORTED_COMMAND`，界面提示先配置模型。
- 只提供部分：启动失败并返回退出码 1，日志只给出通用启动失败提示，不打印 Key。
- Key 以 `!` 开头，或 provider/model 不在 SDK 内置目录：启动失败。
- API Key 只接受字面量，不执行命令，也不做环境变量插值。

应用不自动加载 `.env` 文件；上述变量必须在启动 `pnpm dev` 的同一个 shell 中导出。管理员凭据未初始化时，服务端会以退出码 1 结束，而 Vite 仍可能继续运行，此时浏览器无法登录。

### 运维 CLI（P5）

服务端提供最小运维命令行，入口为 `node apps/server/src/cli.ts <命令>`，也可在仓库根目录用 `pnpm --filter @pi-workspace/server cli <命令>`。命令：

- `start`：前台启动服务，等价于运行 `src/main.ts`。
- `init-admin`：从标准输入读取管理员密码，写入 `<数据目录>/admin.credentials`。
- `doctor`：检查 Node 版本、Git、Linux 上的 `flock`、文本模型配置、管理员凭据，以及 `/health` 与 `/ready` 探针。存在失败项时退出码为 1；警告项不影响退出码。
- `backup <targetDir>`：把数据目录备份到新目录。
- `restore <backupDir> <newDataDir>`：从备份恢复到全新的数据目录。
- `help`（或 `--help`、`-h`）：输出用法。

未给出命令或参数个数不符时退出码为 2；命令自身失败时退出码为 1，只输出固定错误码与描述，不打印文件系统异常原文。`backup` 的源目录取 `PI_WORKSPACE_DATA_DIR` 或默认 `data/`；目标必须不存在且不与源重叠。`restore` 只写入全新目录，不覆盖既有数据。备份范围与符号链接限制见 [`SECURITY.md`](SECURITY.md) 第 8 节。

`start`、`init-admin` 与 `backup` 共用同一把数据目录锁：服务运行期间这些命令直接失败，避免在服务写库时复制或改动数据。`restore` 只写入全新目录、不接触现有数据目录，因此不获取该锁。Linux 使用 util-linux 的 `flock`，锁随进程退出由内核释放；其他平台回退到独占文件锁，陈旧锁不会自动清理，需要人工确认后删除。互斥依赖并发实例挂载同一数据目录、看到同一 inode；NFS/CIFS 的锁语义取决于服务端与挂载配置，本轮未验收。

监听地址与关闭宽限期由 `PI_WORKSPACE_HOST`（默认 `127.0.0.1`，只接受 IP 字面量）与 `PI_WORKSPACE_SHUTDOWN_GRACE_MS`（默认 `5000`，取 0–60000 的整数）控制。`PI_WORKSPACE_ORIGIN` 的默认值始终是 `http://127.0.0.1:<端口>`，不随 `HOST` 变化。

### Pi 生态资源

将应用会话可使用的技能放入 `<数据目录>/pi-agent/skills/`。例如 `skills/example/SKILL.md`。有效技能会加入模型的可用技能清单，模型可通过受限 `read` 读取技能文件。`read` 的文件访问范围为当前授权 Workspace 与应用技能目录。

部署方可在 `<数据目录>/pi-agent/workspace-resources.json` 显式配置扩展和 MCP。修改配置后重启服务，新会话加载时使用启动时读取的配置。文件缺省等同于空配置，非法配置会使服务启动失败。

```json
{
  "extensions": ["my-extension.ts"],
  "mcpServers": {
    "docs": { "title": "Docs", "url": "https://docs.example.com/mcp" }
  }
}
```

扩展文件必须位于同一 `pi-agent/extensions/` 目录，只加载清单中的文件。扩展作为部署方信任的代码在服务进程中执行。MCP 使用 Streamable HTTP，允许 HTTPS 和回环 HTTP。可选 `headers` 的每个值使用完整的 `${NAME}` 环境变量引用，变量值由部署方在服务环境中设置。MCP 连接按会话加载，扩展需要浏览器应答时，会话界面会显示对应交互。

### 远端机器目录（P6）

部署方可在 `<数据目录>/remote-machines.json` 配置要从本机切换到的远端 Pi Workspace 实例。远端运行同版本的完整实例，本机只做认证转发，不复制远端数据，也不做第二套调度。配置条目只是别名，不写入本机 SQLite，也不改变 `machines` 表；每个实例各自保留本机资源树，浏览器按别名切换请求的 API 根。文件缺省等同未配置；配置不可读或不合法会使服务启动失败。配置在启动时读取一次，修改后需重启。

```json
{
  "version": 1,
  "machines": [
    {
      "id": "vps-1",
      "name": "VPS",
      "origin": "https://pi.example.com",
      "passwordEnv": "PI_REMOTE_VPS_PASSWORD"
    }
  ]
}
```

约束：版本必须为 `1`，最多 8 条；`id` 由 1–64 个字母、数字、点、下划线与短横线组成，唯一且不能是 `local`；`name` 为 1–200 个字符且不含控制字符；`origin` 必须是规范 origin（HTTPS，或 `127.0.0.1`、`::1` 上的 HTTP），不含路径、查询、fragment 或凭据，`localhost` 不被接受；`passwordEnv` 只能以 `PI_REMOTE_` 开头，其余字符只允许大写字母、数字与下划线，名称必须与配置值完全一致，不按机器 ID 自动拼接。密码正文只放在服务进程的环境变量里。文件上限 64 KiB，符号链接、非普通文件或规范路径不一致时拒绝加载。

远端实例地址、端口与凭据随每台机器单独配置；本机 Cookie、Authorization 与 Host 不进入远端请求，远端 `set-cookie` 与响应头不回浏览器。代理接口见 [`API_SPEC.md`](API_SPEC.md)。

已用同机回环上的两个真实 `main.ts` 实例验证认证 HTTP/WS 转发与 Pi SDK 执行，覆盖文件读取、会话创建、断线续跑、重连去重与本机登出后的连接关闭。另已验证单个 API 容器经 Caddy 本地 CA 提供 HTTPS/WSS；远端转发链路的 HTTPS、跨宿主机网络和双 API 容器部署仍未实测。容器验收范围见 [`DEPLOYMENT.md`](DEPLOYMENT.md)。

### 生产构建与浏览器入口

`pnpm build` 构建 `apps/web/dist`。当前服务端只提供 HTTP API 与 `/health`、`/ready`，前端静态文件由 Vite 开发服务器或部署时的反向代理提供；反向代理同时把 `/api` 转发到服务端。`pnpm --filter @pi-workspace/server start` 只启动 API 与探针。

## 5. 数据库迁移

- 使用 Drizzle migrations。
- 每次 schema 变更提交迁移文件。
- 启动时执行迁移前先备份策略评估。
- 不在业务代码中临时创建表。
- 外键约束开启。
- 备份、数据目录权限与损坏诊断流程见 [`SECURITY.md`](SECURITY.md) 第 8 节；离线备份与恢复用 `cli.ts` 的 `backup`、`restore`，用法以 `help` 输出为准。服务启动时自动执行迁移，没有单独的迁移命令。

## 6. 错误处理

错误分层：
- ValidationError
- AuthenticationError
- AuthorizationError
- NotFoundError
- ConflictError
- PiAdapterError
- InfrastructureError

API 层将内部异常映射为稳定错误码。日志记录 requestId 和关联资源 ID，敏感字段脱敏。

## 7. 测试策略

- Unit：纯函数、schema、状态转换、事件映射。
- Integration：SQLite、Pi Adapter、Session 恢复、WebSocket。
- E2E：启动服务、浏览器登录/初始化、创建 Session、发送 Prompt、观察流式事件、刷新恢复。
- Security：路径穿越、未授权访问、Origin、敏感字段泄漏。

Pi 测试应使用隔离配置目录和可控测试 Provider；不得依赖开发者个人真实 API Key 才能跑基础 CI。

P0 浏览器验收与逐项状态见 [`P0_ACCEPTANCE.md`](P0_ACCEPTANCE.md)。`pnpm test:e2e` 需要已安装的 Playwright Chromium；`e2e/playwright.config.mjs` 在设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 时使用指定二进制，未设置时由 Playwright 按自身版本匹配。

P6 的两条浏览器用例分别覆盖任务与跨工作树协作、机器切换与远端运行。它们自行创建临时数据目录、启动真实服务与本地测试 Provider，并在退出时清理。资源受限环境下，按以下顺序逐条运行。

```bash
pnpm exec playwright test --config e2e/playwright.config.mjs p6-tasks --workers=1
pnpm exec playwright test --config e2e/playwright.config.mjs p6-machines --workers=1
```

`p6-tasks` 验证双工作树并行、同会话串行、取消、顺序工作流、深链会话选项、统计与窄屏布局。`p6-machines` 验证同机双实例的 HTTP 与三条 WebSocket 通道、真实 Prompt 与 PTY、迟到请求、刷新恢复、长机器名和窄屏切换。测试 Provider 代替外部模型服务，容器、HTTPS 与跨宿主机网络仍需另行验收。

## 8. Git 约定

- 主分支保持可构建。
- 功能使用短生命周期分支。
- 提交信息清晰描述变更。
- 不提交 `.env`、SQLite、Pi Session、日志、缓存、构建产物和项目用户数据。
- 每个阶段完成后打 Git tag 或 release。
