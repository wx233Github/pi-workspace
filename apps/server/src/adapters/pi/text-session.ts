import { realpathSync } from 'node:fs';
import { isAbsolute, parse, resolve } from 'node:path';
import type {
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  ResourceLoader,
  Skill,
} from '@earendil-works/pi-coding-agent';
import {
  createAgentSession,
  createExtensionRuntime,
  defineTool,
  loadSkillsFromDir,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  ContextUsageSchema,
  SessionUsageSchema,
  type ContextUsage,
  type RuntimeProjection,
  type SessionUsage,
} from '@pi-workspace/protocol';
import { ActiveModelSchema } from '@pi-workspace/shared';
import type { ExtensionUiBridge } from './extension-ui.ts';
import { createResourceReadTool } from './resource-read.ts';

/** 调用方显式提供、已信任的模型类型（取自 SDK 选项，不直接依赖子包）。 */
type TrustedModel = NonNullable<CreateAgentSessionOptions['model']>;

/**
 * 应用侧文本会话事件：只暴露文本增量、工具执行的安全状态与安全的中止/失败。
 *
 * 工具事件只携带 toolCallId/toolName 与可选耗时；调用参数、增量结果、最终结果
 * 和错误对象一律不透出，避免把工作目录内容或 Provider 原文带出适配器。
 */
export type TextSessionEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_started'; toolCallId: string; toolName: string }
  | { type: 'tool_updated'; toolCallId: string; toolName: string }
  | { type: 'tool_completed'; toolCallId: string; toolName: string; durationMs?: number }
  | { type: 'tool_failed'; toolCallId: string; toolName: string; durationMs?: number }
  | { type: 'failed'; message: string }
  | { type: 'cancelled' };

/** 队列投递结果：queued 表示已入队，handled 表示被扩展消费（当前无扩展，恒为 queued）。 */
export type TextSessionQueuedDisposition = 'queued' | 'handled';

/**
 * 会话只读状态的安全 DTO（应用类型，不外泄 SDK 的 Model/ThinkingLevel 类型）。
 *
 * 只投影 provider、模型 ID、思考等级与白名单统计；不含凭据、baseUrl、
 * 完整模型对象、会话文件路径或 SDK 原始 usage。
 */
export interface TextSessionState {
  model: { provider: string; id: string } | undefined;
  thinkingLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** 上下文占用估算；SDK 未提供该维度时缺省，压缩后 tokens/percent 为 null。 */
  context?: ContextUsage;
  /** 整个会话的累计 token 与费用；SDK 未提供或字段非法时缺省。 */
  usage?: SessionUsage;
}

/** 失败时对外返回的固定安全文案，不回传可能携带凭据的 Provider 原始错误。 */
const FAILED_MESSAGE = 'Pi session failed';

/** 选模失败后会话不可用的固定安全文案：等待重新打开会话，不继续使用暂态模型。 */
const SESSION_UNAVAILABLE_MESSAGE = 'Session is unavailable';

/** 会话选模请求：只接受部署 Provider 内的模型标识。 */
export interface TextSessionModelSelection {
  provider: string;
  id: string;
}

/** 选模失败的固定错误码：模型不在本部署可用目录内。 */
export type TextSessionModelErrorCode = 'MODEL_UNAVAILABLE';

/**
 * 选模被拒绝：未知模型或非部署 Provider。
 *
 * 消息固定且不含 Provider 原文、凭据或模型对象，供协调层映射为安全结果。
 */
export class TextSessionModelError extends Error {
  readonly code: TextSessionModelErrorCode;

  constructor() {
    super('Selected model is unavailable');
    this.name = 'TextSessionModelError';
    this.code = 'MODEL_UNAVAILABLE';
  }
}

/** 不读取任何项目/全局资源的加载器：无扩展、技能、提示词模板、主题与上下文文件。 */
function createEmptyResourceLoader(): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

