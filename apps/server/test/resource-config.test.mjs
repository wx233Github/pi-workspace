import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'vitest';
import {
  loadPiResourceConfig,
  PiResourceConfigError,
} from '../src/adapters/pi/resource-config.ts';

/**
 * P4 应用自有 Extensions/MCP 资源配置。
 *
 * 断言全部来自需求：缺失配置返回空配置且无副作用、显式扩展清单与 HTTP(S) 端点、
 * 固定 direct 暴露、header 只接受环境变量名引用、严格拒绝未知字段/越界取值/不安全路径、
 * 不扫描目录、错误文案固定且不含路径与凭据。
 */

const PREFIX = 'pi-resource-config.';
/** 需求给定的单文件读取上限：64 KiB。 */
const MAX_CONFIG_BYTES = 64 * 1024;
const CONFIG_NAME = 'workspace-resources.json';
const APP_DIR = 'pi-agent';
const EXT_DIR = 'extensions';

/** 临时目录统一创建与清理：删除前核对本次目录的路径与名称前缀。 */
async function withFixtures(run) {
  const base = await mkdtemp(join(tmpdir(), PREFIX));
  try {
    return await run(base);
  } finally {
    assert.equal(basename(base).startsWith(PREFIX), true, `临时目录名前缀不符，拒绝删除: ${base}`);
    assert.equal(base.startsWith(`${tmpdir()}${sep}`), true, `临时目录不在系统临时目录内，拒绝删除: ${base}`);
    await rm(base, { recursive: true, force: true });
  }
}

/** 应用数据目录；不预建 pi-agent，缺失配置用例据此断言无副作用。 */
async function makeDataDir(base) {
  const data = join(base, 'data');
  await mkdir(data, { recursive: true });
  return data;
}

/** 写入自有配置 JSON（字符串内容用于非法 JSON 用例）。 */
async function writeConfig(data, content) {
  await mkdir(join(data, APP_DIR), { recursive: true });
  const file = join(data, APP_DIR, CONFIG_NAME);
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

/** 写入一个自有扩展文件，返回其预期的规范绝对路径。 */
async function writeExtension(data, name, content = 'export default () => {};\n') {
  const dir = join(data, APP_DIR, EXT_DIR);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), content);
  return join(dir, name);
}

/** 取错误的可观测三元组；成功则视为用例失败。 */
async function errorOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('期望被拒绝，实际成功');
}

/** 断言抛出的配置错误使用固定安全文案，且不含给定敏感片段。 */
async function expectError(promise, code, forbidden = []) {
  const error = await errorOf(promise);
  assert.equal(error instanceof PiResourceConfigError, true, `应为 PiResourceConfigError，实际 ${error?.name}`);
  assert.equal(error.code, code);
  assert.equal(error.message.length > 0, true);
  assert.equal(/[\\/]/.test(error.message), false, `错误文案不应含路径: ${error.message}`);
  for (const value of forbidden) {
    assert.equal(error.message.includes(value), false, `错误文案泄露了敏感值: ${error.message}`);
  }
  return error;
}

/** 合法扩展清单基线。 */
function extensionConfig(...names) {
  return { extensions: names };
}

// ── 缺失与空配置 ────────────────────────────────────────────────────

test('缺失配置返回空配置且不创建目录', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const loaded = await loadPiResourceConfig(data);
    assert.deepEqual(loaded, {
      extensions: [],
      mcp: { servers: [], errors: [] },
      resources: [],
    });
    // 无副作用：不创建 pi-agent，也不写任何文件。
    assert.deepEqual(await readdir(data), []);

    // 数据目录本身不存在时同样返回空配置。
    const absent = await loadPiResourceConfig(join(base, 'absent'));
    assert.deepEqual(absent.extensions, []);
    assert.deepEqual(absent.mcp.servers, []);
    assert.deepEqual(absent.resources, []);
    await assert.rejects(readdir(join(base, 'absent')));
  });
});

test('空对象配置等价于空配置', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    await writeConfig(data, {});
    const loaded = await loadPiResourceConfig(data);
    assert.deepEqual(loaded, { extensions: [], mcp: { servers: [], errors: [] }, resources: [] });
  });
});

