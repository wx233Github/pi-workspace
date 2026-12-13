import { randomUUID } from 'node:crypto';
import type {
  ExtensionUIContext,
  ExtensionUIDialogOptions,
  Theme,
  ThemeBg,
  ThemeColor,
} from '@earendil-works/pi-coding-agent';
import {
  MAX_EXTENSION_UI_MESSAGE_LENGTH,
  MAX_EXTENSION_UI_OPTION_LENGTH,
  MAX_EXTENSION_UI_OPTIONS,
  MAX_EXTENSION_UI_PREFILL_LENGTH,
  MAX_EXTENSION_UI_TITLE_LENGTH,
  MAX_EXTENSION_UI_VALUE_LENGTH,
  ExtensionUiResponseSchema,
} from '@pi-workspace/protocol';
import type {
  ExtensionUiNotify,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionUiSettled,
} from '@pi-workspace/protocol';

export type {
  ExtensionUiNotify,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionUiSettled,
};

/**
 * P4 Extension UI 宿主机适配。
 *
 * Pi 扩展通过 `ExtensionUIContext` 请求交互。在 Web 宿主中不能复用 TUI 组件，
 * 因此本模块把 select/confirm/input/editor 映射为应用侧的显式文本请求，由浏览器
 * 选择或输入普通文本后回传；notify 映射为只读文本通知。
 *
 * 边界约定：
 * - 线上字段上限与控制字符策略由 `@pi-workspace/protocol` 的 schema 与常量统一
 *   提供，本模块不再维护第二套数值。
 * - 只发布应用自己的 payload：requestId 用 UUID，字段全部是受长度限制的字符串，
 *   不携带 SDK 实例、Error、堆栈或任意对象。
 * - 同一桥同时只保留一个交互请求；新请求会以 `superseded` 结算旧请求，避免出现
 *   浏览器无法对应或已过期的提示。
 * - 每个请求都有上限（默认 60s）并通过超时、AbortSignal、`close()` 结算为 SDK
 *   默认值，同时发布 `extension_ui_settled`，让 Web 能移除残留提示。
 * - 自定义 title/message 只当纯文本展示；C0/C1 控制字符被替换，编辑器与消息保留
 *   换行和制表符。
 * - select 的线上标签可能被净化或截断，但 SDK 必须拿回扩展传入的原始选项；映射
 *   有歧义时整次选择按取消处理，不发布无法正确回答的提示。
 */

/** 单个交互请求的最长等待时间：默认 60s，也是所有单次请求超时的上限。 */
export const DEFAULT_EXTENSION_UI_TIMEOUT_MS = 60_000;

/** 桥对外发布的全部应用消息。 */
export type ExtensionUiMessage =
  ExtensionUiRequest | ExtensionUiNotify | ExtensionUiSettled;

/** 桥的构造参数。 */
export interface ExtensionUiBridgeOptions {
  /** 交互请求的最长等待时间（毫秒）；默认与上限均为 60s，主要用于测试缩短期限。 */
  timeoutMs?: number;
}

/** 扩展 UI 桥：一个 Pi 会话一个实例。 */
export interface ExtensionUiBridge {
  /** SDK 扩展 UI 上下文，交给 `bindExtensions` 使用。 */
  readonly uiContext: ExtensionUIContext;
  /** 处理浏览器响应；识别并接受该响应时返回 true，否则返回 false 且不改变状态。 */
  respond(response: unknown): boolean;
  /** 只读快照：当前待答请求的独立副本，没有待答请求时返回 undefined。 */
  snapshot(): ExtensionUiRequest | undefined;
  /** 取消当前待答请求，桥仍可接收下一次交互。 */
  cancel(): void;
  /** 关闭桥：以 SDK 默认值结算待答请求，之后不再发布或接受任何 UI 消息。 */
  close(): void;
}

/** 桥内部记录：请求、默认值、结算函数与清理句柄。 */
interface PendingRequest {
  request: ExtensionUiRequest;
  fallback: string | boolean | undefined;
  resolve: (value: string | boolean | undefined) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout>;
  /** select 专用：线上净化后的标签映射回扩展传入的原始选项。 */
  selectValueByLabel: ReadonlyMap<string, string> | undefined;
}

