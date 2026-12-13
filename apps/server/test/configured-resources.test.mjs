import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'vitest';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createConfiguredResources } from '../src/adapters/pi/configured-resources.ts';
import { loadPiResourceConfig } from '../src/adapters/pi/resource-config.ts';

/**
 * P4 部署资源配置加载器装配。
 *
 * 断言全部来自需求：只加载配置显式列出的自有扩展；项目内与自有目录中未列出的扩展
 * 都不加载；列出的扩展在 SDK 中真实执行；扩展加载失败被收敛为 SDK 诊断而不阻断会话；
 * 技能/提示词/主题/上下文文件与系统提示一律为空；MCP 端点只经 createMcpExtension
 * 工厂装配，未配置端点时没有 `/mcp` 命令。全程不启动网络服务，不读取个人配置。
 */

const PREFIX = 'pi-configured-resources.';
const APP_DIR = 'pi-agent';
const CONFIG_NAME = 'workspace-resources.json';
const PROBE_KEY = '__piConfiguredResourcesProbe';
const EMPTY_CONFIG = { extensions: [], mcp: { servers: [], errors: [] }, resources: [] };

/** 列出扩展产物的文件名，便于断言具体加载了哪些文件。 */
function extensionNames(loader) {
  return loader.getExtensions().extensions.map((extension) => basename(extension.resolvedPath));
}

/** 临时目录统一创建与清理：删除前核对路径与名称前缀。 */
async function withFixtures(run) {
  const created = await mkdtemp(join(tmpdir(), PREFIX));
  const base = await realpath(created);
  try {
    return await run(base);
  } finally {
    assert.equal(basename(base).startsWith(PREFIX), true, `临时目录名前缀不符，拒绝删除: ${base}`);
    assert.equal(base.startsWith(`${await realpath(tmpdir())}${sep}`), true, `临时目录不在系统临时目录内: ${base}`);
    delete globalThis[PROBE_KEY];
    await rm(base, { recursive: true, force: true });
  }
}

/** 写一个扩展文件，返回其规范绝对路径。 */
async function writeExtension(dir, name, source) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, source);
  return realpath(file);
}

/** 列出的探针：注册命令并通过 SDK 事件总线投递一次无害事件。 */
const LISTED_PROBE = `export default function (pi) {
  pi.registerCommand('probe-listed', { description: 'listed probe', handler: async () => {} });
  pi.registerTool({
    name: 'probe_listed_tool',
    description: 'listed probe tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  });
  pi.events.on('probe:listed', (value) => {
    globalThis['${PROBE_KEY}'] = value;
  });
  pi.events.emit('probe:listed', 'executed');
};
`;

/** 未列出的探针：只注册一个可识别的命令。 */
const UNLISTED_PROBE = `export default function (pi) {
  pi.registerCommand('probe-unlisted', { description: 'unlisted probe', handler: async () => {} });
};
`;

/** 加载即失败的探针，用于验证错误隔离。 */
const BROKEN_PROBE = `export default function () {
  throw new Error('probe failure');
};
`;