// ── 正常路径 ────────────────────────────────────────────────────────

test('加载清单内扩展与 HTTPS 端点，固定 direct 暴露', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const extensionPath = await writeExtension(data, 'hello.ts');
    await writeConfig(data, {
      extensions: ['hello.ts'],
      mcpServers: {
        docs: {
          title: 'Docs',
          url: 'https://docs.example.com/mcp',
          headers: { Authorization: '${DOCS_TOKEN}' },
        },
      },
    });

    const loaded = await loadPiResourceConfig(data);
    const canonical = await realpath(data);
    assert.deepEqual(loaded.extensions, [join(canonical, APP_DIR, EXT_DIR, 'hello.ts')]);
    assert.equal(loaded.mcp.errors.length, 0);
    assert.equal(loaded.mcp.servers.length, 1);

    const [server] = loaded.mcp.servers;
    assert.equal(server.name, 'docs');
    assert.equal(server.config.type, 'http');
    assert.equal(server.config.url, 'https://docs.example.com/mcp');
    assert.equal(server.config.exposure, 'direct');
    assert.equal(server.config.description, 'Docs');
    // header 原样保留环境变量名引用，不在本模块解析为凭据。
    assert.deepEqual(server.config.headers, { Authorization: '${DOCS_TOKEN}' });
    // 变更不写回自有配置文件，交由部署方维护。
    assert.equal(server.scope, 'extension');

    assert.deepEqual(loaded.resources, [
      { id: 'hello', kind: 'extension' },
      { id: 'docs', title: 'Docs', kind: 'mcp' },
    ]);
    assert.equal(extensionPath, join(canonical, APP_DIR, EXT_DIR, 'hello.ts'));
  });
});

test('接受 loopback HTTP 与 HTTPS 端点', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    await writeConfig(data, {
      mcpServers: {
        local: { url: 'http://127.0.0.1:7456/mcp' },
        name: { url: 'http://localhost/mcp' },
        v6: { url: 'http://[::1]:8080/mcp' },
        remote: { url: 'https://mcp.example.com/v1/mcp?flavor=stable' },
      },
    });
    const loaded = await loadPiResourceConfig(data);
    assert.deepEqual(
      loaded.mcp.servers.map((server) => server.name),
      ['local', 'name', 'v6', 'remote'],
    );
    for (const server of loaded.mcp.servers) {
      assert.equal(server.config.exposure, 'direct');
      assert.equal(server.config.type, 'http');
    }
    assert.deepEqual(
      loaded.resources.map((resource) => resource.id),
      ['local', 'name', 'v6', 'remote'],
    );
  });
});

// ── 端点取值 ────────────────────────────────────────────────────────

test('拒绝非 HTTPS 非 loopback、带凭据与非法协议的端点', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const rejected = [
      'http://example.com/mcp',
      'http://192.168.1.10/mcp',
      'https://user:pw-literal@example.com/mcp',
      'https://example.com/mcp#frag',
      'ftp://example.com/mcp',
      'not a url',
      '',
    ];
    for (const url of rejected) {
      await writeConfig(data, { mcpServers: { bad: { url } } });
      const error = await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID', [
        'pw-literal',
        'example.com',
      ]);
      assert.equal(error.field, 'mcpServers.bad.url');
    }
  });
});

test('header 只接受环境变量名引用，不接受字面量或命令语法', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const rejected = [
      { Authorization: 'Bearer literal-token' },
      { Authorization: '!gh auth token' },
      { Authorization: '${}' },
      { Authorization: '${1BAD}' },
      { Authorization: '${A} ${B}' },
      { 'Bad Header': '${TOKEN}' },
    ];
    for (const headers of rejected) {
      await writeConfig(data, { mcpServers: { docs: { url: 'https://example.com/mcp', headers } } });
      await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID', ['literal-token', 'gh auth token']);
    }
  });
});

