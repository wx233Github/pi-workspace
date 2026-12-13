# UI 设计基线

## 1. 产品气质

参考 Codex 的专业开发工具体验，不复制其品牌资产或具体界面实现。

关键词：
- Calm
- Dense but readable
- Developer-first
- Neutral
- Keyboard-friendly
- Responsive

避免：
- 大面积渐变和营销式 Hero
- 过多悬浮卡片
- 每条消息都包成独立大卡片
- 夸张圆角
- 无意义动画
- 过度彩色状态标签

## 2. 主布局

桌面端：
- 左侧 Navigation：Projects、Sessions、Tasks、Worktrees、Settings。
- 中央 Workspace：对话、Thinking、Tool Calls、结果、Prompt Composer。
- 右侧 Inspector：Changes、Files、Terminal、Git、Context、Session Info。

左右面板可折叠和调整宽度。主内容区优先保证可读性。

移动端：
- 不缩小三栏桌面布局。
- 左侧导航改为抽屉或独立页面。
- Inspector 改为底部面板/全屏子页。
- Prompt Composer 固定在安全区域内。
- 终端支持横向滚动和可调整高度。

## 3. 页面信息架构

- Home：最近项目、活跃 Session、任务状态。
- Workspace：核心工作界面。
- Projects：项目注册与管理。
- Sessions：历史会话。
- Tasks：任务状态与队列（后续阶段完善）。
- Worktrees：Git Worktree（P2）。
- Models：Provider/Model（P4）。
- Skills / Extensions / MCP：Pi 生态管理（P4）。
- Settings：外观、服务、安全、数据目录。

## 4. Workspace 组件

中央区域：
- MessageList
- UserMessage
- AssistantMessage
- ThinkingBlock
- ToolCallCard
- ToolResult
- DiffSummary
- Todo/Progress
- PromptComposer
- ModelSelector
- ThinkingLevelSelector
- Abort/Steer/Follow-up controls

右侧 Inspector：
- Changes
- FileTree
- Terminal
- GitStatus
- ContextUsage
- SessionMetadata

工具调用必须能区分 queued/running/succeeded/failed/aborted。Thinking 是否展示由 Pi 实际事件和用户设置决定，不得伪造。

## 5. Design Tokens

所有视觉值集中定义 CSS variables / Tailwind theme：
- colors: background, surface, elevated, border, foreground, muted, accent, danger, success, warning
- typography: font family, size scale, line-height, weight
- spacing: 4px 基础倍数
- radius: small / medium / large
- shadows: minimal
- motion: duration / easing

默认深色主题，同时支持完整浅色主题。颜色不能散落硬编码在业务组件中。

## 6. 可访问性与交互

- 所有图标按钮有 tooltip 和 accessible name。
- 键盘可操作所有核心流程。
- 焦点状态清晰。
- 状态不仅依赖颜色表达。
- 长代码、长工具输出可折叠。
- 流式消息避免每个 token 导致整个页面重排；使用局部状态和批量渲染策略。
- 对长会话使用虚拟列表前先评估滚动锚点和流式更新行为。

## 7. P0 UI 范围

只实现：
- App Shell
- Project/Workspace 选择器的最小版本
- Session 列表
- Chat Message List
- Tool Event 展示
- Prompt Composer
- Model 状态显示
- 连接状态与错误提示

完整文件树、Diff、终端、MCP 管理不属于 P0。
