import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import type {
  LoadedMcpConfig,
  McpServerConfig,
  McpServerEntry,
} from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { readFileContent, WorkspaceFileError } from '../../workspace-files.ts';

/**
 * P4 应用自有的 Extensions/MCP 部署资源配置。
 *
 * 只读取部署方在应用自有目录写入的 `<dataDir>/pi-agent/workspace-resources.json`，
 * 不读个人 Pi 配置（`~/.pi`）、不读项目内 `.pi`、不扫描扩展目录，也不接受
 * 外部 npm/git 来源、stdio 命令或动态安装。配置只描述两类资源：
 *
 * - 扩展：显式列出的本地扩展文件名，解析为应用自有
 *   `<dataDir>/pi-agent/extensions` 下的规范绝对路径，供 SDK 加载；
 * - MCP：HTTP(S) Streamable 端点，统一固定 SDK 的 `exposure: 'direct'`，
 *   header 只允许 `${NAME}` 形式的环境变量名引用，不在本模块解析为凭据。
 *
 * 返回的 MCP 配置可直接交给 `createMcpExtension({ loadConfig: () => loaded.mcp })`
 * （SDK 的 `loadConfig` 是同步回调，因此配置读取与 SDK 装配分离）。返回值中
 * `resources` 只含 id/title/kind，供未来的状态接口展示，不含路径、URL、
 * header 名或环境变量名。
 *
 * ## 文件访问边界
 *
 * 配置文件按普通文件读取：先 `lstat` 拒绝符号链接与非普通文件，再复用
 * {@link readFileContent} 的逐级 fd 相对打开，得到有上限（{@link MAX_CONFIG_BYTES}）
 * 且不越出数据目录的文本内容。扩展文件不读内容，只校验规范路径仍落在应用自有
 * 扩展目录内（符号链接、祖先被替换或目录冒充文件一律拒绝）。
 */

/** 应用自有 Pi 目录名（相对数据目录）。 */
export const PI_AGENT_DIR_NAME = 'pi-agent';
/** 自有资源配置文件名（相对应用自有 Pi 目录）。 */
export const PI_RESOURCE_CONFIG_FILE_NAME = 'workspace-resources.json';
/** 自有扩展目录名（相对应用自有 Pi 目录）。 */
export const PI_EXTENSIONS_DIR_NAME = 'extensions';
/** 配置文件读取上限：64 KiB。 */
export const MAX_CONFIG_BYTES = 64 * 1024;
/** 扩展清单条目上限。 */
export const MAX_EXTENSIONS = 16;
/** MCP 端点条目上限。 */
export const MAX_MCP_SERVERS = 32;
/** 单个端点的 header 条目上限。 */
export const MAX_HEADERS = 16;

/** 配置错误码，供调用方区分可修正的部署配置问题。 */
export type PiResourceConfigErrorCode =
  | 'CONFIG_UNREADABLE'
  | 'CONFIG_INVALID'
  | 'EXTENSION_UNAVAILABLE'
  | 'PLATFORM_UNSUPPORTED';

/** 固定安全文案：不含路径、URL、凭据或底层 errno 文本。 */
const MESSAGES: Record<PiResourceConfigErrorCode, string> = {
  CONFIG_UNREADABLE: 'Pi resource config is unreadable',
  CONFIG_INVALID: 'Pi resource config is invalid',
  EXTENSION_UNAVAILABLE: 'Pi resource config references an unavailable extension',
  PLATFORM_UNSUPPORTED: 'Safe file access is unavailable on this platform',
};

/**
 * 资源配置错误。
 *
 * `message` 是固定安全文案；`field` 只给出错字段路径（如 `mcpServers.docs.url`），
 * 不含字段取值，因此不会带出 URL、header 值或环境变量名。
 */
export class PiResourceConfigError extends Error {
  readonly code: PiResourceConfigErrorCode;
  readonly field: string | undefined;

  constructor(code: PiResourceConfigErrorCode, field?: string) {
    super(MESSAGES[code]);
    this.name = 'PiResourceConfigError';
    this.code = code;
    this.field = field;
  }
}

/** 一条资源的展示元数据：只有 id/title 与类型，不含任何路径或凭据。 */
export interface PiResourceSummary {
  /** 扩展为文件名去后缀，MCP 为配置中的端点名。 */
  id: string;
  /** 可选的展示标题；扩展没有标题。 */
  title?: string;
  kind: 'extension' | 'mcp';
}

/** 读取并校验后的部署资源配置。 */
export interface LoadedPiResourceConfig {
  /** 已校验的自有扩展文件规范绝对路径，按配置顺序。 */
  extensions: string[];
  /** 可直接交给 `createMcpExtension({ loadConfig })` 的 MCP 配置。 */
  mcp: LoadedMcpConfig;
  /** 状态展示用的安全元数据，顺序为扩展在前、MCP 在后。 */
  resources: PiResourceSummary[];
}