test('拒绝未知字段、非法名称与越界元数据', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const invalid = [
      { extensions: [], extra: true },
      { mcpServers: { docs: { url: 'https://example.com/mcp', command: 'node' } } },
      { mcpServers: { docs: { url: 'https://example.com/mcp', oauth: {} } } },
      { mcpServers: { 'bad name': { url: 'https://example.com/mcp' } } },
      { mcpServers: { '-..': { url: 'https://example.com/mcp' } } },
      { mcpServers: { ['.'.repeat(65)]: { url: 'https://example.com/mcp' } } },
      { mcpServers: { docs: { url: 'https://example.com/mcp', title: 'a\nb' } } },
      { mcpServers: { docs: { url: 'https://example.com/mcp', title: 'x'.repeat(81) } } },
      { mcpServers: { 'docs-x': { url: 'https://example.com/mcp' }, docs_x: { url: 'https://example.com/mcp' } } },
    ];
    for (const config of invalid) {
      await writeConfig(data, config);
      await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID');
    }
  });
});

test('拒绝非 JSON 内容与非对象根节点', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    for (const content of ['{not json', '[]', 'null', '"x"', '42']) {
      await writeConfig(data, content);
      await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID');
    }
  });
});

test('拒绝超出上限的清单与文件', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    await writeConfig(data, extensionConfig(...Array.from({ length: 17 }, (_, i) => `ext${i}.ts`)));
    await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID');

    const servers = {};
    for (let index = 0; index < 33; index += 1) {
      servers[`s${index}`] = { url: 'https://example.com/mcp' };
    }
    await writeConfig(data, { mcpServers: servers });
    await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID');

    // 结构合法但文件超过读取上限：以固定不可读文案拒绝。
    const padded = {};
    for (let index = 0; index < 32; index += 1) {
      padded[`s${index}`] = { url: `https://example.com/${'a'.repeat(2028)}` };
    }
    const file = await writeConfig(data, { mcpServers: padded });
    const { size } = await stat(file);
    assert.equal(size > MAX_CONFIG_BYTES, true, `构造的配置未超过上限: ${size}`);
    await expectError(loadPiResourceConfig(data), 'CONFIG_UNREADABLE');
  });
});

// ── 扩展文件路径 ────────────────────────────────────────────────────

test('拒绝清单外的扩展名写法', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    await writeExtension(data, 'hello.ts');
    for (const name of ['../hello.ts', '/etc/passwd', 'sub/hello.ts', 'hello.txt', '.hidden.ts', 'hello.TS', '']) {
      await writeConfig(data, extensionConfig(name));
      await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID', [name.startsWith('/') ? 'etc/passwd' : 'hello.ts']);
    }
  });
});

test('拒绝缺失、符号链接与逃逸的扩展文件', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const outside = join(base, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'evil.ts'), 'export default () => {};\n');

    // 缺失文件。
    await writeConfig(data, extensionConfig('missing.ts'));
    await expectError(loadPiResourceConfig(data), 'EXTENSION_UNAVAILABLE', [base]);

    // 指向外部文件的符号链接。
    const dir = join(data, APP_DIR, EXT_DIR);
    await mkdir(dir, { recursive: true });
    await symlink(join(outside, 'evil.ts'), join(dir, 'link.ts'));
    await writeConfig(data, extensionConfig('link.ts'));
    await expectError(loadPiResourceConfig(data), 'EXTENSION_UNAVAILABLE', [base]);

    // 目录冒充扩展文件。
    await mkdir(join(dir, 'folder.ts'));
    await writeConfig(data, extensionConfig('folder.ts'));
    await expectError(loadPiResourceConfig(data), 'EXTENSION_UNAVAILABLE');

    // extensions 目录本身是符号链接：真实路径不再等于应用自有路径。
    const moved = join(data, APP_DIR, 'moved-extensions');
    await mkdir(moved, { recursive: true });
    await writeFile(join(moved, 'real.ts'), 'export default () => {};\n');
    await rm(dir, { recursive: true, force: true });
    await symlink(moved, dir);
    await writeConfig(data, extensionConfig('real.ts'));
    await expectError(loadPiResourceConfig(data), 'EXTENSION_UNAVAILABLE', [base]);
  });
});