/**
 * 无 TUI 时的只读主题替身。
 *
 * `ExtensionUIContext` 要求 `theme`，但 Web 宿主没有终端主题；这里只保证扩展调用
 * 纯文本相关方法时安全返回原文，不参与任何渲染或对外消息。
 */
const TEXT_ONLY_THEME = {
  name: undefined,
  appearance: 'dark',
  colors: {},
  fg: (_color: ThemeColor, text: string) => text,
  bg: (_bg: ThemeBg, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  inverse: (text: string) => text,
  strikethrough: (text: string) => text,
  getFgAnsi: () => '',
  getBgAnsi: () => '',
  getColorMode: () => 'truecolor',
  getThinkingBorderColor: () => (text: string) => text,
  getBashModeBorderColor: () => (text: string) => text,
} as unknown as Theme;

/** 归一化超时：非正数或非有限值回落默认值，超过上限时收回上限。 */
function normalizeTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_EXTENSION_UI_TIMEOUT_MS;
  }
  return Math.min(value, DEFAULT_EXTENSION_UI_TIMEOUT_MS);
}

/**
 * 把任意文本净化为可展示的纯文本。
 *
 * 去掉 C0/C1 控制字符（替换为空格）；`multiline` 为 true 时保留 `\n` 与 `\t`，
 * 并把 CRLF/CR 归一为 `\n`。结果按 `max` 个 UTF-16 码元截断。
 *
 * 出站用它在发布前净化扩展提供的文本，入站作为 schema 校验后的第二道规范化。
 */
function boundText(value: unknown, max: number, multiline: boolean): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (let index = 0; index < value.length && out.length < max; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x0a) {
      out += multiline ? '\n' : ' ';
      continue;
    }
    if (code === 0x09) {
      out += multiline ? '\t' : ' ';
      continue;
    }
    if (code === 0x0d) {
      if (multiline && value.charCodeAt(index + 1) !== 0x0a) out += '\n';
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      out += ' ';
      continue;
    }
    out += value[index];
  }
  return out.length > max ? out.slice(0, max) : out;
}

/** select 的线上标签与原始值的对应关系。 */
interface SelectLabels {
  labels: string[];
  valueByLabel: ReadonlyMap<string, string>;
}

/**
 * 生成 select 的线上标签，并保留标签到原始选项的映射。
 *
 * 标签会被净化/截断，但扩展必须拿回它自己的原始字符串，因此响应按标签查映射。
 * 两个不同原始值折叠成同一标签时无法无歧义地回答，返回 undefined 表示该请求不可回答；
 * 非字符串选项同样不可回答。相同原始值重复出现不构成冲突。
 */
function boundSelectOptions(options: unknown): SelectLabels | undefined {
  if (!Array.isArray(options)) return undefined;
  const labels: string[] = [];
  const valueByLabel = new Map<string, string>();
  for (const option of options.slice(0, MAX_EXTENSION_UI_OPTIONS)) {
    if (typeof option !== 'string') return undefined;
    const label = boundText(option, MAX_EXTENSION_UI_OPTION_LENGTH, false);
    const existing = valueByLabel.get(label);
    if (existing !== undefined && existing !== option) return undefined;
    valueByLabel.set(label, option);
    labels.push(label);
  }
  if (labels.length === 0) return undefined;
  return { labels, valueByLabel };
}

/**
 * 创建扩展 UI 桥。
 *
 * @param publish 发布应用消息的回调；调用方负责把它送进实时协议。发布失败会被吞掉，
 *   待答请求仍由超时兜底，避免宿主通道断开时异常抛回扩展代码。
 * @param options 可选的超时配置，默认 60s。
 * @returns 可交给 `bindExtensions` 的 UI 上下文，以及响应、快照、关闭三个方法。
 */
