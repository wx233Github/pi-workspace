# 安全规范与威胁模型

## 1. 安全定位

Pi Workspace 是可执行代码和 Shell 命令的自托管开发工作站。任何能控制 Agent、终端或文件 API 的用户，都可能获得 Workspace 用户权限下的代码执行能力。

因此：
- 不把它当作普通只读聊天网站。
- 不默认暴露公网。
- 不把路径白名单描述为沙箱。
- 不在不可信代码上使用宿主机高权限凭证。

## 2. 威胁

- 未授权用户访问 Agent/Terminal。
- 跨站 WebSocket 劫持或 CSRF。
- 路径穿越、符号链接逃逸。
- 命令注入和环境变量泄漏。
- API Key、Cookie、SSH 凭证泄漏。
- 恶意仓库脚本在宿主机执行。
- 多个 Agent 同时修改同一工作目录。
- 事件重放泄露其他 Session 内容。
- 备份或日志包含敏感数据。

## 3. 网络默认值

- 默认 bind `127.0.0.1`。
- 仅允许用户显式配置监听地址。
- 远程部署要求 TLS 反向代理。
- 对反向代理信任头采用显式可信代理配置，不能盲信任任意 `X-Forwarded-*`。
- 登录接口实施速率限制。
- WebSocket 检查 Origin、身份和资源权限。

## 4. 身份与会话

- 首次启动创建管理员凭证或一次性初始化 Token。
- 密码使用成熟密码哈希算法及安全参数，不自行设计加密方案。
- Cookie：HttpOnly、SameSite，HTTPS 下 Secure。
- 状态变更请求实施 CSRF Token 或严格 Origin 校验。
- 支持注销和会话撤销。
- 不把 Token 放 URL、日志或前端持久化存储。

## 5. 文件系统

- 所有路径转换为 realpath 后再做授权判断。
- 拒绝路径穿越。
- 对符号链接进行目标路径检查。
- 文件读写仅允许访问已授权 Workspace。
- 禁止通过 API 任意访问 `/`、用户 home、`.ssh`、系统凭证目录。
- 项目目录登记限定应用 API 可访问的范围。Agent、工具和终端以服务进程用户权限运行，具备该用户的代码执行能力。包含 SSH 私钥、云凭证或系统目录的路径不应登记为项目。P6 已验证整服务容器部署中的 UID 10001、只读根文件系统、零能力位、`no-new-privileges` 和资源上限；同一容器中的会话共享服务用户与挂载目录。具体边界见 [`DEPLOYMENT.md`](DEPLOYMENT.md) 第 9 节。
- 上传文件限制大小、类型和目标目录。
- 删除操作需检查真实路径及关联关系。

### P2 文件访问与 Git 读取

文件目录列举、文本读取和文件名搜索要求有效管理员会话，并通过 Project.machineId 校验工作区归属。文件访问逐级持有目录文件描述符，以单个路径分量打开子节点，列举和元数据读取同样经持有的目录句柄完成。普通文件打开使用 `O_NOFOLLOW` 与 `O_NONBLOCK`，打开后通过句柄确认类型与大小。

文件访问依赖平台的文件描述符相对路径能力。运行时探测失败返回 `501 UNSUPPORTED_PLATFORM`。当前验证环境为 Linux，其他平台仍需实机验证。

Git 子进程使用参数数组、固定工作目录和受限环境。状态读取关闭 `core.fsmonitor`，差异读取关闭 external diff 和 textconv，路径匹配使用字面量语义。Git 目录、common-dir 和递归 alternates 对象库根据本机已授权 Workspace 集合检查，关联工作树的主仓库元数据也受此约束。alternates 文件上限为 64 KiB，累计条目上限为 64，超过上限返回 `REPOSITORY_METADATA_UNVERIFIABLE`。

仓库配置的 clean filter 可能在 `status` 和 `diff` 时执行宿主机命令，例如 Git LFS 的内容转换。管理员应在可信工作区使用这些能力，执行不可信仓库时使用独立低权限用户或容器隔离。

### P2 Git 写入与 Worktree

提交、创建分支、切换分支、创建与删除工作树属于改变仓库状态的操作，除有效管理员会话外还要求请求头 `Origin` 与配置的应用 Origin 严格相等，不匹配返回 `403 ORIGIN_FORBIDDEN`。同一仓库上的写操作经服务端写队列串行化，互斥键为仓库共享的 Git 目录，避免提交、切换与工作树创建并发争抢 `index.lock` 与 `worktrees` 元数据。

