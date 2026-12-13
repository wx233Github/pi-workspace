import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { initializeAdminCredentials, loadAdminPasswordVerifier } from '../src/admin-credentials.ts';
import { formatDoctor, main, resolveProbeHost, runDoctor } from '../src/cli.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
/** 文本模型相关环境变量：默认清空，避免继承本机配置让自检结论不确定。 */
const MODEL_ENV = ['PI_TEXT_MODEL_PROVIDER', 'PI_TEXT_MODEL_MODEL', 'PI_TEXT_MODEL_API_KEY'];

/** 建临时数据目录，测试结束后递归删除。 */
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-cli-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** 构造干净的子进程环境：指定数据目录与端口，并移除本机模型配置。 */
function childEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of MODEL_ENV) delete env[key];
  return env;
}

/** 以子进程执行 CLI，收集输出与退出码。 */
function runCli(args, { env = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: childEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

/** 取一个当前无人监听的端口：先临时监听再关闭。 */
async function closedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 启动本地探针桩服务，模拟 /health 与 /ready，不触碰真实服务。 */
async function stubServer(t, { ready = true } = {}) {
  const server = createServer((request, response) => {
    const body = request.url === '/health'
      ? { status: 'ok' }
      : request.url === '/ready' && ready
        ? { status: 'ready' }
        : request.url === '/ready'
          ? { status: 'not_ready' }
          : undefined;
    const status = body === undefined ? 404 : body.status === 'not_ready' ? 503 : 200;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.onTestFinished(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

/** 按名称取检查项；缺失直接失败，避免断言在 undefined 上空转。 */
function byName(report, name) {
  const check = report.checks.find((item) => item.name === name);
  assert.ok(check, `缺少检查项：${name}`);
  return check;
}

test('未知命令与缺命令返回用法且不启动服务', async () => {
  const unknown = await runCli(['bogus']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /未知命令：bogus/);
  assert.match(unknown.stderr, /doctor/);

  const empty = await runCli([]);
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /用法/);

  const help = await runCli(['help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /init-admin/);
});

test('init-admin 复用 main 写入临时目录凭据，密码不回显', async (t) => {
  const dir = await tempDir(t);
  const password = randomBytes(18).toString('base64url');
  const result = await runCli(['init-admin'], {
    env: { PI_WORKSPACE_DATA_DIR: dir },
    input: `${password}\n`,
  });
  assert.equal(result.code, 0);
  assert.ok(!result.stdout.includes(password), '标准输出不得回显密码');
  assert.ok(!result.stderr.includes(password), '标准错误不得回显密码');

  const file = join(dir, 'admin.credentials');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await (await loadAdminPasswordVerifier(file))(password), true);

  // 已存在时再次初始化必须失败并保留原文件（沿用 main 的 --init-admin 语义）。
  const again = await runCli(['init-admin'], {
    env: { PI_WORKSPACE_DATA_DIR: dir },
    input: `${randomBytes(18).toString('base64url')}\n`,
  });
  assert.equal(again.code, 1);
  assert.equal(await (await loadAdminPasswordVerifier(file))(password), true);
});

test('doctor 在临时目录报告未初始化管理员，并对本地桩服务判定健康', async (t) => {
  const dir = await tempDir(t);
  const port = await stubServer(t);
  const env = { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(port) };

  const report = await runDoctor({ env, dataDir: dir });
  assert.equal(byName(report, '管理员凭据').status, 'fail');
  assert.equal(report.exitCode, 1);
  assert.equal(byName(report, 'HTTP /health').status, 'ok');
  assert.equal(byName(report, 'HTTP /ready').status, 'ok');
  assert.equal(byName(report, 'Git').status, 'ok');
  assert.ok(byName(report, 'Node 版本').detail.includes(process.versions.node));

  // 未配置文本模型属于警告（文本执行禁用，服务仍可启动）。
  assert.equal(byName(report, '文本模型配置').status, 'warn');
  const text = formatDoctor(report);
  assert.match(text, /结论：/);
  assert.ok(!text.includes('apiKey'));
});

test('doctor 对未就绪与不可达服务分别给出警告，不当作失败', async (t) => {
  const dir = await tempDir(t);
  const password = randomBytes(18).toString('base64url');
  const init = await runCli(['init-admin'], { env: { PI_WORKSPACE_DATA_DIR: dir }, input: `${password}\n` });
  assert.equal(init.code, 0);

  const notReadyPort = await stubServer(t, { ready: false });
  const notReady = await runDoctor({
    env: { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(notReadyPort) },
    dataDir: dir,
  });
  assert.equal(byName(notReady, 'HTTP /health').status, 'ok');
  assert.equal(byName(notReady, 'HTTP /ready').status, 'warn');
  assert.equal(notReady.exitCode, 0);

  const downPort = await closedPort();
  const down = await runDoctor({
    env: { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(downPort) },
    dataDir: dir,
  });
  assert.equal(byName(down, 'HTTP /health').status, 'warn');
  assert.equal(byName(down, 'HTTP /ready').status, 'warn');
  assert.equal(down.exitCode, 0);
});

test('doctor 校验文本模型配置完整性且不回显 Key 取值', async (t) => {
  const dir = await tempDir(t);
  const port = await closedPort();
  const base = { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(port) };
  const marker = 'credential-marker-should-not-appear';

  const partial = await runDoctor({
    env: { ...base, PI_TEXT_MODEL_PROVIDER: 'openai' },
    dataDir: dir,
  });
  assert.equal(byName(partial, '文本模型配置').status, 'fail');
  assert.match(byName(partial, '文本模型配置').detail, /PI_TEXT_MODEL_MODEL/);
  assert.match(byName(partial, '文本模型配置').detail, /PI_TEXT_MODEL_API_KEY/);
  assert.equal(partial.exitCode, 1);

  const executableKey = await runDoctor({
    env: {
      ...base,
      PI_TEXT_MODEL_PROVIDER: 'openai',
      PI_TEXT_MODEL_MODEL: 'gpt-4o',
      PI_TEXT_MODEL_API_KEY: `!${marker}`,
    },
    dataDir: dir,
  });
  assert.equal(byName(executableKey, '文本模型配置').status, 'fail');
  assert.ok(!formatDoctor(executableKey).includes(marker), '不得回显 API Key');

  const complete = await runDoctor({
    env: {
      ...base,
      PI_TEXT_MODEL_PROVIDER: 'openai',
      PI_TEXT_MODEL_MODEL: 'gpt-4o',
      PI_TEXT_MODEL_API_KEY: marker,
    },
    dataDir: dir,
  });
  assert.equal(byName(complete, '文本模型配置').status, 'ok');
  assert.ok(!formatDoctor(complete).includes(marker), '不得回显 API Key');
});

test('doctor 命令通过 CLI 子进程输出安全结果并以失败项决定退出码', async (t) => {
  const dir = await tempDir(t);
  const port = await stubServer(t);
  const marker = 'cli-credential-marker-should-not-appear';
  const result = await runCli(['doctor'], {
    env: {
      PI_WORKSPACE_DATA_DIR: dir,
      PI_WORKSPACE_PORT: String(port),
      PI_TEXT_MODEL_PROVIDER: 'openai',
      PI_TEXT_MODEL_MODEL: 'gpt-4o',
      PI_TEXT_MODEL_API_KEY: marker,
    },
  });
  assert.equal(result.code, 1, '管理员凭据未初始化应判失败');
  assert.match(result.stdout, /\[fail\] 管理员凭据/);
  assert.match(result.stdout, /\[ok\] HTTP \/health/);
  assert.ok(!result.stdout.includes(marker));
  assert.ok(!result.stderr.includes(marker));
});

test('start 委托 main：数据目录缺凭据时以退出码 1 结束且不监听', async (t) => {
  const dir = await tempDir(t);
  const port = await closedPort();
  const result = await runCli(['start'], {
    env: { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(port) },
  });
  assert.equal(result.code, 1);
  // 失败日志只给通用提示，不打印凭据或环境变量取值；Fastify 日志写标准输出。
  assert.match(result.stdout, /Pi Workspace setup failed/);
});

test('main 作为可测入口返回退出码，import 本模块不启动服务', async () => {
  // 顶层 import 已完成且未启动监听；这里只验证可测入口的返回值语义。
  assert.equal(await main(['help']), 0);
  assert.equal(await main([]), 2);
});

test('所有命令严格校验参数个数，避免误操作被静默忽略', async () => {
  const cases = [
    ['start', '--port', '3001'],
    ['init-admin', 'extra'],
    ['doctor', '--wait'],
    ['backup'],
    ['backup', 'a', 'b'],
    ['restore'],
    ['restore', 'backup-only'],
    ['restore', 'a', 'b', 'c'],
  ];
  for (const args of cases) {
    assert.equal(await main(args), 2, `应拒绝：${args.join(' ')}`);
  }
});

test('resolveProbeHost 把通配地址映射到回环并拒绝主机名', () => {
  assert.equal(resolveProbeHost('0.0.0.0'), '127.0.0.1');
  assert.equal(resolveProbeHost('::'), '::1');
  assert.equal(resolveProbeHost('0:0:0:0:0:0:0:0'), '::1');
  assert.equal(resolveProbeHost('::1'), '::1');
  assert.equal(resolveProbeHost('127.0.0.1'), '127.0.0.1');
  assert.equal(resolveProbeHost('10.0.0.5'), '10.0.0.5');
  assert.equal(resolveProbeHost('localhost'), undefined);
  assert.equal(resolveProbeHost(''), undefined);
});

test('doctor 按 PI_WORKSPACE_HOST 选择探针地址，非法主机判失败', async (t) => {
  const dir = await tempDir(t);
  const port = await stubServer(t);

  const wildcard = await runDoctor({
    env: { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(port), PI_WORKSPACE_HOST: '0.0.0.0' },
    dataDir: dir,
  });
  assert.equal(byName(wildcard, 'HTTP /health').status, 'ok');

  const invalid = await runDoctor({
    env: { PI_WORKSPACE_DATA_DIR: dir, PI_WORKSPACE_PORT: String(port), PI_WORKSPACE_HOST: 'localhost' },
    dataDir: dir,
  });
  assert.equal(byName(invalid, 'HTTP 探针').status, 'fail');
  assert.equal(invalid.exitCode, 1);
});

test('backup/restore 通过 CLI 完成往返，且不覆盖既有目标', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'pi-cli-data-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const source = join(base, 'data');
  await mkdir(join(source, 'sessions'), { recursive: true });
  const client = createClient({ url: `file:${join(source, 'app.sqlite')}` });
  await client.execute('create table t (x integer)');
  await client.execute('insert into t values (1)');
  await client.close();
  const password = randomBytes(18).toString('base64url');
  await initializeAdminCredentials(join(source, 'admin.credentials'), password);
  await writeFile(join(source, 'sessions', 's.json'), '{}\n');

  const target = join(base, 'backup');
  const backup = await runCli(['backup', target], { env: { PI_WORKSPACE_DATA_DIR: source } });
  assert.equal(backup.code, 0, backup.stderr);
  assert.ok((await stat(join(target, 'admin.credentials'))).isFile());

  const again = await runCli(['backup', target], { env: { PI_WORKSPACE_DATA_DIR: source } });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /BACKUP_TARGET_EXISTS/);

  const restored = join(base, 'restored');
  const restore = await runCli(['restore', target, restored]);
  assert.equal(restore.code, 0, restore.stderr);
  assert.equal(await (await loadAdminPasswordVerifier(join(restored, 'admin.credentials')))(password), true);

  const restoreAgain = await runCli(['restore', target, restored]);
  assert.equal(restoreAgain.code, 1);
  assert.match(restoreAgain.stderr, /RESTORE_TARGET_EXISTS/);
});
