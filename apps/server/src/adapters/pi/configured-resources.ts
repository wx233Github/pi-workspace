import { isAbsolute, join, resolve } from 'node:path';
import {
  createMcpExtension,
  DefaultResourceLoader,
  type SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { LoadedPiResourceConfig } from './resource-config.ts';
import { PI_AGENT_DIR_NAME } from './resource-config.ts';

/**
 * P4 部署方显式配置的 Pi 会话资源装配。
 *
 * 只把 {@link loadPiResourceConfig} 已校验的结果翻译为 SDK 资源加载器，不自行读取配置、
 * 不扫描目录、不安装包：
 *
 * - 扩展只来自配置列出的、已通过规范路径校验的自有扩展文件；
 * - MCP 只来自配置中的 HTTP(S) Streamable 端点，由 SDK 公开的 `createMcpExtension`
 *   工厂装配（`loadConfig` 直接返回已校验配置），没有 stdio/命令式传输；
 * - 技能、提示词模板、主题与上下文文件一律不加载；系统提示与追加提示固定为空，
 *   并显式传空值以阻止 SDK 再去发现提示词文件。
 *
 * 部署方可能配置了符号链接或项目内 `.pi`，因此这里关闭全部自动发现；调用方提供的
 * settings 还必须标记项目不信任。SDK 仍会为包管理做目录元数据探测，但不会加载任何
 * 未显式列出的资源。扩展是部署方可信代码，拥有扩展 API 的全部能力，本模块只限制
 * 加载来源。
 *
 * SDK 在调用方提供 `resourceLoader` 时不会自行 `reload()`，所以这里在返回前加载完成。
 * 扩展加载失败不会抛出：SDK 将其记入 `getExtensions().errors`，调用方只可据此计数
 * 告警，不得把其中的路径或错误原文透出前端。技能不在这里注入：调用方需把已校验的
 * 技能文件通过 `loader.extendResources({ skillPaths })` 合并，或保留自己的技能投影。
 */

/** 创建部署资源配置加载器所需的全部输入，均由调用方显式提供。 */
export interface CreateConfiguredResourcesOptions {
  /** 会话工作目录（绝对路径）。 */
  cwd: string;
  /** 应用数据目录（绝对路径，调用方已取规范路径）。 */
  dataDir: string;
  /**
   * 启动时读取一次的部署资源配置，必须来自 {@link loadPiResourceConfig}。
   *
   * 扩展路径按配置顺序加载；MCP 端点只在存在时装配工厂。
   */
  config: LoadedPiResourceConfig;
  /**
   * 会话使用的 settings 管理器，必须是与 `createAgentSession` 相同的 in-memory 实例，
   * 且标记项目不信任（`projectTrusted: false`）。
   */
  settingsManager: SettingsManager;
}

/** 校验路径输入：非空、无 NUL、绝对路径。 */
function requireAbsolutePath(value: string, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\u0000') || !isAbsolute(value)) {
    throw new TypeError(`${field} must be an absolute path`);
  }
  return resolve(value);
}

/**
 * 为一次 Pi 会话装配仅含部署方显式资源的加载器。
 *
 * 未配置任何资源时返回的加载器与「无扩展、无技能、无提示词」的空会话一致；`config`
 * 中的 MCP 端点为空时不注入 MCP 工厂，避免多出无实际服务器的 `/mcp` 命令。
 *
 * @param options 会话目录、数据目录、已校验配置与共享 settings 管理器。
 * @returns 已 `reload()` 完成的资源加载器，可直接作为
 *   `createAgentSession({ resourceLoader })` 传入。
 * @throws {TypeError} `cwd`/`dataDir` 不是绝对路径。
 */
export async function createConfiguredResources(
  options: CreateConfiguredResourcesOptions,
): Promise<DefaultResourceLoader> {
  const cwd = requireAbsolutePath(options.cwd, 'cwd');
  const dataDir = requireAbsolutePath(options.dataDir, 'dataDir');
  const { config, settingsManager } = options;
  const loader = new DefaultResourceLoader({
    cwd,
    // 仅用于资源来源标注；本模式下不读取该目录下的任何默认资源。
    agentDir: join(dataDir, PI_AGENT_DIR_NAME),
    settingsManager,
    // 关闭全部自动发现：项目与自有目录里的扩展、技能、模板、主题、上下文文件都不加载。
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    // 空字符串/空数组不是「未提供」：SDK 不会再去发现系统提示或追加提示文件。
    systemPrompt: '',
    appendSystemPrompt: [],
    // 只有配置显式列出的扩展文件会进入加载列表；路径已在读取阶段校验。
    additionalExtensionPaths: [...config.extensions],
    ...(config.mcp.servers.length === 0
      ? {}
      : { extensionFactories: [createMcpExtension({ loadConfig: () => config.mcp })] }),
  });
  await loader.reload();
  return loader;
}