/** 建立会话目录、数据目录与三个扩展文件；配置本身由各用例决定。 */
async function makeLayout(base) {
  const cwd = join(base, 'workspace');
  const dataDir = join(base, 'data');
  const projectExtensions = join(cwd, '.pi', 'extensions');
  const appExtensions = join(dataDir, APP_DIR, 'extensions');
  await mkdir(cwd, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const projectProbe = await writeExtension(projectExtensions, 'project-probe.js', UNLISTED_PROBE);
  const listedProbe = await writeExtension(appExtensions, 'listed.js', LISTED_PROBE);
  const unlistedProbe = await writeExtension(appExtensions, 'unlisted.js', UNLISTED_PROBE);
  const brokenProbe = await writeExtension(appExtensions, 'broken.js', BROKEN_PROBE);
  return { cwd, dataDir, projectProbe, listedProbe, unlistedProbe, brokenProbe };
}

/** 写入部署方配置（原样 JSON）。 */
async function writeConfig(dataDir, config) {
  await mkdir(join(dataDir, APP_DIR), { recursive: true });
  await writeFile(join(dataDir, APP_DIR, CONFIG_NAME), JSON.stringify(config));
}

/** 空的 in-memory settings，与产品启动时一致：项目不信任。 */
function untrustedSettings() {
  return SettingsManager.inMemory({}, { projectTrusted: false });
}

test('空配置只产生空加载器，不自动加载项目或自有目录扩展', async () => {
  await withFixtures(async (base) => {
    const { cwd, dataDir, projectProbe, unlistedProbe } = await makeLayout(base);
    const loader = await createConfiguredResources({
      cwd,
      dataDir,
      config: EMPTY_CONFIG,
      settingsManager: untrustedSettings(),
    });

    assert.deepEqual(loader.getExtensions().extensions, []);
    assert.deepEqual(loader.getExtensions().errors, []);
    assert.deepEqual(loader.getSkills(), { skills: [], diagnostics: [] });
    assert.deepEqual(loader.getPrompts(), { prompts: [], diagnostics: [] });
    assert.deepEqual(loader.getThemes(), { themes: [], diagnostics: [] });
    assert.deepEqual(loader.getAgentsFiles(), { agentsFiles: [] });
    assert.equal(loader.getSystemPrompt(), undefined);
    assert.deepEqual(loader.getAppendSystemPrompt(), []);
    assert.equal(
      loader.getExtensions().extensions.some((extension) => extension.commands.has('mcp')),
      false,
      '未配置 MCP 端点时不应注入 /mcp 命令',
    );

    // 对照组：同样目录、默认加载器（开启自动发现且信任项目）会加载这两个诱饵扩展，
    // 证明上面的「未加载」不是文件位置无效造成的假阳性。
    const control = new DefaultResourceLoader({
      cwd,
      agentDir: join(dataDir, APP_DIR),
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
    });
    await control.reload();
    const controlNames = extensionNames(control);
    assert.equal(controlNames.includes(basename(projectProbe)), true, '项目扩展应可被默认加载器发现');
    assert.equal(controlNames.includes(basename(unlistedProbe)), true, '自有目录扩展应可被默认加载器发现');
  });
});

test('只加载配置显式列出的扩展，且列出的扩展真实执行 SDK 事件', async () => {
  await withFixtures(async (base) => {
    const { cwd, dataDir, listedProbe, unlistedProbe, projectProbe } = await makeLayout(base);
    const loader = await createConfiguredResources({
      cwd,
      dataDir,
      config: { ...EMPTY_CONFIG, extensions: [listedProbe] },
      settingsManager: untrustedSettings(),
    });

    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(extensionNames(loader), ['listed.js']);
    const [extension] = loaded.extensions;
    assert.equal(extension.resolvedPath, listedProbe);
    assert.equal(extension.commands.has('probe-listed'), true, '配置列出的扩展工厂应已执行');
    // 适配层据此枚举可信扩展的工具名，构造 createAgentSession 的显式工具白名单。
    assert.equal(extension.tools.has('probe_listed_tool'), true, '扩展注册的工具应可从加载结果枚举');
    // 事件总线投递是同步调用处理器，这里只给异步处理器一个让出机会。
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(globalThis[PROBE_KEY], 'executed', '列出的扩展应真实执行 SDK 事件');

    assert.equal(loaded.extensions.some((entry) => entry.resolvedPath === unlistedProbe), false);
    assert.equal(loaded.extensions.some((entry) => entry.resolvedPath === projectProbe), false);
  });
});

test('扩展加载失败被收敛为 SDK 诊断，不影响其他扩展与会话创建', async () => {
  await withFixtures(async (base) => {
    const { cwd, dataDir, listedProbe, brokenProbe } = await makeLayout(base);
    const loader = await createConfiguredResources({
      cwd,
      dataDir,
      config: { ...EMPTY_CONFIG, extensions: [brokenProbe, listedProbe] },
      settingsManager: untrustedSettings(),
    });

    const loaded = loader.getExtensions();
    assert.deepEqual(extensionNames(loader), ['listed.js']);
    assert.equal(loaded.errors.length, 1, '失败扩展应只留下一条 SDK 诊断');
    assert.equal(loaded.errors[0].path, brokenProbe);
    assert.equal(loaded.extensions[0].commands.has('probe-listed'), true);
  });
});

test('MCP 端点经 createMcpExtension 工厂装配，配置读取复用启动期结果', async () => {
  await withFixtures(async (base) => {
    const { cwd, dataDir, listedProbe } = await makeLayout(base);
    await writeConfig(dataDir, {
      extensions: ['listed.js'],
      mcpServers: {
        docs: {
          title: 'Docs',
          url: 'https://example.com/mcp',
          headers: { Authorization: '${DOCS_TOKEN}' },
        },
      },
    });
    const config = await loadPiResourceConfig(dataDir);
    assert.deepEqual(config.extensions, [listedProbe]);

    // 未设置 DOCS_TOKEN，也不启动任何网络服务：装配阶段只注册工厂，不解析凭据、不连接。
    const loader = await createConfiguredResources({
      cwd,
      dataDir,
      config,
      settingsManager: untrustedSettings(),
    });

    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(
      extensionNames(loader).filter((name) => !name.startsWith('<inline:')),
      ['listed.js'],
    );
    const mcpExtension = loaded.extensions.find((extension) => extension.path.startsWith('<inline:'));
    assert.ok(mcpExtension, '配置 MCP 端点后应注入 createMcpExtension 工厂');
    assert.equal(mcpExtension.commands.has('mcp'), true);
  });
});
