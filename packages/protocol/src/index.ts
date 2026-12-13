/**
 * 实时协议契约：命令信封、命令结果与事件信封。
 *
 * 服务端与浏览器共用同一份 schema；事件载荷只描述稳定、可序列化的白名单字段，
 * Pi SDK 内部对象一律在适配器内映射后再进入协议。
 */
import { z } from 'zod';
import { ActiveModelSchema, MAX_MODEL_ID_LENGTH, SessionSchema, safeToken } from '@pi-workspace/shared';

/** 当前协议版本；升级主版本时客户端与服务端同步变更。 */
export const PROTOCOL_VERSION = 1;

/** 命令 requestId 与 eventId 的长度上限。 */
export const MAX_REQUEST_ID_LENGTH = 128;
/** 命令 type 长度上限。 */
export const MAX_COMMAND_TYPE_LENGTH = 64;
/** 事件 type 长度上限。 */
export const MAX_EVENT_TYPE_LENGTH = 128;
/** 单条客户端命令最大字节数；与 WebSocket 插件 maxPayload 共用同一个上限。 */
export const MAX_COMMAND_BYTES = 64 * 1024;
/** sessionId、epoch 等不透明令牌的长度上限。 */
export const MAX_TOKEN_LENGTH = 64;

/** 命令与事件共用的对象载荷；数组、标量都不算对象。 */
const objectPayload = z.record(z.string(), z.unknown());

/**
 * 客户端命令信封。
 *
 * 严格对象：任何未声明字段一律拒绝。payload 允许缺省或为 null，
 * 非空时必须是不含数组的对象；具体字段由各命令的载荷 schema 收紧。
 */
export const CommandEnvelopeSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: safeToken(MAX_REQUEST_ID_LENGTH),
  type: safeToken(MAX_COMMAND_TYPE_LENGTH),
  sessionId: safeToken(MAX_TOKEN_LENGTH),
  payload: objectPayload.nullish(),
});

export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

/** stream.subscribe 与 stream.resume 的载荷；required-lastSequence 由命令语义区分。 */
export const StreamPayloadSchema = z
  .strictObject({
    lastSequence: z.number().int().nonnegative().optional(),
    epoch: safeToken(MAX_TOKEN_LENGTH).optional(),
  })
  .nullish();

export type StreamPayload = z.infer<typeof StreamPayloadSchema>;

/** agent.prompt、agent.steer 与 agent.followUp 的载荷；只允许文本，附加字段一律拒绝。 */
export const AgentTextPayloadSchema = z.strictObject({
  text: z.string().min(1),
});

export type AgentTextPayload = z.infer<typeof AgentTextPayloadSchema>;

/**
 * agent.setModel 的载荷。
 *
 * 直接复用 shared 的 ActiveModelSchema：只含 provider 与 id，
 * 凭据、baseUrl、工作目录等字段一律拒绝，只能由服务端按部署配置解析。
 */
export const AgentSetModelPayloadSchema = ActiveModelSchema;

export type AgentSetModelPayload = z.infer<typeof AgentSetModelPayloadSchema>;

/** agent.abort 的载荷；不接受任何字段。 */
export const AgentAbortPayloadSchema = z.strictObject({}).nullish();

/** 命令错误体；retryable 由服务端显式给出。 */
export const CommandErrorSchema = z.strictObject({
  code: safeToken(MAX_REQUEST_ID_LENGTH),
  message: z.string().min(1),
  retryable: z.boolean(),
});

export type CommandError = z.infer<typeof CommandErrorSchema>;

/** 命令结果：ok 为 true 时带 data，ok 为 false 时带 error。 */
export const CommandResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    requestId: z.string(),
    ok: z.literal(true),
    data: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    requestId: z.string(),
    ok: z.literal(false),
    error: CommandErrorSchema,
  }),
]);

export type CommandResult = z.infer<typeof CommandResultSchema>;

