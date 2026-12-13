# Pi Workspace 生产镜像。同一 Dockerfile 提供两个最终目标，对应两个容器角色：
#   server：Node API（含 node-pty 原生模块），以非 root 用户运行。
#           默认只监听 127.0.0.1；容器部署由 PI_WORKSPACE_HOST 放开到容器内全部接口。
#           server 镜像只含生产依赖；前端构建在独立的 build-web 阶段完成，只服务于 web 目标。
#   web：Caddy 加 apps/web 静态产物，是唯一对外入口，把 /api、/health、/ready 转发给 API。
# 版本与仓库锁文件一致：Node 24.23.0（.nvmrc、engines）、pnpm 12.26.0（packageManager）。
# 构建与启动见 docs/DEPLOYMENT.md。

# ---------------------------------------------------------------------------
# 公共基础阶段：运行时工具链与源码。
# 生产依赖与前端构建从这里各自分支，互不继承对方的 node_modules，
# 避免 build-web 把整份生产依赖再复制一层。
# 本镜像使用 bookworm（glibc）基础镜像，原生模块（node-pty、@libsql/client 的本机绑定）
# 就在该环境中编译，并在同一环境运行。
# ---------------------------------------------------------------------------
FROM node:24.23.0-bookworm-slim AS base

ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH

# node-pty 1.1.0 不发布 linux 预编译产物，安装时由 node-gyp 从源码编译，
# 因此这里必须有 python3、make、g++；构建阶段的工具链不进入最终镜像。
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global pnpm@12.26.0

WORKDIR /app

# 整仓复制后再安装：pnpm 的 workspace 链接与 allowBuilds（pnpm-workspace.yaml）都依赖完整目录结构。
# 因此任何源码改动都会让这一层缓存失效并重新安装依赖，没有依赖清单缓存层。
COPY . .

# ---------------------------------------------------------------------------
# 生产依赖分支：只装 dependencies，作为 server 运行镜像的来源。
# ---------------------------------------------------------------------------
FROM base AS build

# --prod 跳过 devDependencies：运行镜像不需要 typescript、vite、vitest 等，仅保留可执行依赖。
# store 与 node-gyp 头文件用本阶段的临时目录，并在同一个 RUN 内删除：node_modules 里是硬链接，
# 删除 store 只移除另外的目录项，不减少已链接的文件，运行期不依赖 store。
RUN pnpm install --prod --frozen-lockfile --store-dir=/tmp/pnpm-store \
  && rm -rf /tmp/pnpm-store /root/.cache/node-gyp

# ---------------------------------------------------------------------------
# 前端构建分支：从 base 分支（不含 build 的生产依赖），安装完整依赖并产出 apps/web/dist。
# 只有 web 目标依赖该阶段；构建 server 镜像不再触发前端构建，避免无谓的峰值内存与时间。
# ---------------------------------------------------------------------------
FROM base AS build-web

# --no-prod 即安装开发依赖（pnpm 文档：布尔标志可用 no- 前缀取反）。
# 本分支独立于 build，不共享对方的 node_modules，因此这里完整安装一遍；
# 仍用本阶段的临时 store 并在同一个 RUN 内清理，使中间产物不随层进入交付镜像。
RUN pnpm install --no-prod --frozen-lockfile --store-dir=/tmp/pnpm-store \
  && pnpm build \
  && rm -rf /tmp/pnpm-store /root/.cache/node-gyp

# ---------------------------------------------------------------------------
# 运行阶段：API（只含生产依赖）。
# ---------------------------------------------------------------------------
FROM node:24.23.0-bookworm-slim AS server

# 服务端以参数数组调用系统 Git；bash 可供 PTY 显式选择（未设置 SHELL 时终端回落到 /bin/sh）。
# util-linux 提供 flock：备份与数据锁需要在容器间互斥，该依赖已用于数据锁。
# 该包可能已随基础镜像存在，显式写出是为了让运行期契约可核对。
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git bash util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 10001 --create-home --shell /bin/bash pi

ENV NODE_ENV=production \
  HOME=/home/pi \
  PI_WORKSPACE_DATA_DIR=/var/lib/pi-workspace

WORKDIR /app

# 整个 /app 一起复制：pnpm 的 node_modules 内部全是相对符号链接，必须保持原有目录结构。
COPY --from=build --chown=pi:pi /app /app

# 数据目录归运行用户所有；应用自身按 0700 创建子目录，已存在目录不会被自动改权限。
RUN mkdir -p "$PI_WORKSPACE_DATA_DIR" \
  && chown pi:pi "$PI_WORKSPACE_DATA_DIR" \
  && chmod 700 "$PI_WORKSPACE_DATA_DIR"

# node-pty 与 Agent Shell 是高权限能力，服务进程不得以 root 身份运行。
USER pi

EXPOSE 3000

# 直接执行 TypeScript 入口：Node 24 内置类型剥离，仓库没有服务端编译产物。
CMD ["node", "apps/server/src/main.ts"]

# ---------------------------------------------------------------------------
# 运行阶段：Web 入口（Caddy）。
# 官方镜像默认以 root 启动，用于绑定 80/443 并写入 /data 下的证书。
# 该容器不挂载 Docker socket，也不执行仓库代码。
# ---------------------------------------------------------------------------
FROM caddy:2.11.9-alpine AS web

COPY --from=build-web /app/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