/**
 * 读取显式技能根下可用的技能。
 *
 * 复用 SDK 的 `loadSkillsFromDir`（与 Pi 相同的 SKILL.md 发现与校验规则），但只扫描
 * 调用方给出的应用自有技能根：不读个人 agent 目录、不读 workspace 的 `.pi/skills`、
 * 不安装或加载任何默认包。
 *
 * 边界校验全部发生在发现之前：技能根必须是绝对、非根、规范（路径各段都不是符号
 * 链接）的应用自有目录。目录不存在视为未配置并返回空；根本身或祖先被符号链接替换
 * 视为部署配置错误并以固定文案拒绝，不先扫描再判断。发现之后仍对每条技能做同样
 * 校验：只有 realpath 等于字面路径的技能才保留，因此根内符号链接也被跳过，与受限
 * read 工具（逐级 `O_NOFOLLOW`）真正可读的范围一致，避免把根外文件的名称、描述或
 * 路径写进系统提示。发现诊断一律丢弃，不进入提示或错误信息。
 */
export function loadAppSkills(skillsDir: string): Skill[] {
  const resolvedDir = resolve(skillsDir);
  if (skillsDir.length === 0 || skillsDir.includes('\u0000') || !isAbsolute(skillsDir)) {
    throw new TypeError('skillsDir must be an absolute non-root path');
  }
  // parse().root 同时覆盖 POSIX 的 `/` 与 Windows 的 `C:\`、UNC 根。
  if (parse(resolvedDir).root === resolvedDir) {
    throw new TypeError('skillsDir must be an absolute non-root path');
  }
  let canonicalDir: string;
  try {
    canonicalDir = realpathSync(resolvedDir);
  } catch {
    // 目录不存在：未配置技能，与未传 skillsDir 等价。
    return [];
  }
  if (canonicalDir !== resolvedDir) {
    throw new TypeError('skillsDir must not contain symbolic links');
  }
  const { skills } = loadSkillsFromDir({ dir: canonicalDir, source: 'app' });
  return skills.filter((skill) => {
    try {
      return realpathSync(skill.filePath) === skill.filePath;
    } catch {
      return false;
    }
  });
}

/** 在既有空加载器上只替换 getSkills；其余资源（扩展、模板、主题、上下文文件）保持为空。 */
function createResourceLoader(skills: readonly Skill[]): ResourceLoader {
  const empty = createEmptyResourceLoader();
  if (skills.length === 0) return empty;
  return { ...empty, getSkills: () => ({ skills: [...skills], diagnostics: [] }) };
}

/** 创建隔离的纯文本 Pi 会话所需的全部输入，均由调用方显式提供。 */
export interface CreateTextSessionOptions {
  /** 会话工作目录。 */
  cwd: string;
  /** 调用方已信任的模型运行时。 */
  modelRuntime: NonNullable<CreateAgentSessionOptions['modelRuntime']>;
  /** 调用方已信任的模型。 */
  model: TrustedModel;
  /** 既有会话存储。 */
  sessionManager: NonNullable<CreateAgentSessionOptions['sessionManager']>;
  /**
   * 应用自有技能根（绝对路径，通常为 `<dataDir>/pi-agent/skills`）。
   *
   * 缺省、目录不存在或没有有效技能时，会话与未配置技能时完全一致：不加载任何技能、
   * 不注册任何工具。只有存在有效技能时才只启用受限的 `read` 工具供模型读取技能文件。
   */
  skillsDir?: string;
  /** 显式加载应用配置的扩展。缺省时保持现有隔离加载器。 */
  loadExtensions?: (settings: SettingsManager) => Promise<ResourceLoader>;
  /** 当前应用会话的浏览器交互桥。 */
  extensionUi?: ExtensionUiBridge;
  /** 会话释放后移除应用侧的交互桥引用。 */
  onDispose?: () => void;
}