test('只加载清单列出的扩展，不扫描目录', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    await writeExtension(data, 'listed.ts');
    await writeExtension(data, 'unlisted.ts');
    await writeConfig(data, extensionConfig('listed.ts'));

    const loaded = await loadPiResourceConfig(data);
    assert.equal(loaded.extensions.length, 1);
    assert.equal(loaded.extensions[0].endsWith(`${sep}listed.ts`), true);
    assert.deepEqual(loaded.resources, [{ id: 'listed', kind: 'extension' }]);
  });
});

// ── 配置文件本身 ────────────────────────────────────────────────────

test('拒绝符号链接与目录形态的配置文件', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const appDir = join(data, APP_DIR);
    await mkdir(appDir, { recursive: true });
    const target = join(data, 'real-resources.json');
    await writeFile(target, JSON.stringify({ extensions: [] }));
    await symlink(target, join(appDir, CONFIG_NAME));
    await expectError(loadPiResourceConfig(data), 'CONFIG_UNREADABLE', [base]);

    await unlink(join(appDir, CONFIG_NAME));
    await mkdir(join(appDir, CONFIG_NAME));
    await expectError(loadPiResourceConfig(data), 'CONFIG_UNREADABLE');

    // pi-agent 目录本身是符号链接：规范路径不再等于应用自有路径。
    const moved = join(data, 'moved-agent');
    await mkdir(moved, { recursive: true });
    await writeFile(join(moved, CONFIG_NAME), JSON.stringify({ extensions: [] }));
    await rm(appDir, { recursive: true, force: true });
    await symlink(moved, appDir);
    await expectError(loadPiResourceConfig(data), 'CONFIG_UNREADABLE', [base]);
  });
});

// ── 安全边界 ────────────────────────────────────────────────────────

test('不安全路径与数据目录缺失时不泄露宿主路径', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    const secret = 'unconfigured-secret-value';
    process.env.PI_RESOURCE_TEST_TOKEN = secret;
    try {
      await writeConfig(data, {
        extensions: ['../../etc/passwd'],
        mcpServers: { docs: { url: 'https://example.com/mcp', title: secret } },
      });
      const error = await expectError(loadPiResourceConfig(data), 'CONFIG_INVALID', [
        base,
        secret,
        'etc/passwd',
      ]);
      assert.equal(error.message, 'Pi resource config is invalid');

      // 相对数据目录直接拒绝，不做隐式解析。
      await expectError(loadPiResourceConfig('relative/data'), 'CONFIG_INVALID', ['relative']);
    } finally {
      delete process.env.PI_RESOURCE_TEST_TOKEN;
    }
  });
});

test('不修改 process.env，也不解析 header 中的环境变量名', async () => {
  await withFixtures(async (base) => {
    const data = await makeDataDir(base);
    await writeExtension(data, 'hello.ts');
    await writeConfig(data, {
      extensions: ['hello.ts'],
      mcpServers: {
        docs: { url: 'https://example.com/mcp', headers: { Authorization: '${PI_RESOURCE_TEST_TOKEN}' } },
      },
    });

    const before = { ...process.env };
    process.env.PI_RESOURCE_TEST_TOKEN = 'resolved-secret-value';
    const loaded = await loadPiResourceConfig(data);
    assert.equal(process.env.PI_CODING_AGENT_DIR, before.PI_CODING_AGENT_DIR);
    assert.equal(process.env.PI_RESOURCE_TEST_TOKEN, 'resolved-secret-value');
    assert.deepEqual(loaded.mcp.servers[0].config.headers, {
      Authorization: '${PI_RESOURCE_TEST_TOKEN}',
    });
    // 安全元数据不含路径、URL、header 名与引用值。
    const metadata = JSON.stringify(loaded.resources);
    for (const value of [data, 'https://', 'Authorization', 'PI_RESOURCE_TEST_TOKEN', 'resolved-secret-value']) {
      assert.equal(metadata.includes(value), false, `元数据泄露了 ${value}: ${metadata}`);
    }
    delete process.env.PI_RESOURCE_TEST_TOKEN;
  });
});