/**
 * 扩展 UI 交互方法：会阻塞扩展执行、必须由用户回答的四类请求。
 *
 * 这些方法由 Pi 扩展发起，经服务端适配器映射为普通文本载荷，浏览器只回传
 * 选择结果或纯文本，不接触 SDK 实例。
 */
export const EXTENSION_UI_INTERACTIVE_METHODS = ['select', 'confirm', 'input', 'editor'] as const;

export const ExtensionUiInteractiveMethodSchema = z.enum(EXTENSION_UI_INTERACTIVE_METHODS);

export type ExtensionUiInteractiveMethod = z.infer<typeof ExtensionUiInteractiveMethodSchema>;

/** 交互结束原因：除 `answered` 外都表示没有取得用户答案。 */
export const EXTENSION_UI_SETTLE_REASONS = [
  'answered',
  'cancelled',
  'timeout',
  'closed',
  'superseded',
] as const;

export const ExtensionUiSettleReasonSchema = z.enum(EXTENSION_UI_SETTLE_REASONS);

export type ExtensionUiSettleReason = z.infer<typeof ExtensionUiSettleReasonSchema>;

/** 文本通知级别；未知级别按 `info` 展示，不进入协议。 */
export const EXTENSION_UI_NOTIFY_TYPES = ['info', 'warning', 'error'] as const;

export const ExtensionUiNotifyTypeSchema = z.enum(EXTENSION_UI_NOTIFY_TYPES);

export type ExtensionUiNotifyType = z.infer<typeof ExtensionUiNotifyTypeSchema>;

/** 标题与输入占位符长度上限。 */
export const MAX_EXTENSION_UI_TITLE_LENGTH = 200;
/** confirm message 与 notify message 长度上限。 */
export const MAX_EXTENSION_UI_MESSAGE_LENGTH = 4000;
/** 单个 select 选项标签长度上限。 */
export const MAX_EXTENSION_UI_OPTION_LENGTH = 200;
/** 单次 select 的选项数量上限。 */
export const MAX_EXTENSION_UI_OPTIONS = 50;
/** editor 预填内容长度上限。 */
export const MAX_EXTENSION_UI_PREFILL_LENGTH = 16_000;
/** 浏览器回传的 input/editor 文本长度上限。 */
export const MAX_EXTENSION_UI_VALUE_LENGTH = 16_000;

/**
 * 是否含不可展示的控制字符。
 *
 * 覆盖 C0（含 \t、\n、\r）与 C1 区段；`multiline` 为 true 时放行 \t、\n、\r。
 * 用字符码判断而不是正则，避免把控制字符字面量散落在源码里。
 */
function hasDisallowedControl(value: string, multiline: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && (code < 0x7f || code > 0x9f)) continue;
    if (multiline && (code === 0x09 || code === 0x0a || code === 0x0d)) continue;
    return true;
  }
  return false;
}

/**
 * 受长度限制的扩展 UI 文本。
 *
 * `multiline` 为 true 时保留 \t、\n、\r；否则所有控制字符一律拒绝。
 * 适配器出站前已净化文本，这里校验的是净化后的线上值。
 */
function extensionUiText(maxLength: number, multiline: boolean) {
  return z
    .string()
    .max(maxLength)
    .refine((value) => !hasDisallowedControl(value, multiline));
}

/** 扩展 UI 交互请求共用的信封字段。 */
const extensionUiRequestEnvelope = {
  type: z.literal('extension_ui_request'),
  requestId: z.uuid(),
};

/**
 * 扩展 UI 交互请求。
 *
 * 按 `method` 判别，字段与方法一一对应；未知键一律拒绝，避免浏览器收到
 * 无法解释的附加字段。`select` 至少一个选项，`confirm`/`input`/`editor`
 * 的文本字段允许为空。
 */