export function createExtensionUiBridge(
  publish: (message: ExtensionUiMessage) => void,
  options: ExtensionUiBridgeOptions = {},
): ExtensionUiBridge {
  const defaultTimeout = normalizeTimeout(options.timeoutMs);
  let pending: PendingRequest | undefined;
  let closed = false;

  /** 发布消息；宿主通道异常不应进入扩展代码。 */
  function emit(message: ExtensionUiMessage): void {
    try {
      publish(message);
    } catch {
      // 通道已断开：等内容超时或 close() 结算，不在扩展回调里抛出。
    }
  }

  /**
   * 结算当前待答请求并发布结束消息。
   *
   * 不传 `value` 时使用该请求的 SDK 默认值；`answered` 由响应校验后显式传入值。
   */
  function settlePending(
    reason: ExtensionUiSettled['reason'],
    value?: string | boolean,
  ): void {
    const entry = pending;
    if (entry === undefined) return;
    pending = undefined;
    clearTimeout(entry.timer);
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    emit({
      type: 'extension_ui_settled',
      requestId: entry.request.requestId,
      method: entry.request.method,
      reason,
    });
    entry.resolve(value === undefined ? entry.fallback : value);
  }

  /**
   * 发起一个交互请求。
   *
   * 关闭或预先中止时直接返回 SDK 默认值；否则先以 `superseded` 结算旧请求，
   * 再发布新请求并挂上超时与中止监听。
   */
  function open<T extends string | boolean | undefined>(
    build: (requestId: string) => ExtensionUiRequest,
    dialogOptions: ExtensionUIDialogOptions | undefined,
    fallback: T,
    map: (value: string | boolean | undefined) => T,
    selectValueByLabel?: ReadonlyMap<string, string>,
  ): Promise<T> {
    const requestedTimeout = dialogOptions?.timeout;
    const signal = dialogOptions?.signal;
    if (closed || signal?.aborted) return Promise.resolve(fallback);

    settlePending('superseded');

    return new Promise<T>((resolve) => {
      const request = build(randomUUID());
      const entry: PendingRequest = {
        request,
        fallback,
        resolve: (value) => resolve(map(value)),
        signal,
        onAbort: undefined,
        timer: setTimeout(
          () => settlePending('timeout'),
          typeof requestedTimeout === 'number'
            ? Math.min(normalizeTimeout(requestedTimeout), defaultTimeout)
            : defaultTimeout,
        ),
        selectValueByLabel,
      };
      const onAbort = () => settlePending('cancelled');
      entry.onAbort = onAbort;
      signal?.addEventListener('abort', onAbort, { once: true });
      pending = entry;
      emit(request);
    });
  }

  const uiContext: ExtensionUIContext = {
    select(title, selectOptions, dialogOptions) {
      const bounded = boundSelectOptions(selectOptions);
      // 没有可选项，或标签折叠成无法无歧义映射时，按取消处理。
      if (bounded === undefined) return Promise.resolve(undefined);
      return open(
        (requestId) => ({
          type: 'extension_ui_request',
          requestId,
          method: 'select',
          title: boundText(title, MAX_EXTENSION_UI_TITLE_LENGTH, false),
          options: bounded.labels,
        }),
        dialogOptions,
        undefined,
        (value) => (typeof value === 'string' ? value : undefined),
        bounded.valueByLabel,
      );
    },
    confirm(title, message, dialogOptions) {
      return open(
        (requestId) => ({
          type: 'extension_ui_request',
          requestId,
          method: 'confirm',
          title: boundText(title, MAX_EXTENSION_UI_TITLE_LENGTH, false),
          message: boundText(message, MAX_EXTENSION_UI_MESSAGE_LENGTH, true),
        }),
        dialogOptions,
        false,
        (value) => value === true,
      );
    },
    input(title, placeholder, dialogOptions) {
      return open(
        (requestId) => ({
          type: 'extension_ui_request',
          requestId,
          method: 'input',
          title: boundText(title, MAX_EXTENSION_UI_TITLE_LENGTH, false),
          placeholder: boundText(
            placeholder,
            MAX_EXTENSION_UI_TITLE_LENGTH,
            false,
          ),
        }),
        dialogOptions,
        undefined,
        (value) => (typeof value === 'string' ? value : undefined),
      );
    },
    editor(title, prefill) {
      return open(
        (requestId) => ({
          type: 'extension_ui_request',
          requestId,
          method: 'editor',
          title: boundText(title, MAX_EXTENSION_UI_TITLE_LENGTH, false),
          prefill: boundText(prefill, MAX_EXTENSION_UI_PREFILL_LENGTH, true),
        }),
        undefined,
        undefined,
        (value) => (typeof value === 'string' ? value : undefined),
      );
    },
    notify(message, type) {
      if (closed) return;
      emit({
        type: 'extension_ui_notify',
        requestId: randomUUID(),
        method: 'notify',
        message: boundText(message, MAX_EXTENSION_UI_MESSAGE_LENGTH, true),
        notifyType: type === 'warning' || type === 'error' ? type : 'info',
      });
    },
    // 以下为终端/TUI 专属能力：Web 宿主没有对应界面，统一安全降级。
    onTerminalInput() {
      return () => {};
    },
    setStatus() {},
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    async custom<T>(): Promise<T> {
      return undefined as T;
    },
    pasteToEditor() {},
    setEditorText() {},
    getEditorText() {
      return '';
    },
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent() {
      return undefined;
    },
    get theme() {
      return TEXT_ONLY_THEME;
    },
    getAllThemes() {
      return [];
    },
    getTheme() {
      return undefined;
    },
    setTheme() {
      return {
        success: false,
        error: 'Theme switching is not available in the web UI',
      };
    },
    getToolsExpanded() {
      return false;
    },
    setToolsExpanded() {},
  };

  /**
   * 处理浏览器响应。
   *
   * 先按 `ExtensionUiResponseSchema` 校验线上形状（类型、UUID、method 专属字段、
   * 长度与控制字符），再匹配当前待答请求的 requestId 与 method。
   *
   * select 的 value 是净化后的标签，接受后映射回扩展的原始选项；其余方法的文本
   * 再做一次规范化。任一校验失败都返回 false 且保留待答请求。
   */
  function respond(candidate: unknown): boolean {
    const entry = pending;
    if (entry === undefined || closed) return false;
    const parsed = ExtensionUiResponseSchema.safeParse(candidate);
    if (!parsed.success) return false;
    const response = parsed.data;
    if (response.requestId !== entry.request.requestId) return false;

    const { request } = entry;
    if (request.method === 'select') {
      if (response.method !== 'select') return false;
      if (response.value === null) {
        settlePending('cancelled');
        return true;
      }
      const original = entry.selectValueByLabel?.get(response.value);
      if (original === undefined) return false;
      // 扩展拿回原始选项，而不是线上净化/截断后的标签。
      settlePending('answered', original);
      return true;
    }
    if (request.method === 'confirm') {
      if (response.method !== 'confirm') return false;
      settlePending('answered', response.confirmed);
      return true;
    }
    if (response.method !== 'input' && response.method !== 'editor')
      return false;
    if (response.value === null) {
      settlePending('cancelled');
      return true;
    }
    // input 的换行/制表符在单行对话框里折叠为空格；editor 保留多行文本。
    settlePending(
      'answered',
      boundText(
        response.value,
        MAX_EXTENSION_UI_VALUE_LENGTH,
        request.method === 'editor',
      ),
    );
    return true;
  }

  /**
   * 返回当前待答请求的独立副本，供重连快照与新订阅初始化使用。
   *
   * 没有待答请求（未请求、已结算或桥已关闭）时返回 undefined。
   */
  function snapshot(): ExtensionUiRequest | undefined {
    if (pending === undefined) return undefined;
    const { request } = pending;
    return request.method === 'select'
      ? { ...request, options: [...request.options] }
      : { ...request };
  }

  /** 关闭桥并结算待答请求；重复调用无副作用。 */
  function close(): void {
    if (closed) return;
    closed = true;
    settlePending('closed');
  }

  return { uiContext, respond, snapshot, cancel: () => { settlePending('cancelled'); }, close };
}
