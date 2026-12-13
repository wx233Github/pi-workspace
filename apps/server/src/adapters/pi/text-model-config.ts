import type { CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ModelCatalogSchema, type ModelCatalog } from '@pi-workspace/shared';
import { z } from 'zod';

/**
 * 隔离的 Pi 文本模型配置。
 *
 * 只从部署方显式提供的环境变量读取 provider/model 与字面量 API Key，
 * 用内存凭据存储与内置模型目录创建离线模型运行时；
 * 不读取 `~/.pi` 的个人凭据/模型配置，不做任何默认或映射的模型回退，
 * 也不执行带 `!` 前缀的可执行键值。
 */

/** provider 环境变量名。 */
export const TEXT_MODEL_PROVIDER_ENV = 'PI_TEXT_MODEL_PROVIDER';
/** model 环境变量名。 */
export const TEXT_MODEL_MODEL_ENV = 'PI_TEXT_MODEL_MODEL';
/** API Key 环境变量名。 */
export const TEXT_MODEL_API_KEY_ENV = 'PI_TEXT_MODEL_API_KEY';

/** 从 SDK 选项派生凭据存储类型，避免直接依赖 `@earendil-works/pi-ai`。 */
type CredentialStore = NonNullable<CreateModelRuntimeOptions['credentials']>;
/** 单条已存凭据（去掉 `undefined`）。 */
type StoredCredential = Exclude<Awaited<ReturnType<CredentialStore['read']>>, undefined>;
/** 凭据元数据。 */
type StoredCredentialInfo = Awaited<ReturnType<CredentialStore['list']>>[number];

/** 配置错误码，供调用方区分可修正的部署配置问题。 */
export type TextModelConfigErrorCode = 'INCOMPLETE' | 'EXECUTABLE_API_KEY' | 'UNKNOWN_MODEL';

/** 文本模型配置错误；消息只含变量名或模型标识，绝不包含 API Key。 */
export class TextModelConfigError extends Error {
  readonly code: TextModelConfigErrorCode;

  constructor(code: TextModelConfigErrorCode, message: string) {
    super(message);
    this.name = 'TextModelConfigError';
    this.code = code;
  }
}

/** 部署方显式提供的文本模型配置。 */
export interface TextModelConfig {
  provider: string;
  model: string;
  apiKey: string;
}

/** 可用的隔离模型运行时及其选中模型。 */
export interface TextModelRuntime {
  modelRuntime: ModelRuntime;
  model: NonNullable<ReturnType<ModelRuntime['getModel']>>;
}

/**
 * 预置字面量 API Key 的内存凭据存储。
 *
 * 存储的凭据在 SDK 凭据解析时直接作为 apiKey 使用，不经过
 * `!` 命令执行或 `$VAR` 模板插值，因此不会执行键值或读取外部环境。
 */
class LiteralCredentialStore implements CredentialStore {
  private readonly credentials: Map<string, StoredCredential>;

  /**
   * @param providerId 预置凭据的 provider；与 apiKey 同时缺省时创建空存储，
   *   供只读目录查询使用（不会回落到个人 auth.json）。
   * @param apiKey 字面量 API Key；不经过命令执行或环境变量插值。
   */
  constructor(providerId?: string, apiKey?: string) {
    this.credentials = new Map();
    if (providerId !== undefined && apiKey !== undefined) {
      this.credentials.set(providerId, { type: 'api_key', key: apiKey });
    }
  }

  async read(providerId: string): Promise<StoredCredential | undefined> {
    return this.credentials.get(providerId);
  }

