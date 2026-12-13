# 部署指南

本文件说明如何以容器方式在一台机器上部署 Pi Workspace：构建镜像、初始化管理员、启动 API 与反向代理、验证服务，以及常见故障的判断依据。开发环境的启动方式见 [`DEVELOPMENT.md`](DEVELOPMENT.md)，安全边界与数据备份要求见 [`SECURITY.md`](SECURITY.md)。

当前部署形态是单机自托管：一台机器、一个 API 容器、一个反向代理容器，不使用 Docker socket，也不编排多台机器。P6 的远端机器能力只是把请求认证转发到另一个同版本实例，不提供控制平面，也不复制远端数据。

## 1. 架构

```
浏览器 ──TLS──> proxy 容器（Caddy，监听 80/443）
                  ├─ /api/*（含 WebSocket）──> api:3000
                  ├─ /health、/ready        ──> api:3000
                  └─ 其余路径               ──> /srv 静态产物（apps/web/dist）
```

| 容器 | 构建目标 | 进程 | 网络位置 | 运行身份 |
| --- | --- | --- | --- | --- |
| `api` | `Dockerfile` 的 `server` | `node apps/server/src/main.ts` | 只在容器网络内暴露 3000，不发布到宿主机 | 非 root（UID 10001） |
| `proxy` | `Dockerfile` 的 `web` | Caddy | 唯一对外端口 80/443 | 官方镜像默认身份 |

设计约束：

- API 默认只监听 `127.0.0.1`。容器内必须通过 `PI_WORKSPACE_HOST=0.0.0.0` 显式放开，否则 `proxy` 容器连不上 API（两个容器不共享回环地址）。`compose.yaml` 已设置该变量。
- `PI_WORKSPACE_HOST` 只接受 IP 字面量，默认值为 `127.0.0.1`；主机名会被拒绝。
- 服务端按 `PI_WORKSPACE_ORIGIN` 校验浏览器 Origin，且该校验只接受 `https` 或指向 `127.0.0.1` 的 `http`。公网部署必须经 TLS 反向代理，明文 HTTP 直接对外不是受支持的配置。
- 前端静态产物位于镜像的 `/srv`，由反向代理提供；服务端不提供静态文件。
- 两个容器都不挂载 Docker socket，也不需要宿主机根目录。

## 2. 前置条件

- 一台可运行容器的 Linux 主机，已安装 Docker Engine 与 Docker Compose v2。
- 一个解析到该主机的域名，且 80 与 443 端口可从公网访问；Caddy 用它申请证书。
- 主机上至少有 `data/` 与 `workspaces/` 两个目录的磁盘空间。`data/` 存放 SQLite、Pi 会话与管理员凭据，`workspaces/` 存放要交给 Agent 处理的仓库。

没有域名时，可把 `PI_WORKSPACE_DOMAIN` 设为 `localhost` 做本机自测：Caddy 改用内部 CA 签发证书，浏览器需要信任该 CA 才能登录。

## 3. 首次部署

以下命令在仓库根目录执行。

### 3.1 准备目录与属主

容器内以 UID 10001 运行，宿主目录必须先归属该用户，否则初始化与写入都会失败。

```bash
mkdir -p data workspaces
sudo chown -R 10001:10001 data workspaces
sudo chmod 700 data
```

预期结果：`ls -ld data workspaces` 显示属主为 `10001`。

### 3.2 写入部署变量

在仓库根目录创建 `.env`。该文件已被 `.gitignore` 忽略，不要提交，也不要写入仓库内其他位置。

```bash
PI_WORKSPACE_DOMAIN=pi.example.com
PI_TEXT_MODEL_PROVIDER=<SDK 内置 provider>
PI_TEXT_MODEL_MODEL=<SDK 内置模型 id>
PI_TEXT_MODEL_API_KEY=<部署方提供的 API Key>
```

文本模型三项需同时提供。三项全缺时服务正常启动但 `/ready` 返回 503，文本执行不可用；只提供其中一项或两项时启动失败。API Key 只接受字面量，不做命令执行与环境变量插值。

风险：环境变量会出现在 `docker inspect` 与 Compose 的容器配置中，主机上有权读取容器配置的用户都能看到。`.env` 权限建议设为 `0600`。

### 3.3 构建镜像

```bash
docker compose build
```