/** 无配置时的空结果；不触碰文件系统。 */
function emptyConfig(): LoadedPiResourceConfig {
  return { extensions: [], mcp: { servers: [], errors: [] }, resources: [] };
}

/** 逐码点检查控制字符，避免在正则里写控制字符类。 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 扩展文件名：单段、以字母数字开头、扩展名限 .ts/.js，可含点/下划线/连字符。 */
const ExtensionFileNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:ts|js)$/);

/** 端点名与 MCP server 名：SDK 只接受字母、数字、下划线与连字符。 */
const ServerNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** 展示标题：非空、有界、无控制字符。 */
const TitleSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => !hasControlCharacter(value));

/** 只允许 HTTPS，或 loopback 上的明文 HTTP；拒绝凭据与 fragment。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);

/** 端点 URL 是否在允许的协议与主机范围内。 */
function isAllowedEndpointUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname);
}

const EndpointUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(isAllowedEndpointUrl);

/** header 名：HTTP token 的保守子集。 */
const HeaderNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** header 值只接受完整的环境变量名引用，不接受字面量、`!` 命令或插值组合。 */
const HeaderValueSchema = z
  .string()
  .regex(/^\$\{[A-Za-z_][A-Za-z0-9_]{0,127}\}$/);

const HeadersSchema = z
  .record(HeaderNameSchema, HeaderValueSchema)
  .refine((headers) => Object.keys(headers).length <= MAX_HEADERS);

const EndpointSchema = z.strictObject({
  title: TitleSchema.optional(),
  url: EndpointUrlSchema,
  headers: HeadersSchema.optional(),
});

const McpServersSchema = z
  .record(ServerNameSchema, EndpointSchema)
  .refine((servers) => Object.keys(servers).length <= MAX_MCP_SERVERS)
  // SDK 视 `a-b` 与 `a_b` 为同名 server，重复会让其中之一被静默丢弃。
  .refine((servers) => {
    const seen = new Set<string>();
    for (const name of Object.keys(servers)) {
      const key = name.replace(/-/g, '_');
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  });

const PiResourceConfigSchema = z.strictObject({
  extensions: z
    .array(ExtensionFileNameSchema)
    .max(MAX_EXTENSIONS)
    .refine((names) => new Set(names).size === names.length)
    .optional(),
  mcpServers: McpServersSchema.optional(),
});

type ParsedEndpoint = z.infer<typeof EndpointSchema>;

/** 把 zod 首个问题转成字段路径；不含取值。 */
function issueField(error: z.ZodError): string {
  const [issue] = error.issues;
  const path = issue.path.map((part) => String(part)).join('.');
  return path === '' ? 'root' : path;
}

/** 配置存在性检查：ENOENT 视为未配置，符号链接与非普通文件一律不可读。 */
async function inspectConfigFile(file: string): Promise<'missing' | 'ready'> {
  const result = await lstat(file)
    .then((info) => ({ info }))
    .catch((error: unknown) => ({ error }));
  if ('error' in result) {
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'missing';
    throw new PiResourceConfigError('CONFIG_UNREADABLE');
  }
  const { info } = result;
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new PiResourceConfigError('CONFIG_UNREADABLE');
  }
  // 规范路径必须等于字面路径：`pi-agent` 等祖先被换成符号链接时也拒绝。
  const canonical = await realpath(file).catch(() => undefined);
  if (canonical !== file) {
    throw new PiResourceConfigError('CONFIG_UNREADABLE');
  }
  return 'ready';
}

/** 读取有界配置文本；失败统一收敛为固定错误码。 */
async function readConfigText(dataDir: string): Promise<string | undefined> {
  const relativeConfig = `${PI_AGENT_DIR_NAME}/${PI_RESOURCE_CONFIG_FILE_NAME}`;
  if ((await inspectConfigFile(join(dataDir, relativeConfig))) === 'missing') {
    return undefined;
  }
  try {
    const content = await readFileContent(dataDir, relativeConfig, { maxBytes: MAX_CONFIG_BYTES });
    return content.text;
  } catch (error) {
    if (!(error instanceof WorkspaceFileError)) throw error;
    if (error.code === 'UNSUPPORTED_PLATFORM') {
      throw new PiResourceConfigError('PLATFORM_UNSUPPORTED');
    }
    throw new PiResourceConfigError('CONFIG_UNREADABLE');
  }
}