  async list(): Promise<readonly StoredCredentialInfo[]> {
    return [...this.credentials].map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined> {
    const next = await fn(this.credentials.get(providerId));
    if (next !== undefined) {
      this.credentials.set(providerId, next);
    }
    return this.credentials.get(providerId);
  }

  async delete(providerId: string): Promise<void> {
    this.credentials.delete(providerId);
  }
}

/** 读取去空白后的环境变量；空字符串视为未设置。 */
function readEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * 文本模型三件套：只接受去空白后的非空字符串。
 *
 * 三项全缺省表示功能未启用；缺任意一项即不完整。
 */
const TextModelConfigSchema = z.object({
  provider: z.string().min(1, { error: 'INCOMPLETE' }),
  model: z.string().min(1, { error: 'INCOMPLETE' }),
  apiKey: z.string().min(1, { error: 'INCOMPLETE' }),
});

/**
 * 解析部署方提供的文本模型配置。
 *
 * @param env 环境变量来源，默认 `process.env`；测试可注入。
 * @returns 三项全缺省时返回 `undefined`（功能未启用）；缺项或可执行键值抛错。
 * @throws {TextModelConfigError} 配置不完整或 API Key 使用可执行语法。
 */
export function parseTextModelConfig(
  env: Record<string, string | undefined> = process.env,
): TextModelConfig | undefined {
  const provider = readEnv(env, TEXT_MODEL_PROVIDER_ENV);
  const model = readEnv(env, TEXT_MODEL_MODEL_ENV);
  const apiKey = readEnv(env, TEXT_MODEL_API_KEY_ENV);

  if (provider === undefined && model === undefined && apiKey === undefined) {
    return undefined;
  }
  const parsed = TextModelConfigSchema.safeParse({ provider, model, apiKey });
  if (!parsed.success) {
    throw new TextModelConfigError(
      'INCOMPLETE',
      `Pi text model config incomplete: set ${TEXT_MODEL_PROVIDER_ENV}, ${TEXT_MODEL_MODEL_ENV} and ${TEXT_MODEL_API_KEY_ENV} together`,
    );
  }
  if (parsed.data.apiKey.startsWith('!')) {
    throw new TextModelConfigError(
      'EXECUTABLE_API_KEY',
      `${TEXT_MODEL_API_KEY_ENV} must be a literal API key, not executable command syntax`,
    );
  }

  return parsed.data;
}

/**
 * 用部署方配置创建隔离的离线文本模型运行时。
 *
 * 使用内置模型目录（`modelsPath: null`）、关闭创建期刷新与模型网络访问，
 * 并用内存凭据存储预置字面量 API Key；不读取个人 `auth.json`/`models.json`。
 *
 * @param env 环境变量来源，默认 `process.env`。
 * @returns 未配置时 `undefined`；否则返回运行时与选中模型。
 * @throws {TextModelConfigError} 配置不完整、键值可执行或模型不在内置目录。
 */
export async function createTextModelRuntime(
  env: Record<string, string | undefined> = process.env,
): Promise<TextModelRuntime | undefined> {
  const config = parseTextModelConfig(env);
  if (config === undefined) {
    return undefined;
  }

  const modelRuntime = await ModelRuntime.create({
    credentials: new LiteralCredentialStore(config.provider, config.apiKey),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });

  const model = modelRuntime.getModel(config.provider, config.model);
  if (model === undefined) {
    throw new TextModelConfigError(
      'UNKNOWN_MODEL',
      `Pi text model "${config.provider}/${config.model}" is not in the built-in catalog`,
    );
  }

  return { modelRuntime, model };
}

/** 未配置部署模型时复用的离线目录运行时。 */
let offlineModelRuntime: Promise<ModelRuntime> | undefined;

/**
 * 获取离线的空凭据模型运行时。
 *
 * 使用内置模型目录与空内存凭据存储：不读个人 auth/models 文件、不发网络、
 * 不把任何 provider 视为已配置，因此结果只反映 SDK 内置目录。
 * 创建失败不缓存，避免一次瞬时失败让后续请求一直 500。
 */
function getOfflineModelRuntime(): Promise<ModelRuntime> {
  offlineModelRuntime ??= ModelRuntime.create({
    credentials: new LiteralCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  }).catch((error: unknown) => {
    offlineModelRuntime = undefined;
    throw error;
  });
  return offlineModelRuntime;
}

/** 白名单投影的单条模型；不展开 SDK 对象，只取展示字段。 */
function projectModel(model: ReturnType<ModelRuntime['getModels']>[number]) {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: [...model.input],
  };
}

/**
 * 构建安全的模型目录 DTO。
 *
 * 已配置部署模型时复用其运行时；未配置时创建离线空凭据运行时，
 * 因此环境变量全缺也能返回 SDK 内置目录。
 * 只有部署配置实际选中的 provider 标记 `credentialConfigured: true`，
 * 其余一律为 false，不把 SDK 从个人环境探测到的状态透给前端。
 *
 * @param textRuntime 部署方配置的文本模型运行时；缺省表示未配置。
 * @returns 经 {@link ModelCatalogSchema} 校验的白名单目录。
 */
export async function createModelCatalog(textRuntime?: TextModelRuntime): Promise<ModelCatalog> {
  const runtime = textRuntime?.modelRuntime ?? (await getOfflineModelRuntime());
  const configuredProvider = textRuntime?.model.provider;
  return ModelCatalogSchema.parse({
    models: runtime.getModels().map(projectModel),
    providers: runtime.getProviders().map((provider) => ({
      id: provider.id,
      credentialConfigured: provider.id === configuredProvider,
    })),
    active: textRuntime
      ? { provider: textRuntime.model.provider, id: textRuntime.model.id }
      : null,
  });
}