首次构建会编译 `node-pty`（上游不提供 linux 预编译产物），需要数分钟。本镜像选择 `bookworm`（glibc）基础镜像及其运行时，并在该镜像内编译本机模块。

`server` 目标只安装生产依赖。`build-web` 从公共基础阶段独立安装完整依赖并构建静态文件，`web` 目标只接收静态产物。两条依赖分支保持同一锁文件与 Node 版本。

### 3.4 初始化管理员

密码通过标准输入传入，命令行与进程列表中不出现密码；已有凭据文件时命令失败并保留原文件。

```bash
docker compose run --rm -i api node apps/server/src/cli.ts init-admin
```

该命令写入 `data/admin.credentials`，权限 `0600`。必须在上一步之后执行，且在任何启动之前完成。

### 3.5 启动

```bash
docker compose up -d
```

`proxy` 要等 `api` 健康后才启动。查看状态：

```bash
docker compose ps
```

预期结果：`api` 显示 `healthy`，`proxy` 显示 `running`。

### 3.6 验证

```bash
curl -fsS https://pi.example.com/health     # {"status":"ok"}
curl -fsS https://pi.example.com/ready      # {"status":"ready"}，模型未配置时返回 503
```

`/health` 只表示 HTTP 进程存活；`/ready` 在 SQLite 与文本模型都可用时返回 200。健康检查使用 `/health`，避免把「模型未配置」误判为容器故障。

用浏览器打开 `https://pi.example.com`，以初始化时的管理员密码登录。首次登录后登记项目与工作区，路径使用容器内路径，例如 `/workspaces/<目录名>`。

### 3.7 部署自检

```bash
docker compose exec api node apps/server/src/cli.ts doctor
```

必须用 `exec` 在运行中的容器内执行：`doctor` 的 HTTP 探针访问 `127.0.0.1:3000`，在一次性容器里探针会记为不可达。该命令检查 Node 版本、Git、Linux 上的 `flock`、文本模型配置、管理员凭据与 HTTP 探针，存在失败项时返回退出码 1；警告项不影响退出码。

## 4. 环境变量

| 变量 | 容器内取值 | 说明 |
| --- | --- | --- |
| `PI_WORKSPACE_HOST` | `0.0.0.0` | 监听地址，只接受 IP 字面量。默认 `127.0.0.1`；容器部署必须放开。 |
| `PI_WORKSPACE_PORT` | `3000` | 监听端口，整数 0–65535。改端口需同步修改 `deploy/Caddyfile` 的转发目标 `api:3000`。 |
| `PI_WORKSPACE_ORIGIN` | `https://$PI_WORKSPACE_DOMAIN` | 浏览器实际访问地址，协议、主机、端口都必须完全一致，且不带末尾斜杠。 |
| `PI_WORKSPACE_DATA_DIR` | `/var/lib/pi-workspace` | 数据目录，对应宿主 `./data` 挂载。初始化与启动必须使用同一目录。 |
| `PI_WORKSPACE_SHUTDOWN_GRACE_MS` | 未设置（默认 `5000`） | 关闭宽限期，整数 0–60000。必须小于 Compose 的 `stop_grace_period`（当前 `40s`）。 |
| `PI_TEXT_MODEL_PROVIDER` | 来自 `.env` | 文本模型 provider，必须是 SDK 内置目录中的值。 |
| `PI_TEXT_MODEL_MODEL` | 来自 `.env` | 文本模型 id，必须是 SDK 内置目录中的值。 |
| `PI_TEXT_MODEL_API_KEY` | 来自 `.env` | 模型 API Key，只接受字面量。 |