/**
 * 解析一个已列出的扩展文件。
 *
 * 只接受应用自有扩展目录内、规范路径未被符号链接替换的普通文件；不读取内容。
 *
 * @param extensionsDir 应用自有扩展目录的规范绝对路径。
 * @param fileName 配置中列出的单段文件名。
 * @returns 该文件的规范绝对路径。
 * @throws {PiResourceConfigError} 文件缺失、是符号链接、非普通文件或路径被替换。
 */
async function resolveExtensionFile(extensionsDir: string, fileName: string): Promise<string> {
  const candidate = join(extensionsDir, fileName);
  const info = await lstat(candidate).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isFile()) {
    throw new PiResourceConfigError('EXTENSION_UNAVAILABLE', `extensions.${fileName}`);
  }
  const canonical = await realpath(candidate).catch(() => undefined);
  // 规范路径必须等于字面路径：任何一级（含扩展目录本身）被换成符号链接都拒绝。
  if (canonical === undefined || canonical !== candidate || !canonical.startsWith(`${extensionsDir}${sep}`)) {
    throw new PiResourceConfigError('EXTENSION_UNAVAILABLE', `extensions.${fileName}`);
  }
  return canonical;
}

/** 构造单条 MCP server 配置：固定 Streamable HTTP 与 direct 暴露。 */
function toMcpServerEntry(name: string, endpoint: ParsedEndpoint): McpServerEntry {
  const config: McpServerConfig = {
    type: 'http',
    url: endpoint.url,
    exposure: 'direct',
    ...(endpoint.title === undefined ? {} : { description: endpoint.title }),
    ...(endpoint.headers === undefined ? {} : { headers: { ...endpoint.headers } }),
  };
  return {
    name,
    config,
    // 相对标识而非绝对路径：`/mcp` 展示用，不把数据目录带到 SDK 诊断里。
    source: `${PI_AGENT_DIR_NAME}/${PI_RESOURCE_CONFIG_FILE_NAME}`,
    // 自有配置只读：exposure/enabled 的运行时改动不写回文件。
    scope: 'extension',
  };
}

/**
 * 读取应用自有的部署资源（扩展与 MCP）配置。
 *
 * 配置文件缺失等同未配置，返回空配置且不创建任何目录或文件。存在的配置必须
 * 通过严格 schema：未知字段、越界条目、非法名称、非 HTTPS 非 loopback 端点、
 * 字面量/命令形式 header 值、越出扩展目录的扩展文件一律以固定错误码拒绝。
 *
 * @param dataDir 应用数据目录的绝对路径；内部会取规范路径，符号链接祖先不影响结果。
 * @returns 已解析扩展路径、可直接交给 `createMcpExtension({ loadConfig })` 的 MCP 配置，
 *   以及不含路径/URL/凭据的展示元数据。
 * @throws {PiResourceConfigError} 数据目录不是绝对路径、配置不可读/不合法，
 *   或引用的扩展不可用；`field` 给出出错字段路径。
 */
export async function loadPiResourceConfig(dataDir: string): Promise<LoadedPiResourceConfig> {
  if (typeof dataDir !== 'string' || dataDir.length === 0 || dataDir.includes('\u0000') || !isAbsolute(dataDir)) {
    throw new PiResourceConfigError('CONFIG_INVALID', 'dataDir');
  }
  const canonicalDataDir = await realpath(dataDir).catch(() => undefined);
  if (canonicalDataDir === undefined) {
    // 数据目录尚未创建：没有配置可读，也不创建目录。
    return emptyConfig();
  }

  const text = await readConfigText(canonicalDataDir);
  if (text === undefined) {
    return emptyConfig();
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PiResourceConfigError('CONFIG_INVALID', 'root');
  }
  const parsed = PiResourceConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PiResourceConfigError('CONFIG_INVALID', issueField(parsed.error));
  }

  const extensionsDir = join(canonicalDataDir, PI_AGENT_DIR_NAME, PI_EXTENSIONS_DIR_NAME);
  const extensions: string[] = [];
  for (const fileName of parsed.data.extensions ?? []) {
    extensions.push(await resolveExtensionFile(extensionsDir, fileName));
  }

  const endpointEntries = Object.entries(parsed.data.mcpServers ?? {});
  const servers = endpointEntries.map(([name, endpoint]) => toMcpServerEntry(name, endpoint));

  return {
    extensions,
    mcp: { servers, errors: [] },
    resources: [
      ...extensions.map((file) => ({
        id: file.slice(file.lastIndexOf(sep) + 1).replace(/\.(?:ts|js)$/, ''),
        kind: 'extension' as const,
      })),
      ...endpointEntries.map(([name, endpoint]) => ({
        id: name,
        ...(endpoint.title === undefined ? {} : { title: endpoint.title }),
        kind: 'mcp' as const,
      })),
    ],
  };
}
