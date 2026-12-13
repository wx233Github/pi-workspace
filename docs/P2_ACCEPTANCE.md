# P2 Files 与 Git 验收记录

## 交付范围

- 文件树、文本查看与文件名搜索使用已授权 Workspace；文件访问从文件系统根目录逐级持有目录句柄，拒绝祖先和路径分量符号链接绕过。
- Git 状态、工作区与暂存区差异、提交、创建/切换分支均经共享契约和受限 Git 子进程实现。
- Worktree 支持列举、创建、删除；Git 写操作与 Worktree 写操作共用一个 `RepoWriteQueue` 实例，并以规范化 `commonDir` 为互斥键。
- 文件变更监听使用有界的非递归逐目录 watcher；Workspace 实时事件独立于 Session 流，浏览器断线后按 epoch 与序号恢复或取快照。
- Inspector 接入文件、Git、提交/分支和 Worktree 面板；工作区变更通知触发状态重取，并在根失效或 watcher 错误后重连取得新快照。
- 沿用桌面三栏、移动端底部抽屉与既有语义 Token。

## 定向验证

所有验证均按本阶段相关文件或行为筛选；未运行全量测试。

| 范围 | 命令或验证 | 结果 |
|---|---|---|
| Files HTTP | `pnpm --filter @pi-workspace/server exec vitest run test/workspace-files.test.mjs test/files-http.test.mjs` | 63 项通过（原文件访问 41 项 + HTTP 22 项） |
| 安全目录创建 | `pnpm --filter @pi-workspace/server exec vitest run test/workspace-files.test.mjs -t '创建|createDirectoryStrict'` | 7 项通过；覆盖祖先替换、目标链接和句柄清理 |
| Git 只读 | `pnpm --filter @pi-workspace/server exec vitest run test/git-http.test.mjs` | 31 项通过 |
| Git 写入与队列 | `pnpm --filter @pi-workspace/server exec vitest run test/repo-write-queue.test.mjs test/git-write.test.mjs` | 40 项通过 |
| 提交失败映射 | `pnpm --filter @pi-workspace/server exec vitest run test/git-write.test.mjs -t 'commitFailureError|超时优先'` | 2 项通过，覆盖超时、输出截断、冲突与 intent-to-add 提示 |
| Worktree 与 Git CLI | `pnpm --filter @pi-workspace/server exec vitest run test/worktree-http.test.mjs test/git-cli.test.mjs` | 38 项通过 |
| Worktree 外链防护 | `pnpm --filter @pi-workspace/server exec vitest run test/worktree-http.test.mjs -t '登记路径被换成外部仓库链接'` | 1 项通过；外部 clean-filter 探针未执行，登记记录保留 |
| 工作区监听 | `pnpm --filter @pi-workspace/server exec vitest run test/file-watch.test.mjs test/realtime-workspace.test.mjs` | 53 项通过，覆盖并发订阅、重扫预算、断线 snapshot 和目录重建 |
| 浏览器监听控制器与面板 | `pnpm --filter @pi-workspace/web exec vitest run test/git-panel.test.mjs test/workspace-connection.test.mjs` | 37 项通过 |
| Web 定向套件 | `pnpm --filter @pi-workspace/web exec vitest run test/git-panel.test.mjs test/git-changes.test.mjs test/file-tree.test.mjs test/workspace-api.test.mjs test/workspace-connection.test.mjs` | 81 项通过 |
| 类型与 lint | `pnpm --filter @pi-workspace/server typecheck`、`pnpm --filter @pi-workspace/web typecheck`、针对 P2 改动文件运行 ESLint | 通过 |
| 生产启动链路 | `pnpm --filter @pi-workspace/server exec vitest run test/startup.test.mjs -t '真实启动进程走通'` | 1 项通过，覆盖真实进程中的分支、提交、Worktree 创建/列举/删除及切换 |
| 生产路由认证 | `pnpm --filter @pi-workspace/server exec vitest run test/startup.test.mjs -t '六条路由，且认证与 Origin 生效'` | 1 项通过，未认证请求为 401，Origin 不匹配为 403 |
| P2 只读浏览器 | `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/root/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome pnpm test:e2e --grep 'P2'` | 4 项通过：文件浏览/搜索、双方向 diff、迟到响应隔离、窄屏抽屉滚动与焦点 |
| P2 写入浏览器 | `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/root/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome pnpm exec playwright test --config e2e/playwright.config.mjs e2e/p2-write.spec.mjs` | 4 项通过：仅提交勾选路径、新建并切换分支、Worktree 创建与两步删除、外部修改自动刷新 |

`startup.test.mjs` 的两项真实启动用例曾在同一次筛选运行中有一项于管理员初始化阶段触发 10 秒 `spawnSync node ETIMEDOUT`，另一项完整链路通过。随后分别单独运行，两项都通过。超时原因未确认，因此不归因为负载，也不影响单项运行结果。

## 浏览器截图

- [桌面 Git 差异](../test-results/e2e/p2-git-diff-worktree.png)
- [窄屏 Git 差异](../test-results/e2e/p2-narrow-diff.png)
- [提交界面](../test-results/e2e/p2-write-commit.png)
- [分支界面](../test-results/e2e/p2-write-branch.png)
- [Worktree 创建后](../test-results/e2e/p2-write-worktree-created.png)
- [Worktree 删除后](../test-results/e2e/p2-write-worktree-removed.png)
- [文件变更自动刷新](../test-results/e2e/p2-write-watch-refresh.png)

## 已知边界

- 文件描述符固定目录 inode，不固定其祖先关系。实测同权限进程把 `.worktrees` 目录移出仓库后，Git 写入会到达被移动的 inode；服务端随后检测路径偏离，返回 `409 WORKTREE_PATH_REPLACED`，不登记该工作树。该机制不防护能够以服务进程同等权限直接移动目录的进程。
- fd 相对访问已在 Linux `/proc/self/fd` 环境实测；macOS `/dev/fd`、Windows 文件描述符能力及对应 Git 进程行为未实机验证。不支持安全访问的平台返回 `501 UNSUPPORTED_PLATFORM`，不降级到路径访问。
- Git hooks 与 clean/smudge filters 保留正常执行语义，其权限等同服务进程用户。执行不可信仓库代码时应使用独立低权限用户或容器/虚拟机隔离。
- 监听采用非递归逐目录 watcher，新增目录由事件触发重扫，默认合并窗口为 200 ms。运行中目录增长超过预算时停止监听并向客户端报告。

## 相关契约

- [HTTP API 规范](API_SPEC.md)
- [实时事件协议](EVENT_PROTOCOL.md)
- [安全规范](SECURITY.md)