export const ExtensionUiRequestSchema = z.discriminatedUnion('method', [
  z.strictObject({
    ...extensionUiRequestEnvelope,
    method: z.literal('select'),
    title: extensionUiText(MAX_EXTENSION_UI_TITLE_LENGTH, false),
    options: z
      .array(extensionUiText(MAX_EXTENSION_UI_OPTION_LENGTH, false))
      .min(1)
      .max(MAX_EXTENSION_UI_OPTIONS),
  }),
  z.strictObject({
    ...extensionUiRequestEnvelope,
    method: z.literal('confirm'),
    title: extensionUiText(MAX_EXTENSION_UI_TITLE_LENGTH, false),
    message: extensionUiText(MAX_EXTENSION_UI_MESSAGE_LENGTH, true),
  }),
  z.strictObject({
    ...extensionUiRequestEnvelope,
    method: z.literal('input'),
    title: extensionUiText(MAX_EXTENSION_UI_TITLE_LENGTH, false),
    placeholder: extensionUiText(MAX_EXTENSION_UI_TITLE_LENGTH, false),
  }),
  z.strictObject({
    ...extensionUiRequestEnvelope,
    method: z.literal('editor'),
    title: extensionUiText(MAX_EXTENSION_UI_TITLE_LENGTH, false),
    prefill: extensionUiText(MAX_EXTENSION_UI_PREFILL_LENGTH, true),
  }),
]);

export type ExtensionUiRequest = z.infer<typeof ExtensionUiRequestSchema>;

/** 扩展 UI 文本通知；不占用交互通道，也不需要用户回答。 */
export const ExtensionUiNotifySchema = z.strictObject({
  type: z.literal('extension_ui_notify'),
  requestId: z.uuid(),
  method: z.literal('notify'),
  message: extensionUiText(MAX_EXTENSION_UI_MESSAGE_LENGTH, true),
  notifyType: ExtensionUiNotifyTypeSchema,
});

export type ExtensionUiNotify = z.infer<typeof ExtensionUiNotifySchema>;

/** 交互结束消息：只说明哪个请求、为什么结束，不回显用户输入。 */
export const ExtensionUiSettledSchema = z.strictObject({
  type: z.literal('extension_ui_settled'),
  requestId: z.uuid(),
  method: ExtensionUiInteractiveMethodSchema,
  reason: ExtensionUiSettleReasonSchema,
});

export type ExtensionUiSettled = z.infer<typeof ExtensionUiSettledSchema>;

/** 浏览器回传的交互结果；`value` 为 null 表示用户取消。 */
export const ExtensionUiResponseSchema = z.discriminatedUnion('method', [
  z.strictObject({
    type: z.literal('extension_ui_response'),
    requestId: z.uuid(),
    method: z.literal('select'),
    value: extensionUiText(MAX_EXTENSION_UI_OPTION_LENGTH, false).nullable(),
  }),
  z.strictObject({
    type: z.literal('extension_ui_response'),
    requestId: z.uuid(),
    method: z.literal('confirm'),
    confirmed: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('extension_ui_response'),
    requestId: z.uuid(),
    method: z.literal('input'),
    value: extensionUiText(MAX_EXTENSION_UI_VALUE_LENGTH, true).nullable(),
  }),
  z.strictObject({
    type: z.literal('extension_ui_response'),
    requestId: z.uuid(),
    method: z.literal('editor'),
    value: extensionUiText(MAX_EXTENSION_UI_VALUE_LENGTH, true).nullable(),
  }),
]);

export type ExtensionUiResponse = z.infer<typeof ExtensionUiResponseSchema>;

/** 扩展 UI 事件类型；分别对应请求、通知与结束消息。 */
export const EXTENSION_UI_EVENT_TYPES = [
  'extension.uiRequest',
  'extension.uiNotify',
  'extension.uiSettled',
] as const;

export type ExtensionUiEventType = (typeof EXTENSION_UI_EVENT_TYPES)[number];

/** 订阅确认里的流模式。 */
export const StreamModeSchema = z.enum(['live', 'replay', 'snapshot']);

export type StreamMode = z.infer<typeof StreamModeSchema>;

