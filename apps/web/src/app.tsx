/**
 * Pi Workspace 最小可用界面（P0.6）。
 *
 * 组织方式：
 * - 认证层：启动先查管理员会话，未登录显示登录表单；密码只存在于表单状态，提交后立即清空。
 * - 资源层：项目 → 工作区 → 会话三级资源树，每层请求都带 AbortSignal 与代际校验，
 *   迟到响应不会覆盖已切换的项目或会话。
 * - 会话层：每个选中会话一个 {@link SessionConnection}，连接状态与运行状态分开呈现。
 *
 * 来源边界：HTTP 持久历史与实时增量没有共同水位（`merge: 'unknown'`），界面把两者
 * 分区展示并给出可见提示；「刷新」只重读持久历史，不重新打开连接。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';
import type { ExtensionUiNotify, ExtensionUiRequest, ExtensionUiResponse } from '@pi-workspace/protocol';
import {
  initialView,
  viewReducer,
  type LiveTool,
  type PromptUiStatus,
  type RuntimeState,
  type RuntimeStatus,
  type ChatMessage,
  type SessionView,
  type TimelineEntry,
} from './chat-model.ts';
import {
  SessionConnection,
  type ConnectionState,
  type ExtensionUiRespondOutcome,
  type QueueOutcome,
  type ServerEvent,
} from './session-connection.ts';
import { createKeyedSequence } from './request-guard.ts';
import {
  countChanges,
  defaultStaged,
  hasStaged,
  hasUnstaged,
  sameDiffTarget,
  toChangeRows,
  toDiffLines,
  type ChangeRow,
  type DiffTarget,
} from './git-changes.ts';
import {
  breadcrumbs,
  formatSize,
  joinPath,
  kindLabel,
  parentPath,
  searchNote,
  sortEntries,
} from './file-tree.ts';
import { WorkspaceConnection, type WorkspaceConnectionStatus } from './workspace-connection.ts';
import { TerminalPanel } from './terminal-panel.tsx';
import { ExtensionUiPanel } from './extension-ui-panel.tsx';
import { TaskPanel } from './task-panel.tsx';
import { WorkflowPanel, type WorkflowSessionOption } from './workflow-panel.tsx';
import { RuntimeStatsPanel } from './runtime-stats-panel.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './components/ui/collapsible.tsx';
import ReactMarkdown from 'react-markdown';
import {
  isValidMachineId,
  WorkspaceApi,
  WorkspaceApiError,
  type FileContentResult,
  type FileListingResult,
  type FileSearchResult,
  type GitDiff,
  type GitStatus,
  type MachineSummary,
  type ModelCatalog,
  type Project,
  type ResourceCatalog,
  type ResourceKind,
  type ResourceSummary,
  type Session,
  type SessionForkEntry,
  type Workspace,
  type Worktree,
} from './workspace-api.ts';
import { LOCAL_MACHINE_CATALOG_ID } from '@pi-workspace/shared';

/** 历史分页大小，与服务端默认上限保持一致。 */
const PAGE_LIMIT = 50;
/** 会话 ID 查询参数名（只存不透明 ID）。 */
const SESSION_PARAM = 'session';
/** 地址栏里的机器参数；本机不写该参数，保持旧链接原样。 */
const MACHINE_PARAM = 'machine';
const THEME_STORAGE_KEY = 'pi-workspace-theme';

function readThemePreference(): 'dark' | 'light' {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function MarkdownBody(props: { content: string }): React.JSX.Element {
  return (
    <div className="msg-body markdown-body">
      <ReactMarkdown components={{
        a: ({ node: _node, ...anchorProps }) => <a {...anchorProps} target="_blank" rel="noreferrer noopener" />,
        img: ({ alt }) => <span className="markdown-image-alt">{alt ? `[图片：${alt}]` : '[图片]'}</span>,
      }}>
        {props.content}
      </ReactMarkdown>
    </div>
  );
}

type Selection = {
  projectId: string | null;
  workspaceId: string | null;
  sessionId: string | null;
};

const EMPTY_SELECTION: Selection = { projectId: null, workspaceId: null, sessionId: null };

/** 读取 URL 中的会话 ID；非法长度直接忽略。 */
function readSessionParam(): string | null {
  const value = new URLSearchParams(window.location.search).get(SESSION_PARAM);
  return value && value.length <= 64 ? value : null;
}

/** 只把不透明会话 ID 写进地址栏，避免刷新后丢失选中会话。 */
function writeSessionParam(sessionId: string | null): void {
  const url = new URL(window.location.href);
  if (sessionId) url.searchParams.set(SESSION_PARAM, sessionId);
  else url.searchParams.delete(SESSION_PARAM);
  window.history.replaceState(null, '', `${url.pathname}${url.search}`);
}

/**
 * 读取地址栏中的机器 ID；缺失或非法一律回落到本机。
 *
 * 非法值不保留：它既不能拼进 API 路径，也不该让界面停在一个打不开的机器上。
 */
export function readMachineParam(search: string): string {
  const value = new URLSearchParams(search).get(MACHINE_PARAM);
  return value !== null && isValidMachineId(value) ? value : LOCAL_MACHINE_CATALOG_ID;
}

/**
 * 切机后的查询串：清掉会话参数（会话属于某台机器，不能带到另一台），
 * 写入目标机器；回到本机时移除该参数，保持与旧链接一致。
 */
export function machineSwitchSearch(search: string, machineId: string): string {
  const params = new URLSearchParams(search);
  params.delete(SESSION_PARAM);
  if (machineId === LOCAL_MACHINE_CATALOG_ID) params.delete(MACHINE_PARAM);
  else params.set(MACHINE_PARAM, machineId);
  const query = params.toString();
  return query.length > 0 ? `?${query}` : '';
}

/** 把机器写入地址栏，同时清掉会话参数；刷新后仍停在同一台机器。 */
function writeMachineParam(machineId: string): void {
  const url = new URL(window.location.href);
  url.search = machineSwitchSearch(url.search, machineId);
  window.history.replaceState(null, '', `${url.pathname}${url.search}`);
}

/**
 * 切机的前置动作：先作废旧实例的在途请求，再由调用方改地址栏并换 key。
 *
 * 顺序不能反过来：旧实例的异步续段（Fork、创建会话）在写 `session` 参数前核对代际，
 * 而代际递增若晚于地址栏改写，这段窗口内旧续段仍会把刚写入的新机器参数覆盖回旧会话。
 * 因此这里在改 URL 之前同步失效。
 *
 * @param current 当前机器 ID。
 * @param next 目标机器 ID；非法或与当前相同则直接忽略。
 * @param invalidate 失效动作（递增代际并作废在途读取）。
 * @returns 是否应当继续切换。
 */
export function beginMachineSwitch(
  current: string,
  next: string,
  invalidate: () => void,
): boolean {
  if (!isValidMachineId(next) || next === current) return false;
  invalidate();
  return true;
}

/**
 * 工作流会话选项：只取当前项目的工作区，label 为「工作区 / 会话」。
 *
 * 未加载的工作区不出现在结果里（由调用方补读），不伪造空会话。
 */
export function workflowSessionOptions(
  projectWorkspaces: Workspace[],
  sessions: Record<string, Session[]>,
): WorkflowSessionOption[] {
  return projectWorkspaces.flatMap((workspace) => (sessions[workspace.id] ?? []).map((session) => ({
    sessionId: session.id,
    label: `${workspace.name} / ${session.title}`,
  })));
}

/** 401 表示管理员会话已失效。 */
function isAuthError(error: unknown): boolean {
  return error instanceof WorkspaceApiError && error.status === 401;
}

/** 把异常收敛成不含敏感内容的中文提示。 */
function apiErrorMessage(error: unknown): string {
  if (error instanceof WorkspaceApiError) {
    return error.status === 0 ? '请求未发出，请检查输入。' : `请求失败（${error.code}）。`;
  }
  return '请求失败，请检查服务是否在运行。';
}

/**
 * Git 路由错误的用户可读文案。
 *
 * 服务端已把原因收敛成固定错误码（`git-http.ts` 的 GitRouteError），这里逐条给出下一步，
 * 其余码仍回落到 {@link apiErrorMessage}，不猜测未登记的语义。
 */
function gitErrorMessage(error: unknown): string {
  if (!(error instanceof WorkspaceApiError)) return apiErrorMessage(error);
  switch (error.code) {
    case 'NOT_A_REPOSITORY':
      return '这个工作区不是 Git 仓库。';
    case 'REPOSITORY_OUTSIDE_WORKSPACE':
      return 'Git 仓库位于授权工作区之外，已拒绝读取。';
    case 'WORKSPACE_PATH_CHANGED':
      return '工作区目录已被移动或替换，需要重新登记授权。';
    case 'GIT_UNAVAILABLE':
      return '这台机器上没有可用的 Git。';
    case 'GIT_TIMEOUT':
      return 'Git 操作超时，仓库可能过大。';
    case 'RESOURCE_NOT_FOUND':
      return '工作区不存在或已删除。';
    case 'GIT_BUSY':
      return '这个仓库正在执行另一个写操作，稍后重试。';
    case 'GIT_CONFLICT':
      return 'Git 拒绝了这次操作：可能有冲突、钩子拒绝或没有可提交的改动。';
    case 'INVALID_REF_NAME':
      return '分支名不合法，请换一个。';
    case 'GIT_REF_EXISTS':
      return '同名分支已存在。';
    case 'REF_NOT_FOUND':
      return '要切换的分支不存在。';
    case 'ORIGIN_FORBIDDEN':
      return '请求来源不被允许，请刷新页面后重试。';
    default:
      return apiErrorMessage(error);
  }
}

/**
 * Git 写操作的错误文案。
 *
 * 与只读文案分开：写操作会遇到只读路径没有的冲突、钩子拒绝与仓库忙，
 * 这些必须说明「发生了什么、下一步做什么」，而不是只给错误码。
 */
function gitWriteErrorMessage(error: unknown): string {
  if (!(error instanceof WorkspaceApiError)) return apiErrorMessage(error);
  switch (error.code) {
    case 'GIT_CONFLICT':
      return 'Git 拒绝了这次操作：可能有冲突、pre-commit 钩子拒绝，或所选路径没有可提交的改动。';
    case 'GIT_BUSY':
      return '这个仓库正在执行另一个写操作，稍后重试。';
    case 'GIT_TIMEOUT':
      return 'Git 操作超时，仓库可能过大。';
    case 'INVALID_REF_NAME':
      return '分支名不合法，请换一个。';
    case 'GIT_REF_EXISTS':
      return '同名分支已存在。';
    case 'REF_NOT_FOUND':
      return '要切换的分支不存在。';
    case 'ORIGIN_FORBIDDEN':
      return '请求来源不被允许，请刷新页面后重试。';
    case 'GIT_UNAVAILABLE':
      return '这台机器上没有可用的 Git。';
    case 'NOT_A_REPOSITORY':
      return '这个工作区不是 Git 仓库。';
    case 'WORKSPACE_PATH_CHANGED':
      return '工作区目录已被移动或替换，需要重新登记授权。';
    case 'RESOURCE_NOT_FOUND':
      return '工作区不存在或已删除。';
    default:
      return apiErrorMessage(error);
  }
}

/**
 * Worktree 路由错误的用户可读文案。
 *
 * 服务端把每个拒绝原因给成独立错误码（`worktree-http.ts`），这里逐条说明「为什么拒绝」，
 * 因为其中多数不是故障而是保护：脏工作树、仍有会话、目录已不受 Git 管。
 */
export function worktreeErrorMessage(error: unknown): string {
  if (!(error instanceof WorkspaceApiError)) return apiErrorMessage(error);
  switch (error.code) {
    case 'WORKSPACE_NOT_PRIMARY':
      return '只能在项目的主工作区上创建工作树。';
    case 'WORKTREE_PATH_EXISTS':
      return '该目录已有工作树。';
    case 'WORKTREE_DIRTY':
      return '这个工作树还有未提交的改动，已拒绝删除。先提交或清理改动再试。';
    case 'WORKSPACE_IN_USE':
      return '这个工作树仍有关联会话，已拒绝删除。先关闭或移除那些会话。';
    case 'WORKTREE_UNMANAGED':
      return '该目录已不由 Git 记录，需要人工处理。';
    case 'WORKTREE_OUTSIDE_REPOSITORY':
      return '登记记录不在本仓库的 .worktrees 目录内，已拒绝操作。';
    case 'WORKTREE_REMOVE_FAILED':
      return 'Git 删除工作树失败，目录可能被占用。';
    case 'RESOURCE_NOT_FOUND':
      return '工作树不存在或已删除。';
    case 'INVALID_REF_NAME':
      return '分支名或目录名不合法，请换一个。';
    case 'INVALID_INPUT':
      return '请求内容不合法：分支名或目录名不符合规则。';
    case 'GIT_BUSY':
    case 'WORKTREE_BUSY':
      return '这个仓库正在执行另一个写操作，稍后重试。';
    case 'GIT_TIMEOUT':
      return 'Git 操作超时，仓库可能过大。';
    case 'NOT_A_REPOSITORY':
      return '这个工作区不是 Git 仓库。';
    case 'GIT_UNAVAILABLE':
      return '这台机器上没有可用的 Git。';
    case 'ORIGIN_FORBIDDEN':
      return '请求来源不被允许，请刷新页面后重试。';
    default:
      return apiErrorMessage(error);
  }
}

/**
 * 把错误补充信息翻成一句能看懂的说明。
 *
 * 服务端在「提交失败但索引里留下了 intent-to-add 登记」时会带
 * `index.intent-to-add:<逗号分隔路径>`：这些路径在索引里仍是空占位，
 * 下一次 `git add` 会覆盖它，但用户必须知道它存在，否则会以为索引是干净的。
 * 解析不了的 detail 原样展示，不做猜测。
 */
export function detailNote(detail: string | undefined): string | null {
  if (detail === undefined || detail.length === 0) return null;
  const prefix = 'index.intent-to-add:';
  if (!detail.startsWith(prefix)) return `补充信息：${detail}`;
  const paths = detail.slice(prefix.length).split(',').filter((item) => item.length > 0);
  if (paths.length === 0) return '索引里仍有意图登记（intent-to-add）的空占位，下一次 add 会覆盖它。';
  return `索引里仍留着这些路径的意图登记（intent-to-add）：${paths.join('、')}。它们此刻是空占位，下一次 add 会覆盖，请确认后再提交。`;
}

/**
 * 文件路由错误的用户可读文案。
 *
 * 服务端把 `WorkspaceFileErrorCode` 映射成固定的状态码与错误码（`files-http.ts` 的
 * `ERROR_STATUS`），这里逐条说明「是什么」和「能做什么」，其余码仍回落到通用提示。
 */
function fileErrorMessage(error: unknown): string {
  if (!(error instanceof WorkspaceApiError)) return apiErrorMessage(error);
  switch (error.code) {
    case 'FILE_TOO_LARGE':
      return '文件超过查看上限，请用本地编辑器打开。';
    case 'BINARY_FILE':
      return '二进制文件不提供文本预览。';
    case 'NOT_A_FILE':
      return '这不是普通文件。';
    case 'NOT_A_DIRECTORY':
      return '这个位置不是目录。';
    case 'RESOURCE_NOT_FOUND':
      return '文件或目录不存在，可能已被删除。';
    case 'WORKSPACE_UNAVAILABLE':
      return '工作区目录已不可访问，需要重新登记授权。';
    case 'UNSUPPORTED_PLATFORM':
      return '当前平台不支持安全的文件访问。';
    case 'INVALID_PATH':
      return '路径不合法或越出了工作区。';
    default:
      return apiErrorMessage(error);
  }
}

/** 连接状态文案。 */
function connectionLabel(state: ConnectionState): string {
  switch (state.status) {
    case 'idle':
      return '未连接';
    case 'connecting':
      return '连接中';
    case 'ready':
      return '已连接';
    case 'reconnecting':
      return `重连中（第 ${state.attempt} 次）`;
    case 'resyncing':
      return '补齐事件中';
    case 'unknown':
      return '连接状态待确认';
    case 'error':
      return `连接错误（${state.code}）`;
    case 'closed':
      return '已断开';
  }
}

/** 连接状态色调节点。 */
function connectionTone(state: ConnectionState): string {
  switch (state.status) {
    case 'ready':
      return 'ok';
    case 'connecting':
    case 'reconnecting':
    case 'resyncing':
    case 'unknown':
      return 'warn';
    case 'error':
      return 'bad';
    default:
      return 'muted';
  }
}

/** 运行状态文案；与连接状态完全独立。 */
function runtimeLabel(runtime: RuntimeStatus): string {
  switch (runtime) {
    case 'running':
      return '运行中';
    case 'idle':
      return '空闲';
    case 'aborted':
      return '已中止';
    case 'error':
      return '出错';
    default:
      return '待确认';
  }
}

/** 运行状态色调节点。 */
function runtimeTone(runtime: RuntimeStatus): string {
  if (runtime === 'running') return 'ok';
  if (runtime === 'idle') return 'muted';
  if (runtime === 'aborted') return 'warn';
  if (runtime === 'error') return 'bad';
  return 'warn';
}

/** 本地 Prompt 的界面状态文案。 */
function promptStatusLabel(status: PromptUiStatus): string {
  switch (status) {
    case 'pending':
      return '已提交，等待确认';
    case 'completed':
      return '已完成';
    case 'failed':
      return '执行失败';
    case 'cancelled':
      return '已中止';
    case 'duplicate':
      return '重复提交，未重复执行';
    case 'busy':
      return '上一轮仍在运行，本条未执行';
    case 'disconnected':
      return '连接断开，未确认提交';
    case 'unknown':
      return '状态待确认，未发送';
    default:
      return '提交失败';
  }
}

/** 实时输出块状态文案。 */
function liveStatusLabel(status: 'running' | 'idle' | 'error' | 'aborted'): string {
  switch (status) {
    case 'running':
      return '输出中';
    case 'idle':
      return '输出结束';
    case 'error':
      return '输出中断';
    default:
      return '已中止';
  }
}

/** 工具行状态文案；失败只描述该工具，不表述为整轮终止。 */
function toolStatusLabel(status: LiveTool['status']): string {
  switch (status) {
    case 'running':
      return '执行中';
    case 'completed':
      return '已完成';
    default:
      return '失败';
  }
}

/** 工具耗时文案；只有合法毫秒值才显示。 */
function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) return '';
  return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)} 秒` : `${durationMs} 毫秒`;
}

/** 运行能力投影的模型文案；未加载时明确「尚未确认」。 */
function runtimeModelLabel(state: RuntimeState): string {
  if (state.status !== 'loaded') return '待确认（服务端未提供）';
  const { model } = state;
  if (!model) return '尚未记录';
  return `${model.provider} / ${model.id}`;
}

/** 运行能力投影的思考等级文案。 */
function runtimeThinkingLabel(state: RuntimeState): string {
  if (state.status !== 'loaded' || !state.thinkingLevel) return '尚未记录';
  return state.thinkingLevel;
}

/** 固定按 zh-CN 本地化数字，展示不随运行环境区域设置摇摆。 */
const compactNumber = new Intl.NumberFormat('zh-CN');

/** 合法 token 计数：有限、整数、非负；null/undefined 一律不当作 0。 */
function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * 上下文（估算）文案。
 *
 * - tokens 与占比都已知：`1,234 / 128,000 tokens（1.0%）`；
 * - compaction 后 tokens/占比为 null：明确「待确认」，不显示 0；
 * - 整个 context 缺省：`尚未记录`。
 */
export function runtimeContextLabel(state: RuntimeState): string {
  if (state.status !== 'loaded' || !state.context) return '尚未记录';
  const { tokens, contextWindow, percent } = state.context;
  if (!isTokenCount(contextWindow) || contextWindow === 0) return '尚未记录';
  const size = `${compactNumber.format(contextWindow)} tokens`;
  if (tokens === null) return `待确认 / ${size}`;
  if (!isTokenCount(tokens)) return '尚未记录';
  const head = `${compactNumber.format(tokens)} / ${size}`;
  if (percent === null || !Number.isFinite(percent) || percent < 0) return head;
  return `${head}（${percent.toFixed(1)}%）`;
}

/**
 * 累计用量文案：四项分别展示，0 是真实值而非缺省。
 * 任一项不是合法计数（非有限、负数、小数）视为不可信，整体显示「尚未记录」。
 */
export function runtimeUsageLabel(state: RuntimeState): string {
  if (state.status !== 'loaded' || !state.usage) return '尚未记录';
  const { input, output, cacheRead, cacheWrite } = state.usage;
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(cacheRead) || !isTokenCount(cacheWrite)) {
    return '尚未记录';
  }
  return `输入 ${compactNumber.format(input)} · 输出 ${compactNumber.format(output)} · 缓存读取 ${compactNumber.format(cacheRead)} · 缓存写入 ${compactNumber.format(cacheWrite)}`;
}

/** 累计总量文案；总量非法时同样不输出数字。 */
export function runtimeTotalTokensLabel(state: RuntimeState): string {
  if (state.status !== 'loaded' || !state.usage) return '尚未记录';
  const { total } = state.usage;
  if (!isTokenCount(total)) return '尚未记录';
  return `${compactNumber.format(total)} tokens`;
}

/**
 * 估算费用文案。
 *
 * costUsd 是 SDK 汇总的会话累计费用（USD，可能来自 Provider 报告或按模型目录费率估算），
 * 不等同精确账单；文案只呈现数值本身。
 * 小额保留最多 6 位小数，低于精度但仍为正时显示 `< USD 0.000001`，0 显示 `USD 0`。
 */
export function runtimeCostLabel(state: RuntimeState): string {
  if (state.status !== 'loaded' || !state.usage) return '尚未记录';
  const { costUsd } = state.usage;
  if (!Number.isFinite(costUsd) || costUsd < 0) return '尚未记录';
  if (costUsd === 0) return 'USD 0';
  if (costUsd < 0.000001) return '< USD 0.000001';
  return `USD ${costUsd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
}