写调用沿用只读 Git 的受限环境与参数数组，并关闭 `core.fsmonitor`，路径一律按字面量匹配。hooks 按仓库自身配置解析并正常执行：不传 `--no-verify`，也不覆盖 `core.hooksPath`。提交因此可能执行仓库内的 `pre-commit` 等脚本，其权限等同服务进程用户，与 clean filter 相同的信任边界：可信工作区可直接使用，不可信仓库需要独立低权限用户或容器隔离。

服务端只对尚未被 Git 跟踪、且当前存在于工作区的路径登记 `--intent-to-add`，已跟踪路径由 `commit --only` 直接取工作区版本。提交失败后不回滚索引：回滚需要在 `index.lock` 释放后再次写索引，此时外部 Git 进程可能已经写入，回滚会覆盖这些改动，且无法可靠区分本服务登记的占位与用户正常暂存的空文件。保留占位并通过错误体的 `detail` 告知调用方，由下一次 `add` 覆盖。

工作树落点固定在授权主工作区内的 `.worktrees/<name>`。目标父容器 `.worktrees` 经文件描述符相对访问逐级 `O_NOFOLLOW` 打开并校验，任一分量被符号链接替换时打开失败而非跟随链接；目标目录名在该容器句柄上预检，已存在（含符号链接）即拒绝。Git 子进程经固定为 fd 3 的容器句柄访问落点，授权校验与写入使用同一个已打开目录对象。创建完成后服务端复核实际落点，容器在创建期间被移出原位导致落点偏离时返回 `409 WORKTREE_PATH_REPLACED` 并保留现场，不登记为可用工作树。目录名限定为单段。

文件描述符固定的是目录 inode 本身，不能阻止同权限进程在并发时 rename 该目录或其在文件系统中的位置；该校验覆盖的是符号链接替换把访问引向其他位置的情形。该边界与整套 Git 功能一致：能执行代码的服务进程用户及同权限进程本就可直接访问这些目录，因此工作树创建不提供针对同权限攻击者的隔离能力。linked worktree 元数据必须位于 `<主仓库>/.git/worktrees/<name>`，创建后由 `git worktree list` 复核。删除前检查关联 Session、未提交改动与 Git 记录；Git 已不再记录但目录仍在时保留现场，由人工核对后处理。

## 6. Shell 与 PTY

- 不拼接未经验证的用户输入到 shell 命令字符串。
- 优先使用 `spawn(file, args, { cwd, env })`。
- 终端是明确的高权限能力，应要求已认证用户和授权 Workspace。
- 环境变量采用最小允许列表；必要凭证不注入不相关进程。
- 记录启动、结束、退出码和 Workspace 关联，不记录秘密。
- 生产部署不应以 root 运行。
- 对不可信仓库执行构建脚本前，使用独立低权限用户或容器/虚拟机隔离。

## 7. Agent 与 Provider 凭证

- API Key 不返回浏览器。
- 不在错误栈、日志、事件 payload 中暴露 Credential。
- Pi 自身凭证存储沿用官方机制；应用不得私自复制凭证。
- 文件权限最小化。
- 若增加应用级密钥存储，使用成熟系统密钥库或经过审查的加密方案。

### P6 远端机器凭据与转发

可切换的远端实例写在 `<数据目录>/remote-machines.json`，文件只保存远端 origin 与凭据环境变量名，不保存密码正文。`passwordEnv` 只允许以 `PI_REMOTE_` 开头、其余字符为大写字母、数字与下划线，密码值由部署方在服务进程环境中提供，不进入配置文件、日志或镜像。配置按普通文件读取：拒绝符号链接、非普通文件与规范路径不一致，读取上限 64 KiB；非法配置使服务启动失败。

本机只做认证转发，远端执行自己的权限与路径检查。转发请求重新构造请求头，本地 Cookie、Authorization 与 Host 不进入远端请求；远端 `set-cookie`、其他响应头与异常原文不回浏览器，上游 4xx/5xx 只保留安全形态的 `error.code`。远端管理员会话 Cookie 只保存在本进程内存，同一机器的并发登录合并为一次，401 时最多重新登录一次。代理只接受白名单内的业务 API 首段与 JSON 请求体，认证、机器目录与实时升级不能经通配代理；实时连接只经独立的 `/proxy/ws` 路由，并在每次转发前复检本机登录态。

远端 Workspace、Pi 会话文件与相关数据保留在远端实例；本机只持有启动期读取的目录配置与内存中的远端会话 Cookie。能否访问远端 origin 取决于部署网络。