/** stream.subscribe 与 stream.resume 的成功载荷。 */
export const StreamAckDataSchema = z.strictObject({
  sessionId: safeToken(MAX_TOKEN_LENGTH),
  mode: StreamModeSchema,
  epoch: safeToken(MAX_TOKEN_LENGTH),
  latestSequence: z.number().int().nonnegative(),
  // 重放对账后的权威待答交互；缺省表示旧服务端不提供扩展 UI，客户端保持 unknown。
  extensionUi: ExtensionUiRequestSchema.nullable().optional(),
});

export type StreamAckData = z.infer<typeof StreamAckDataSchema>;

/** Prompt 命令的处理结果；均为命令已处理，不代表执行成功。 */
export const PromptResultStatusSchema = z.enum([
  'completed',
  'failed',
  'cancelled',
  'duplicate',
  'busy',
]);

export type PromptResultStatus = z.infer<typeof PromptResultStatusSchema>;

/** agent.prompt 的成功载荷。 */
export const PromptAckDataSchema = z.strictObject({
  sessionId: safeToken(MAX_TOKEN_LENGTH),
  status: PromptResultStatusSchema,
});

/** 队列命令（steer 与 followUp）的结果状态。 */
export const QueueResultStatusSchema = z.enum([
  'queued',
  'handled',
  'not_running',
  'failed',
  'duplicate',
]);

export type QueueResultStatus = z.infer<typeof QueueResultStatusSchema>;

/** agent.steer 与 agent.followUp 的成功载荷。 */
export const QueueAckDataSchema = z.strictObject({
  sessionId: safeToken(MAX_TOKEN_LENGTH),
  status: QueueResultStatusSchema,
});

/** agent.abort 的成功载荷。 */
export const AbortAckDataSchema = z.strictObject({
  sessionId: safeToken(MAX_TOKEN_LENGTH),
  aborted: z.boolean(),
});

/** 服务端事件信封；序号在同一事件流作用域内单调递增。 */
export const EventEnvelopeSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  eventId: safeToken(MAX_REQUEST_ID_LENGTH),
  type: safeToken(MAX_EVENT_TYPE_LENGTH),
  timestamp: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  machineId: z.string(),
  projectId: z.string().optional(),
  workspaceId: z.string().optional(),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
  payload: z.unknown(),
});

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

/**
 * 会话上下文占用投影（Pi SDK `getSessionStats().contextUsage` 的白名单子集）。
 *
 * tokens 为 SDK 的估算值，压缩后到下一次模型响应前未知，此时 tokens 与 percent
 * 均为 null；percent 允许超过 100（估算值可能大于声明的上下文窗口）。
 */
export const ContextUsageSchema = z.strictObject({
  tokens: z.number().int().nonnegative().nullable(),
  contextWindow: z.number().int().positive(),
  percent: z.number().nonnegative().finite().nullable(),
});

export type ContextUsage = z.infer<typeof ContextUsageSchema>;

/**
 * 整个会话的累计用量投影（Pi SDK 累计 usage 的白名单子集）。
 *
 * 单位为 token（整数非负）；costUsd 为 USD，可能来自 Provider 实际账单，
 * 也可能是 SDK 按模型目录费率估算，展示侧不得表述为精确账单。
 */
export const SessionUsageSchema = z.strictObject({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
});

export type SessionUsage = z.infer<typeof SessionUsageSchema>;

/** 已加载会话的安全运行投影；缺字段表示该维度未知。 */
export const RuntimeProjectionSchema = z.strictObject({
  model: z
    .strictObject({
      // 与 shared 的模型标识口径一致：目录里的 ID 可能超过请求 ID 上限。
      provider: safeToken(MAX_MODEL_ID_LENGTH),
      id: safeToken(MAX_MODEL_ID_LENGTH),
    })
    .optional(),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  context: ContextUsageSchema.optional(),
  usage: SessionUsageSchema.optional(),
});

export type RuntimeProjection = z.infer<typeof RuntimeProjectionSchema>;