以下三项只影响 Compose 对容器的资源限制，不进入应用进程环境：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PI_WORKSPACE_MEM_LIMIT` | `4g` | `api` 容器的内存上限。`/tmp` 与 `/home/pi` 的 tmpfs 占用也计入该上限。 |
| `PI_WORKSPACE_CPUS` | `2.0` | `api` 容器可用的 CPU 数量，小数可用。 |
| `PI_WORKSPACE_PIDS_LIMIT` | `1024` | `api` 容器的进程与线程总数上限。Agent 并发高时需上调，否则 fork 失败。 |

`127.0.0.1` 与 `localhost` 属于不同 Origin。浏览器用哪个地址访问，`PI_WORKSPACE_ORIGIN` 就必须写成哪个。

远端机器凭据不固定在镜像里：`remote-machines.json` 的 `passwordEnv` 指定变量名，变量值由部署方在 `api` 容器的环境中提供。Compose 只把 `environment` 中显式列出的变量传进容器，未列出的变量对容器不可见。

## 5. 反向代理

`compose.yaml` 默认使用 Caddy，配置在 `deploy/Caddyfile`。转发规则：

| 路径 | 目标 | 说明 |
| --- | --- | --- |
| `/api/*` | `api:3000` | 包含实时通道 `GET /api/v1/ws`。Caddy 原生透传 HTTP/1.1 Upgrade，不需要额外 WebSocket 配置。 |
| `/health`、`/ready` | `api:3000` | 探针，直接转发。 |
| 其余 | `/srv` | 命中文件直接返回，未命中回落 `index.html`，保证刷新深层路由可用。 |

证书与 ACME 状态保存在 `caddy_data`、`caddy_config` 卷中。清理这两个卷会导致重新签发证书并可能触发签发频率限制。

### 5.1 使用已有的 Nginx

`deploy/nginx.conf` 是等价配置，用于已有 Nginx 的宿主机或 nginx 容器。要点：

- 挂载到容器的 `/etc/nginx/nginx.conf`；在宿主机使用时替换系统 `nginx.conf`，并按实际情况修改 `access_log` / `error_log` 路径。
- `upstream` 名称 `api:3000` 对应 Compose 服务名，独立部署时改成实际地址。
- 静态产物目录与 Caddy 方案一致，都是 `/srv`，需要把 `apps/web/dist` 的内容放到该目录，例如挂载到 nginx 容器。
- 配置自带 443 `ssl` 站点与 80 端口跳转，需要把 `server_name`、`ssl_certificate`、`ssl_certificate_key` 改成实际域名与证书路径，例如 certbot 的 `/etc/letsencrypt/live/<域名>/fullchain.pem` 与 `privkey.pem`。证书续期由部署方的既有机制负责，本文件不申请证书。
- 站点只接受 HTTPS，因为服务端校验 Origin 时只允许 `https` 或指向 `127.0.0.1` 的 `http`。若在 Nginx 之前还有一层负载均衡，确认它转发 `Host` 且不改变浏览器看到的协议。
- WebSocket 依赖 `proxy_http_version 1.1` 与 `Upgrade` / `Connection` 头，`deploy/nginx.conf` 已包含；自行修改时不要删除。

## 6. 数据、备份与升级

`./data` 持久化以下内容：`app.sqlite`（含 WAL 与 SHM 文件）、`admin.credentials`、`sessions/`（Pi 原生会话）、`pi-agent/`（技能、扩展与 MCP 配置）、可选的 `remote-machines.json`（远端机器目录）。

- 手工复制时先停止 API 容器并确认进程已退出，再复制整个 `data/`。完整步骤、权限要求与一致性检查见 [`SECURITY.md`](SECURITY.md) 第 8 节。
- 备份包含管理员凭据与会话内容，按敏感数据保管；不要把备份目录挂进 `proxy` 容器。
- 仓库另提供 `backup` 与 `restore` 命令，参数以 `docker compose run --rm -i api node apps/server/src/cli.ts help` 的输出为准：`backup <targetDir>`、`restore <backupDir> <newDataDir>`。备份目录不要放在 `./workspaces`：该目录下的项目可以被登记为 Workspace，浏览器端因此获得文件读取能力，而备份含管理员凭据与会话内容。改用只属于备份的宿主目录 `./data-backups`（已被 `.gitignore` 的 `data-backup*/` 忽略），以一次性容器挂载到 `/backups`，不写进 `compose.yaml` 的长期挂载，也不挂给 `proxy` 或在应用里登记为 Workspace。
- 备份只覆盖 `data/`（`PI_WORKSPACE_DATA_DIR`）：`app.sqlite`（含 WAL 与 SHM）、`admin.credentials`、`sessions/`、`pi-agent/`、可选的 `remote-machines.json`。授权 Workspace 与 Git 仓库、部署环境变量，以及 `pi-agent/` 之外显式配置的扩展文件都在数据目录之外，需要另行备份，恢复后重新提供原配置；它不是整台机器或全部项目的一键恢复。
- 备份目标必须不存在，且不与数据目录重叠；恢复只写入全新的目录，不覆盖既有数据。备份通过数据锁与运行中的服务互斥：API 容器持锁时 `backup` 直接失败，不必等它退出再判断；`restore` 不接触现有数据目录，不获取该锁。复制拒绝符号链接与特殊文件；锁文件不进入备份，备份目录另写 `backup-manifest.json` 记录条目与校验和，恢复时不把清单与锁文件复制进新数据目录。镜像已安装 util-linux `flock`，宿主直接运行 `backup` 或依赖数据锁的命令时同样需要该命令。已在同一 Linux 宿主、绑定同一数据目录的两个容器间验证互斥；NFS/CIFS 与非 Linux 环境仍需单独验收。
- 示例（在仓库根目录执行）：先停止 API 容器并等它退出（释放离线数据锁），否则 `backup` 会得到 `DATA_LOCK_BUSY`；一次性容器只挂载 `./data-backups`，目标都放在 `/backups` 下：

  ```bash
  mkdir -p data-backups
  sudo chown 10001:10001 data-backups
  sudo chmod 700 data-backups
  docker compose stop api
  docker compose run --rm -i \
    -v "$PWD/data-backups:/backups" \
    api node apps/server/src/cli.ts backup /backups/data-backup-20261213
  docker compose run --rm -i \
    -v "$PWD/data-backups:/backups" \
    api node apps/server/src/cli.ts restore /backups/data-backup-20261213 /backups/data-restored
  docker compose up -d api
  ```

  挂载只对本次一次性容器生效；命令结束后恢复 API 容器。`restore` 只创建并写入新的数据目录（示例为 `/backups/data-restored`），不会替换现有 `data/`：核对结果后由部署方单独操作，保持属主 `10001`、权限 `0700`。确认无需回滚后按敏感数据清理 `./data-backups` 中的副本。
- 升级：`git pull` 后执行 `docker compose build && docker compose up -d`。`data/` 与 Caddy 卷不被重建影响；启动时会先执行数据库迁移，再监听端口。
- 目录权限不由应用自动修正：已存在的目录保持原权限，`data/` 应为 `0700`，`app.sqlite` 与管理员凭据应为 `0600`。

### 6.1 远端机器（P6）

要从本机切换到其他 Pi Workspace 实例，在该实例的 `data/` 放入 `remote-machines.json`（宿主机 `./data/remote-machines.json`，容器内 `/var/lib/pi-workspace/remote-machines.json`）：

```json
{
  "version": 1,
  "machines": [
    {
      "id": "vps-1",
      "name": "VPS",
      "origin": "https://pi-vps.example.com",
      "passwordEnv": "PI_REMOTE_VPS_PASSWORD"
    }
  ]
}
```

- 最多 8 台；`origin` 必须是 HTTPS 的规范 origin（无路径与末尾斜杠），或 `127.0.0.1`、`::1` 回环上的 HTTP；`localhost` 不被接受。`id` 唯一且不能为 `local`。
- `passwordEnv` 只写变量名，必须与 `api` 容器环境中的变量完全一致（大写字母、数字与下划线，以 `PI_REMOTE_` 开头）。密码正文不写入配置文件、镜像或仓库；修改环境变量后重建容器生效，目录项修改需重启服务。
- 配置在启动时读取一次，缺失等同未配置，非法会使容器启动失败。机器目录不探测远端在线状态。
- 代理需要 `api` 容器能访问远端 origin；远端实例同样要配置可用的 TLS 与管理员凭据。跨机器真实环境尚未验证。

## 7. 停止与优雅关闭

```bash
docker compose stop api     # 只停 API，保留反向代理
docker compose down         # 停止并删除容器，卷与 ./data 保留
```

`api` 容器内以 PID 1 之外的 init 进程接管子进程回收，服务进程处理 `SIGTERM`、`SIGINT` 并执行关闭流程。收到信号后先停止新任务派发并拒绝新 Prompt，`queued` 任务保留给下次启动；在途执行按 `PI_WORKSPACE_SHUTDOWN_GRACE_MS` 收敛，无法完成的执行记为 `interrupted`，随后释放数据锁。Compose 在 `stop_grace_period`（`40s`）之后才发送 `SIGKILL`，应用自身的宽限期默认 `5000ms`。

强制结束（`SIGKILL`、断电、宿主重启）不会留下可继续执行的运行状态：下次启动会把数据库里残留的 `running` 会话与任务标记为 `interrupted`。浏览器断线不会触发关闭，重新连接后继续订阅。

不要用 `docker kill` 停止 API 容器，该命令跳过宽限期。

## 8. 故障排查

| 现象 | 检查 | 判定依据 |
| --- | --- | --- |
| 浏览器无法访问或返回 502 | `docker compose ps`、`docker compose logs proxy` | `api` 未处于 `healthy`，或代理目标地址写错。 |
| `proxy` 日志报 `connection refused` | `docker compose exec api node -e "console.log(process.env.PI_WORKSPACE_HOST)"` | 未设置 `PI_WORKSPACE_HOST=0.0.0.0`，API 仍只监听回环。 |
| `api` 启动后立即退出 | `docker compose logs api` | 日志为 `Pi Workspace setup failed`：管理员凭据未初始化、端口或 Origin 非法、文本模型三项只提供了部分之一。 |
| 登录被拒绝并提示 Origin 不匹配 | 对比浏览器地址栏与 `PI_WORKSPACE_ORIGIN` | 协议、端口、`127.0.0.1` 与 `localhost` 任一不同即不匹配；该变量只在启动时读取。 |
| `/health` 返回 200 但页面空白 | `docker compose exec proxy ls /srv` | 静态产物未进入镜像或未挂载，检查 `apps/web/dist` 是否构建成功。 |
| `/ready` 返回 503 | `docker compose logs api`、`doctor` 输出 | 文本模型未配置，或 SQLite 不可用。未配置模型属于预期状态，不是容器故障。 |
| 实时事件不更新但页面可操作 | 浏览器开发者工具的 WebSocket 状态、`proxy` 日志 | 反向代理没有透传 `Upgrade`，或 Origin 校验失败导致连接被拒。 |
| 初始化或写入报权限错误 | `ls -ld data workspaces` | 宿主目录属主不是 `10001`，或 `data` 权限不是 `0700`。 |
| 证书申请失败 | `docker compose logs proxy`、域名解析、80/443 可达性 | 域名未指向本机，或 80/443 被占用、被防火墙拦截。 |

## 9. 安全边界

容器化后仍要明确以下几点，避免误判隔离强度：

### 9.1 容器执行约束

`api` 容器当前启用的约束（见 `compose.yaml`）：

- `read_only: true`：根文件系统只读。可写位置只有 `./data`、`./workspaces` 两个挂载与 `/tmp`、`/home/pi` 两个 tmpfs。
- `cap_drop: [ALL]`：不保留任何 Linux capability，`no-new-privileges` 同时禁止提权。
- `pids_limit`、`mem_limit`、`cpus`：限制进程数、内存与 CPU，默认值见第 4 节。
- 不挂载 Docker socket，不发布 API 端口，不使用 `privileged`。

这些约束作用在整个容器上：容器内的 SDK、Git 子进程与 PTY 会话共享同一套限制、同一个用户（UID 10001）与同一份可写目录，没有会话之间的隔离。

### 9.2 明确的暴露范围

- 挂载的 `./data` 与 `./workspaces`：容器内进程对这两个目录有完整读写权限，`workspaces/` 中的仓库代码可在容器内执行。
- Provider 凭据：`PI_TEXT_MODEL_API_KEY` 以环境变量形式进入容器，容器内进程可读；能读取容器配置的本机用户也可读。
- 网络：`api` 容器可访问容器网络与外部网络。这不是出站流量限制。

### 9.3 不能据此宣称的结论

- 容器内仍是服务用户权限下的真实代码执行能力。Agent、终端与 Git 钩子都按该用户身份运行，登记为工作区的路径等于把该路径的读写与执行权限交给能登录应用的人。
- 该形态限制的是可见文件系统、能力位与资源用量，不是恶意代码沙箱。不可信仓库不应依赖本配置获得隔离保证；需要更强边界时使用独立低权限用户、独立主机或后续的隔离执行能力。
- 已在真实 Docker 环境中验证登录、创建会话、SDK 执行、PTY 与 Git 提交，并核对只读根、`cap_drop: ALL`、`no-new-privileges`、tmpfs 和 cgroup 上限。该结果覆盖本次测试负载；部署到新主机时仍按第 8 节检查配置与实际行为。

## 10. 已验证与未验证

| 项目 | 方式 | 结果 |
| --- | --- | --- |
| `deploy/Caddyfile` | `caddy validate --config deploy/Caddyfile --adapter caddyfile`（Caddy 2.11.9） | 配置有效，`caddy fmt` 已格式化 |
| `deploy/nginx.conf` | `nginx -t`（nginx 1.24，上游名改为 `127.0.0.1:3000`、证书路径改为自签证书后） | 语法有效；`http2 on;` 需 nginx 1.25.1 及以上，已改用注释说明 |
| `compose.yaml` | YAML 解析，检查服务、端口、卷、健康检查、tmpfs、`cap_drop`、资源限制结构 | 结构有效；健康检查命令按字符串校验，未再被解析成映射 |
| 基础镜像标签 | `node:24.23.0-bookworm-slim`、`caddy:2.11.9-alpine` 在 Docker Hub 存在 | 存在 |
| P5 CLI `doctor` / `init-admin` | 容器中通过标准输入初始化管理员，再执行 `doctor` | 通过；Node、Git、flock、模型配置、管理员凭据、health、ready 共 7 项正常 |
| P5 CLI `backup` / `restore` | API 运行时尝试跨容器备份，再停 API 离线备份并恢复到新目录 | 通过；运行时返回 `DATA_LOCK_BUSY`，停止后备份成功且锁 inode 保留；恢复文件的大小、SHA-256 与属主核对通过 |
| 镜像构建 | 分别构建 `server` 与 `web` 目标 | 通过；低磁盘环境下将 server 压缩导出、回收本轮中间层后导入，web 直接构建 |
| 容器运行与登录 | 独立 Compose 项目，Caddy 本地 CA，回环高端口 HTTPS | 通过；可信 TLS 登录、health/ready 及生产 HTML/JavaScript 资源均可访问 |
| 反向代理转发 `/api/v1/ws` | 经 WSS 发送真实 Prompt 与终端命令 | 通过；收到完整 SDK 回复与终态，统计记录 100 输入、20 输出、总计 120 tokens |
| 只读根文件系统下的终端与 Git | 在 `api` 容器中创建 PTY，由终端写文件并经 Git API 提交 | 通过；终端输出标记由命令实际生成，提交后路径不再出现在变更清单 |
| 容器执行约束核对 | 读取运行进程、文件系统与 cgroup 状态，并尝试写入根文件系统 | 通过；UID 10001，能力位为零，`no-new-privileges` 生效，根目录写入返回 `EROFS`，tmpfs 可写，无 Docker socket；本次设置内存 1 GiB、CPU 1 核、进程数 512 |
| 远端机器目录与代理 | 同机回环上的两个真实 `main.ts` 实例，经 `/api/v1/machines`、`/proxy/*`、`/proxy/ws` 验证真实 Pi SDK 执行 | 集成测试 1 项通过，覆盖文件读取、会话创建、断线续跑、重连去重与登出后的连接关闭。远端转发的 HTTPS、跨宿主机网络和双 API 容器转发仍未实测 |
| 任务与工作流界面 | [任务浏览器用例](../e2e/p6-tasks.spec.mjs)，真实服务、Pi SDK、本地测试 Provider 与 Chromium | 1 项通过，覆盖双工作树并发、同会话串行、取消、顺序工作流、深链恢复、统计和 390px 布局 |
| 机器切换界面 | [机器浏览器用例](../e2e/p6-machines.spec.mjs)，同机两个真实实例与 Chromium | 1 项通过，覆盖代理三条实时通道、Prompt、PTY、迟到请求、刷新恢复、200 字符机器名及 390px 键盘往返切换 |

本次容器环境为 Ubuntu 24.04、Docker Engine 29.10.2、Compose 5.8.1，使用本地测试 Provider 与 Caddy 本地 CA。备份恢复后从新目录启动服务，原会话及两条历史消息可读，新的 Prompt、PTY、Git 提交和统计再次通过。公网证书、跨宿主机远端转发、NFS/CIFS、非 Linux 与虚拟机执行仍未实测。未验证项不得视为通过；部署到新主机时，按第 3 节顺序执行，并以第 3.6 节与第 8 节的结果作为验收依据。