/**
 * 会话模型选项的取值编码。
 *
 * 用 JSON 数组而不是 `provider/id` 拼接，避免 provider 或 id 里出现分隔符时无法还原。
 */
export function encodeModelValue(provider: string, id: string): string {
  return JSON.stringify([provider, id]);
}

/** 解析会话模型选项取值；结构不符时返回 `null`，不做任何猜测。 */
export function decodeModelValue(value: string): { provider: string; id: string } | null {
  if (value.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [provider, id] = parsed as unknown[];
  if (typeof provider !== 'string' || typeof id !== 'string') return null;
  if (provider.length === 0 || id.length === 0) return null;
  return { provider, id };
}

/** 会话模型切换失败的安全文案：只认固定错误码，不透传服务端原文。 */
export function modelSelectionErrorMessage(error: { code: string } | undefined): string {
  switch (error?.code) {
    case 'UNSUPPORTED_COMMAND':
    case 'AGENT_UNAVAILABLE':
      return '服务端未启用会话运行，暂不能切换模型。';
    case 'MODEL_UNAVAILABLE':
      return '该模型当前不可用，请换一个。';
    case 'INVALID_MODEL':
    case 'INVALID_COMMAND':
      return '模型选择无效，请重新选择。';
    case 'SERVICE_CLOSED':
      return '服务端正在关闭，模型未切换。';
    case 'RESOURCE_NOT_FOUND':
    case 'WORKSPACE_PATH_CHANGED':
      return '会话或其工作区已变化，请重新打开会话。';
    default:
      return '模型切换失败，请稍后重试。';
  }
}

/**
 * 会话分支错误的安全文案。
 *
 * 服务端把拒绝原因收敛成固定错误码；这里逐条给出下一步，未知码只显示错误码，
 * 不透传服务端原文（可能夹带本机路径或内部信息）。
 */
export function forkErrorMessage(error: unknown): string {
  if (!(error instanceof WorkspaceApiError)) return apiErrorMessage(error);
  switch (error.code) {
    case 'SESSION_BUSY':
      return '会话正在处理请求，稍后重试。';
    case 'WORKSPACE_PATH_CHANGED':
      return '工作区目录已被移动或替换，需要重新登记授权。';
    case 'SESSION_FILE_INVALID':
      return '会话文件不可用，无法创建分支。';
    case 'ENTRY_NOT_FOUND':
      return '所选条目已不在会话中，请刷新列表后重试。';
    case 'INVALID_ENTRY':
      return '所选条目无效，请重新选择。';
    case 'INVALID_INPUT':
      return '分支请求不合法，请重新选择条目。';
    case 'SERVICE_CLOSED':
      return '服务端正在关闭，分支未创建。';
    case 'RESOURCE_NOT_FOUND':
      return '会话不存在或已删除。';
    case 'ORIGIN_FORBIDDEN':
      return '请求来源不被允许，请刷新页面后重试。';
    default:
      return apiErrorMessage(error);
  }
}

/**
 * 分支条目选项文案：角色 + 时间 + 预览。
 *
 * 时间缺失（0 或非法）时只省略时间，仍保留角色与预览；预览由服务端截断。
 */
export function forkEntryLabel(entry: SessionForkEntry): string {
  const role = entry.role === 'user' ? '用户' : '助手';
  const time = formatTime(entry.timestamp);
  return time.length > 0 ? `${role} · ${time} · ${entry.preview}` : `${role} · ${entry.preview}`;
}

/** 时间线里是否还有未确认的本地 Prompt；选模与发送共用同一判断。 */
function hasPendingUserMessage(view: SessionView): boolean {
  return view.timeline.some((entry) => entry.kind === 'user' && entry.status === 'pending');
}

/** 输入区模式。默认 Prompt，运行中可切换到队列指令。 */
type ComposerMode = 'prompt' | 'steer' | 'followUp';

/** 模式文案：按钮与提示按模式区分。 */
function modeLabel(mode: ComposerMode): string {
  switch (mode) {
    case 'steer':
      return '调整本轮（Steer）';
    case 'followUp':
      return '本轮后继续（Follow-up）';
    default:
      return 'Prompt';
  }
}

/** 时间格式化；无效时间显示为空。 */
function formatTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

/** 会话元数据查找：从已加载的会话索引里取选中项。 */
function findSession(
  sessions: Record<string, Session[]>,
  workspaceId: string | null,
  sessionId: string | null,
): Session | null {
  if (!workspaceId || !sessionId) return null;
  return sessions[workspaceId]?.find((item) => item.id === sessionId) ?? null;
}

/** 窄屏断点，与 styles.css 的 900px 保持一致。 */
const NARROW_QUERY = '(max-width: 900px)';

/**
 * 订阅媒体查询。抽屉/面板只在窄屏才接管焦点，
 * 宽屏常驻的三栏布局不受同一个开关影响。
 */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = (): void => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** 背景与抽屉焦点循环共用的可聚焦元素选择器（含显式 tabindex）。 */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** 取面板内可聚焦元素；没有时回退到面板本身。 */
function focusablesOf(panel: HTMLElement): HTMLElement[] {
  const found = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter((element) => !element.hasAttribute('inert') && element.offsetParent !== null);
  return found.length > 0 ? found : [panel];
}

/**
 * 把窄屏抽屉变成可键盘访问的模态面板（不改变视觉）。
 *
 * - 打开时记住原焦点、聚焦面板首个可聚焦元素，并给背景加 `inert`（背景不可点也不可聚焦）；
 * - Tab/Shift+Tab 在面板内循环，焦点不会落到背景；
 * - Escape 关闭（由面板内的关闭按钮或调用方传入的 onClose）；
 * - 关闭或卸载时移除 `inert` 并把焦点还给原触发控件。
 *
 * `onClose` 必须是稳定引用（`useCallback`），`backgroundRefs` 必须是稳定数组，
 * 否则每次渲染都会重建 effect、反复 toggle `inert` 并抢焦点。
 * 只在窄屏且打开时传入 `open: true`，宽屏常驻的三栏布局不会进入这里。
 */
function useDrawer(
  open: boolean,
  onClose: () => void,
  panelRef: RefObject<HTMLElement | null>,
  backgroundRefs: ReadonlyArray<RefObject<HTMLElement | null>>,
): void {
  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const backgrounds = backgroundRefs
      .map((ref) => ref.current)
      .filter((element): element is HTMLElement => element !== null);
    for (const element of backgrounds) element.setAttribute('inert', '');
    focusablesOf(panel)[0]?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusablesOf(panel);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      for (const element of backgrounds) element.removeAttribute('inert');
      // 收尾时只在原触发控件仍挂载且可聚焦时才回焦，避免焦点丢到 body。
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open, onClose, panelRef, backgroundRefs]);
}

/**
 * 应用根组件：只持「当前机器」并据其重建内层。
 *
 * 切机 = 换 `key`，整棵业务界面重挂：旧实例在卸载清理里作废全部在途请求，
 * 因此旧机器的异步续段无法把会话参数或选择写进新机器。
 */
export function App(): React.JSX.Element {
  const [machineId, setMachineId] = useState<string>(() => readMachineParam(window.location.search));

  const selectMachine = useCallback((next: string) => {
    // 只接受合法 ID，非法值连地址栏都不写。
    if (!isValidMachineId(next) || next === machineId) return;
    writeMachineParam(next);
    setMachineId(next);
  }, [machineId]);

  return <WorkspaceApp key={machineId} machineId={machineId} onSelectMachine={selectMachine} />;
}

type WorkspaceAppProps = {
  /** 当前目标机器；`local` 为本机。 */
  machineId: string;
  onSelectMachine: (machineId: string) => void;
};