/** agent.setModel 的成功载荷；runtime 只含已校验的模型标识与思考等级。 */
export const AgentSetModelAckDataSchema = z.strictObject({
  sessionId: safeToken(MAX_TOKEN_LENGTH),
  runtime: RuntimeProjectionSchema,
});

export type AgentSetModelAckData = z.infer<typeof AgentSetModelAckDataSchema>;

/** `runtime.updated` 事件载荷；进入会话事件日志，支持断线回放。 */
export const RuntimeUpdatedPayloadSchema = z.strictObject({
  runtime: RuntimeProjectionSchema,
});

export type RuntimeUpdatedPayload = z.infer<typeof RuntimeUpdatedPayloadSchema>;

/**
 * runtime.snapshot 控制帧载荷。
 *
 * runtime 只在会话已加载时出现；缺省表示客户端保持 unknown。
 */
export const RuntimeSnapshotPayloadSchema = z.strictObject({
  session: SessionSchema,
  state: z.string().min(1).max(MAX_TOKEN_LENGTH),
  epoch: safeToken(MAX_TOKEN_LENGTH),
  latestSequence: z.number().int().nonnegative(),
  snapshotUrl: z.string().min(1),
  runtime: RuntimeProjectionSchema.optional(),
});

export type RuntimeSnapshotPayload = z.infer<typeof RuntimeSnapshotPayloadSchema>;

/** 已知命令类型；未列出的类型按 UNSUPPORTED_COMMAND 处理。 */
export const COMMAND_TYPES = [
  'stream.subscribe',
  'stream.resume',
  'agent.prompt',
  'agent.steer',
  'agent.followUp',
  'agent.abort',
  'agent.setModel',
  'extension.uiRespond',
] as const;

export type CommandType = (typeof COMMAND_TYPES)[number];

/**
 * 工作区变更订阅命令。
 *
 * 与 Agent 命令分开的信封：工作区流与 session 流是两个独立作用域，
 * 序号各自单调且不支持互相重放。命令用 `workspaceId` 定位资源，不接受 `sessionId`。
 */
export const WorkspaceCommandEnvelopeSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: safeToken(MAX_REQUEST_ID_LENGTH),
  type: safeToken(MAX_COMMAND_TYPE_LENGTH),
  workspaceId: safeToken(MAX_TOKEN_LENGTH),
  payload: objectPayload.nullish(),
});

export type WorkspaceCommandEnvelope = z.infer<typeof WorkspaceCommandEnvelopeSchema>;

/** 工作区事件订阅与续订的载荷；`workspace.unsubscribe` 不接收载荷。 */
export const WorkspaceStreamPayloadSchema = z
  .strictObject({
    lastSequence: z.number().int().nonnegative().optional(),
    epoch: safeToken(MAX_TOKEN_LENGTH).optional(),
  })
  .nullish();

export type WorkspaceStreamPayload = z.infer<typeof WorkspaceStreamPayloadSchema>;

/** 工作区订阅确认：`mode` 与 session 流同义，`epoch` 变化即表示需要整体重取。 */
export const WorkspaceStreamAckDataSchema = z.strictObject({
  workspaceId: safeToken(MAX_TOKEN_LENGTH),
  mode: StreamModeSchema,
  epoch: safeToken(MAX_TOKEN_LENGTH),
  latestSequence: z.number().int().nonnegative(),
});

export type WorkspaceStreamAckData = z.infer<typeof WorkspaceStreamAckDataSchema>;

/** 退订确认：`unsubscribed` 恒为 true，重复退订也返回成功。 */
export const WorkspaceUnsubscribeAckDataSchema = z.strictObject({
  workspaceId: safeToken(MAX_TOKEN_LENGTH),
  unsubscribed: z.literal(true),
});

export type WorkspaceUnsubscribeAckData = z.infer<typeof WorkspaceUnsubscribeAckDataSchema>;