/** 应用可见的文本会话，隐藏 Pi SDK 类型并强制关闭模板展开。 */
export interface TextSession {
  prompt(text: string): Promise<void>;
  /**
   * 切换到部署 Provider 内的另一个内置模型，并返回切换后的安全只读状态。
   *
   * 只允许与创建会话时同一 Provider 且能由 `modelRuntime.getModel` 解析的模型；
   * 不查询个人凭据、不发起模型网络访问，也不写个人 settings（`persist: false`）。
   *
   * @param selection 目标 Provider 与模型 ID。
   * @returns 切换后由适配器投影的 provider/modelId 与思考等级。
   * @throws {TextSessionModelError} 模型未知或 Provider 不是部署 Provider。
   * @throws {Error} SDK 写入失败；此后会话标记为不可用，需重新打开。
   */
  setModel(selection: TextSessionModelSelection): Promise<TextSessionState>;
  /** 运行中注入：在当前 assistant 回合与工具调用结束后、下次请求前投递。 */
  steer(text: string): Promise<TextSessionQueuedDisposition>;
  /** 运行中排队：当前运行没有更多工具调用或注入消息后才投递。 */
  followUp(text: string): Promise<TextSessionQueuedDisposition>;
  /** 读取当前模型与思考等级的安全只读 DTO。 */
  getState(): TextSessionState;
  /** 是否仍在处理一次运行；用于判定队列命令能否注入。 */
  isRunning(): boolean;
  /** 丢弃尚未消费的队列；只清剩余残余，返回被丢弃条数。 */
  clearQueue(): number;
  abort(): Promise<void>;
  subscribe(listener: (event: TextSessionEvent) => void): () => void;
  dispose(): void | Promise<void>;
}

/** 只挑工具执行的安全状态字段；args、partialResult、result 与错误对象一律丢弃。 */
function toToolEvent(event: AgentSessionEvent): TextSessionEvent | undefined {
  if (event.type === 'tool_execution_start') {
    return { type: 'tool_started', toolCallId: event.toolCallId, toolName: event.toolName };
  }
  if (event.type === 'tool_execution_update') {
    return { type: 'tool_updated', toolCallId: event.toolCallId, toolName: event.toolName };
  }
  if (event.type === 'tool_execution_end') {
    // durationMs 由 SDK 以单调时钟测量，缺失表示工具未真正执行；只在合法时透出。
    const durationMs = typeof event.durationMs === 'number'
      && Number.isFinite(event.durationMs)
      && event.durationMs >= 0
      ? event.durationMs
      : undefined;
    return {
      type: event.isError ? 'tool_failed' : 'tool_completed',
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(durationMs === undefined ? {} : { durationMs }),
    };
  }
  return undefined;
}

/**
 * 将 Pi 事件映射为文本增量、工具安全状态与终止失败/取消；返回解绑函数。
 *
 * 导出供适配器自身的真实 SDK 测试直接订阅，确保被测的就是生产映射逻辑。
 */
export function subscribeTextEvents(
  session: Pick<AgentSession, 'subscribe'>,
  listener: (event: TextSessionEvent) => void,
): () => void {
  return session.subscribe((event) => {
    const tool = toToolEvent(event);
    if (tool !== undefined) {
      listener(tool);
      return;
    }
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      listener({ type: 'text_delta', delta: event.assistantMessageEvent.delta });
      return;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (event.message.stopReason === 'error') {
        listener({ type: 'failed', message: FAILED_MESSAGE });
      } else if (event.message.stopReason === 'aborted') {
        listener({ type: 'cancelled' });
      }
    }
  });
}

/**
 * 读取 SDK 会话统计中的上下文与累计用量，只复制白名单标量。
 *
 * 统计只供展示：读取抛错或某维度字段非法时只丢弃该维度，不影响模型/思考等级。
 * 不 spread SDK 对象，也不透出 sessionFile/sessionId/messages/原始 usage。
 */
function readStats(
  session: Partial<Pick<AgentSession, 'getSessionStats'>>,
): Pick<TextSessionState, 'context' | 'usage'> {
  if (typeof session.getSessionStats !== 'function') return {};
  let stats: ReturnType<AgentSession['getSessionStats']>;
  try {
    stats = session.getSessionStats();
  } catch {
    return {};
  }
  const projected: Pick<TextSessionState, 'context' | 'usage'> = {};
  const context = ContextUsageSchema.safeParse(
    stats.contextUsage === undefined
      ? undefined
      : {
        tokens: stats.contextUsage.tokens,
        contextWindow: stats.contextUsage.contextWindow,
        percent: stats.contextUsage.percent,
      },
  );
  if (context.success) projected.context = context.data;
  const usage = SessionUsageSchema.safeParse({
    input: stats.tokens?.input,
    output: stats.tokens?.output,
    cacheRead: stats.tokens?.cacheRead,
    cacheWrite: stats.tokens?.cacheWrite,
    total: stats.tokens?.total,
    costUsd: stats.cost,
  });
  if (usage.success) projected.usage = usage.data;
  return projected;
}