## 8. 数据、备份与权限

### 数据目录与权限

- 应用数据目录默认是项目根下的 `data/`，可用 `PI_WORKSPACE_DATA_DIR` 覆盖。目录内包含 `app.sqlite`（应用元数据）、`admin.credentials`（管理员密码哈希记录）、`sessions/`（Pi 原生 JSONL 会话文件）、可选的 `pi-agent/` 与 `remote-machines.json`。SQLite 使用 WAL 时可能同时存在 `app.sqlite-wal` 与 `app.sqlite-shm`。
- 数据目录锁文件固定为 `.data.lock`，只保存诊断元数据（进程、启动时间、随机 nonce），不含凭据。Linux 下由 util-linux `flock` 对已打开的文件描述符加锁：锁文件持久保留、从不 unlink，锁随持有进程的文件描述符关闭而释放。互斥前提是并发实例挂载同一数据目录、看到同一 inode。已在同一 Linux 宿主的两个容器间验证：API 持锁时，另一容器的备份返回 `DATA_LOCK_BUSY`；停止 API 后，备份成功且锁文件 inode 保持不变。备份按名字排除该文件，非 Linux 回退实现会在释放时删除锁文件。
- `admin.credentials` 由代码以 `0600` 写入，服务启动时若组或其他用户有权限会拒绝读取。`data/` 由 `init-admin` 创建时使用 `0700`，`sessions/` 由应用创建时使用 `0700`；已存在的目录不会被自动改权限，部署时应由目录属主或 root 执行 `chmod 700 data` 并核对既有目录。`app.sqlite` 及已有的 `app.sqlite-wal`、`app.sqlite-shm` 在 SQLite 打开前收紧为 `0600`，数据库目录新建时使用 `0700`。
- 删除 Project 不自动删除外部 Git 仓库或 Pi Session，除非用户明确确认。
- 日志设定保留期限并脱敏。

### 备份

备份前先停止服务端并等待进程退出，在停止状态下复制。备份必须包含整个 `data/` 目录；若关停后仍有 `-wal` 或 `-shm`，缺少它们会得到不一致副本。

```bash
# 先停止服务端，确认进程已退出
backup="data-backup-$(date +%Y%m%dT%H%M%S)"
cp -a data "$backup"
chmod 700 "$backup"
```

备份目录 `data-backup*/` 已加入 `.gitignore`，避免误提交。备份包含管理员凭据与 Pi 会话，按敏感数据保管；备份目录不得被 Web 静态服务公开。

`cp -a` 得到的是文件系统快照，不生成备份清单；`cli.ts backup` 会在备份目录额外写入 `backup-manifest.json` 供 `restore` 校验条目与校验和。手工副本不能直接用于 `restore`。

### 离线备份与恢复（P5）

`apps/server/src/cli.ts` 提供 `backup <targetDir>` 与 `restore <backupDir> <newDataDir>`。两者都要求副本一致。备份通过数据锁与运行中的服务互斥：服务持锁时命令直接失败，不产生半一致副本。恢复只写入全新目录，不获取该锁，也不触碰现有数据目录。

- 备份只覆盖应用数据目录（`PI_WORKSPACE_DATA_DIR` 或默认 `data/`）。授权 Workspace 与 Git 仓库、部署环境变量，以及 `pi-agent/` 之外显式配置的扩展文件都在数据目录之外，需要部署方单独备份，恢复后重新提供原配置；不能把它当作整台机器或全部项目的一键恢复。
- 备份与恢复都要求目标目录不存在，且目标与源目录不重叠。备份先在目标父目录内的 staging 目录完成复制、清单校验与 SQLite `integrity_check`，通过后原子发布；目标已存在时失败且不覆盖。
- 复制拒绝符号链接与特殊文件，不跟随链接。锁文件 `.data.lock` 不进入备份；备份目录额外写入 `backup-manifest.json`，记录每个条目的相对路径、类型、大小与 sha256，不含绝对路径。恢复时不把清单与锁文件复制进新数据目录。
- 恢复只创建并写入全新目录，写前校验清单版本、清单与备份树一致，并要求 `app.sqlite`、`admin.credentials` 与 `sessions/` 存在；复制后在新目录副本上再次执行完整性检查。任一步失败会删除新建目录，备份目录只读且不被修改。
- Linux 用 util-linux `flock` 对持久锁文件加锁，进程崩溃时由内核释放；非 Linux 回退到独占文件锁，陈旧锁不自动清理，需人工确认后删除。互斥依赖并发实例挂载同一数据目录、看到同一 inode；NFS/CIFS 的锁语义取决于服务端与挂载配置，本轮未验收。`start`、`init-admin` 与 `backup` 共用这把锁；`restore` 只写全新目录，不持源目录的锁。