/**
 * 失效原因。
 *
 * `changed` 表示工作区内容可能变化，客户端整体重取；
 * `root-changed` 表示根目录被替换/删除或监听已被主动停止，必须重新订阅；
 * `watch-error` 表示底层监听出错，同样已停止监听。
 */
export const WorkspaceChangeReasonSchema = z.enum(['changed', 'root-changed', 'watch-error']);

export type WorkspaceChangeReason = z.infer<typeof WorkspaceChangeReasonSchema>;

/** `workspace.changed` 载荷：只有工作区级信息，不含路径与增删改判定。 */
export const WorkspaceChangedPayloadSchema = z.strictObject({
  revision: z.number().int().positive(),
  reason: WorkspaceChangeReasonSchema,
});

export type WorkspaceChangedPayload = z.infer<typeof WorkspaceChangedPayloadSchema>;

/** `workspace.snapshot` 载荷：重放窗口不足时下发，客户端据此整体重取。 */
export const WorkspaceSnapshotPayloadSchema = z.strictObject({
  epoch: safeToken(MAX_TOKEN_LENGTH),
  latestSequence: z.number().int().nonnegative(),
});

export type WorkspaceSnapshotPayload = z.infer<typeof WorkspaceSnapshotPayloadSchema>;

/** 工作区事件类型；`workspace.snapshot` 是控制帧，不进入历史重放窗口。 */
export const WORKSPACE_EVENT_TYPES = ['workspace.changed', 'workspace.snapshot'] as const;

export type WorkspaceEventType = (typeof WORKSPACE_EVENT_TYPES)[number];

/** 已知工作区命令类型；未列出的类型按 UNSUPPORTED_COMMAND 处理。 */
export const WORKSPACE_COMMAND_TYPES = [
  'workspace.subscribe',
  'workspace.resume',
  'workspace.unsubscribe',
] as const;

export type WorkspaceCommandType = (typeof WORKSPACE_COMMAND_TYPES)[number];

/** 单工作区同时存在的终端数上限。 */
export const MAX_TERMINALS_PER_WORKSPACE = 4;
/** 全进程同时存在的终端数上限。 */
export const MAX_TERMINALS = 32;
/**
 * 单次 terminal.input 的 UTF-8 字节上限。
 *
 * 共享 schema 只校验字符串，服务端仍须按 `Buffer.byteLength(data, 'utf8')` 复核：
 * 字符数上限无法代替字节限制，多字节字符会绕过按字符计数的检查。
 */
export const MAX_TERMINAL_INPUT_BYTES = 16 * 1024;
/** 单条 terminal.output 事件的 UTF-8 字节上限；超出由服务端切分。 */
export const MAX_TERMINAL_OUTPUT_CHUNK_BYTES = 16 * 1024;
/** 每个终端的输出回放窗口字节数；超出窗口只发 terminal.gap，不假装完整重放。 */
export const TERMINAL_REPLAY_BYTES = 256 * 1024;
/** PTY 列数下界。 */
export const MIN_TERMINAL_COLS = 2;
/** PTY 行数下界。 */
export const MIN_TERMINAL_ROWS = 2;
/** PTY 列数上界。 */
export const MAX_TERMINAL_COLS = 500;
/** PTY 行数上界。 */
export const MAX_TERMINAL_ROWS = 300;

/** PTY 列数；create、resize 与 descriptor 共用同一上下界。 */
const terminalCols = z.number().int().min(MIN_TERMINAL_COLS).max(MAX_TERMINAL_COLS);
/** PTY 行数；create、resize 与 descriptor 共用同一上下界。 */
const terminalRows = z.number().int().min(MIN_TERMINAL_ROWS).max(MAX_TERMINAL_ROWS);

/** 终端状态：`running` 表示 PTY 存活，`exited` 表示已结束。 */
export const TerminalStatusSchema = z.enum(['running', 'exited']);

export type TerminalStatus = z.infer<typeof TerminalStatusSchema>;