/** 单台机器上的完整工作区界面。 */
function WorkspaceApp({ machineId, onSelectMachine }: WorkspaceAppProps): React.JSX.Element {
  /** 认证与机器目录恒走本机；远端机器复用同一份管理员会话。 */
  const authApi = useMemo(() => new WorkspaceApi(), []);
  /** 业务请求的客户端：随机器切换换前缀，其余行为不变。 */
  const api = useMemo(() => new WorkspaceApi({ machineId }), [machineId]);

  const [phase, setPhase] = useState<'checking' | 'login' | 'app'>('checking');
  const [authError, setAuthError] = useState<string | null>(null);
  /** 非错误的中性提示（例如已退出登录），避免用错误样式表达成功操作。 */
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  /** 机器目录；读取失败时保持为空，界面只隐藏切换器，不影响当前机器。 */
  const [machines, setMachines] = useState<MachineSummary[]>([]);

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Record<string, Workspace[]>>({});
  const [sessions, setSessions] = useState<Record<string, Session[]>>({});
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(new Set());
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<Selection>(EMPTY_SELECTION);
  const [creatingSessionFor, setCreatingSessionFor] = useState<string | null>(null);
  const [showNewProject, setShowNewProject] = useState(false);
  const [resourceSearch, setResourceSearch] = useState('');
  const [resourceSort, setResourceSort] = useState<'activity' | 'name'>('activity');
  const [searchIndexLoading, setSearchIndexLoading] = useState(false);

  const [view, dispatch] = useReducer(viewReducer, undefined, initialView);
  const [retryKey, setRetryKey] = useState(0);

  const [theme, setTheme] = useState<'dark' | 'light'>(readThemePreference);
  const [navOpen, setNavOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);

  /**
   * Inspector 的 Git 变更面板状态。
   *
   * 只保存「当前工作区」的一份快照与当前打开的 diff；切工作区时整组复位，
   * 在途请求由 `gitAbortRef` 中止、由 `gitSeqRef` 换代，迟到响应不会写进新工作区。
   */
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [gitStatusError, setGitStatusError] = useState<string | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  /**
   * Git 写操作状态：提交与分支各自独立，互不覆盖。
   *
   * `writeError` 同时携带服务端 detail，由 `detailNote` 翻成人话后一起展示；
   * 失败一律保留输入内容（message/分支名/勾选），不静默清空。
   */
  const [commitMessage, setCommitMessage] = useState('');
  const [commitPaths, setCommitPaths] = useState<ReadonlySet<string>>(new Set());
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState<{ message: string; detail: string | null } | null>(null);
  const [commitDone, setCommitDone] = useState<string | null>(null);
  const [branchName, setBranchName] = useState('');
  const [branchBusy, setBranchBusy] = useState(false);
  const [branchError, setBranchError] = useState<{ message: string; detail: string | null } | null>(null);
  const [branchDone, setBranchDone] = useState<string | null>(null);

  /**
   * Worktree 面板状态。
   *
   * 删除是不可撤销操作：`pendingRemoval` 只记录「用户点了删除、正在等确认」的目标，
   * 真正的 DELETE 只在确认按钮上触发；任何切换工作区都会清空它。
   */
  const [worktrees, setWorktrees] = useState<Worktree[] | null>(null);
  const [worktreeError, setWorktreeError] = useState<{ message: string; detail: string | null } | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeName, setWorktreeName] = useState('');
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const [worktreeDone, setWorktreeDone] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<Worktree | null>(null);

  /**
   * 变更监听的状态（服务端推 `workspace.changed` 时刷新当前工作区）。
   *
   * `null` 表示尚未订阅或已停止；`recovering`/`unsupported` 会在 Inspector 顶部
   * 给一行既有 `.git-note` 样式的降级提示，不新增视觉组件。
   */
  const [watchStatus, setWatchStatus] = useState<WorkspaceConnectionStatus | null>(null);
  const [watchDetail, setWatchDetail] = useState<{ attempt?: number; code?: string } | null>(null);

  /**
   * Inspector 的文件面板状态：当前目录、该目录列举结果、打开的文件与文件名搜索。
   *
   * 目录列举、文件内容与搜索各持有自己的中止句柄，并与 Git 共用 `gitSeqRef` 的换代方式，
   * 切工作区时整体复位，迟到的响应不会写进新工作区。
   */
  const [inspectorTab, setInspectorTab] = useState<'changes' | 'files' | 'terminal'>('changes');
  const [terminalExpanded, setTerminalExpanded] = useState(false);
  const [dirPath, setDirPath] = useState('');
  const [listing, setListing] = useState<FileListingResult | null>(null);
  const [listingError, setListingError] = useState<string | null>(null);
  const [listingLoading, setListingLoading] = useState(false);
  const [openFile, setOpenFile] = useState<FileContentResult['file'] | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<FileSearchResult | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  /**
   * 会话模型选择状态。
   *
   * 目录来自部署方白名单（只列已配置凭据的 Provider）；`modelDraft` 是尚未应用的
   * 下拉选择，只有点击「应用模型」才发命令。切换结果一律以连接返回的 outcome 为准，
   * 真实运行模型仍由 `runtime-model` 显示服务端投影，不用选择结果伪造。
   */
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | null>(null);
  const [modelCatalogError, setModelCatalogError] = useState<string | null>(null);
  const [modelCatalogLoading, setModelCatalogLoading] = useState(false);
  const [modelCatalogRetry, setModelCatalogRetry] = useState(0);
  const [modelDraft, setModelDraft] = useState('');
  const [modelApplying, setModelApplying] = useState(false);
  const [modelFeedback, setModelFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);

  /**
   * 部署资源清单状态。
   *
   * 与模型目录一样是全局只读数据，独立于会话连接；`retry` 只重新取号，
   * 清单只表达部署方配置，不代表运行时加载或连接结果。
   */
  const [resourceCatalog, setResourceCatalog] = useState<ResourceCatalog | null>(null);
  const [resourceCatalogError, setResourceCatalogError] = useState<string | null>(null);
  const [resourceCatalogLoading, setResourceCatalogLoading] = useState(false);
  const [resourceCatalogRetry, setResourceCatalogRetry] = useState(0);

  /**
   * 会话分支状态。
   *
   * 条目与反馈都带 `sessionId` 戳：切换会话后旧结果不再命中，不会把上一个会话的
   * 条目或错误显示到当前会话。列表与创建各自用 generation + AbortSignal 隔离迟到结果。
   */
  const [forkEntries, setForkEntries] = useState<{ sessionId: string; entries: SessionForkEntry[] } | null>(null);
  const [forkEntriesError, setForkEntriesError] = useState<{ sessionId: string; message: string } | null>(null);
  const [forkEntriesLoading, setForkEntriesLoading] = useState(false);
  const [forkDraft, setForkDraft] = useState('');
  const [forkBusySessions, setForkBusySessions] = useState<ReadonlySet<string>>(new Set());
  const [forkFeedback, setForkFeedback] = useState<{
    sessionId: string;
    tone: 'ok' | 'error';
    message: string;
  } | null>(null);
  const [forkRetry, setForkRetry] = useState(0);

  /**
   * 扩展交互的当前待答请求与只读通知。
   *
   * `sessionId` 是归属戳：切会话后旧连接迟到的回调不会把弹层或通知显示到新会话。
   * 待答状态以 SessionConnection 的权威快照为准，这里不自行推断。
   */
  const [extensionUi, setExtensionUi] = useState<{ sessionId: string; request: ExtensionUiRequest } | null>(null);
  const [extensionNotify, setExtensionNotify] = useState<{ sessionId: string; notify: ExtensionUiNotify } | null>(null);

  const connRef = useRef<SessionConnection | null>(null);
  const resourceSearchRef = useRef<HTMLInputElement | null>(null);
  const pendingSearchFocusRef = useRef(false);
  const searchGenerationRef = useRef(0);
  const renameGenerationRef = useRef(new Map<string, number>());
  /** 登出/认证过期时自增，作废所有迟到 HTTP 回调。 */
  const generationRef = useRef(0);
  /**
   * 按资源键做请求换代：列表读取在发出时取号、直接写入在写入前取号，
   * 因此旧的列表响应不会覆盖更新的写入或更新的列表。
   */
  const requestSeqRef = useRef(createKeyedSequence());
  /** 用户主动选择/创建会话时自增，作废仍在进行的深链恢复。 */
  const selectionGenRef = useRef(0);
  const projectsAbortRef = useRef<AbortController | null>(null);
  const viewAbortsRef = useRef<AbortController[]>([]);
  /** 资源树写请求与登录共用的取消句柄；认证清理时统一中止。 */
  const treeAbortRef = useRef<AbortController | null>(null);
  /** Git 状态与 diff 各自的取消句柄：切工作区、重读、认证清理都会中止在途请求。 */
  const gitStatusAbortRef = useRef<AbortController | null>(null);
  const gitDiffAbortRef = useRef<AbortController | null>(null);
  /** Git 与文件请求共用的换代器：key 固定，任何一次新的读取都会让旧的在途结果作废。 */
  const gitSeqRef = useRef(createKeyedSequence());
  /**
   * 当前选中的工作区。
   *
   * `generationRef` 只随登出递增，切工作区不变；异步续段（写操作 finally 的重读、
   * 迟到响应）必须同时核对这个 ref，否则会按旧 workspaceId 去刷新新工作区的面板。
   */
  const selectedWorkspaceRef = useRef<string | null>(null);
  /** 当前选中会话的镜像：创建分支的异步续段据此判断是否仍应切换选择。 */
  const selectedSessionRef = useRef<string | null>(null);
  /** 文件面板的中止句柄：目录列举、文件内容与搜索相互独立，取消一个不影响其余。 */
  const dirAbortRef = useRef<AbortController | null>(null);
  const fileAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const modelCatalogAbortRef = useRef<AbortController | null>(null);
  /** 部署资源清单的取消句柄：重试、登出与卸载都会中止在途请求。 */
  const resourceCatalogAbortRef = useRef<AbortController | null>(null);
  /**
   * 在途选模命令所属的连接。
   *
   * 在 await 之前同步置位（不能只靠 state），否则连点按钮会发出第二条命令；
   * 按连接比对，旧连接迟到的 finally 不会解锁新会话。
   */
  const modelPendingRef = useRef<SessionConnection | null>(null);
  /** 分支条目列表的取消句柄：切会话、重试、登出与卸载都会中止在途请求。 */
  const forkEntriesAbortRef = useRef<AbortController | null>(null);
  /**
   * 在途分支创建：源会话 → 本次请求 token。
   *
   * 在 await 之前同步置位：同一会话连点不会发出第二次 POST；按源会话分键，
   * 其他会话的分支互不阻塞。finally 只删除自己那个 token，A→B→A 时旧请求
   * 的收尾不会把 A 的新请求解锁或覆盖。
   */
  const forkPendingRef = useRef(new Map<string, number>());
  /** 分支请求 token 自增器；只用于判断「这次 finally 是否仍属于当前请求」。 */
  const forkRequestSeqRef = useRef(0);
  /** 上一帧是否还有未确认的本地 Prompt；用于在它收尾后重读分支条目。 */
  const forkPromptPendingRef = useRef(false);
  /** 工作区变更监听的实例；切工作区先 dispose 旧实例，旧 socket 的迟到帧不会再通知。 */
  const watchRef = useRef<WorkspaceConnection | null>(null);
  /**
   * 文件面板的当前值镜像。
   *
   * 监听回调里要「重取当前目录 / 当前打开的文件」，但 setState 的 updater 必须是纯函数
   * （StrictMode 会重复调用，在里面发请求会双发）。因此把值同步到 ref 上，回调直接读 ref。
   */
  const dirPathRef = useRef('');
  const openFilePathRef = useRef<string | null>(null);
  const localIdRef = useRef(0);
  /** 运行中指令模式；默认 Prompt，保持既有提交语义不变。 */
  const [mode, setMode] = useState<ComposerMode>('prompt');
  /**
   * 队列命令在途标记：防重复提交。
   * 它是「当前连接」的状态，连接换代（切会话/重开）时必须重置，
   * 否则旧连接的在途命令会把新会话永久锁成提交中。
   */
  const [queuePending, setQueuePending] = useState(false);

  /**
   * 窄屏抽屉的接线：只有窄屏才接管焦点与关闭，宽屏常驻布局不受影响。
   * 左导航与右信息面板互斥（打开一个即关闭另一个），背景 refs 是固定数组，
   * 不随渲染重建，避免 effect 反复 toggle `inert`。
   */
  const narrow = useMediaQuery(NARROW_QUERY);
  const mainRef = useRef<HTMLElement | null>(null);
  const treeRef = useRef<HTMLElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const navDrawerRefs = useMemo<ReadonlyArray<RefObject<HTMLElement | null>>>(
    () => [mainRef, inspectorRef],
    [],
  );
  const inspectorDrawerRefs = useMemo<ReadonlyArray<RefObject<HTMLElement | null>>>(
    () => [mainRef, treeRef],
    [],
  );
  const closeNav = useCallback(() => setNavOpen(false), []);
  const closeInspector = useCallback(() => setInspectorOpen(false), []);
  const openDrawer = (drawer: 'nav' | 'inspector'): void => {
    // 左右抽屉互斥：同时只允许一个覆盖层。
    setNavOpen(drawer === 'nav');
    setInspectorOpen(drawer === 'inspector');
  };
  // 必须留在所有条件 return 之前；宽屏传入 false，hook 不生效，常驻布局不受影响。
  useDrawer(narrow && navOpen, closeNav, treeRef, navDrawerRefs);
  useDrawer(narrow && inspectorOpen, closeInspector, inspectorRef, inspectorDrawerRefs);

  /** 资源树请求的信号：被中止后自动换新，避免一次登出永久失效。 */
  const treeSignal = (): AbortSignal => {
    if (!treeAbortRef.current || treeAbortRef.current.signal.aborted) {
      treeAbortRef.current = new AbortController();
    }
    return treeAbortRef.current.signal;
  };

  // 工作区 ref 必须与 selected 同步更新：写操作的异步续段要在事件之间读到「现在选的是哪个」。
  useEffect(() => {
    selectedWorkspaceRef.current = selected.workspaceId;
  }, [selected.workspaceId]);

  useEffect(() => {
    selectedSessionRef.current = selected.sessionId;
  }, [selected.sessionId]);

  // 目录与打开文件的镜像同理：供监听回调读取「此刻」的值，不参与渲染。
  useEffect(() => {
    dirPathRef.current = dirPath;
  }, [dirPath]);
  useEffect(() => {
    openFilePathRef.current = openFile?.path ?? null;
  }, [openFile]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Private browsing policies may disable localStorage; the current page still uses the selected theme.
    }
  }, [theme]);

  useEffect(() => {
    if (!pendingSearchFocusRef.current || !narrow || !navOpen) return;
    pendingSearchFocusRef.current = false;
    resourceSearchRef.current?.focus();
  }, [narrow, navOpen]);

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' || event.altKey) return;
      event.preventDefault();
      if (narrow && !navOpen) {
        pendingSearchFocusRef.current = true;
        setNavOpen(true);
        setInspectorOpen(false);
      } else {
        resourceSearchRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onShortcut);
    return () => document.removeEventListener('keydown', onShortcut);
  }, [narrow, navOpen]);

  // 切到宽屏时抽屉无意义：收起，避免残留 scrim 与 inert。
  useEffect(() => {
    if (!narrow) {
      setNavOpen(false);
      setInspectorOpen(false);
    }
  }, [narrow]);

  // —— 认证 ——

  /**
   * 作废全部在途读取并关闭本地实时连接。
   *
   * 登出/认证过期与切机（整棵界面卸载）共用：只关闭本地 socket，绝不向服务端发送 abort。
   * 调用方负责递增代际号，因此这里不碰 generationRef。
   */
  const releaseInFlight = useCallback(() => {
    projectsAbortRef.current?.abort();
    treeAbortRef.current?.abort();
    treeAbortRef.current = null;
    gitStatusAbortRef.current?.abort();
    gitStatusAbortRef.current = null;
    gitDiffAbortRef.current?.abort();
    gitDiffAbortRef.current = null;
    dirAbortRef.current?.abort();
    dirAbortRef.current = null;
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    forkEntriesAbortRef.current?.abort();
    forkEntriesAbortRef.current = null;
    forkPendingRef.current.clear();
    for (const controller of viewAbortsRef.current) controller.abort();
    viewAbortsRef.current = [];
    if (connRef.current) {
      // 只关闭本地连接，绝不因退出/过期向服务端发送 abort。
      connRef.current.close();
      connRef.current = null;
    }
  }, []);

  /**
   * 切机卸载：递增代际并作废在途请求。
   *
   * 旧实例里未完成的 Fork/创建会话在写 `session` 参数前会核对代际，
   * 因此不会把旧机器的会话 ID 带进新机器的地址栏。这里不复用 authExpired：
   * 切机不是登录失效，不应清空认证状态或跳到登录页。
   */
  useEffect(() => () => {
    generationRef.current += 1;
    selectionGenRef.current += 1;
    releaseInFlight();
  }, [releaseInFlight]);

  const authExpired = useCallback((message: string) => {
    generationRef.current += 1;
    releaseInFlight();
    // 换代器与已清空的状态一起重置：否则「从未请求过」的判断会带着上一位管理员的
    // 编号，重新登录后工作流选项的自动补读再也不会触发。
    requestSeqRef.current = createKeyedSequence();
    setProjects([]);
    setWorkspaces({});
    setSessions({});
    setExpandedProjects(new Set());
    setExpandedWorkspaces(new Set());
    setSelected(EMPTY_SELECTION);
    setShowNewProject(false);
    setTreeError(null);
    // Git 面板同样属于已登出的会话：复位，避免下一个账号看到上一个人的变更。
    setGitStatus(null);
    setGitStatusError(null);
    setGitLoading(false);
    setDiffTarget(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    setDirPath('');
    setListing(null);
    setListingError(null);
    setListingLoading(false);
    setOpenFile(null);
    setFileError(null);
    setFileLoading(false);
    setSearchQuery('');
    setSearchResult(null);
    setSearchError(null);
    setSearchLoading(false);
    setCommitMessage('');
    setCommitPaths(new Set());
    setCommitError(null);
    setCommitDone(null);
    setBranchName('');
    setBranchError(null);
    setBranchDone(null);
    setWorktrees(null);
    setWorktreeError(null);
    setWorktreeLoading(false);
    setWorktreeName('');
    setWorktreeBranch('');
    setWorktreeDone(null);
    setPendingRemoval(null);
    setForkEntries(null);
    setForkEntriesError(null);
    setForkEntriesLoading(false);
    setForkDraft('');
    setForkBusySessions(new Set());
    setForkFeedback(null);
    // 回到登录页前必须收起抽屉：否则窄屏下 open 状态残留，
    // 已卸载面板的 keydown 监听与 inert 会挂到登录界面。
    setNavOpen(false);
    setInspectorOpen(false);
    // 复位临时加载态，保证重新登录后按钮可用。
    setCreatingSessionFor(null);
    setProjectsLoading(false);
    dispatch({ type: 'open', sessionId: null });
    writeSessionParam(null);
    setPhase('login');
    setAuthError(null);
    setAuthNotice(message);
  }, [releaseInFlight]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    authApi.getAdminSession({ signal: controller.signal })
      .then((authenticated) => {
        if (!active) return;
        setPhase(authenticated ? 'app' : 'login');
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        setAuthError(apiErrorMessage(error));
        setPhase('login');
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [authApi]);

  // 机器目录：登录后才可读；失败只意味着没有可切换项，当前机器照常使用。
  useEffect(() => {
    if (phase !== 'app') return;
    const controller = new AbortController();
    authApi.listMachines({ signal: controller.signal })
      .then((list) => {
        if (controller.signal.aborted) return;
        setMachines(list);
      })
      .catch(() => {
        // 目录不可用不是业务故障：保持空列表，界面隐藏切换器。
      });
    return () => controller.abort();
  }, [phase, authApi]);

  /**
   * 切换器选项。
   *
   * 目录里没有当前机器时（深链或目录读取失败）把它补在最前，避免用户被卡在一台
   * 无法返回的机器上；名称缺失时显示 ID 本身，不编造机器名。
   */
  const machineOptions = useMemo<MachineSummary[]>(() => (
    machines.some((machine) => machine.id === machineId)
      ? machines
      : [{
        id: machineId,
        name: machineId,
        kind: machineId === LOCAL_MACHINE_CATALOG_ID ? 'local' : 'remote',
      }, ...machines]
  ), [machines, machineId]);

  /** 单机且在本机时不显示切换器，保持原有顶栏。 */
  const showMachinePicker = machineOptions.length > 1 || machineId !== LOCAL_MACHINE_CATALOG_ID;

  /**
   * 用户切机：先让本实例失效，再交给外层改地址栏与换 key。
   *
   * 失效必须发生在地址栏改写之前（见 {@link beginMachineSwitch}）；这里只关闭本地
   * 连接与本地读取，不向服务端发送任何 abort。卸载清理仍保留，作为兜底。
   */
  const switchMachine = useCallback((next: string) => {
    const proceed = beginMachineSwitch(machineId, next, () => {
      generationRef.current += 1;
      selectionGenRef.current += 1;
      releaseInFlight();
    });
    if (!proceed) return;
    onSelectMachine(next);
  }, [machineId, onSelectMachine, releaseInFlight]);

  const login = useCallback(async (password: string) => {
    setLoginBusy(true);
    setAuthError(null);
    setAuthNotice(null);
    const signal = treeSignal();
    try {
      await authApi.login(password, { signal });
      setPhase('app');
    } catch (error) {
      if (signal.aborted) return;
      setAuthError(isAuthError(error) ? '密码不正确。' : apiErrorMessage(error));
    } finally {
      setLoginBusy(false);
    }
  }, [authApi]);

  const logout = useCallback(async () => {
    setLogoutBusy(true);
    setAuthError(null);
    try {
      await authApi.logout({ signal: treeSignal() });
      authExpired('已退出登录。');
    } catch (error) {
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setAuthError('退出失败，请重试。');
    } finally {
      setLogoutBusy(false);
    }
  }, [authApi, authExpired]);

  // WS 侧未授权（4401）与 HTTP 401 走同一清理路径。
  useEffect(() => {
    if (view.connection.status === 'error' && view.connection.code === 'UNAUTHORIZED') {
      authExpired('登录已过期，请重新登录。');
    }
  }, [view.connection, authExpired]);

  // —— 资源树 ——

  const loadProjects = useCallback(async () => {
    projectsAbortRef.current?.abort();
    const controller = new AbortController();
    projectsAbortRef.current = controller;
    const generation = generationRef.current;
    const token = requestSeqRef.current.begin('projects');
    setProjectsLoading(true);
    setTreeError(null);
    try {
      const list = await api.listProjects({ signal: controller.signal });
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!requestSeqRef.current.isCurrent('projects', token)) return;
      setProjects(list);
    } catch (error) {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!requestSeqRef.current.isCurrent('projects', token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setTreeError(apiErrorMessage(error));
    } finally {
      if (generation === generationRef.current) setProjectsLoading(false);
    }
  }, [api, authExpired]);

  useEffect(() => {
    if (phase !== 'app') return;
    void loadProjects();
  }, [phase, loadProjects]);

  useEffect(() => {
    const query = resourceSearch.trim();
    if (query.length === 0 || projects.length === 0) {
      setSearchIndexLoading(false);
      return;
    }
    const controller = new AbortController();
    const generation = ++searchGenerationRef.current;
    const timer = window.setTimeout(() => {
      setSearchIndexLoading(true);
      void (async () => {
        try {
          // ponytail: searching eagerly loads the local resource tree; a server-side index is warranted only if project counts grow materially.
          const resourceTrees = await Promise.all(projects.map(async (project) => {
            const workspaceKey = `workspaces:${project.id}`;
            const workspaceToken = requestSeqRef.current.current(workspaceKey);
            const projectWorkspaces = await api.listWorkspaces(project.id, { signal: controller.signal });
            const workspaceSessions = await Promise.all(projectWorkspaces.map(async (workspace) => {
              const sessionKey = `sessions:${workspace.id}`;
              const sessionToken = requestSeqRef.current.current(sessionKey);
              return {
                workspaceId: workspace.id,
                sessionKey,
                sessionToken,
                sessions: await api.listSessions(workspace.id, { signal: controller.signal }),
              };
            }));
            return { projectId: project.id, workspaceKey, workspaceToken, workspaces: projectWorkspaces, workspaceSessions };
          }));
          if (controller.signal.aborted || generation !== searchGenerationRef.current) return;
          const workspacesByProject = Object.fromEntries(resourceTrees
            .filter((tree) => requestSeqRef.current.isCurrent(tree.workspaceKey, tree.workspaceToken))
            .map((tree) => [tree.projectId, tree.workspaces]));
          const sessionsByWorkspace = Object.fromEntries(resourceTrees.flatMap((tree) => tree.workspaceSessions
            .filter((entry) => requestSeqRef.current.isCurrent(entry.sessionKey, entry.sessionToken))
            .map((entry) => [entry.workspaceId, entry.sessions])));
          setWorkspaces((previous) => ({ ...previous, ...workspacesByProject }));
          setSessions((previous) => ({ ...previous, ...sessionsByWorkspace }));
        } catch (error) {
          if (controller.signal.aborted || generation !== searchGenerationRef.current) return;
          if (isAuthError(error)) authExpired('登录已过期，请重新登录。');
          else setTreeError(apiErrorMessage(error));
        } finally {
          if (generation === searchGenerationRef.current) setSearchIndexLoading(false);
        }
      })();
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [resourceSearch, projects, api, authExpired]);

  const loadWorkspaces = useCallback(async (projectId: string) => {
    const generation = generationRef.current;
    const key = `workspaces:${projectId}`;
    const token = requestSeqRef.current.begin(key);
    try {
      const list = await api.listWorkspaces(projectId, { signal: treeSignal() });
      if (generation !== generationRef.current) return;
      if (!requestSeqRef.current.isCurrent(key, token)) return;
      setWorkspaces((prev) => ({ ...prev, [projectId]: list }));
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (!requestSeqRef.current.isCurrent(key, token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setTreeError(apiErrorMessage(error));
    }
  }, [api, authExpired]);

  const loadSessions = useCallback(async (workspaceId: string) => {
    const generation = generationRef.current;
    const key = `sessions:${workspaceId}`;
    const token = requestSeqRef.current.begin(key);
    try {
      const list = await api.listSessions(workspaceId, { signal: treeSignal() });
      if (generation !== generationRef.current) return;
      // 期间若新建了会话（写入前已取号），旧列表不得覆盖新写入。
      if (!requestSeqRef.current.isCurrent(key, token)) return;
      setSessions((prev) => ({ ...prev, [workspaceId]: list }));
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (!requestSeqRef.current.isCurrent(key, token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setTreeError(apiErrorMessage(error));
    }
  }, [api, authExpired]);

  /**
   * 当前项目的工作区列表（工作流选项的数据源）。
   *
   * 未展开的工作区不会主动加载会话，因此单独补读：只为 `sessions` 里还没有条目的
   * 工作区调用既有 `loadSessions`，沿用它的 generation 与 requestSeq 守卫，
   * 不另建缓存；切项目后旧选项自然消失。
   */
  const projectWorkspaces = useMemo(
    () => (selected.projectId === null ? [] : workspaces[selected.projectId] ?? []),
    [selected.projectId, workspaces],
  );

  useEffect(() => {
    if (phase !== 'app') return;
    for (const workspace of projectWorkspaces) {
      if (sessions[workspace.id] !== undefined) continue;
      // 已经为该工作区发过请求（在途或已失败）就不再自动补读：否则每次 sessions
      // 更新都会重发，而 loadSessions 的 begin 又让这些在途响应作废，形成互相打断的循环。
      // 展开工作区或手动刷新仍会显式重试。
      if (requestSeqRef.current.current(`sessions:${workspace.id}`) !== 0) continue;
      void loadSessions(workspace.id);
    }
  }, [phase, projectWorkspaces, sessions, loadSessions]);

  /** 工作流步骤的会话选项：label 为「工作区 / 会话」。 */
  const workflowOptions = useMemo(
    () => workflowSessionOptions(projectWorkspaces, sessions),
    [projectWorkspaces, sessions],
  );

  const toggleProject = useCallback((projectId: string) => {
    // 副作用留在事件处理器里：setState updater 在 StrictMode 下会被重复调用。
    const opening = !expandedProjects.has(projectId);
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (opening) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
    if (opening) void loadWorkspaces(projectId);
  }, [expandedProjects, loadWorkspaces]);

  const toggleWorkspace = useCallback((workspaceId: string) => {
    // 同 toggleProject：请求只在事件处理器里发起一次。
    const opening = !expandedWorkspaces.has(workspaceId);
    setExpandedWorkspaces((prev) => {
      const next = new Set(prev);
      if (opening) next.add(workspaceId);
      else next.delete(workspaceId);
      return next;
    });
    if (opening) void loadSessions(workspaceId);
  }, [expandedWorkspaces, loadSessions]);

  /**
   * 选中工作区（不改当前会话）。
   *
   * Inspector 的变更与文件面板按 workspaceId 取数，因此点工作区行必须给出明确的目标；
   * 会话选择由 session-row 负责，两者互不覆盖。
   */
  const selectWorkspace = useCallback((projectId: string, workspaceId: string) => {
    setSelected((previous) => (
      previous.projectId === projectId && previous.workspaceId === workspaceId
        ? previous
        : { projectId, workspaceId, sessionId: null }
    ));
  }, []);

  const selectSession = useCallback((projectId: string, workspaceId: string, sessionId: string) => {
    // 用户主动选择后，仍在进行的深链恢复必须作废，不能再把选择改回去。
    selectionGenRef.current += 1;
    setSelected({ projectId, workspaceId, sessionId });
    writeSessionParam(sessionId);
    setNavOpen(false);
  }, []);

  const createSession = useCallback(async (projectId: string, workspaceId: string) => {
    // 启动即作废在途的深链恢复：不能等创建返回后才让旧恢复把选择改回去。
    selectionGenRef.current += 1;
    setCreatingSessionFor(workspaceId);
    setTreeError(null);
    const generation = generationRef.current;
    const key = `sessions:${workspaceId}`;
    try {
      const created = await api.createSession(workspaceId, {}, { signal: treeSignal() });
      if (generation !== generationRef.current) return;
      // 写入前取号：先发出、后返回的旧列表响应不得覆盖这次新建。
      requestSeqRef.current.begin(key);
      setSessions((prev) => ({
        ...prev,
        [workspaceId]: [created.session, ...(prev[workspaceId] ?? []).filter((item) => item.id !== created.session.id)],
      }));
      setExpandedProjects((prev) => new Set(prev).add(projectId));
      setExpandedWorkspaces((prev) => new Set(prev).add(workspaceId));
      selectSession(projectId, workspaceId, created.session.id);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setTreeError(apiErrorMessage(error));
    } finally {
      if (generation === generationRef.current) setCreatingSessionFor(null);
    }
  }, [api, authExpired, selectSession]);

  const createProject = useCallback(async (input: { name: string; rootPath: string }) => {
    const generation = generationRef.current;
    setTreeError(null);
    try {
      // 表单已要求勾选授权；此处显式传 true，不提供默认值。
      const created = await api.createProject({
        name: input.name,
        rootPath: input.rootPath,
        authorize: true,
      }, { signal: treeSignal() });
      if (generation !== generationRef.current) return;
      setShowNewProject(false);
      // 写入前取号：先发出的项目列表响应不得覆盖刚创建的项目。
      requestSeqRef.current.begin('projects');
      setProjects((prev) => (
        prev.some((item) => item.id === created.project.id) ? prev : [...prev, created.project]
      ));
      setExpandedProjects((prev) => new Set(prev).add(created.project.id));
      setWorkspaces((prev) => ({ ...prev, [created.project.id]: [created.workspace] }));
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setTreeError(apiErrorMessage(error));
    }
  }, [api, authExpired]);

  const renameProject = useCallback(async (project: Project) => {
    const input = window.prompt('项目名称', project.name);
    if (input === null) return;
    const name = input.trim();
    if (!name) {
      setTreeError('项目名称不能为空。');
      return;
    }
    const editKey = `project:${project.id}`;
    const editGeneration = (renameGenerationRef.current.get(editKey) ?? 0) + 1;
    renameGenerationRef.current.set(editKey, editGeneration);
    const generation = generationRef.current;
    setTreeError(null);
    try {
      const renamed = await api.renameProject(project.id, name, { signal: treeSignal() });
      if (generation !== generationRef.current || renameGenerationRef.current.get(editKey) !== editGeneration) return;
      requestSeqRef.current.begin('projects');
      setProjects((previous) => previous.map((item) => item.id === renamed.id ? renamed : item));
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) authExpired('登录已过期，请重新登录。');
      else setTreeError(apiErrorMessage(error));
    }
  }, [api, authExpired]);

  const renameSession = useCallback(async (workspaceId: string, session: Session) => {
    const input = window.prompt('会话名称', session.title);
    if (input === null) return;
    const title = input.trim();
    if (!title) {
      setTreeError('会话名称不能为空。');
      return;
    }
    const editKey = `session:${session.id}`;
    const editGeneration = (renameGenerationRef.current.get(editKey) ?? 0) + 1;
    renameGenerationRef.current.set(editKey, editGeneration);
    const generation = generationRef.current;
    setTreeError(null);
    try {
      const renamed = await api.renameSession(session.id, title, { signal: treeSignal() });
      if (generation !== generationRef.current || renameGenerationRef.current.get(editKey) !== editGeneration) return;
      requestSeqRef.current.begin(`sessions:${workspaceId}`);
      setSessions((previous) => ({
        ...previous,
        [workspaceId]: (previous[workspaceId] ?? []).map((item) => item.id === renamed.id ? renamed : item),
      }));
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) authExpired('登录已过期，请重新登录。');
      else setTreeError(apiErrorMessage(error));
    }
  }, [api, authExpired]);

  // 刷新后恢复上次会话：必须仍在授权资源树中才打开。
  useEffect(() => {
    if (phase !== 'app') return;
    const wanted = readSessionParam();
    if (!wanted) return;
    const controller = new AbortController();
    const generation = generationRef.current;
    // 用户一旦手动选择或新建会话，本次恢复立即失效，绝不再改回地址栏里的旧会话。
    const selectionGeneration = selectionGenRef.current;
    const alive = () => !controller.signal.aborted
      && generation === generationRef.current
      && selectionGeneration === selectionGenRef.current;

    void (async () => {
      try {
        // 恢复只为定位目标会话，是只读查询：不取 `projects` 渲染令牌，
        // 否则会与 loadProjects 抢同一 key，让它唯一的 setProjects 被拒绝、左树空。
        const projectList = await api.listProjects({ signal: controller.signal });
        if (!alive()) return;
        for (const project of projectList) {
          const workspaceKey = `workspaces:${project.id}`;
          const workspaceToken = requestSeqRef.current.begin(workspaceKey);
          const workspaceList = await api.listWorkspaces(project.id, { signal: controller.signal });
          if (!alive()) return;
          if (!requestSeqRef.current.isCurrent(workspaceKey, workspaceToken)) continue;
          for (const workspace of workspaceList) {
            const sessionKey = `sessions:${workspace.id}`;
            const sessionToken = requestSeqRef.current.begin(sessionKey);
            const sessionList = await api.listSessions(workspace.id, { signal: controller.signal });
            if (!alive()) return;
            if (!requestSeqRef.current.isCurrent(sessionKey, sessionToken)) continue;
            // 已取得的列表立即入缓存：丢掉它会让该工作区的会话只在展开时才加载，
            // 工作流选项就会缺掉目标会话之前的工作区（从后续 worktree 深链进入时的症状）。
            setSessions((prev) => ({ ...prev, [workspace.id]: sessionList }));
            const found = sessionList.find((item) => item.id === wanted);
            if (!found) continue;
            // 写入前对真正写入的两个 key 取号：并发的列表/创建后发生者胜。
            requestSeqRef.current.begin(workspaceKey);
            requestSeqRef.current.begin(sessionKey);
            setProjects((prev) => (prev.some((item) => item.id === project.id)
              ? prev
              : [...prev, project]));
            setWorkspaces((prev) => ({ ...prev, [project.id]: workspaceList }));
            setExpandedProjects((prev) => new Set(prev).add(project.id));
            setExpandedWorkspaces((prev) => new Set(prev).add(workspace.id));
            // 写入完成即失去写入资格：未中止、未登出、用户未手动选择。
            if (!alive()) return;
            selectionGenRef.current += 1;
            setSelected({ projectId: project.id, workspaceId: workspace.id, sessionId: found.id });
            return;
          }
        }
        if (!alive()) return;
        selectionGenRef.current += 1;
        writeSessionParam(null);
        dispatch({ type: 'notice', sessionId: null, message: '上次打开的会话不在当前授权的资源中，已清除。' });
      } catch (error) {
        if (!alive()) return;
        if (isAuthError(error)) {
          authExpired('登录已过期，请重新登录。');
          return;
        }
        dispatch({ type: 'notice', sessionId: null, message: '恢复上次会话失败，可从左侧重新选择。' });
      }
    })();

    return () => controller.abort();
  }, [phase, api, authExpired]);

  // —— 会话连接 ——

  /**
   * 作废本会话在途的 HTTP 历史请求（刷新与更早分页）。
   * 切换连接（新控制器）与收到 runtime.snapshot 都必须调用：旧纪元的响应不得覆盖新快照。
   */
  const invalidateHistoryRequests = useCallback(() => {
    requestSeqRef.current.begin('history');
    for (const controller of viewAbortsRef.current) controller.abort();
    viewAbortsRef.current = [];
  }, []);

  /**
   * 发起一次会话历史 HTTP 请求，返回判定函数与取消句柄。
   * 刷新与更早分页共用同一代际：结果只在「未被中止、连接未换、代际仍最新」时才算数，
   * 因此快照重读、切会话、互相取代都不会让旧响应污染新状态。
   */
  const beginHistoryRequest = useCallback(() => {
    const connection = connRef.current;
    const token = requestSeqRef.current.begin('history');
    const controller = new AbortController();
    viewAbortsRef.current.push(controller);
    const stillValid = (): boolean => (
      !controller.signal.aborted
      && connRef.current === connection
      && requestSeqRef.current.isCurrent('history', token)
    );
    return { controller, stillValid };
  }, []);

  useEffect(() => {
    const sessionId = selected.sessionId;
    dispatch({ type: 'open', sessionId });
    invalidateHistoryRequests();
    // 切会话/重开连接先清空上一连接的扩展交互，避免旧请求残留到新会话。
    setExtensionUi(null);
    setExtensionNotify(null);
    if (!sessionId) return;

    const connection = new SessionConnection({
      api,
      // 显式指定实时通道：远端机器走代理地址，本机与旧的同源推导结果一致。
      url: () => api.getWebSocketUrl(),
      handlers: {
        onState: (state) => dispatch({ type: 'connection', sessionId, state }),
        onEvent: (event: ServerEvent) => dispatch({ type: 'event', sessionId, event }),
        onRuntime: (value) => dispatch({ type: 'runtime', sessionId, value }),
        onHistory: (delivery) => {
          // 快照重读意味着进入新纪元：立刻作废在途的刷新/分页请求。
          if (delivery.reason === 'snapshot') invalidateHistoryRequests();
          dispatch({
            type: 'history',
            sessionId,
            reason: delivery.reason,
            snapshot: delivery.snapshot,
          });
        },
        // 扩展交互只接受仍属于当前连接的回调；切会话后旧连接的迟到帧一律丢弃。
        onExtensionUi: (request) => {
          if (connRef.current !== connection) return;
          setExtensionUi(request === undefined ? null : { sessionId, request });
        },
        onExtensionUiSettled: (settled) => {
          if (connRef.current !== connection) return;
          // 权威待答态由 onExtensionUi 的 requestId 变化清空；这里兜底处理旧服务端
          // 只发 settled 不发 onExtensionUi(undefined) 的情况，避免面板永久残留。
          setExtensionUi((current) => (
            current !== null
            && current.sessionId === sessionId
            && current.request.requestId === settled.requestId
              ? null
              : current
          ));
        },
        onExtensionUiNotify: (notify) => {
          if (connRef.current !== connection) return;
          setExtensionNotify({ sessionId, notify });
        },
      },
    });
    connRef.current = connection;
    // 打开失败的可见状态由 onState 的 error 帧表达，这里只吞掉被取代的 Promise。
    connection.open(sessionId).catch(() => {});

    return () => {
      if (connRef.current === connection) connRef.current = null;
      // 切会话/卸载只关闭本地连接，不向服务端发送 abort。
      connection.close();
      invalidateHistoryRequests();
      // 在途队列命令属于旧连接：随连接换代一并作废，新会话从干净的提交态开始。
      // 旧回调的 finally 依据「仍是当前连接」跳过，因此不会影响新连接的 pending。
      setQueuePending(false);
      // 运行中指令依赖旧连接的运行状态，换会话后回到默认的 Prompt 模式。
      setMode('prompt');
    };
  }, [selected.sessionId, api, retryKey, invalidateHistoryRequests]);

  const submitPrompt = useCallback(async (text: string) => {
    const sessionId = selected.sessionId;
    const connection = connRef.current;
    if (!sessionId || !connection) return;
    if (connection.state.status !== 'ready') {
      dispatch({ type: 'notice', sessionId, message: '连接尚未就绪，暂不能发送。' });
      return;
    }
    // 选模命令在途时先不发送：同一会话的模型切换与 Prompt 不并行，避免顺序颠倒。
    if (modelPendingRef.current !== null) {
      dispatch({ type: 'notice', sessionId, message: '正在切换模型，稍后发送。' });
      return;
    }
    // 运行中指令：只发送一次，结果只做反馈，不写时间线、不等待 agent.started。
    if (mode !== 'prompt') {
      if (queuePending) return;
      setQueuePending(true);
      try {
        const outcome: QueueOutcome = mode === 'steer'
          ? await connection.steer(text)
          : await connection.followUp(text);
        if (connRef.current !== connection) return;
        dispatch({ type: 'queue-settled', sessionId, mode, outcome });
      } finally {
        if (connRef.current === connection) setQueuePending(false);
      }
      return;
    }
    localIdRef.current += 1;
    const localId = `local-${localIdRef.current}`;
    dispatch({ type: 'prompt-submitted', sessionId, localId, text });
    const outcome = await connection.prompt(text);
    if (connRef.current !== connection) return;
    dispatch({ type: 'prompt-settled', sessionId, localId, outcome });
    if (outcome.status === 'error' && outcome.error?.code === 'UNSUPPORTED_COMMAND') {
      dispatch({
        type: 'notice',
        sessionId,
        message: '服务端未启用模型执行（UNSUPPORTED_COMMAND）。请在部署环境配置 Pi 模型 Provider 后重启服务，再重试。',
      });
    }
  }, [selected.sessionId, mode, queuePending]);

  const abortPrompt = useCallback(async () => {
    const sessionId = selected.sessionId;
    const connection = connRef.current;
    if (!sessionId || !connection) return;
    const outcome = await connection.abort();
    if (connRef.current !== connection) return;
    dispatch({ type: 'abort-settled', sessionId, outcome });
  }, [selected.sessionId]);

  /**
   * 提交扩展交互答案。
   *
   * 只在用户显式点击时发送；断线或切会话后不自动重试，结果只交给面板做局部反馈。
   * 答案内容不写入对话时间线，也不回显到消息区。
   */
  const respondExtensionUi = useCallback(async (response: ExtensionUiResponse): Promise<ExtensionUiRespondOutcome> => {
    const connection = connRef.current;
    if (!connection) return { requestId: '', status: 'disconnected' };
    const outcome = await connection.respondExtensionUi(response);
    // 提交期间切了会话：旧连接的答案不再算作当前会话的结果。
    if (connRef.current !== connection) return { requestId: '', status: 'disconnected' };
    return outcome;
  }, []);

  const refreshHistory = useCallback(async () => {
    const sessionId = selected.sessionId;
    if (!sessionId || view.refreshing) return;
    // 手动刷新已保存对话时同步重读分支条目，作为自动收尾刷新之外的显式入口。
    setForkRetry((value) => value + 1);
    const { controller, stillValid } = beginHistoryRequest();
    dispatch({ type: 'refresh-begin', sessionId });
    try {
      const snapshot = await api.getSnapshot(sessionId, { limit: PAGE_LIMIT }, { signal: controller.signal });
      if (!stillValid()) return;
      dispatch({ type: 'refresh-done', sessionId, snapshot });
    } catch (error) {
      if (!stillValid()) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      dispatch({ type: 'refresh-failed', sessionId, message: '刷新已保存对话失败，可重试。' });
    }
  }, [api, selected.sessionId, view.refreshing, authExpired, beginHistoryRequest]);

  const loadOlder = useCallback(async () => {
    const sessionId = selected.sessionId;
    const before = view.page?.nextBefore ?? null;
    if (!sessionId || before === null || view.olderLoading) return;
    const { controller, stillValid } = beginHistoryRequest();
    dispatch({ type: 'older-begin', sessionId });
    try {
      const snapshot = await api.getSnapshot(
        sessionId,
        { limit: PAGE_LIMIT, before },
        { signal: controller.signal },
      );
      if (!stillValid()) return;
      dispatch({ type: 'older-done', sessionId, snapshot });
    } catch (error) {
      if (!stillValid()) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      dispatch({ type: 'older-failed', sessionId, message: '加载更早消息失败，可重试。' });
    }
  }, [api, selected.sessionId, view.page, view.olderLoading, authExpired, beginHistoryRequest]);

  // —— 会话模型 ——

  /**
   * 读取部署方模型目录。
   *
   * 目录只读且不含凭据，独立于会话连接：未选会话也能先看到可用模型。
   * 401 走既有回登录流程；其余失败只做局部提示，由「重试」重新取号。
   */
  useEffect(() => {
    if (phase !== 'app') return;
    modelCatalogAbortRef.current?.abort();
    const controller = new AbortController();
    modelCatalogAbortRef.current = controller;
    const generation = generationRef.current;
    const stillValid = (): boolean => (
      !controller.signal.aborted && generation === generationRef.current
    );
    setModelCatalogLoading(true);
    setModelCatalogError(null);
    api.getModelCatalog({ signal: controller.signal })
      .then((catalog) => {
        if (!stillValid()) return;
        setModelCatalog(catalog);
      })
      .catch((error: unknown) => {
        if (!stillValid()) return;
        if (isAuthError(error)) {
          authExpired('登录已过期，请重新登录。');
          return;
        }
        setModelCatalogError('读取模型目录失败，请重试。');
      })
      .finally(() => {
        if (!stillValid()) return;
        setModelCatalogLoading(false);
      });
    return () => {
      controller.abort();
      if (modelCatalogAbortRef.current === controller) modelCatalogAbortRef.current = null;
    };
  }, [phase, api, authExpired, modelCatalogRetry]);

  /**
   * 读取部署方配置的技能、扩展与 MCP 清单。
   *
   * 与模型目录一致：只读、不含凭据，也不代表运行时已加载或已连接。
   * 401 走既有回登录流程；其余失败只做局部提示，由「重试」重新取号。
   */
  useEffect(() => {
    if (phase !== 'app') return;
    resourceCatalogAbortRef.current?.abort();
    const controller = new AbortController();
    resourceCatalogAbortRef.current = controller;
    const generation = generationRef.current;
    const stillValid = (): boolean => (
      !controller.signal.aborted && generation === generationRef.current
    );
    setResourceCatalogLoading(true);
    setResourceCatalogError(null);
    api.getResources({ signal: controller.signal })
      .then((catalog) => {
        if (!stillValid()) return;
        setResourceCatalog(catalog);
      })
      .catch((error: unknown) => {
        if (!stillValid()) return;
        if (isAuthError(error)) {
          authExpired('登录已过期，请重新登录。');
          return;
        }
        setResourceCatalogError('读取部署资源失败，请重试。');
      })
      .finally(() => {
        if (!stillValid()) return;
        setResourceCatalogLoading(false);
      });
    return () => {
      controller.abort();
      if (resourceCatalogAbortRef.current === controller) resourceCatalogAbortRef.current = null;
    };
  }, [phase, api, authExpired, resourceCatalogRetry]);

  // 切会话后旧会话的选择与反馈不再适用，一律复位（在途命令的结果由连接比对丢弃）。
  useEffect(() => {
    setModelDraft('');
    setModelFeedback(null);
    setModelApplying(false);
    modelPendingRef.current = null;
    setForkDraft('');
  }, [selected.sessionId]);

  /**
   * 读取当前会话的分支条目。
   *
   * 切换会话/工作区、登出或卸载都通过 generation + AbortSignal 作废迟到响应；
   * 读取失败只影响条目选择，「整个会话」仍可创建，重试只重发列表请求。
   */
  useEffect(() => {
    const sessionId = selected.sessionId;
    forkEntriesAbortRef.current?.abort();
    forkEntriesAbortRef.current = null;
    if (phase !== 'app' || sessionId === null) {
      setForkEntries(null);
      setForkEntriesError(null);
      setForkEntriesLoading(false);
      return;
    }
    const controller = new AbortController();
    forkEntriesAbortRef.current = controller;
    const generation = generationRef.current;
    const stillValid = (): boolean => (
      !controller.signal.aborted
      && generation === generationRef.current
      && selectedSessionRef.current === sessionId
    );
    setForkEntriesLoading(true);
    setForkEntriesError(null);
    api.listForkEntries(sessionId, { signal: controller.signal })
      .then((entries) => {
        if (!stillValid()) return;
        setForkEntries({ sessionId, entries });
      })
      .catch((error: unknown) => {
        if (!stillValid()) return;
        if (isAuthError(error)) {
          authExpired('登录已过期，请重新登录。');
          return;
        }
        setForkEntries(null);
        setForkEntriesError({ sessionId, message: forkErrorMessage(error) });
      })
      .finally(() => {
        if (stillValid()) setForkEntriesLoading(false);
      });
    return () => {
      controller.abort();
      if (forkEntriesAbortRef.current === controller) forkEntriesAbortRef.current = null;
    };
  }, [phase, selected.sessionId, forkRetry, api, authExpired]);

  // 本轮 Prompt 收尾（pending → 完成/失败）后重读条目：新消息此时已落盘，
  // 否则新会话发完消息，下拉仍停在创建分支时的空列表。
  useEffect(() => {
    if (view.sessionId !== selected.sessionId) {
      forkPromptPendingRef.current = false;
      return;
    }
    const pending = hasPendingUserMessage(view);
    if (!pending && forkPromptPendingRef.current) setForkRetry((value) => value + 1);
    forkPromptPendingRef.current = pending;
  }, [view, selected.sessionId]);

  /**
   * 应用当前下拉选择。
   *
   * 只有连接 ready、无运行中执行、无本地待确认 Prompt、无队列命令在途时才能发送；
   * 成功后由连接推送的 runtime 投影刷新真实模型，这里只给一行结果反馈。
   */
  const applyModel = useCallback(async () => {
    const selection = decodeModelValue(modelDraft);
    const sessionId = selected.sessionId;
    const connection = connRef.current;
    if (!selection || !sessionId || !connection) return;
    if (modelPendingRef.current !== null) return;
    if (connection.state.status !== 'ready') {
      setModelFeedback({ tone: 'error', message: '连接尚未就绪，暂不能切换模型。' });
      return;
    }
    if (queuePending) {
      setModelFeedback({ tone: 'error', message: '队列指令提交中，稍后重试。' });
      return;
    }
    const current = view.sessionId === sessionId ? view : null;
    if (current !== null && (current.runtime === 'running' || hasPendingUserMessage(current))) {
      setModelFeedback({ tone: 'error', message: '会话正在处理请求，稍后重试。' });
      return;
    }
    // await 前同步置位，避免连点发出第二条命令。
    modelPendingRef.current = connection;
    setModelApplying(true);
    setModelFeedback(null);
    try {
      const outcome = await connection.setModel(selection);
      if (connRef.current !== connection) return;
      switch (outcome.status) {
        case 'changed':
          setModelFeedback({ tone: 'ok', message: '模型已切换' });
          break;
        case 'busy':
          setModelFeedback({ tone: 'error', message: '会话正在处理请求，稍后重试。' });
          break;
        case 'disconnected':
          // 断线时命令可能已被服务端受理，不能断言未切换。
          setModelFeedback({ tone: 'error', message: '连接已断开，请重连后确认模型。' });
          break;
        default:
          setModelFeedback({ tone: 'error', message: modelSelectionErrorMessage(outcome.error) });
      }
    } catch {
      if (connRef.current === connection) {
        setModelFeedback({ tone: 'error', message: '模型切换失败，请稍后重试。' });
      }
    } finally {
      if (modelPendingRef.current === connection) modelPendingRef.current = null;
      if (connRef.current === connection) setModelApplying(false);
    }
  }, [modelDraft, selected.sessionId, queuePending, view]);

  // —— 会话分支 ——

  /**
   * 从整个会话或所选条目创建分支。
   *
   * 只发一次 POST（断线不重发）：结果按 generation、源工作区与源会话三重比对，
   * 用户切走后只把新会话插入它所属 workspace 的索引，不把选择改回旧请求的结果。
   * 服务端互斥仍权威：`SESSION_BUSY` 只展示原因，客户端不重试。
   */
  const createFork = useCallback(async () => {
    const { projectId, workspaceId, sessionId } = selected;
    if (!sessionId || !workspaceId || !projectId) return;
    if (forkPendingRef.current.has(sessionId)) return;
    const connection = connRef.current;
    if (connection === null || connection.state.status !== 'ready') {
      setForkFeedback({ sessionId, tone: 'error', message: '连接尚未就绪，暂不能创建分支。' });
      return;
    }
    const current = view.sessionId === sessionId ? view : null;
    if (current !== null && (current.runtime === 'running' || hasPendingUserMessage(current))) {
      setForkFeedback({ sessionId, tone: 'error', message: '会话正在处理请求，稍后重试。' });
      return;
    }
    if (queuePending) {
      setForkFeedback({ sessionId, tone: 'error', message: '队列指令提交中，稍后重试。' });
      return;
    }
    const sourceEntries = forkEntries?.sessionId === sessionId ? forkEntries.entries : null;
    const entryId = forkDraft.length > 0
      && sourceEntries !== null
      && sourceEntries.some((entry) => entry.entryId === forkDraft)
      ? forkDraft
      : '';
    const token = forkRequestSeqRef.current + 1;
    forkRequestSeqRef.current = token;
    forkPendingRef.current.set(sessionId, token);
    // 记录发出时的选择代际：A→B→A 后，A 的迟到响应不能把选择抢到分支上。
    const selectionGeneration = selectionGenRef.current;
    setForkBusySessions((previous) => new Set(previous).add(sessionId));
    setForkFeedback(null);
    const generation = generationRef.current;
    try {
      const created = await api.forkSession(
        sessionId,
        entryId.length > 0 ? { entryId } : {},
        { signal: treeSignal() },
      );
      if (generation !== generationRef.current) return;
      requestSeqRef.current.begin(`sessions:${workspaceId}`);
      setSessions((previous) => ({
        ...previous,
        [workspaceId]: [
          created.session,
          ...(previous[workspaceId] ?? []).filter((item) => item.id !== created.session.id),
        ],
      }));
      setExpandedProjects((previous) => new Set(previous).add(projectId));
      setExpandedWorkspaces((previous) => new Set(previous).add(workspaceId));
      // 只有持续停在源会话（未被任何切选换代）时才切换；否则只更新索引。
      const stillFocused = selectedSessionRef.current === sessionId
        && selectionGenRef.current === selectionGeneration;
      setForkFeedback({
        sessionId: stillFocused ? created.session.id : sessionId,
        tone: 'ok',
        message: '已创建分支会话。',
      });
      if (stillFocused) selectSession(projectId, workspaceId, created.session.id);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setForkFeedback({ sessionId, tone: 'error', message: forkErrorMessage(error) });
    } finally {
      if (forkPendingRef.current.get(sessionId) === token) forkPendingRef.current.delete(sessionId);
      setForkBusySessions((previous) => {
        if (!previous.has(sessionId)) return previous;
        const next = new Set(previous);
        next.delete(sessionId);
        return next;
      });
    }
  }, [api, selected, view, queuePending, forkDraft, forkEntries, authExpired, selectSession]);

  // —— 渲染 ——

  // —— Git 变更面板 ——

  /**
   * 读取当前工作区的 Git 状态。
   *
   * 每次都先中止上一次请求再换代：切工作区时旧响应即使已经返回，也会因
   * `isCurrent` 为假而被丢弃，不会把上一个仓库的变更显示到新工作区。
   */
  const loadGitStatus = useCallback(async (workspaceId: string) => {
    gitStatusAbortRef.current?.abort();
    const controller = new AbortController();
    gitStatusAbortRef.current = controller;
    const generation = generationRef.current;
    const token = gitSeqRef.current.begin('git:status');
    setGitLoading(true);
    setGitStatusError(null);
    try {
      const status = await api.getGitStatus(workspaceId, { signal: controller.signal });
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('git:status', token)) return;
      setGitStatus(status);
    } catch (error) {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('git:status', token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setGitStatus(null);
      setGitStatusError(gitErrorMessage(error));
    } finally {
      if (gitSeqRef.current.isCurrent('git:status', token)) setGitLoading(false);
    }
  }, [api, authExpired]);

  /** 打开单文件 diff；同一路径同一方向不重复请求。 */
  const openDiff = useCallback(async (workspaceId: string, target: DiffTarget) => {
    // 同一份补丁已经读到就不重发；上一次失败时仍允许再点一次重试。
    if (sameDiffTarget(diffTarget, target) && diff !== null) return;
    gitDiffAbortRef.current?.abort();
    const controller = new AbortController();
    gitDiffAbortRef.current = controller;
    const generation = generationRef.current;
    const token = gitSeqRef.current.begin('git:diff');
    setDiffTarget(target);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(true);
    try {
      const result = await api.getGitDiff(workspaceId, target, { signal: controller.signal });
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('git:diff', token)) return;
      setDiff(result);
    } catch (error) {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('git:diff', token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setDiffError(gitErrorMessage(error));
    } finally {
      if (gitSeqRef.current.isCurrent('git:diff', token)) setDiffLoading(false);
    }
  }, [api, authExpired, diff, diffTarget]);

  /** 关闭 diff 回到变更列表，并作废仍在途的 diff 请求。 */
  const closeDiff = useCallback(() => {
    gitDiffAbortRef.current?.abort();
    gitDiffAbortRef.current = null;
    gitSeqRef.current.begin('git:diff');
    setDiffTarget(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
  }, []);

  // —— 文件面板 ——

  /**
   * 读取某个目录的直接子项。
   *
   * 与 Git 状态同样先中止上一次请求再换代：快速切换目录时，先发出的列举即使后返回，
   * 也会因 `isCurrent` 为假而被丢弃，不会把上一个目录的内容显示到当前位置。
   */
  const loadDirectory = useCallback(async (workspaceId: string, path: string) => {
    dirAbortRef.current?.abort();
    const controller = new AbortController();
    dirAbortRef.current = controller;
    const generation = generationRef.current;
    const token = gitSeqRef.current.begin('files:dir');
    setListingLoading(true);
    setListingError(null);
    try {
      const result = await api.listFiles(workspaceId, path, { signal: controller.signal });
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('files:dir', token)) return;
      setListing(result);
    } catch (error) {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('files:dir', token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setListing(null);
      setListingError(fileErrorMessage(error));
    } finally {
      if (gitSeqRef.current.isCurrent('files:dir', token)) setListingLoading(false);
    }
  }, [api, authExpired]);

  /** 打开单个文件的文本内容；关闭时中止仍在途的读取。 */
  const openFileContent = useCallback(async (workspaceId: string, path: string) => {
    fileAbortRef.current?.abort();
    const controller = new AbortController();
    fileAbortRef.current = controller;
    const generation = generationRef.current;
    const token = gitSeqRef.current.begin('files:content');
    setOpenFile(null);
    setFileError(null);
    setFileLoading(true);
    try {
      const result = await api.readFile(workspaceId, path, { signal: controller.signal });
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('files:content', token)) return;
      setOpenFile(result.file);
    } catch (error) {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      if (!gitSeqRef.current.isCurrent('files:content', token)) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setFileError(fileErrorMessage(error));
    } finally {
      if (gitSeqRef.current.isCurrent('files:content', token)) setFileLoading(false);
    }
  }, [api, authExpired]);

  // —— Git 写操作 ——

  /**
   * 写操作统一收尾：无论成败都重读状态，避免界面停在与磁盘不一致的旧视图上。
   *
   * 只有「仍停留在发起写操作的那个工作区」时才重读：用户已经切走时，这次重读
   * 会把旧仓库的状态写进新面板，`loadGitStatus` 里的换代也挡不住它（它是新发起的一次请求）。
   * 写操作本身不可撤销，也不因切换中止——这里只决定要不要刷新。
   */
  const afterWrite = useCallback(async (workspaceId: string, generation: number) => {
    if (generation !== generationRef.current) return;
    if (selectedWorkspaceRef.current !== workspaceId) return;
    await loadGitStatus(workspaceId);
  }, [loadGitStatus]);

  /** 提交勾选的路径；成功后清空表单，失败保留输入与 detail。 */
  const submitCommit = useCallback(async (workspaceId: string, paths: readonly string[], message: string) => {
    const trimmed = message.trim();
    if (paths.length === 0 || trimmed.length === 0) return;
    setCommitBusy(true);
    setCommitError(null);
    setCommitDone(null);
    const generation = generationRef.current;
    try {
      const commit = await api.createCommit(workspaceId, { message: trimmed, paths: [...paths] });
      // 写请求不因切换中止，但结果只回填到发起它的那个工作区。
      if (generation !== generationRef.current || selectedWorkspaceRef.current !== workspaceId) return;
      setCommitMessage('');
      setCommitPaths(new Set());
      setCommitDone(`已提交 ${commit.oid.slice(0, 7)}：${commit.summary}（${commit.paths.length} 个文件）`);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      if (selectedWorkspaceRef.current !== workspaceId) return;
      setCommitError({
        message: gitWriteErrorMessage(error),
        detail: error instanceof WorkspaceApiError ? detailNote(error.detail) : null,
      });
    } finally {
      if (generation === generationRef.current && selectedWorkspaceRef.current === workspaceId) setCommitBusy(false);
      // 失败时索引可能已被 intent-to-add 登记改变，必须重读；成功同样要刷新。
      await afterWrite(workspaceId, generation);
    }
  }, [api, authExpired, afterWrite]);

  /** 新建本地分支（起点固定 HEAD，由服务端决定）。 */
  const submitCreateBranch = useCallback(async (workspaceId: string, name: string) => {
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    setBranchBusy(true);
    setBranchError(null);
    setBranchDone(null);
    const generation = generationRef.current;
    try {
      const created = await api.createBranch(workspaceId, trimmed);
      if (generation !== generationRef.current || selectedWorkspaceRef.current !== workspaceId) return;
      setBranchName('');
      setBranchDone(`已创建分支 ${created.name}`);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      if (selectedWorkspaceRef.current !== workspaceId) return;
      setBranchError({
        message: gitWriteErrorMessage(error),
        detail: error instanceof WorkspaceApiError ? detailNote(error.detail) : null,
      });
    } finally {
      if (generation === generationRef.current && selectedWorkspaceRef.current === workspaceId) setBranchBusy(false);
    }
  }, [api, authExpired]);

  /** 切换到已存在的本地分支。 */
  const submitCheckout = useCallback(async (workspaceId: string, name: string) => {
    setBranchBusy(true);
    setBranchError(null);
    setBranchDone(null);
    const generation = generationRef.current;
    try {
      const repository = await api.checkoutBranch(workspaceId, name);
      if (generation !== generationRef.current || selectedWorkspaceRef.current !== workspaceId) return;
      setBranchDone(`已切换到 ${repository.branch ?? '分离 HEAD'}`);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      if (selectedWorkspaceRef.current !== workspaceId) return;
      setBranchError({
        message: gitWriteErrorMessage(error),
        detail: error instanceof WorkspaceApiError ? detailNote(error.detail) : null,
      });
    } finally {
      if (generation === generationRef.current && selectedWorkspaceRef.current === workspaceId) setBranchBusy(false);
      await afterWrite(workspaceId, generation);
    }
  }, [api, authExpired, afterWrite]);

  // —— Worktree ——

  /**
   * 读取当前项目的工作树列表。
   *
   * 工作树挂在项目下，但创建/删除都以主工作区为锚点；因此这里既校验认证代际，
   * 也校验仍停留在读它时的工作区，切走后迟到的列表不会写进新面板。
   */
  const loadWorktrees = useCallback(async (projectId: string, workspaceId: string) => {
    setWorktreeLoading(true);
    setWorktreeError(null);
    const generation = generationRef.current;
    try {
      const list = await api.listWorktrees(projectId);
      if (generation !== generationRef.current) return;
      if (selectedWorkspaceRef.current !== workspaceId) return;
      setWorktrees(list);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (selectedWorkspaceRef.current !== workspaceId) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      setWorktrees([]);
      setWorktreeError({ message: worktreeErrorMessage(error), detail: error instanceof WorkspaceApiError ? detailNote(error.detail) : null });
    } finally {
      if (generation === generationRef.current && selectedWorkspaceRef.current === workspaceId) setWorktreeLoading(false);
    }
  }, [api, authExpired]);

  /**
   * 创建工作树。
   *
   * `name` 省略即由服务端从分支名派生目录名；确认框留空时不发送该键（空串会被服务端拒绝）。
   */
  const submitCreateWorktree = useCallback(async (
    workspaceId: string,
    projectId: string,
    input: { branch: string; name: string },
  ) => {
    const branch = input.branch.trim();
    const name = input.name.trim();
    if (branch.length === 0) return;
    setWorktreeBusy(true);
    setWorktreeError(null);
    setWorktreeDone(null);
    const generation = generationRef.current;
    try {
      const created = await api.createWorktree(
        workspaceId,
        name.length > 0 ? { branch, name } : { branch },
      );
      if (generation !== generationRef.current || selectedWorkspaceRef.current !== workspaceId) return;
      setWorktreeBranch('');
      setWorktreeName('');
      setWorktreeDone(`已创建工作树 ${created.name}（${created.branch}）`);
      // 新工作树是一条新的 Workspace 行，必须重新拉该项目的资源树才会出现在左侧。
      await loadWorkspaces(projectId);
      if (selectedWorkspaceRef.current === workspaceId) await loadWorktrees(projectId, workspaceId);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      if (selectedWorkspaceRef.current !== workspaceId) return;
      setWorktreeError({ message: worktreeErrorMessage(error), detail: error instanceof WorkspaceApiError ? detailNote(error.detail) : null });
    } finally {
      if (generation === generationRef.current && selectedWorkspaceRef.current === workspaceId) setWorktreeBusy(false);
    }
  }, [api, authExpired, loadWorkspaces, loadWorktrees]);

  /** 删除工作树（只在二次确认后调用）；失败保留确认目标，让用户能看到原因再决定。 */
  const submitRemoveWorktree = useCallback(async (
    workspaceId: string,
    projectId: string,
    target: Worktree,
  ) => {
    setWorktreeBusy(true);
    setWorktreeError(null);
    setWorktreeDone(null);
    const generation = generationRef.current;
    try {
      const removed = await api.removeWorktree(workspaceId, target.workspaceId);
      if (generation !== generationRef.current || selectedWorkspaceRef.current !== workspaceId) return;
      setPendingRemoval(null);
      setWorktreeDone(
        removed
          ? `已删除工作树 ${target.name}`
          // removed=false 不是失败：目录本就不存在，只清理了登记。
          : `工作树 ${target.name} 的目录已不存在，已清理登记。`,
      );
      await loadWorkspaces(projectId);
      if (selectedWorkspaceRef.current === workspaceId) await loadWorktrees(projectId, workspaceId);
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isAuthError(error)) {
        authExpired('登录已过期，请重新登录。');
        return;
      }
      if (selectedWorkspaceRef.current !== workspaceId) return;
      setWorktreeError({ message: worktreeErrorMessage(error), detail: error instanceof WorkspaceApiError ? detailNote(error.detail) : null });
    } finally {
      if (generation === generationRef.current && selectedWorkspaceRef.current === workspaceId) setWorktreeBusy(false);
    }
  }, [api, authExpired, loadWorkspaces, loadWorktrees]);

  /** 关闭已打开的文件，并作废仍在途的读取。 */
  const closeFile = useCallback(() => {
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    gitSeqRef.current.begin('files:content');
    setOpenFile(null);
    setFileError(null);
    setFileLoading(false);
  }, []);

  /**
   * 文件名搜索：输入停顿 180ms 再发请求，并中止上一次搜索。
   *
   * 与资源树搜索同一节奏（`ResourceSearch` 的 debounce），避免每敲一个字就打一次磁盘。
   * 空查询直接清空结果，不发请求。
   */
  useEffect(() => {
    const workspaceId = selected.workspaceId;
    const query = searchQuery.trim();
    if (phase !== 'app' || workspaceId === null || query.length === 0) {
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      gitSeqRef.current.begin('files:search');
      setSearchResult(null);
      setSearchError(null);
      setSearchLoading(false);
      return;
    }
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const generation = generationRef.current;
    const timer = window.setTimeout(() => {
      const token = gitSeqRef.current.begin('files:search');
      setSearchLoading(true);
      setSearchError(null);
      void (async () => {
        try {
          const result = await api.searchFiles(workspaceId, query, { signal: controller.signal });
          if (generation !== generationRef.current || controller.signal.aborted) return;
          if (!gitSeqRef.current.isCurrent('files:search', token)) return;
          setSearchResult(result);
        } catch (error) {
          if (generation !== generationRef.current || controller.signal.aborted) return;
          if (!gitSeqRef.current.isCurrent('files:search', token)) return;
          if (isAuthError(error)) {
            authExpired('登录已过期，请重新登录。');
            return;
          }
          setSearchResult(null);
          setSearchError(fileErrorMessage(error));
        } finally {
          if (gitSeqRef.current.isCurrent('files:search', token)) setSearchLoading(false);
        }
      })();
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [phase, selected.workspaceId, searchQuery, api, authExpired]);

  // —— 工作区变更监听 ——

  /**
   * 订阅当前工作区的变更事件。
   *
   * 时序固定为「先 dispose 旧实例，再建新实例」：旧 socket 的迟到帧因此不会再触发刷新，
   * 切工作区不会出现「旧仓库的事件刷新了新面板」。收到失效通知后只做整体重取，
   * 不使用 revision 覆盖任何数据——服务端不承诺增量语义。
   */
  useEffect(() => {
    watchRef.current?.dispose();
    watchRef.current = null;
    setWatchStatus(null);
    setWatchDetail(null);
    if (phase !== 'app' || selected.workspaceId === null) return;
    if (typeof window === 'undefined' || typeof WebSocket !== 'function') return;

    const workspaceId = selected.workspaceId;
    const connection = new WorkspaceConnection({ url: api.getWebSocketUrl() });
    watchRef.current = connection;
    connection.subscribe(workspaceId, {
      onInvalidate: () => {
        // 只处理「当前仍是这个工作区」的通知；切走后旧实例已 dispose，这里是第二道保险。
        if (selectedWorkspaceRef.current !== workspaceId) return;
        // 全部在回调体里显式发起，不放进 setState updater：updater 必须是纯函数。
        void loadGitStatus(workspaceId);
        void loadDirectory(workspaceId, dirPathRef.current);
        const openPath = openFilePathRef.current;
        if (openPath !== null) void openFileContent(workspaceId, openPath);
        if (selected.projectId !== null) void loadWorktrees(selected.projectId, workspaceId);
      },
      onStatus: (status, detail) => {
        if (selectedWorkspaceRef.current !== workspaceId) return;
        if (status === 'stopped' && detail?.code === 'UNAUTHORIZED') {
          authExpired('登录已过期，请重新登录。');
          return;
        }
        setWatchStatus(status);
        setWatchDetail(detail === undefined ? null : { attempt: detail.attempt, code: detail.code });
      },
    });

    return () => {
      // 切工作区/登出/卸载：释放订阅与内核监听资源。
      connection.dispose();
      if (watchRef.current === connection) watchRef.current = null;
    };
  }, [phase, selected.workspaceId, selected.projectId, api, loadGitStatus, loadDirectory, openFileContent, loadWorktrees, authExpired]);

  // 切工作区：复位 diff 并重读状态；离开时中止在途请求。
  useEffect(() => {
    const workspaceId = selected.workspaceId;
    gitDiffAbortRef.current?.abort();
    gitDiffAbortRef.current = null;
    gitSeqRef.current.begin('git:diff');
    setDiffTarget(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    // 文件面板同样属于「当前工作区」的视图：目录、打开的文件与搜索结果一并复位。
    dirAbortRef.current?.abort();
    dirAbortRef.current = null;
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    gitSeqRef.current.begin('files:dir');
    gitSeqRef.current.begin('files:content');
    gitSeqRef.current.begin('files:search');
    setDirPath('');
    setListing(null);
    setListingError(null);
    setListingLoading(false);
    setOpenFile(null);
    setFileError(null);
    setFileLoading(false);
    setSearchQuery('');
    setSearchResult(null);
    setSearchError(null);
    setSearchLoading(false);
    setWorktrees(null);
    setWorktreeError(null);
    setWorktreeLoading(false);
    setWorktreeDone(null);
    // 未执行的删除确认必须随工作区一起作废，否则可能删到新工作区里的同名树。
    setPendingRemoval(null);
    setWorktreeName('');
    setWorktreeBranch('');
    if (phase !== 'app' || workspaceId === null) {
      gitStatusAbortRef.current?.abort();
      gitStatusAbortRef.current = null;
      gitSeqRef.current.begin('git:status');
      setGitStatus(null);
      setGitStatusError(null);
      setGitLoading(false);
      return;
    }
    void loadGitStatus(workspaceId);
    void loadDirectory(workspaceId, '');
    // 工作树列表按项目取；切项目或切工作区都重读，避免显示上一个项目的树。
    if (selected.projectId !== null) void loadWorktrees(selected.projectId, workspaceId);
    return () => {
      gitStatusAbortRef.current?.abort();
      gitStatusAbortRef.current = null;
    };
  }, [phase, selected.workspaceId, selected.projectId, loadGitStatus, loadDirectory, loadWorktrees]);

  if (phase !== 'app') {
    return (
      <LoginScreen
        checking={phase === 'checking'}
        busy={loginBusy}
        error={authError}
        notice={authNotice}
        onSubmit={(password) => void login(password)}
      />
    );
  }

  const activeProject = projects.find((item) => item.id === selected.projectId) ?? null;
  const activeWorkspace = selected.workspaceId
    ? workspaces[selected.projectId ?? '']?.find((item) => item.id === selected.workspaceId) ?? null
    : null;
  const activeSession = findSession(sessions, selected.workspaceId, selected.sessionId);
  const changeRows = gitStatus === null ? [] : toChangeRows(gitStatus.entries);
  const watchNote = watchStatus === null || watchStatus === 'live' || watchStatus === 'idle'
    ? null
    : watchStatus === 'recovering'
      ? `监听已中断，正在恢复${watchDetail?.attempt === undefined ? '' : `（第 ${watchDetail.attempt} 次）`}。`
      : watchStatus === 'unsupported'
        ? '当前平台不支持变更监听，需要手动刷新。'
        : watchStatus === 'stopped'
          ? `变更监听已停止${watchDetail?.code === undefined ? '' : `（${watchDetail.code}）`}，需要手动刷新。`
          : watchStatus === 'snapshot'
            ? '监听历史不足，已按快照重新读取。'
            : null;
  const changeStats = countChanges(changeRows);
  const searchTerm = resourceSearch.trim().toLocaleLowerCase();
  const matchesProject = (project: Project): boolean => project.name.toLocaleLowerCase().includes(searchTerm);
  const matchesWorkspace = (workspace: Workspace): boolean => workspace.name.toLocaleLowerCase().includes(searchTerm);
  const matchesSession = (session: Session): boolean => session.title.toLocaleLowerCase().includes(searchTerm);
  const projectHasSearchMatch = (project: Project): boolean => matchesProject(project)
    || (workspaces[project.id] ?? []).some((workspace) => (
      matchesWorkspace(workspace) || (sessions[workspace.id] ?? []).some(matchesSession)
    ));
  const visibleProjects = [...projects]
    .filter((project) => searchTerm.length === 0 || projectHasSearchMatch(project))
    .sort((left, right) => resourceSort === 'name'
      ? left.name.localeCompare(right.name, 'zh-CN', { sensitivity: 'base', numeric: true })
      : right.updatedAt - left.updatedAt);
  // 切换会话后的一帧内 reducer 仍持有旧会话数据；按当前选择兜底，避免串会话显示。
  const displayView: SessionView = view.sessionId === selected.sessionId
    ? view
    : {
        ...initialView(),
        sessionId: selected.sessionId,
        historyStatus: selected.sessionId ? 'loading' : 'idle',
      };
  const hasPendingPrompt = displayView.timeline.some((entry) => entry.kind === 'user' && entry.status === 'pending');
  const canAbort = hasPendingPrompt || displayView.runtime === 'running';
  // 队列指令只在真实运行中可用；连接未就绪或无真实运行时明确禁用并说明原因。
  const queueBlocked = displayView.connection.status !== 'ready'
    ? '连接就绪后才能投递。'
    : displayView.runtime === 'running'
      ? null
      : displayView.runtime === 'unknown'
        ? '运行状态待确认，暂不能投递。'
        : '当前没有正在运行的执行。';
  const composerBlocked = selected.sessionId === null
    ? '先从左侧选择或创建一个会话。'
    : mode !== 'prompt'
      ? queueBlocked
      : displayView.connection.status !== 'ready'
        ? '连接就绪后才能发送。'
        : hasPendingPrompt
          ? '上一条已提交，等待确认后可再次发送。'
          : null;
  const canQueue = mode !== 'prompt';
  const composerBusy = canQueue ? queuePending : hasPendingPrompt;

  // 只列部署方已配置凭据的 Provider 的模型；其余目录条目只读展示，不提供选择。
  const configuredProviders = new Set(
    (modelCatalog?.providers ?? []).filter((provider) => provider.credentialConfigured).map((provider) => provider.id),
  );
  const modelOptions = (modelCatalog?.models ?? []).filter((model) => configuredProviders.has(model.provider));
  // 连接未就绪、有真实运行、有待确认 Prompt 或队列命令在途时，选择与应用一起禁用。
  const modelBusy = modelApplying
    || displayView.connection.status !== 'ready'
    || displayView.runtime === 'running'
    || hasPendingPrompt
    || queuePending;
  const modelApplyBlocked = modelDraft === ''
    ? '先选择一个模型。'
    : displayView.connection.status !== 'ready'
      ? '连接就绪后才能切换。'
      : displayView.runtime === 'running'
        ? '会话正在处理请求，稍后重试。'
        : hasPendingPrompt
          ? '上一条已提交，等待确认后可切换。'
          : queuePending
            ? '队列指令提交中，稍后重试。'
            : modelApplying
              ? '正在切换模型…'
              : null;
  const modelStatus = modelFeedback
    ?? (modelCatalogError !== null
      ? { tone: 'error' as const, message: modelCatalogError }
      : modelCatalogLoading
        ? { tone: 'hint' as const, message: '正在读取模型目录…' }
        : modelCatalog !== null && modelOptions.length === 0
          ? { tone: 'hint' as const, message: '部署方尚未配置模型凭据。' }
          : modelApplyBlocked !== null
            ? { tone: 'hint' as const, message: modelApplyBlocked }
            : null);

  const forkEntriesCurrent = forkEntries?.sessionId === selected.sessionId
    ? forkEntries.entries
    : null;
  const forkEntriesErrorCurrent = forkEntriesError?.sessionId === selected.sessionId
    ? forkEntriesError.message
    : null;
  const forkFeedbackCurrent = forkFeedback?.sessionId === selected.sessionId
    ? forkFeedback
    : null;
  const forkBusy = selected.sessionId !== null && forkBusySessions.has(selected.sessionId);
  const forkBlocked = selected.sessionId === null
    ? '先从左侧选择一个会话。'
    : forkBusy
      ? '正在创建分支…'
      : displayView.connection.status !== 'ready'
        ? '连接就绪后才能创建分支。'
        : displayView.runtime === 'running'
          ? '会话正在处理请求，稍后重试。'
          : hasPendingPrompt
            ? '上一条已提交，等待确认后可创建分支。'
            : queuePending
              ? '队列指令提交中，稍后重试。'
              : null;
  /**
   * 状态行优先级：本次创建反馈 > 条目读取错误 > 禁用原因 > 读取中 > 空列表说明。
   * 空列表仍可复制整个会话，因此只给提示，不阻止创建。
   */
  const forkStatus = forkFeedbackCurrent !== null
    ? { tone: forkFeedbackCurrent.tone, message: forkFeedbackCurrent.message }
    : forkEntriesErrorCurrent !== null
      ? { tone: 'error' as const, message: forkEntriesErrorCurrent }
      : forkBlocked !== null
        ? { tone: 'hint' as const, message: forkBlocked }
        : forkEntriesLoading
          ? { tone: 'hint' as const, message: '正在读取分支条目…' }
          : forkEntriesCurrent !== null && forkEntriesCurrent.length === 0
            ? { tone: 'hint' as const, message: '该会话没有可分支的消息，将复制整个会话。' }
            : null;
  // 切会话首帧旧草稿可能还在：只有仍存在于当前条目里才作为选中值，避免错位。
  const forkDraftValue = forkDraft.length > 0
    && (forkEntriesCurrent ?? []).some((entry) => entry.entryId === forkDraft)
    ? forkDraft
    : '';
  // 扩展交互同样按会话归属过滤：异步回调迟到时不会把旧会话的请求显示到当前会话。
  const extensionUiCurrent = extensionUi !== null && extensionUi.sessionId === selected.sessionId
    ? extensionUi.request
    : null;
  const extensionNotifyCurrent = extensionNotify !== null && extensionNotify.sessionId === selected.sessionId
    ? extensionNotify.notify
    : null;

  return (
    <div className={`app${terminalExpanded && inspectorTab === 'terminal' ? ' terminal-expanded' : ''}`}>
      <header className="topbar">
        <button
          className="btn icon-btn nav-toggle"
          type="button"
          data-testid="nav-toggle"
          aria-expanded={navOpen}
          onClick={() => (navOpen ? setNavOpen(false) : openDrawer('nav'))}
        >
          项目
        </button>
        <span className="brand">Pi Workspace</span>
        {showMachinePicker && (
          <select
            className="composer-mode"
            data-testid="machine-select"
            aria-label="切换机器"
            title="切换机器"
            value={machineId}
            onChange={(event) => switchMachine(event.target.value)}
          >
            {machineOptions.map((machine) => (
              <option key={machine.id} value={machine.id}>{machine.name}</option>
            ))}
          </select>
        )}
        <span className="topbar-status" data-testid="status-bar">
          <StatusBadge label={`连接：${connectionLabel(displayView.connection)}`} tone={connectionTone(displayView.connection)} />
          <StatusBadge label={`运行：${runtimeLabel(displayView.runtime)}`} tone={runtimeTone(displayView.runtime)} />
        </span>
        <span className="topbar-actions">
          <button className="btn" type="button" data-testid="theme-toggle" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? '浅色主题' : '深色主题'}
          </button>
          <button
            className="btn icon-btn terminal-toggle"
            type="button"
            data-testid="terminal-toggle"
            onClick={() => {
              setInspectorTab('terminal');
              if (narrow) openDrawer('inspector');
              else setInspectorOpen(true);
            }}
          >终端</button>
          <button
            className="btn icon-btn inspector-toggle"
            type="button"
            aria-expanded={inspectorOpen}
            data-testid="inspector-toggle"
            onClick={() => (inspectorOpen ? setInspectorOpen(false) : openDrawer('inspector'))}
          >
            会话信息
          </button>
          <button className="btn" type="button" data-testid="logout" disabled={logoutBusy} onClick={() => void logout()}>
            {logoutBusy ? '退出中…' : '退出登录'}
          </button>
        </span>
      </header>

      {navOpen && <button className="scrim" type="button" aria-label="关闭导航" onClick={() => setNavOpen(false)} />}

      <aside
        className={`tree${navOpen ? ' open' : ''}`}
        aria-label="资源导航"
        ref={treeRef}

      >
        <div className="tree-head">
          <span className="section-title">项目</span>
          <button
            className="btn ghost"
            type="button"
            data-testid="new-project-toggle"
            onClick={() => setShowNewProject((value) => !value)}
          >
            {showNewProject ? '取消' : '新增项目'}
          </button>
        </div>

        <div className="tree-tools">
          <input
            ref={resourceSearchRef}
            className="tree-search"
            type="search"
            data-testid="resource-search"
            aria-label="搜索项目和会话"
            placeholder="搜索项目和会话 · Ctrl/⌘K"
            value={resourceSearch}
            onChange={(event) => setResourceSearch(event.target.value)}
          />
          <select
            className="tree-sort"
            data-testid="resource-sort"
            aria-label="资源排序"
            value={resourceSort}
            onChange={(event) => setResourceSort(event.target.value as 'activity' | 'name')}
          >
            <option value="activity">最近更新</option>
            <option value="name">名称</option>
          </select>
        </div>
        <p className="tree-shortcuts">Ctrl/⌘K 搜索 · Enter 发送 · Shift+Enter 换行 · Esc 关闭面板</p>

        {showNewProject && (
          <NewProjectForm busy={projectsLoading} onCancel={() => setShowNewProject(false)} onSubmit={createProject} />
        )}

        {treeError && <p className="inline-error">{treeError}</p>}
        {projectsLoading && <p className="hint">加载项目…</p>}
        {!projectsLoading && projects.length === 0 && !treeError && (
          <p className="hint">还没有项目。新增一个服务机上的目录开始。</p>
        )}
        {searchIndexLoading && <p className="hint" role="status">正在搜索项目与会话…</p>}
        {searchTerm && !searchIndexLoading && visibleProjects.length === 0 && (
          <p className="hint">没有匹配的项目或会话。</p>
        )}

        <ul className="tree-list">
          {visibleProjects.map((project) => {
            const projectNameMatches = searchTerm.length > 0 && matchesProject(project);
            const projectWorkspaces = workspaces[project.id];
            const visibleWorkspaces = (projectWorkspaces ?? []).filter((workspace) => (
              searchTerm.length === 0
              || projectNameMatches
              || matchesWorkspace(workspace)
              || (sessions[workspace.id] ?? []).some(matchesSession)
            ));
            const projectOpen = expandedProjects.has(project.id) || searchTerm.length > 0;
            return (
              <Collapsible
                key={project.id}
                asChild
                open={projectOpen}
                onOpenChange={() => toggleProject(project.id)}
              >
                <li>
                  <div className="tree-row-group">
                    <CollapsibleTrigger asChild>
                      <button
                        className={`tree-row${selected.projectId === project.id ? ' current' : ''}`}
                        type="button"
                        data-testid="project-row"
                      >
                        <span className="caret" aria-hidden="true">{projectOpen ? '▾' : '▸'}</span>
                        <span className="tree-name">{project.name}</span>
                      </button>
                    </CollapsibleTrigger>
                    <button className="btn ghost small rename-resource" type="button" onClick={() => void renameProject(project)}>
                      重命名
                    </button>
                  </div>
                  <CollapsibleContent asChild>
                    {/* 缩进与竖向引导线原为 .tree-children，已等值迁到 Tailwind 类。 */}
                    <ul className="ml-[10px] pl-[6px] border-l border-solid border-border">
                      {projectWorkspaces === undefined && <li className="hint">加载工作区…</li>}
                      {projectWorkspaces?.length === 0 && <li className="hint">该项目没有工作区。</li>}
                      {visibleWorkspaces.map((workspace) => {
                        const workspaceSessions = sessions[workspace.id];
                        const workspaceNameMatches = searchTerm.length > 0 && matchesWorkspace(workspace);
                        const visibleSessions = [...(workspaceSessions ?? [])]
                          .filter((session) => searchTerm.length === 0 || projectNameMatches || workspaceNameMatches || matchesSession(session))
                          .sort((left, right) => resourceSort === 'name'
                            ? left.title.localeCompare(right.title, 'zh-CN', { sensitivity: 'base', numeric: true })
                            : right.lastActiveAt - left.lastActiveAt);
                        const workspaceOpen = expandedWorkspaces.has(workspace.id)
                          || (searchTerm.length > 0 && (projectNameMatches || workspaceNameMatches || visibleSessions.length > 0));
                        return (
                          <Collapsible
                            key={workspace.id}
                            asChild
                            open={workspaceOpen}
                            onOpenChange={() => toggleWorkspace(workspace.id)}
                          >
                            <li>
                              <div className="tree-row-group">
                                <CollapsibleTrigger asChild>
                                  <button
                                    className={`tree-row${selected.workspaceId === workspace.id ? ' current' : ''}`}
                                    type="button"
                                    data-testid="workspace-row"
                                    aria-current={selected.workspaceId === workspace.id ? 'true' : undefined}
                                    // 展开/折叠由 CollapsibleTrigger 负责；点击本身把工作区设为当前，
                                    // 右侧 Inspector 的变更与文件面板才有明确的目标工作区。
                                    onClick={() => selectWorkspace(project.id, workspace.id)}
                                  >
                                    <span className="caret" aria-hidden="true">{workspaceOpen ? '▾' : '▸'}</span>
                                    <span className="tree-name">{workspace.name}</span>
                                  </button>
                                </CollapsibleTrigger>
                                <button
                                  className="btn ghost small"
                                  type="button"
                                  data-testid="create-session"
                                  disabled={creatingSessionFor === workspace.id}
                                  onClick={() => void createSession(project.id, workspace.id)}
                                >
                                  {creatingSessionFor === workspace.id ? '创建中…' : '新建会话'}
                                </button>
                              </div>
                              <CollapsibleContent asChild>
                                <ul className="ml-[10px] pl-[6px] border-l border-solid border-border">
                                  {workspaceSessions === undefined && <li className="hint">加载会话…</li>}
                                  {workspaceSessions?.length === 0 && <li className="hint">还没有会话。</li>}
                                  {visibleSessions.map((session) => (
                                    <li key={session.id} className="tree-row-group session-group">
                                      <button
                                        className={`tree-row session${selected.sessionId === session.id ? ' current' : ''}`}
                                        type="button"
                                        aria-current={selected.sessionId === session.id ? 'true' : undefined}
                                        aria-label={`会话 ${session.title || '未命名会话'}`}
                                        data-testid="session-row"
                                        onClick={() => selectSession(project.id, workspace.id, session.id)}
                                      >
                                        <span className="tree-name">{session.title || '未命名会话'}</span>
                                        <span className="tree-meta">{formatTime(session.lastActiveAt)}</span>
                                      </button>
                                      <button className="btn ghost small rename-resource" type="button" onClick={() => void renameSession(workspace.id, session)}>
                                        重命名
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                              </CollapsibleContent>
                            </li>
                          </Collapsible>
                        );
                      })}
                    </ul>
                  </CollapsibleContent>
                </li>
              </Collapsible>
            );
          })}
        </ul>
      </aside>

      <main className="main" aria-label="会话" ref={mainRef}>
        {authError && (
          <div className="app-banner" role="alert">
            <span>{authError}</span>
            <button className="btn ghost small" type="button" onClick={() => setAuthError(null)}>关闭</button>
          </div>
        )}
        <div className="main-head">
          <div className="main-title">
            <h1 data-testid="session-title">{activeSession?.title || '未选择会话'}</h1>
            <p className="sub">
              {activeProject?.name ?? '—'} / {activeWorkspace?.name ?? '—'}
            </p>
          </div>
          <button
            className="btn"
            type="button"
            disabled={!selected.sessionId || displayView.refreshing || hasPendingPrompt}
            data-testid="refresh-history"
            title={hasPendingPrompt ? '当前命令尚未确认，暂不能刷新' : '重新读取已保存的对话'}
            onClick={() => void refreshHistory()}
          >
            {displayView.refreshing ? '刷新中…' : '刷新已保存对话'}
          </button>
        </div>

        <SessionNotices view={displayView} onReopen={() => setRetryKey((value) => value + 1)} onDismiss={() => dispatch({ type: 'notice', sessionId: null, message: null })} />

        <MessageList
          view={displayView}
          hasSession={selected.sessionId !== null}
          onLoadOlder={() => void loadOlder()}
        />

        {extensionNotifyCurrent !== null && (
          <div className="notices" aria-live="polite">
            <p className={`notice${extensionNotifyCurrent.notifyType === 'error' ? ' bad' : extensionNotifyCurrent.notifyType === 'warning' ? ' warn' : ''}`}>
              <span className="msg-body">{extensionNotifyCurrent.message}</span>
              <button className="btn ghost small" type="button" onClick={() => setExtensionNotify(null)}>
                关闭
              </button>
            </p>
          </div>
        )}

        {extensionUiCurrent !== null && (
          <ExtensionUiPanel
            key={extensionUiCurrent.requestId}
            request={extensionUiCurrent}
            ready={displayView.connection.status === 'ready'}
            onSubmit={respondExtensionUi}
          />
        )}

        {selected.sessionId !== null && (
          // 以 sessionId 作为 key：切会话整体重建，旧实例在途请求随卸载中止，输入也不残留。
          <TaskPanel
            key={selected.sessionId}
            api={api}
            sessionId={selected.sessionId}
            errorMessage={apiErrorMessage}
          />
        )}

        {selected.projectId !== null && (
          // 按机器 + 项目重建：切会话不丢工作流追踪，切项目或切机器才重新开始。
          <WorkflowPanel
            key={`${machineId}:${selected.projectId}`}
            api={api}
            sessionOptions={workflowOptions}
            errorMessage={apiErrorMessage}
          />
        )}

        <Composer
          mode={mode}
          onModeChange={setMode}
          queueDisabled={selected.sessionId === null || queueBlocked !== null}
          queueDisabledReason={queueBlocked}
          blockedReason={composerBlocked}
          busy={composerBusy}
          canAbort={canAbort}
          onSubmit={(text) => void submitPrompt(text)}
          onAbort={() => void abortPrompt()}
        />
      </main>

      <aside
        className={`inspector${inspectorOpen ? ' open' : ''}`}
        aria-label="会话信息"
        ref={inspectorRef}

      >
        <div className="inspector-head">
          <span className="section-title">会话信息</span>
          <button className="btn ghost small inspector-close" type="button" onClick={() => setInspectorOpen(false)}>
            关闭
          </button>
        </div>
        {selected.workspaceId !== null && (
          <div className="inspector-tabs" role="tablist" aria-label="Inspector 分区">
            <button
              className={`btn small${inspectorTab === 'changes' ? ' current' : ''}`}
              type="button"
              role="tab"
              aria-selected={inspectorTab === 'changes'}
              data-testid="inspector-tab-changes"
              onClick={() => setInspectorTab('changes')}
            >
              变更
            </button>
            <button
              className={`btn small${inspectorTab === 'files' ? ' current' : ''}`}
              type="button"
              role="tab"
              aria-selected={inspectorTab === 'files'}
              data-testid="inspector-tab-files"
              onClick={() => setInspectorTab('files')}
            >
              文件
            </button>
            <button
              className={`btn small${inspectorTab === 'terminal' ? ' current' : ''}`}
              type="button"
              role="tab"
              aria-selected={inspectorTab === 'terminal'}
              data-testid="inspector-tab-terminal"
              onClick={() => setInspectorTab('terminal')}
            >
              终端
            </button>
          </div>
        )}

        {selected.workspaceId === null ? (
          <p className="hint">从左侧选择一个工作区后，这里显示它的变更与文件。</p>
        ) : (
          <>
            <div className="inspector-pane" hidden={inspectorTab !== 'files'}>
              <FileBrowserPanel
                hasWorkspace={selected.workspaceId !== null}
                dirPath={dirPath}
                listing={listing}
                listingError={listingError}
                listingLoading={listingLoading}
                file={openFile}
                fileError={fileError}
                fileLoading={fileLoading}
                searchQuery={searchQuery}
                searchResult={searchResult}
                searchError={searchError}
                searchLoading={searchLoading}
                onOpenDirectory={(path) => {
                  setDirPath(path);
                  void loadDirectory(selected.workspaceId!, path);
                }}
                onOpenFile={(path) => {
                  if (selected.workspaceId) void openFileContent(selected.workspaceId, path);
                }}
                onCloseFile={closeFile}
                onSearchChange={setSearchQuery}
              />
            </div>
            <div className="inspector-pane" hidden={inspectorTab !== 'changes'}>
              <GitChangesPanel
                hasWorkspace={selected.workspaceId !== null}
                status={gitStatus}
                rows={changeRows}
                stats={changeStats}
                loading={gitLoading}
                error={gitStatusError}
                target={diffTarget}
                diff={diff}
                diffLoading={diffLoading}
                diffError={diffError}
                onOpenDiff={(target) => {
                  if (selected.workspaceId) void openDiff(selected.workspaceId, target);
                }}
                onCloseDiff={closeDiff}
                onReload={() => {
                  if (selected.workspaceId) void loadGitStatus(selected.workspaceId);
                }}
                recordedBranch={activeWorkspace?.gitBranch ?? null}
                watchNote={watchNote}
                commitMessage={commitMessage}
                commitPaths={commitPaths}
                commitBusy={commitBusy}
                commitError={commitError}
                commitDone={commitDone}
                branchName={branchName}
                branchBusy={branchBusy}
                branchError={branchError}
                branchDone={branchDone}
                onCommitMessageChange={(value) => {
                  setCommitMessage(value);
                  setCommitError(null);
                  setCommitDone(null);
                }}
                onTogglePath={(path) => {
                  setCommitPaths((previous) => {
                    const next = new Set(previous);
                    if (next.has(path)) next.delete(path);
                    else next.add(path);
                    return next;
                  });
                  setCommitError(null);
                }}
                onSelectAll={(paths) => {
                  setCommitPaths(new Set(paths));
                  setCommitError(null);
                }}
                onClearPaths={() => {
                  setCommitPaths(new Set());
                  setCommitError(null);
                }}
                onSubmitCommit={() => {
                  if (selected.workspaceId) {
                    void submitCommit(selected.workspaceId, [...commitPaths], commitMessage);
                  }
                }}
                onBranchNameChange={(value) => {
                  setBranchName(value);
                  setBranchError(null);
                  setBranchDone(null);
                }}
                onCreateBranch={() => {
                  if (selected.workspaceId) void submitCreateBranch(selected.workspaceId, branchName);
                }}
                onCheckoutBranch={(name) => {
                  if (selected.workspaceId) void submitCheckout(selected.workspaceId, name);
                }}
              />
            </div>
            <TerminalPanel
              key={selected.workspaceId}
              workspaceId={selected.workspaceId!}
              active={inspectorTab === 'terminal'}
              url={api.getWebSocketUrl()}
              onExpandedChange={setTerminalExpanded}
            />
          </>
        )}

        {selected.projectId !== null && selected.workspaceId !== null && (
          <WorktreePanel
            hasProject
            items={worktrees}
            loading={worktreeLoading}
            error={worktreeError}
            busy={worktreeBusy}
            done={worktreeDone}
            branch={worktreeBranch}
            name={worktreeName}
            pending={pendingRemoval}
            onBranchChange={(value) => {
              setWorktreeBranch(value);
              setWorktreeError(null);
              setWorktreeDone(null);
            }}
            onNameChange={(value) => {
              setWorktreeName(value);
              setWorktreeError(null);
              setWorktreeDone(null);
            }}
            onCreate={() => {
              if (selected.workspaceId && selected.projectId) {
                void submitCreateWorktree(selected.workspaceId, selected.projectId, {
                  branch: worktreeBranch,
                  name: worktreeName,
                });
              }
            }}
            // 第一次点击只进入确认态，不发任何写请求。
            onRequestRemove={(target) => {
              setPendingRemoval(target);
              setWorktreeError(null);
              setWorktreeDone(null);
            }}
            onCancelRemove={() => setPendingRemoval(null)}
            onConfirmRemove={() => {
              if (selected.workspaceId && selected.projectId && pendingRemoval) {
                void submitRemoveWorktree(selected.workspaceId, selected.projectId, pendingRemoval);
              }
            }}
          />
        )}
        <ResourceInventory
          catalog={resourceCatalog}
          loading={resourceCatalogLoading}
          error={resourceCatalogError}
          onRetry={() => setResourceCatalogRetry((value) => value + 1)}
        />
        <dl className="meta">
          <dt>项目</dt>
          <dd>{activeProject?.name ?? '—'}</dd>
          <dt>工作区</dt>
          <dd>{activeWorkspace?.name ?? '—'}</dd>
          <dt>会话</dt>
          <dd>{activeSession?.title ?? '—'}</dd>
          <dt>服务端状态</dt>
          <dd>{activeSession?.status ?? '—'}</dd>
          <dt>模型</dt>
          <dd data-testid="runtime-model">{runtimeModelLabel(displayView.runtimeState)}</dd>
          <dt><label htmlFor="session-model">会话模型</label></dt>
          <dd>
            <div className="model-picker">
              <select
                id="session-model"
                className="model-select"
                data-testid="model-select"
                value={modelDraft}
                disabled={modelOptions.length === 0 || modelBusy}
                onChange={(event) => {
                  setModelDraft(event.target.value);
                  setModelFeedback(null);
                }}
              >
                <option value="">选择模型</option>
                {modelOptions.map((model) => (
                  <option key={`${model.provider}/${model.id}`} value={encodeModelValue(model.provider, model.id)}>
                    {`${model.name}（${model.provider} / ${model.id}）`}
                  </option>
                ))}
              </select>
              <button
                className="btn small"
                type="button"
                data-testid="model-apply"
                disabled={modelApplyBlocked !== null}
                title={modelApplyBlocked ?? undefined}
                onClick={() => void applyModel()}
              >
                {modelApplying ? '切换中…' : '应用模型'}
              </button>
            </div>
            {modelStatus !== null && (
              <p
                className={modelStatus.tone === 'error' ? 'inline-error' : modelStatus.tone === 'ok' ? 'write-done' : 'hint'}
                role={modelStatus.tone === 'error' ? 'alert' : undefined}
              >
                {modelStatus.message}
                {modelCatalogError !== null && modelStatus.tone === 'error' && (
                  <button className="btn small model-retry" type="button" onClick={() => setModelCatalogRetry((value) => value + 1)}>
                    重试
                  </button>
                )}
              </p>
            )}
          </dd>
          {selected.sessionId !== null && (
            <>
              <dt><label htmlFor="fork-entry">会话分支</label></dt>
              <dd>
                <div className="model-picker">
                  <select
                    id="fork-entry"
                    className="model-select"
                    data-testid="fork-entry-select"
                    value={forkDraftValue}
                    disabled={forkBusy || forkEntriesCurrent === null}
                    aria-describedby="fork-entry-note"
                    onChange={(event) => {
                      setForkDraft(event.target.value);
                      setForkFeedback(null);
                    }}
                  >
                    <option value="">整个会话（复制全部消息）</option>
                    {(forkEntriesCurrent ?? []).map((entry) => (
                      <option key={entry.entryId} value={entry.entryId}>
                        {forkEntryLabel(entry)}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn small"
                    type="button"
                    data-testid="fork-create"
                    disabled={forkBlocked !== null}
                    title={forkBlocked ?? '从所选条目（含该条消息）创建分支'}
                    onClick={() => void createFork()}
                  >
                    {forkBusy ? '创建中…' : '创建分支'}
                  </button>
                </div>
                <p className="hint" id="fork-entry-note">
                  选择条目会包含该条消息及其之前的对话；默认复制整个会话。
                </p>
                <p
                  className={forkStatus?.tone === 'error' ? 'inline-error' : forkStatus?.tone === 'ok' ? 'write-done' : 'hint'}
                  data-testid="fork-status"
                  role={forkStatus?.tone === 'error' ? 'alert' : 'status'}
                >
                  {forkStatus?.message ?? ''}
                  {forkEntriesErrorCurrent !== null && (
                    <button
                      className="btn small model-retry"
                      type="button"
                      onClick={() => setForkRetry((value) => value + 1)}
                    >
                      重试
                    </button>
                  )}
                </p>
              </dd>
            </>
          )}
          <dt>思考等级</dt>
          <dd data-testid="runtime-thinking">{runtimeThinkingLabel(displayView.runtimeState)}</dd>
          <dt>上下文（估算）</dt>
          <dd data-testid="runtime-context">{runtimeContextLabel(displayView.runtimeState)}</dd>
          <dt>累计用量</dt>
          <dd data-testid="runtime-usage">{runtimeUsageLabel(displayView.runtimeState)}</dd>
          <dt>总计</dt>
          <dd data-testid="runtime-total-tokens">{runtimeTotalTokensLabel(displayView.runtimeState)}</dd>
          <dt>估算费用</dt>
          <dd data-testid="runtime-cost">{runtimeCostLabel(displayView.runtimeState)}</dd>
          <dt>连接</dt>
          <dd><StatusBadge label={connectionLabel(displayView.connection)} tone={connectionTone(displayView.connection)} /></dd>
          <dt>运行</dt>
          <dd><StatusBadge label={runtimeLabel(displayView.runtime)} tone={runtimeTone(displayView.runtime)} /></dd>
          <dt>已保存消息</dt>
          <dd>{displayView.history.length} 条{displayView.rejectedCount > 0 ? `（${displayView.rejectedCount} 条结构无法展示）` : ''}</dd>
          <dt>实时输出</dt>
          <dd>{displayView.timeline.filter((entry) => entry.kind === 'live').length} 段</dd>
          <dt>记录模型</dt>
          <dd>
            {activeSession?.modelProvider && activeSession.modelId
              ? `${activeSession.modelProvider} / ${activeSession.modelId}`
              : '尚未记录'}
          </dd>
          <dt>最近活动</dt>
          <dd>{formatTime(activeSession?.lastActiveAt ?? 0) || '—'}</dd>
        </dl>
        {/* 运行资源是整机口径：切会话只用于中止在途请求，不参与取数条件。 */}
        <RuntimeStatsPanel
          key={selected.sessionId ?? 'no-session'}
          api={api}
          errorMessage={apiErrorMessage}
        />
      </aside>
    </div>
  );
}

/** 登录界面：密码只存在于组件状态，提交后立即清空。 */
function LoginScreen(props: {
  checking: boolean;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onSubmit: (password: string) => void;
}): React.JSX.Element {
  const [password, setPassword] = useState('');

  if (props.checking) {
    return (
      <div className="auth">
        <div className="auth-card">
          <p className="hint">正在检查登录状态…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="auth">
      <form
        className="auth-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (password.length === 0 || props.busy) return;
          const value = password;
          setPassword('');
          props.onSubmit(value);
        }}
      >
        <h1>Pi Workspace</h1>
        <p className="hint">使用管理员密码登录。密码只用于本次请求，不会保存在浏览器里。</p>
        <label className="field">
          <span>管理员密码</span>
          <input
            type="password"
            data-testid="login-password"
            value={password}
            autoComplete="current-password"
            autoFocus
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {props.notice && <p className="hint" role="status">{props.notice}</p>}
        {props.error && <p className="inline-error" role="alert">{props.error}</p>}
        <button className="btn primary" type="submit" data-testid="login-submit" disabled={props.busy || password.length === 0}>
          {props.busy ? '登录中…' : '登录'}
        </button>
      </form>
    </div>
  );
}

/** 新增项目表单：明确说明这是服务机目录，并要求未默认勾选的显式授权。 */
function NewProjectForm(props: {
  busy: boolean;
  onCancel: () => void;
  onSubmit: (input: { name: string; rootPath: string }) => Promise<void>;
}): React.JSX.Element {
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = name.trim().length > 0 && rootPath.trim().length > 0 && authorized && !submitting;

  return (
    <form
      className="new-project"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        setSubmitting(true);
        setError(null);
        void props.onSubmit({ name: name.trim(), rootPath: rootPath.trim() })
          .catch(() => setError('新增项目失败，请检查输入。'))
          .finally(() => setSubmitting(false));
      }}
    >
      <label className="field">
        <span>项目名</span>
        <input value={name} data-testid="project-name" onChange={(event) => setName(event.target.value)} maxLength={200} />
      </label>
      <label className="field">
        <span>服务机绝对目录</span>
        <input
          value={rootPath}
          data-testid="project-root"
          onChange={(event) => setRootPath(event.target.value)}
          placeholder="/home/you/project"
          spellCheck={false}
        />
      </label>
      <p className="hint">
        这是运行 Pi Workspace 那台机器上的目录，不是当前浏览器所在电脑的路径。请填写该机器上的绝对路径。
      </p>
      <label className="check">
        <input
          type="checkbox"
          data-testid="project-authorize"
          checked={authorized}
          onChange={(event) => setAuthorized(event.target.checked)}
        />
        <span>我确认该目录属于上述服务机，并授权 Pi Workspace 访问它。</span>
      </label>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="row">
        <button className="btn primary" type="submit" data-testid="project-submit" disabled={!canSubmit || props.busy}>
          {submitting ? '新增中…' : '新增项目'}
        </button>
        <button className="btn" type="button" onClick={props.onCancel} disabled={submitting}>
          取消
        </button>
      </div>
    </form>
  );
}

/** 状态徽标：文字加色点，不只用颜色表达状态。 */
function StatusBadge(props: { label: string; tone: string }): React.JSX.Element {
  return <span className={`status ${props.tone}`}>{props.label}</span>;
}

/** 部署资源类型的界面文案；顺序即分组展示顺序。 */
const RESOURCE_KIND_ORDER: ReadonlyArray<{ kind: ResourceKind; label: string }> = [
  { kind: 'skill', label: '技能' },
  { kind: 'extension', label: '扩展' },
  { kind: 'mcp', label: 'MCP' },
];

/**
 * 按固定类型顺序分组，空组不返回；组内保持服务端顺序，不重排。
 *
 * @param resources 服务端返回的安全摘要。
 * @returns 非空分组。
 */
export function groupResources(
  resources: readonly ResourceSummary[],
): Array<{ kind: ResourceKind; label: string; items: ResourceSummary[] }> {
  return RESOURCE_KIND_ORDER
    .map(({ kind, label }) => ({
      kind,
      label,
      items: resources.filter((resource) => resource.kind === kind),
    }))
    .filter((group) => group.items.length > 0);
}

/**
 * Inspector 的部署资源清单：只读、不轮询、不探测端点。
 *
 * 条目只含 id/类型/可选标题，界面不得据此推断加载结果或 MCP 连接状态；
 * 未加载、失败与空清单各有明确文案，失败保留重试入口。
 */
export function ResourceInventory(props: {
  catalog: ResourceCatalog | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}): React.JSX.Element {
  const groups = groupResources(props.catalog?.resources ?? []);
  const total = props.catalog?.resources.length ?? 0;
  return (
    <section className="git-panel" aria-label="部署资源" data-testid="resource-inventory">
      <div className="git-head">
        <span className="section-title">部署资源</span>
        {props.catalog !== null && <span className="git-write-note">{total} 个</span>}
      </div>
      <p className="hint">部署配置中的技能、扩展与 MCP；仅为清单，不代表已加载或已连接。</p>
      {props.error !== null ? (
        <p className="inline-error" role="alert">
          {props.error}
          <button className="btn small model-retry" type="button" onClick={props.onRetry}>
            重试
          </button>
        </p>
      ) : props.loading ? (
        <p className="hint">正在读取部署资源…</p>
      ) : props.catalog === null ? null : groups.length === 0 ? (
        <p className="hint">部署方尚未配置技能、扩展或 MCP。</p>
      ) : (
        groups.map((group) => (
          <details
            key={group.kind}
            className="resource-group"
            data-testid={`resource-group-${group.kind}`}
            open
          >
            <summary className="hint">{group.label}（{group.items.length}）</summary>
            <ul className="file-list">
              {group.items.map((resource) => (
                <li key={`${group.kind}:${resource.id}`} className="worktree-row">
                  <div className="worktree-info">
                    <span className="file-name" title={resource.title ?? resource.id}>
                      {resource.title ?? resource.id}
                    </span>
                    {resource.title !== undefined && (
                      <span className="git-write-note">{resource.id}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </details>
        ))
      )}
    </section>
  );
}

/**
 * Inspector 的工作树面板：列举、创建、删除。
 *
 * 危险操作分两步：点「删除」只把目标放进 `pending`，真正的 DELETE 由确认按钮触发；
 * 删除前把目录、分支与关联信息摊开，让用户知道自己在删什么。
 */
export function WorktreePanel(props: {
  hasProject: boolean;
  items: Worktree[] | null;
  loading: boolean;
  error: { message: string; detail: string | null } | null;
  busy: boolean;
  done: string | null;
  branch: string;
  name: string;
  pending: Worktree | null;
  onBranchChange: (value: string) => void;
  onNameChange: (value: string) => void;
  onCreate: () => void;
  onRequestRemove: (target: Worktree) => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}): React.JSX.Element | null {
  if (!props.hasProject) return null;
  return (
    <section className="worktree-panel" aria-label="工作树" data-testid="worktree-panel">
      <div className="git-head">
        <span className="section-title">工作树</span>
        <span className="git-write-note">{props.items === null ? '' : `${props.items.length} 个`}</span>
      </div>

      {props.loading && <p className="hint">读取工作树…</p>}
      {props.items !== null && !props.loading && props.items.length === 0 && (
        <p className="hint">还没有经本应用登记的工作树。</p>
      )}
      <ul className="file-list">
        {(props.items ?? []).map((item) => (
          <li key={item.workspaceId} className="worktree-row">
            <div className="worktree-info">
              <span className="file-name" title={item.name}>{item.name}</span>
              <span className="git-write-note">
                {item.branch} · {item.headOid === null ? '尚无提交' : item.headOid.slice(0, 7)}
              </span>
            </div>
            <button
              className="btn ghost small"
              type="button"
              data-testid="worktree-remove"
              disabled={props.busy}
              onClick={() => props.onRequestRemove(item)}
            >
              删除
            </button>
          </li>
        ))}
      </ul>

      {props.pending !== null && (
        <div className="worktree-confirm" role="alertdialog" aria-label="确认删除工作树" data-testid="worktree-confirm">
          <p className="inline-error">
            确认删除工作树 <strong>{props.pending.name}</strong>（分支 {props.pending.branch}）？
            这会删除它在本项目下的目录与登记，不可撤销。
          </p>
          <div className="git-branch-row">
            <button
              className="btn"
              type="button"
              data-testid="worktree-confirm-remove"
              disabled={props.busy}
              onClick={props.onConfirmRemove}
            >
              {props.busy ? '删除中…' : '确认删除'}
            </button>
            <button className="btn ghost" type="button" disabled={props.busy} onClick={props.onCancelRemove}>
              取消
            </button>
          </div>
        </div>
      )}

      <WriteFeedback error={props.error} done={props.done} testid="worktree-feedback" />

      <div className="worktree-create">
        <input
          className="git-branch-input"
          type="text"
          aria-label="工作树分支"
          placeholder="分支名（不存在则新建）"
          maxLength={200}
          value={props.branch}
          data-testid="worktree-branch"
          disabled={props.busy}
          onChange={(event) => props.onBranchChange(event.target.value)}
        />
        <input
          className="git-branch-input"
          type="text"
          aria-label="工作树目录名"
          placeholder="目录名（留空从分支名派生）"
          maxLength={200}
          value={props.name}
          data-testid="worktree-name"
          disabled={props.busy}
          onChange={(event) => props.onNameChange(event.target.value)}
        />
        <button
          className="btn"
          type="button"
          data-testid="worktree-create"
          disabled={props.busy || props.branch.trim().length === 0}
          onClick={props.onCreate}
        >
          {props.busy ? '处理中…' : '创建工作树'}
        </button>
      </div>
    </section>
  );
}

/**
 * Inspector 的文件面板：目录浏览、单文件只读查看与文件名搜索。
 *
 * 只读。目录列举与文件内容分别由 App 的加载函数负责请求、取消与代际校验；
 * 本组件只渲染结果并上报用户操作，不自行发请求，切换工作区时不会残留旧数据。
 */
export function FileBrowserPanel(props: {
  hasWorkspace: boolean;
  dirPath: string;
  listing: FileListingResult | null;
  listingError: string | null;
  listingLoading: boolean;
  file: FileContentResult['file'] | null;
  fileError: string | null;
  fileLoading: boolean;
  searchQuery: string;
  searchResult: FileSearchResult | null;
  searchError: string | null;
  searchLoading: boolean;
  onOpenDirectory: (path: string) => void;
  onOpenFile: (path: string) => void;
  onCloseFile: () => void;
  onSearchChange: (query: string) => void;
}): React.JSX.Element | null {
  if (!props.hasWorkspace) return null;

  const searching = props.searchQuery.trim().length > 0;
  const entries = props.listing === null ? [] : sortEntries(props.listing.entries);
  const note = props.searchResult === null ? null : searchNote(props.searchResult);

  return (
    <section className="file-panel" aria-label="工作区文件" data-testid="file-browser">
      <input
        className="tree-search file-search"
        type="search"
        aria-label="按文件名搜索"
        placeholder="按文件名搜索"
        value={props.searchQuery}
        data-testid="file-search"
        onChange={(event) => props.onSearchChange(event.target.value)}
      />

      {searching ? (
        <>
          {props.searchLoading && <p className="hint">搜索中…</p>}
          {props.searchError !== null && <p className="inline-error">{props.searchError}</p>}
          {note !== null && <p className="git-note">{note}</p>}
          {props.searchResult !== null && !props.searchLoading && props.searchResult.hits.length === 0 && (
            <p className="hint">没有匹配的文件名。</p>
          )}
          <ul className="file-list">
            {(props.searchResult?.hits ?? []).map((hit) => (
              <li key={hit.path}>
                <button
                  className="file-row"
                  type="button"
                  data-testid="file-hit"
                  aria-label={`${kindLabel(hit.kind)} ${hit.path}`}
                  // 链接命中不指定类型（搜索遍历不跟随链接目录），统一按文件读取：
                  // 指向目录时服务端回 NOT_A_FILE，由错误文案说明，不会静默什么都不做。
                  onClick={() => (hit.kind === 'directory' ? props.onOpenDirectory(hit.path) : props.onOpenFile(hit.path))}
                >
                  <span className="file-kind">{kindLabel(hit.kind)}</span>
                  <span className="file-name" title={hit.path}>{hit.path}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : props.file !== null ? (
        <div className="file-view" data-testid="file-view">
          <div className="file-view-head">
            <button className="btn ghost small" type="button" onClick={props.onCloseFile}>返回</button>
            <span className="file-name" title={props.file.path}>{props.file.path}</span>
            <span className="file-size">{formatSize(props.file.size)}</span>
          </div>
          <pre className="file-text">{props.file.text}</pre>
        </div>
      ) : (
        <>
          <nav className="file-crumbs" aria-label="当前目录">
            {breadcrumbs(props.dirPath).map((crumb, index, all) => (
              <span key={crumb.path || 'root'} className="file-crumb-item">
                {index === all.length - 1 ? (
                  <span className="file-crumb current" aria-current="location">{crumb.label}</span>
                ) : (
                  <button className="file-crumb" type="button" onClick={() => props.onOpenDirectory(crumb.path)}>
                    {crumb.label}
                  </button>
                )}
                {index < all.length - 1 && <span className="file-crumb-sep" aria-hidden="true">/</span>}
              </span>
            ))}
          </nav>
          {props.fileLoading && <p className="hint">读取文件…</p>}
          {props.fileError !== null && (
            <p className="inline-error">
              {props.fileError}
              <button className="btn ghost small" type="button" onClick={props.onCloseFile}>返回目录</button>
            </p>
          )}
          {props.listingLoading && <p className="hint">读取目录…</p>}
          {props.listingError !== null && <p className="inline-error">{props.listingError}</p>}
          {props.listing !== null && !props.listingLoading && entries.length === 0 && (
            <p className="hint">这个目录是空的。</p>
          )}
          {props.listing?.truncated === true && <p className="git-note">条目超过上限，只显示前一部分。</p>}
          <ul className="file-list">
            {props.dirPath.length > 0 && props.file === null && (
              <li>
                <button
                  className="file-row"
                  type="button"
                  onClick={() => props.onOpenDirectory(parentPath(props.dirPath))}
                >
                  <span className="file-kind">上级</span>
                  <span className="file-name">..</span>
                </button>
              </li>
            )}
            {entries.map((entry) => {
              const path = joinPath(props.dirPath, entry.name);
              const isDirectory = entry.kind === 'directory';
              // 服务端会解析并跟随仍然落在工作区内的符号链接，越界的链接直接回 PATH_ESCAPE。
              // 链接目标可能是目录也可能是文件，列举时只知道它是个链接，所以这里不提供点击；
              // 需要进入时按名称搜索命中后打开，或在展开子目录里访问真实路径。
              const clickable = isDirectory || entry.kind === 'file';
              const label = entry.kind === 'symlink' ? `链接 ${entry.name}` : `${kindLabel(entry.kind)} ${entry.name}`;
              return (
                <li key={entry.name}>
                  {clickable ? (
                    <button
                      className="file-row"
                      type="button"
                      data-testid="file-entry"
                      aria-label={label}
                      onClick={() => (isDirectory ? props.onOpenDirectory(path) : props.onOpenFile(path))}
                    >
                      <span className="file-kind">{isDirectory ? '目录' : '文件'}</span>
                      <span className="file-name" title={entry.name}>{entry.name}</span>
                      <span className="file-size">{formatSize(entry.size)}</span>
                    </button>
                  ) : (
                    <div
                      className="file-row static"
                      data-testid="file-entry"
                      aria-label={label}
                      title={entry.kind === 'symlink' ? '工作区内的链接可以访问：在搜索里按名称打开，或进入链接所在的目录查看目标文件' : '特殊文件不提供查看'}
                    >
                      <span className="file-kind">{kindLabel(entry.kind)}</span>
                      <span className="file-name" title={entry.name}>{entry.name}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * Inspector 的 Git 变更面板：分支摘要、逐条变更、单文件 diff。
 *
 * 只读：这里不提供暂存、提交或切分支，写操作等对应契约落地后单独接入。
 * 列表与 diff 共用同一个纵向滚动容器，窄屏底部抽屉里也能滚到底。
 */
export function GitChangesPanel(props: {
  hasWorkspace: boolean;
  status: GitStatus | null;
  rows: ChangeRow[];
  stats: { staged: number; unstaged: number; untracked: number };
  loading: boolean;
  error: string | null;
  target: DiffTarget | null;
  diff: GitDiff | null;
  diffLoading: boolean;
  diffError: string | null;
  commitMessage: string;
  commitPaths: ReadonlySet<string>;
  commitBusy: boolean;
  commitError: { message: string; detail: string | null } | null;
  commitDone: string | null;
  branchName: string;
  branchBusy: boolean;
  branchError: { message: string; detail: string | null } | null;
  branchDone: string | null;
  /** 数据库里记录的工作区分支（Workspace.gitBranch），用于「切回」入口。 */
  recordedBranch: string | null;
  /** 变更监听的降级提示；null 表示监听正常或不适用。 */
  watchNote: string | null;
  onOpenDiff: (target: DiffTarget) => void;
  onCloseDiff: () => void;
  onReload: () => void;
  onCommitMessageChange: (value: string) => void;
  onTogglePath: (path: string) => void;
  onSelectAll: (paths: string[]) => void;
  onClearPaths: () => void;
  onSubmitCommit: () => void;
  onBranchNameChange: (value: string) => void;
  onCreateBranch: () => void;
  onCheckoutBranch: (name: string) => void;
}): React.JSX.Element | null {
  if (!props.hasWorkspace) return null;

  const repository = props.status?.repository ?? null;
  const branchLabel = repository === null
    ? null
    : repository.branch ?? (repository.headOid === null ? '尚无提交' : `分离 HEAD（${repository.headOid.slice(0, 7)}）`);
  /**
   * 可切换回去的分支。
   *
   * 服务端只允许切到「已存在的本地分支」，而界面目前没有分支列表接口的分页视图，
   * 因此只用工作区记录的 gitBranch 作为目标：它与当前检出的分支不一致时才可用。
   */
  const switcher = (() => {
    const recorded = props.recordedBranch;
    if (recorded === null || recorded.length === 0) return null;
    if (repository !== null && repository.branch === recorded) return null;
    return recorded;
  })();
  /** 输入框里的名字与当前分支不同、且非空时才提供「切换到此分支」。 */
  const typedBranch = props.branchName.trim();
  const canSwitchToInput = typedBranch.length > 0 && typedBranch !== repository?.branch;
  const targetRow = props.target === null
    ? null
    : props.rows.find((row) => row.path === props.target?.path) ?? null;

  return (
    <section className="git-panel" aria-label="Git 变更" data-testid="git-changes">
      <div className="git-head">
        <span className="section-title">变更</span>
        <button className="btn ghost small" type="button" disabled={props.loading} onClick={props.onReload}>
          {props.loading ? '读取中…' : '刷新'}
        </button>
      </div>

      {branchLabel !== null && <p className="git-branch" data-testid="git-branch">{branchLabel}</p>}
      {props.watchNote !== null && <p className="git-note" data-testid="watch-note">{props.watchNote}</p>}
      {props.error !== null && <p className="inline-error">{props.error}</p>}
      {props.status !== null && props.status.truncated && (
        <p className="git-note">变更条目超过上限，只显示前 {props.rows.length} 条。</p>
      )}

      {props.target !== null ? (
        <div className="diff" data-testid="git-diff">
          <div className="diff-head">
            <button className="btn ghost small" type="button" onClick={props.onCloseDiff}>返回</button>
            <span className="diff-path" title={props.target.path}>{props.target.path}</span>
          </div>
          {targetRow !== null && hasStaged(targetRow) && hasUnstaged(targetRow) && (
            <div className="diff-dirs" role="group" aria-label="差异方向">
              <button
                className={`btn small${props.target.staged ? '' : ' current'}`}
                type="button"
                aria-pressed={!props.target.staged}
                onClick={() => props.onOpenDiff({ path: props.target!.path, staged: false })}
              >
                工作区
              </button>
              <button
                className={`btn small${props.target.staged ? ' current' : ''}`}
                type="button"
                aria-pressed={props.target.staged}
                onClick={() => props.onOpenDiff({ path: props.target!.path, staged: true })}
              >
                暂存区
              </button>
            </div>
          )}
          {props.diffLoading && <p className="hint">读取差异…</p>}
          {props.diffError !== null && <p className="inline-error">{props.diffError}</p>}
          {props.diff !== null && props.diff.binary && <p className="hint">二进制文件，没有文本差异。</p>}
          {props.diff !== null && props.diff.truncated && <p className="git-note">补丁过大，已截断。</p>}
          {props.diff !== null && !props.diff.binary && props.diff.patch.trim() === '' && (
            <p className="hint">{props.target.staged ? '暂存区没有这个文件的改动。' : '工作区没有这个文件的改动。'}</p>
          )}
          {props.diff !== null && !props.diff.binary && props.diff.patch.trim() !== '' && (
            <div className="diff-body">
              {toDiffLines(props.diff.patch).map((line, index) => (
                // 补丁行按位置渲染：同一份补丁里内容可以重复，行号也不保证唯一。
                line.kind === 'file' || line.kind === 'hunk'
                  ? <div key={index} className={`diff-line ${line.kind}`}>{line.text}</div>
                  : (
                    <div key={index} className={`diff-line ${line.kind}`}>
                      <span className="diff-no">{line.oldNumber ?? ''}</span>
                      <span className="diff-no">{line.newNumber ?? ''}</span>
                      <span className="diff-text">{line.text}</span>
                    </div>
                  )
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {!props.loading && props.error === null && props.rows.length === 0 && (
            <p className="hint">没有未提交的变更。</p>
          )}
          {props.rows.length > 0 && (
            <p className="git-summary">
              暂存 {props.stats.staged} · 未暂存 {props.stats.unstaged} · 未跟踪 {props.stats.untracked}
            </p>
          )}
          <ul className="git-list">
            {props.rows.map((row) => {
              const body = (
                <>
                  <span className={`git-badge ${row.tone}`}>{row.badge}</span>
                  <span className="git-path" title={row.originalPath ? `${row.originalPath} → ${row.path}` : row.path}>
                    {row.path}
                  </span>
                  {row.originalPath !== undefined && <span className="git-orig">← {row.originalPath}</span>}
                </>
              );
              // 任何条目都可以被勾选提交（包括未跟踪文件与折叠目录）：
              // 各自用对应的路径，未跟踪文件同样可以被 add 后提交。
              const selectable = row.paths[0] ?? row.path;
              return (
                <li key={row.key} className="git-row">
                  <input
                    type="checkbox"
                    className="git-pick"
                    aria-label={`选择 ${row.path}`}
                    data-testid="git-pick"
                    checked={props.commitPaths.has(selectable)}
                    disabled={props.commitBusy}
                    onChange={() => props.onTogglePath(selectable)}
                  />
                  {row.reviewable ? (
                    <button
                      className="git-entry"
                      type="button"
                      data-testid="git-entry"
                      onClick={() => props.onOpenDiff({ path: row.path, staged: defaultStaged(row) })}
                    >
                      {body}
                    </button>
                  ) : (
                    // 未跟踪文件与折叠目录没有可对比的基线：仍要列出，但不给出会空转的点击。
                    <div
                      className="git-entry static"
                      data-testid="git-entry"
                      title={row.badge === '?' ? '未跟踪条目没有可对比的差异' : '折叠目录没有单文件差异'}
                    >
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          <div className="git-write" data-testid="git-write">
            <p className="git-write-hint">
              勾选要提交的路径；只提交勾选内容，其余暂存改动原样保留在索引里。
            </p>
            <div className="git-select-row">
              <button
                className="btn ghost small"
                type="button"
                disabled={props.commitBusy || props.rows.length === 0}
                onClick={() => props.onSelectAll(props.rows.map((row) => row.path))}
              >
                全选
              </button>
              <button
                className="btn ghost small"
                type="button"
                disabled={props.commitBusy || props.commitPaths.size === 0}
                onClick={props.onClearPaths}
              >
                清空选择
              </button>
              <span className="git-write-note">已选 {props.commitPaths.size} 个路径</span>
            </div>
            <textarea
              className="git-message"
              aria-label="提交说明"
              placeholder="提交说明"
              rows={1}
              maxLength={4000}
              value={props.commitMessage}
              data-testid="commit-message"
              disabled={props.commitBusy}
              onChange={(event) => props.onCommitMessageChange(event.target.value)}
            />
            <button
              className="btn primary"
              type="button"
              data-testid="commit-submit"
              disabled={props.commitBusy || props.commitPaths.size === 0 || props.commitMessage.trim().length === 0}
              onClick={props.onSubmitCommit}
            >
              {props.commitBusy ? '提交中…' : `提交 ${props.commitPaths.size} 个路径`}
            </button>
            <WriteFeedback error={props.commitError} done={props.commitDone} testid="commit-feedback" />

            <div className="git-branch-row">
              <input
                className="git-branch-input"
                type="text"
                aria-label="分支名"
                placeholder="新的本地分支名"
                maxLength={200}
                value={props.branchName}
                data-testid="branch-name"
                disabled={props.branchBusy}
                onChange={(event) => props.onBranchNameChange(event.target.value)}
              />
              <button
                className="btn"
                type="button"
                data-testid="branch-create"
                disabled={props.branchBusy || props.branchName.trim().length === 0}
                onClick={props.onCreateBranch}
              >
                新建
              </button>
              {/* 输入了与当前不同的分支名时，直接给出「切换到此分支」：
                  服务端只接受已存在的本地分支，输入不存在的名字会以明确错误码返回。 */}
              {canSwitchToInput && (
                <button
                  className="btn"
                  type="button"
                  data-testid="branch-switch-input"
                  disabled={props.branchBusy}
                  onClick={() => props.onCheckoutBranch(props.branchName.trim())}
                >
                  切换到此分支
                </button>
              )}
            </div>
            {switcher !== null && (
              <button
                className="btn ghost small"
                type="button"
                data-testid="branch-switch"
                disabled={props.branchBusy}
                onClick={() => props.onCheckoutBranch(switcher)}
              >
                切换到 {switcher}
              </button>
            )}
            <WriteFeedback error={props.branchError} done={props.branchDone} testid="branch-feedback" />
          </div>
        </>
      )}
    </section>
  );
}

/**
 * 写操作的统一反馈区。
 *
 * 失败留在屏幕上（含服务端 detail），成功给一行确认；两者都不自动消失，
 * 避免用户错过失败原因，也避免把失败静默成「什么都没发生」。
 */
export function WriteFeedback(props: {
  error: { message: string; detail: string | null } | null;
  done: string | null;
  testid: string;
}): React.JSX.Element | null {
  if (props.error === null && props.done === null) return null;
  return (
    <div className="write-feedback" data-testid={props.testid} role="status" aria-live="polite">
      {props.done !== null && <p className="write-done">{props.done}</p>}
      {props.error !== null && (
        <>
          <p className="inline-error">{props.error.message}</p>
          {props.error.detail !== null && <p className="inline-error detail">{props.error.detail}</p>}
        </>
      )}
    </div>
  );
}

/** 连接/提示区：缺口恢复、快照重读、错误与操作反馈。 */
function SessionNotices(props: {
  view: SessionView;
  onReopen: () => void;
  onDismiss: () => void;
}): React.JSX.Element | null {
  const { view } = props;
  const lines: string[] = [];
  const connection = view.connection;
  if (connection.status === 'reconnecting') {
    lines.push(`连接已断开，正在重连（第 ${connection.attempt} 次）。服务端执行不受影响。`);
  }
  if (connection.status === 'resyncing') {
    lines.push('检测到事件缺口，正在补齐实时事件；补齐完成前不能发送新的 Prompt。');
  }
  if (connection.status === 'unknown') {
    lines.push('已切换到服务端快照，正在重新读取已保存的对话；运行状态待确认。');
  }
  if (connection.status === 'closed') {
    lines.push('连接已关闭。');
  }
  const isError = connection.status === 'error';
  if (lines.length === 0 && !isError && !view.notice) return null;

  return (
    <div className="notices" aria-live="polite">
      {lines.map((line) => <p key={line} className="notice warn">{line}</p>)}
      {isError && (
        <p className="notice bad">
          连接出错（{connection.code}）。
          <button className="btn ghost small" type="button" onClick={props.onReopen}>重新打开会话</button>
        </p>
      )}
      {view.notice && (
        <p className="notice">
          {view.notice}
          <button className="btn ghost small" type="button" onClick={props.onDismiss}>关闭</button>
        </p>
      )}
    </div>
  );
}

/** 消息区：已保存对话与实时输出分区展示，并给出重叠说明。 */
function MessageList(props: {
  view: SessionView;
  hasSession: boolean;
  onLoadOlder: () => void;
}): React.JSX.Element {
  const { view } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** 用户是否停在接近底部；向上翻看历史时不打断阅读。 */
  const stickRef = useRef(true);
  const previousHistoryRef = useRef<ChatMessage[]>([]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const previous = previousHistoryRef.current;
    // 末条消息变化说明历史被替换（打开/快照/刷新），否则是向前插入更早消息。
    const replaced = view.history.length === 0
      || previous.length === 0
      || view.history[view.history.length - 1]?.id !== previous[previous.length - 1]?.id;
    previousHistoryRef.current = view.history;
    if (replaced || stickRef.current) element.scrollTop = element.scrollHeight;
  }, [view.history, view.timeline]);

  return (
    <div
      className="messages"
      ref={scrollRef}
      onScroll={(event) => {
        const element = event.currentTarget;
        stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
      }}
    >
      {!props.hasSession && <p className="hint empty">从左侧选择一个会话，或在工作区里新建会话。</p>}

      {props.hasSession && view.page !== null && view.page.nextBefore !== null && (
        <button className="btn ghost load-older" type="button" data-testid="load-older" disabled={view.olderLoading || view.refreshing} onClick={props.onLoadOlder}>
          {view.olderLoading ? '加载中…' : '加载更早消息'}
        </button>
      )}

      {props.hasSession && (
        <>
          <section className="source" aria-label="已保存对话">
            <div className="source-head">
              <span className="source-label">已保存对话</span>
              {view.historyStatus === 'loading' && <span className="source-note">读取中…</span>}
              {view.historyReason === 'snapshot' && <span className="source-note">已按服务端快照重新读取</span>}
              {view.rejectedCount > 0 && (
                <span className="source-note">{view.rejectedCount} 条结构无法展示</span>
              )}
            </div>
            {view.historyStatus === 'ready' && view.history.length === 0 && (
              <p className="hint">还没有已保存的对话。</p>
            )}
            {view.historyStatus === 'error' && (
              <p className="hint">读取已保存的对话失败。可用上方「刷新已保存对话」重试。</p>
            )}
            {view.history.map((message) => (
              <article key={message.id} className={`msg ${message.role}`}>
                <div className="msg-meta">
                  <span className="msg-role">{message.role === 'user' ? '你' : '助手'}</span>
                  {message.timestamp > 0 && <span className="msg-time">{formatTime(message.timestamp)}</span>}
                </div>
                <MarkdownBody content={message.content} />
              </article>
            ))}
          </section>

          <div className="source-head live-head">
            <span className="source-label">实时输出</span>
            <span className="source-note">
              历史记录和实时输出可能包含同一条回复。刷新后可查看已保存的对话。
            </span>
          </div>

          <section className="source" aria-label="实时输出">
            {view.timeline.length === 0 && (
              <p className="hint">连接后的输出会显示在这里。</p>
            )}
            {view.timeline.map((entry) => (
              <TimelineItem key={entry.kind === 'user' ? entry.localId : entry.requestId} entry={entry} />
            ))}
          </section>
        </>
      )}
    </div>
  );
}

/** 时间线条目：本地提交的消息或实时输出块。 */
function TimelineItem(props: { entry: TimelineEntry }): React.JSX.Element {
  const { entry } = props;
  if (entry.kind === 'user') {
    return (
      <article className="msg user local">
        <div className="msg-meta">
          <span className="msg-role">你</span>
          <span className={`msg-status ${entry.status === 'completed' ? 'ok' : entry.status === 'pending' ? 'warn' : 'bad'}`}>
            {promptStatusLabel(entry.status)}
          </span>
        </div>
        <p className="msg-body">{entry.text}</p>
        {entry.requestId && <p className="msg-request">请求 {entry.requestId.slice(0, 8)}</p>}
      </article>
    );
  }
  return (
    <article className="msg assistant live">
      <div className="msg-meta">
        <span className="msg-role">助手</span>
        <span className={`msg-status ${entry.status === 'idle' ? 'ok' : entry.status === 'running' ? 'warn' : 'bad'}`}>
          {liveStatusLabel(entry.status)}
        </span>
        <span className="msg-request">请求 {entry.requestId.slice(0, 8)}</span>
      </div>
        <MarkdownBody content={entry.text || (entry.status === 'running' ? '…' : '（无文本输出）')} />
        {entry.tools.length > 0 && (
          <ul className="tool-lines" aria-label="工具状态">
            {entry.tools.map((tool) => (
              <li key={tool.toolCallId}>
                <details className={`tool-line ${tool.status}`} data-testid="tool-line">
                  <summary className="tool-summary">
                    <span className="tool-name">{tool.toolName}</span>
                    <span className="tool-status">{toolStatusLabel(tool.status)}</span>
                    {tool.durationMs !== undefined && <span className="tool-time">{formatDuration(tool.durationMs)}</span>}
                  </summary>
                  <p className="tool-detail">
                    {tool.status === 'running' && '服务端已开始此工具调用。'}
                    {tool.status === 'completed' && '服务端已确认工具调用完成。'}
                    {tool.status === 'failed' && '服务端报告工具调用失败。'}
                  </p>
                </details>
              </li>
            ))}
        </ul>
      )}
      {entry.status === 'error' && entry.errorMessage && (
        <p className="msg-error">{entry.errorMessage}</p>
      )}
    </article>
  );
}

/** 输入区：提交、中止与当前阻塞原因。 */
function Composer(props: {
  mode: ComposerMode;
  onModeChange: (mode: ComposerMode) => void;
  queueDisabled: boolean;
  queueDisabledReason: string | null;
  blockedReason: string | null;
  busy: boolean;
  canAbort: boolean;
  onSubmit: (text: string) => void;
  onAbort: () => void;
}): React.JSX.Element {
  const [text, setText] = useState('');
  const canSubmit = props.blockedReason === null && text.trim().length > 0;

  const submit = (): void => {
    if (!canSubmit) return;
    props.onSubmit(text);
    setText('');
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <textarea
        value={text}
        data-testid="composer-input"
        rows={3}
        placeholder={props.blockedReason
          ?? (props.mode === 'prompt'
            ? '输入 Prompt，Enter 发送，Shift+Enter 换行'
            : `输入${modeLabel(props.mode)}的内容，Enter 发送，Shift+Enter 换行`)}
        aria-label="Prompt"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey) return;
          if (event.nativeEvent.isComposing) return;
          event.preventDefault();
          submit();
        }}
      />
      <div className="composer-actions">
        <select
          className="composer-mode"
          data-testid="composer-mode"
          aria-label="发送模式"
          value={props.mode}
          onChange={(event) => props.onModeChange(event.target.value as ComposerMode)}
        >
          <option value="prompt">Prompt</option>
          <option value="steer" disabled={props.queueDisabled}>调整本轮（Steer）</option>
          <option value="followUp" disabled={props.queueDisabled}>本轮后继续（Follow-up）</option>
        </select>
        {props.blockedReason && <span className="hint">{props.blockedReason}</span>}
        <button className="btn" type="button" data-testid="composer-abort" disabled={!props.canAbort} onClick={props.onAbort}>
          中止执行
        </button>
        <button className="btn primary" type="submit" data-testid="composer-submit" disabled={!canSubmit}>
          {props.mode === 'prompt'
            ? (props.busy ? '等待确认…' : '发送')
            : props.busy ? '提交中…' : `发送${modeLabel(props.mode)}`}
        </button>
      </div>
    </form>
  );
}