/**
 * 读取会话当前模型、思考等级与安全统计；只保留白名单字段。
 *
 * 导出供适配器自身的统计守卫测试直接驱动，确保被测的就是生产映射逻辑。
 */
export function readState(
  session: Pick<AgentSession, 'model' | 'thinkingLevel'> & Partial<Pick<AgentSession, 'getSessionStats'>>,
): TextSessionState {
  const model = session.model;
  return {
    model: model === undefined ? undefined : { provider: model.provider, id: model.id },
    thinkingLevel: session.thinkingLevel,
    ...readStats(session),
  };
}

/**
 * 把适配器只读状态投影为协议白名单字段。
 *
 * 只复制已知维度；不含 Model 实例、凭据、baseUrl 或 SDK 原始统计对象。
 * 返回对象仍需调用方用 `RuntimeProjectionSchema` 严格校验（测试桩或 SDK 可能给出非法值）。
 */
export function toRuntimeProjection(state: TextSessionState): RuntimeProjection {
  return {
    ...(state.model === undefined
      ? {}
      : { model: { provider: state.model.provider, id: state.model.id } }),
    thinkingLevel: state.thinkingLevel,
    ...(state.context === undefined
      ? {}
      : {
        context: {
          tokens: state.context.tokens,
          contextWindow: state.context.contextWindow,
          percent: state.context.percent,
        },
      }),
    ...(state.usage === undefined
      ? {}
      : {
        usage: {
          input: state.usage.input,
          output: state.usage.output,
          cacheRead: state.usage.cacheRead,
          cacheWrite: state.usage.cacheWrite,
          total: state.usage.total,
          costUsd: state.usage.costUsd,
        },
      }),
  };
}

/** 校验选模入参形状；非法输入属于调用方错误，不是「模型不可用」。 */
function assertModelSelection(selection: TextSessionModelSelection): void {
  if (!ActiveModelSchema.safeParse(selection).success) {
    throw new TypeError('Invalid model selection');
  }
}

/**
 * 解析创建会话时实际使用的模型。
 *
 * SDK 的恢复路径（core/sdk.js）只在调用方未提供模型时读取会话记录；
 * 本适配器始终显式传模型，因此在这里执行同一语义的恢复：只认与部署
 * Provider 一致且仍能解析的内置模型，其他 Provider、已下线模型或无记录
 * 一律回落部署默认模型；不读取个人 settings 里的默认模型。
 */
function resolveInitialModel(options: CreateTextSessionOptions): TrustedModel {
  const remembered = options.sessionManager.buildSessionContext().model;
  if (!remembered || remembered.provider !== options.model.provider) {
    return options.model;
  }
  return options.modelRuntime.getModel(remembered.provider, remembered.modelId) ?? options.model;
}

/**
 * 用显式模型、既有会话存储创建一个隔离的纯文本 Pi 会话。
 *
 * 技能与扩展均来自调用方显式提供的应用配置。发现有效技能时注册受限 `read`。
 * Prompt 禁用模板和扩展命令展开。steer/followUp 向当前运行注入文本。
 */
export async function createTextSession(options: CreateTextSessionOptions): Promise<TextSession> {
  return createTextSessionWith({ toolNames: [], customTools: [] }, options);
}

/**
 * 仅供测试注入的会话工厂：未配置技能时生产 `createTextSession` 固定 `tools: []`，浏览器端到端无法产生工具事件。
 *
 * 「工具白名单 + 自定义工具」是唯一可注入参数，让 E2E 在**同一份生产代码路径**上启用一个
 * 无副作用探针工具。这是模块内部导出，`apps/server/package.json` 的 exports 只暴露包入口，
 * 产品入口（main.ts）始终走 `createTextSession`。技能只由 `options.skillsDir` 决定，
 * 与这里注入的工具合并：存在有效技能时追加受限 `read` 工具。
 */