/**
 * 终端 descriptor；列表、创建与附加回执共用。
 *
 * `exitCode` 与 `signal` 在运行中均为 null；被信号终止时 `exitCode` 可能为 null。
 */
export const TerminalDescriptorSchema = z.strictObject({
  terminalId: safeToken(MAX_TOKEN_LENGTH),
  workspaceId: safeToken(MAX_TOKEN_LENGTH),
  createdAt: z.number().int().nonnegative(),
  cols: terminalCols,
  rows: terminalRows,
  status: TerminalStatusSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().min(1).max(MAX_TOKEN_LENGTH).nullable(),
});

export type TerminalDescriptor = z.infer<typeof TerminalDescriptorSchema>;

/**
 * 终端命令信封。
 *
 * 与 Agent、工作区命令分开的信封：终端属于工作区作用域，用 `workspaceId` 定位资源，
 * 不接受 `sessionId`。`terminalId` 可选：create 与 list 不需要，其余命令必填，
 * 由服务端按命令类型校验。
 */
export const TerminalCommandEnvelopeSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: safeToken(MAX_REQUEST_ID_LENGTH),
  type: safeToken(MAX_COMMAND_TYPE_LENGTH),
  workspaceId: safeToken(MAX_TOKEN_LENGTH),
  terminalId: safeToken(MAX_TOKEN_LENGTH).optional(),
  payload: objectPayload.nullish(),
});

export type TerminalCommandEnvelope = z.infer<typeof TerminalCommandEnvelopeSchema>;

/** terminal.create 载荷；尺寸缺省时由服务端取默认值。 */
export const TerminalCreatePayloadSchema = z
  .strictObject({
    cols: terminalCols.optional(),
    rows: terminalRows.optional(),
  })
  .nullish();

export type TerminalCreatePayload = z.infer<typeof TerminalCreatePayloadSchema>;

/** terminal.list 载荷；不接受任何字段。 */
export const TerminalListPayloadSchema = z.strictObject({}).nullish();

/** terminal.attach 载荷；`afterSequence` 缺省表示只接收后续输出。 */
export const TerminalAttachPayloadSchema = z
  .strictObject({
    afterSequence: z.number().int().nonnegative().optional(),
  })
  .nullish();

export type TerminalAttachPayload = z.infer<typeof TerminalAttachPayloadSchema>;

/** terminal.input 载荷；字节上限由服务端按 UTF-8 复核，见 MAX_TERMINAL_INPUT_BYTES。 */
export const TerminalInputPayloadSchema = z.strictObject({
  data: z.string().min(1),
});

export type TerminalInputPayload = z.infer<typeof TerminalInputPayloadSchema>;

/** terminal.resize 载荷；列数与行数都必填。 */
export const TerminalResizePayloadSchema = z.strictObject({
  cols: terminalCols,
  rows: terminalRows,
});

export type TerminalResizePayload = z.infer<typeof TerminalResizePayloadSchema>;

/** terminal.detach 载荷；只解除输出订阅，不终止 PTY。 */
export const TerminalDetachPayloadSchema = z.strictObject({}).nullish();

/** terminal.close 载荷；不接受任何字段。 */
export const TerminalClosePayloadSchema = z.strictObject({}).nullish();

/** terminal.create 与 terminal.attach 的成功载荷。 */
export const TerminalCreateAckDataSchema = z.strictObject({
  descriptor: TerminalDescriptorSchema,
  latestSequence: z.number().int().nonnegative(),
});

export type TerminalCreateAckData = z.infer<typeof TerminalCreateAckDataSchema>;

/** terminal.attach 的成功载荷；与 create 同形。 */
export const TerminalAttachAckDataSchema = TerminalCreateAckDataSchema;

export type TerminalAttachAckData = z.infer<typeof TerminalAttachAckDataSchema>;

/** terminal.list 的成功载荷。 */
export const TerminalListAckDataSchema = z.strictObject({
  terminals: z.array(TerminalDescriptorSchema).max(MAX_TERMINALS),
});

