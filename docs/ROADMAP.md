# 产品路线图

## P0 — 架构验证与基础运行时

交付：
- Monorepo 和基础工程
- Fastify 服务、React UI
- SQLite 与迁移
- Pi SDK Adapter
- Session 创建/加载/恢复验证
- Prompt / Steer / Follow-up / Abort
- 标准事件映射
- WebSocket 实时通信
- 浏览器断线后 Agent 继续运行
- 最小 App Shell 和聊天界面
- 安全基线

完成标准：浏览器可创建 Session、发送 Prompt、接收实时事件；刷新/断线后恢复显示；浏览器断开不终止 Agent；服务重启后可恢复历史上下文并正确标记中断任务。

## P1 — 核心 Workspace

- 项目和 Session 管理完善
- 消息渲染与工具调用卡片
- 模型/Thinking 状态
- Prompt 队列和操作控制
- 快捷键、主题和响应式布局

## P2 — Files 与 Git

- 文件树、查看、搜索
- 文件变更监听
- Git status/diff/commit/branch
- Diff Review
- Worktree 管理

## P3 — Terminal

- node-pty
- xterm.js
- 多终端
- PTY resize/input/output
- 后台进程管理
- 权限与环境变量隔离

## P4 — Pi Ecosystem

- Provider/Model 管理
- Credential 状态管理
- Skills
- Extensions
- MCP
- Extension UI 交互适配
- Session Fork/Branch 和上下文信息

## P5 — 部署与恢复

- Local/VPS 安装和启动
- CLI 管理命令
- Docker
- Caddy/Nginx 示例
- TLS/认证/备份恢复
- Health/doctor
- graceful shutdown

## P6 — 高级能力

- 多 Agent 并行
- Task Queue
- 多 Worktree 协作
- Machine 管理
- Remote Runtime
- 成本与资源统计
- 自动化工作流
- 容器/虚拟机隔离执行

## 排序原则

P0/P1 验证 Agent 生命周期与交互闭环；P2/P3 才扩展完整开发工具；P4 复用 Pi 生态；P5 固化部署；P6 再引入多 Agent 和多机器复杂度。
