# P1 验收记录

## 交付范围

- 项目和 Session 支持名称搜索、按名称或最近更新时间排序，以及重命名。名称更新保存在应用数据库，Session 的 Pi 原生文件不受影响。
- 已保存对话和实时助手消息支持 Markdown 与代码块。原始 HTML 不执行，危险链接被过滤，图片以替代文字显示。
- 工具调用提供可展开的状态详情，显示工具名、状态和可用耗时。Steer 和 Follow-up 的服务端结果在会话提示区显示。
- 模型和 Thinking 等级显示服务端真实运行状态，未知时明确显示待确认。主题偏好保存在浏览器本地，导航支持 Ctrl/⌘K 搜索。
- 沿用桌面三栏和窄屏抽屉。项目与 Session 删除、Provider/Model 管理、Files/Git 和 Terminal 属于后续范围。

## 验证记录

- `pnpm lint`、`pnpm typecheck`、`pnpm build` 通过。构建报告前端主包压缩前约 514 kB，超过 Vite 默认的 500 kB 提示阈值。
- 服务端定向测试 `project-http.test.mjs`、`session-http.test.mjs`、`realtime-agent.test.mjs` 共 40 项通过。覆盖改名认证、Origin、名称校验、持久化及真实 Pi SDK 的本地假 Provider 执行路径。
- Web 定向测试 `chat-model.test.mjs`、`session-connection.test.mjs`、`request-guard.test.mjs`、`workspace-api.test.mjs` 共 88 项通过；修改请求代际机制后，`request-guard.test.mjs` 和 `workspace-api.test.mjs` 定向复跑共 15 项通过。
- Chromium 定向 E2E 的 P1 资源管理场景通过，覆盖改名、搜索排序、主题刷新恢复、Markdown 及危险内容、窄屏搜索快捷键和输入区可见性。使用项目配置支持的本机缓存 Chromium 1243。
- Chromium 定向 E2E 的视觉审查、运行中指令和工具事件共 3 项通过，P0 主流程在更新主题偏好的存储断言后通过。已查看桌面深色、桌面浅色及移动抽屉截图。

## 验证限制

- 窄屏用例使用浏览器视口模拟，尚未在真实移动设备上验证系统虚拟键盘弹出和收起行为。
- 工具事件 E2E 使用真实 Pi SDK、本地假 Provider 和无副作用探针工具。生产会话仍使用空工具列表。
- 项目搜索目前会加载各项目下的 Workspace 和 Session 列表，项目数量较大时的性能尚未测量。
- 本仓库尚无 Git 提交，现有文件均显示为未跟踪，常规 Git diff 无法单独区分本轮与此前的文件内容。