### 任务、工作流与运行统计（P6）

任务与工作流接口只回传白名单字段：不含 `prompt`、任务与步骤的 `requestId` 以及本机路径；任务 `id` 对浏览器公开。会话归属按本机 Machine 校验，写接口要求严格的 Origin，未配置执行器时写接口返回 503。队列先落库再执行，取消按会话与 `requestId` 精确中止，不会退化为会话级中止；重启后残留的运行中任务标记为 `interrupted`。

运行资源统计只返回进程采样与本机已加载会话的累计用量，不返回路径、环境变量或机器标识。单个会话的累计用量包含压缩与 fork 继承的历史，跨会话不做合计；接口不提供写入能力。

### 完整性诊断

完整性诊断在副本上执行，原库保持不动。诊断副本按上一节备份的前提复制：先停止服务端并等待进程退出，在停止状态下复制，才能得到一致的 SQLite 与 `-wal`/`-shm` 副本。`@libsql/client` 没有只读连接选项，因此诊断只针对复制出的文件。系统不一定安装 `sqlite3` 命令行工具；以下命令使用 `apps/server` 已安装的 `@libsql/client`（0.15.15）。整个脚本放在子 shell 中执行，`set -eu` 只作用于这个块，不影响当前 shell。临时目录用带固定前缀 `pi-workspace-integrity.` 的 `mktemp -d` 创建；清理前核对本次记录的绝对路径、目录所有者与目录名前缀，只删除本次创建的这个目录。源库缺失、复制失败时脚本以非零状态中止，原库不受影响：

```bash
(
  set -eu
  src=data/app.sqlite
  test -s "$src" || { echo "source database missing: $src" >&2; exit 1; }
  prefix=pi-workspace-integrity.
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/${prefix}XXXXXXXX") || { echo "mktemp failed" >&2; exit 1; }
  case "$tmp" in
    /*/"$prefix"????????) ;;
    *) echo "unexpected temp path: $tmp" >&2; exit 1 ;;
  esac
  test -d "$tmp" && test -O "$tmp" || { echo "temp dir not owned by current user: $tmp" >&2; exit 1; }
  cleanup() {
    case "${tmp:-}" in
      /*/"$prefix"????????) ;;
      *) return 0 ;;
    esac
    if [ -d "$tmp" ] && [ ! -L "$tmp" ] && [ -O "$tmp" ]; then
      rm -rf -- "$tmp"
    fi
  }
  trap cleanup EXIT
  cp -a "$src" "$tmp"/ || { echo "copy failed: $src" >&2; exit 1; }
  for extra in "$src-wal" "$src-shm"; do
    if [ -e "$extra" ]; then
      cp -a "$extra" "$tmp"/ || { echo "copy failed: $extra" >&2; exit 1; }
    fi
  done
  test -s "$tmp/app.sqlite" || { echo "copied database is empty" >&2; exit 1; }
  (cd apps/server && node --input-type=module -e '
  import { createClient } from "@libsql/client";
  const db = createClient({ url: "file:" + process.argv[1] });
  const rows = (await db.execute("PRAGMA integrity_check")).rows;
  console.log(rows);
  db.close();
  ' "$tmp/app.sqlite")
)
```

若结果不是 `ok`，保留原 `data/` 不动，不要用恢复副本覆盖它；停应用后把原目录改名保留，从最近一次备份复制到新的 `data/` 并收紧权限，再启动检查 `/health`、`/ready` 与登录。SQLite 索引与 Pi 文件不一致时保留 Pi 原始文件，不自动重建会话。

## 9. 安全验收

P0：
- 默认 loopback bind。
- 未认证 HTTP/WS 请求被拒绝。
- WebSocket Origin 校验。
- API Key 不出现在响应和日志。
- Workspace 路径逃逸测试通过。
- 错误响应不泄漏敏感路径和环境变量。

P0 逐项验收见 [`P0_ACCEPTANCE.md`](P0_ACCEPTANCE.md)，P5/P6 容器及浏览器验收范围见 [`DEPLOYMENT.md`](DEPLOYMENT.md) 第 10 节；未执行或未复验的项不得标为通过。

VPS 正式公网部署前：
- TLS、认证、速率限制、备份恢复和权限审查全部完成。