export async function createTextSessionWith(
  toolOptions: {
    toolNames: ReadonlyArray<string>;
    customTools: NonNullable<CreateAgentSessionOptions['customTools']>;
  },
  options: CreateTextSessionOptions,
): Promise<TextSession> {
  // 恢复已持久化的选择（含空对话只写 model_change 的情况）；失败时回落部署默认模型。
  const initialModel = resolveInitialModel(options);
  const skills = options.skillsDir === undefined ? [] : loadAppSkills(options.skillsDir);
  const toolNames = new Set(toolOptions.toolNames);
  const customTools = [...toolOptions.customTools];
  if (skills.length > 0 && options.skillsDir !== undefined) {
    toolNames.add('read');
    // defineTool 是 SDK 文档指定的注册方式：它保留参数推断并把定义拓宽到
    // ToolDefinition<TSchema, unknown, any>，避免固定 readSchema 的 renderCall
    // 在 customTools 数组里被判为逆变不兼容。
    customTools.push(defineTool(createResourceReadTool({ cwd: options.cwd, skillsDir: options.skillsDir })));
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
  }, { projectTrusted: false });
  const skillLoader = createResourceLoader(skills);
  const extensionLoader = await options.loadExtensions?.(settingsManager);
  const { session } = await createAgentSession({
    cwd: options.cwd,
    modelRuntime: options.modelRuntime,
    model: initialModel,
    sessionManager: options.sessionManager,
    thinkingLevel: 'off',
    ...(extensionLoader === undefined ? { tools: [...toolNames] } : {
      noTools: 'builtin' as const,
      // SDK 1.9 的 noTools 仅清空初始选择，排除列表也阻止恢复历史内置工具。
      excludeTools: ['read', 'bash', 'powershell', 'edit', 'write', 'grep', 'find', 'ls']
        .filter((name) => name !== 'read' || skills.length === 0),
    }),
    customTools,
    settingsManager,
    resourceLoader: extensionLoader === undefined ? skillLoader : {
      ...skillLoader,
      getExtensions: () => extensionLoader.getExtensions(),
    },
  });

  const shutdownExtensions = async () => {
    options.extensionUi?.close();
    try {
      // dispose 本身不发送 session_shutdown，MCP 在此事件中关闭连接。
      if (extensionLoader) await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } finally {
      session.dispose();
      options.onDispose?.();
    }
  };
  if (extensionLoader) {
    try {
      await session.bindExtensions({
        ...(options.extensionUi ? { uiContext: options.extensionUi.uiContext } : {}),
        mode: 'rpc',
        onError: () => console.warn('Pi extension handler failed'),
      });
    } catch (error) {
      await shutdownExtensions();
      throw error;
    }
  }

  // SDK 的 setModel 先替换内存模型再写 model_change；写盘失败会留下未持久化的
  // 暂态模型，因此整条会话标记为不可用（不自行回滚 Pi 会话文件），等待重新打开。
  let unusable = false;

  return {
    prompt: async (text) => {
      if (unusable) throw new Error(SESSION_UNAVAILABLE_MESSAGE);
      await session.prompt(text, { expandPromptTemplates: false });
    },
    setModel: async (selection) => {
      assertModelSelection(selection);
      if (unusable) throw new Error(SESSION_UNAVAILABLE_MESSAGE);
      // 只认部署 Provider 且能解析的内置模型；不看个人凭据或网络状态。
      if (selection.provider !== options.model.provider) throw new TextSessionModelError();
      const model = options.modelRuntime.getModel(selection.provider, selection.id);
      if (model === undefined) throw new TextSessionModelError();
      try {
        // 仅写入会话 transcript，不写个人 settings 默认模型。
        await session.setModel(model, { persist: false });
      } catch {
        unusable = true;
        throw new Error(SESSION_UNAVAILABLE_MESSAGE);
      }
      return readState(session);
    },
    // SDK 的 steer/followUp 只入队，技能展开方式由 SDK 控制。
    steer: (text) => session.steer(text),
    followUp: (text) => session.followUp(text),
    getState: () => readState(session),
    isRunning: () => session.isStreaming,
    // clearQueue() 返回被清掉的文本数组；这里只透出条数，绝不把文本带出适配器。
    clearQueue: () => {
      const cleared = session.clearQueue();
      return cleared.steering.length + cleared.followUp.length;
    },
    abort: () => {
      options.extensionUi?.cancel();
      return session.abort();
    },
    subscribe: (listener) => subscribeTextEvents(session, listener),
    dispose: shutdownExtensions,
  };
}