export type TerminalListAckData = z.infer<typeof TerminalListAckDataSchema>;

/** terminal.input 的成功载荷；`bytes` 为实际写入 PTY 的字节数。 */
export const TerminalInputAckDataSchema = z.strictObject({
  terminalId: safeToken(MAX_TOKEN_LENGTH),
  bytes: z.number().int().nonnegative(),
});

export type TerminalInputAckData = z.infer<typeof TerminalInputAckDataSchema>;

/** terminal.resize 的成功载荷；回显已生效的尺寸。 */
export const TerminalResizeAckDataSchema = z.strictObject({
  terminalId: safeToken(MAX_TOKEN_LENGTH),
  cols: terminalCols,
  rows: terminalRows,
});

export type TerminalResizeAckData = z.infer<typeof TerminalResizeAckDataSchema>;

/** terminal.detach 的成功载荷；重复解除同样成功。 */
export const TerminalDetachAckDataSchema = z.strictObject({
  terminalId: safeToken(MAX_TOKEN_LENGTH),
  detached: z.literal(true),
});

export type TerminalDetachAckData = z.infer<typeof TerminalDetachAckDataSchema>;

/** terminal.close 的成功载荷；重复关闭同样成功。 */
export const TerminalCloseAckDataSchema = z.strictObject({
  terminalId: safeToken(MAX_TOKEN_LENGTH),
  closed: z.literal(true),
});

export type TerminalCloseAckData = z.infer<typeof TerminalCloseAckDataSchema>;

/** 已知终端命令类型；未列出的类型按 UNSUPPORTED_COMMAND 处理。 */
export const TERMINAL_COMMAND_TYPES = [
  'terminal.create',
  'terminal.list',
  'terminal.attach',
  'terminal.input',
  'terminal.resize',
  'terminal.detach',
  'terminal.close',
] as const;

export type TerminalCommandType = (typeof TERMINAL_COMMAND_TYPES)[number];

/** terminal.output 载荷；服务端按 MAX_TERMINAL_OUTPUT_CHUNK_BYTES 切分。 */
export const TerminalOutputPayloadSchema = z.strictObject({
  data: z.string().min(1),
});

export type TerminalOutputPayload = z.infer<typeof TerminalOutputPayloadSchema>;

/** terminal.exit 载荷；被信号终止时 `exitCode` 可能为 null。 */
export const TerminalExitPayloadSchema = z.strictObject({
  exitCode: z.number().int().nullable(),
  signal: z.string().min(1).max(MAX_TOKEN_LENGTH).nullable(),
});

export type TerminalExitPayload = z.infer<typeof TerminalExitPayloadSchema>;

/** terminal.gap 载荷；回放窗口不足时下发，客户端据此清屏并重新附加。 */
export const TerminalGapPayloadSchema = z.strictObject({
  firstAvailableSequence: z.number().int().nonnegative(),
});

export type TerminalGapPayload = z.infer<typeof TerminalGapPayloadSchema>;

/**
 * 终端事件信封。
 *
 * 序号作用域是单个终端：按 `terminalId` 单调递增，与 Session 流、工作区流互不共享。
 * 信封带 `workspaceId` 与 `terminalId`，不带 `sessionId`；`payload` 由事件类型决定。
 */
export const TerminalEventEnvelopeSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  eventId: safeToken(MAX_REQUEST_ID_LENGTH),
  type: safeToken(MAX_EVENT_TYPE_LENGTH),
  timestamp: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  machineId: z.string(),
  workspaceId: z.string(),
  terminalId: z.string(),
  payload: z.unknown(),
});

export type TerminalEventEnvelope = z.infer<typeof TerminalEventEnvelopeSchema>;

/** 终端事件类型；`terminal.gap` 是回放不足提示，不进入正常输出序列。 */
export const TERMINAL_EVENT_TYPES = ['terminal.output', 'terminal.exit', 'terminal.gap'] as const;

export type TerminalEventType = (typeof TERMINAL_EVENT_TYPES)[number];
