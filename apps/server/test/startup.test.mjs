import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const ORIGIN = 'http://127.0.0.1:3000';
/** 文本模型相关环境变量；默认清空，避免继承开发者本机配置使就绪/启动结果不确定。 */
const MODEL_ENV = ['PI_TEXT_MODEL_PROVIDER', 'PI_TEXT_MODEL_MODEL', 'PI_TEXT_MODEL_API_KEY'];

/** 建临时数据目录，测试结束后递归删除。 */
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-startup-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** 测试自身的 git 调用环境：显式构造，不把运行测试进程的 GIT_* 变量带进去。 */
const GIT_ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' };

/**
 * 建临时基目录，其中 data/ 为服务端数据目录、repo/ 为可登记的真实 Git 仓库。
 *
 * 仓库放在数据目录之外，否则会被登记接口当作「应用自身数据目录」拒绝；
 * 两者都在同一个临时目录下，测试结束后整体删除，不碰项目工作树。
 */
async function repoWorkspace(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-startup-git-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const dataDir = join(base, 'data');
  const repo = join(base, 'repo');
  await mkdir(dataDir, { recursive: true });
  await mkdir(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: GIT_ENV });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'startup-test@example.com');
  git('config', 'user.name', 'Startup Test');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return { base, dataDir, repo };
}

/** 登录并返回会话 cookie；失败时直接把状态码抛出来，避免后续断言误判。 */
async function login(address, password) {
  const response = await fetch(`${address}/api/v1/admin/login`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie;
}

/** 带认证的 JSON 请求；origin 显式给出，便于验证 Origin 校验。 */
function request(address, cookie, method, path, body, origin = ORIGIN) {
  const headers = { origin };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${address}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * 六条 P2 写路由：3 条 Git 写 + 3 条 Worktree。
 *
 * 未认证时都应 401（404 说明路由根本没注册），因此这组请求同时验证
 * 「路由已接线」与「认证生效」；探针请求体故意不落地任何操作。
 */
function sixWriteRoutes(workspaceId, projectId) {
  return [
    ['提交', 'POST', `/api/v1/workspaces/${workspaceId}/git/commits`, { message: 'probe', paths: ['a.txt'] }],
    ['创建分支', 'POST', `/api/v1/workspaces/${workspaceId}/git/branches`, { name: 'probe' }],
    ['切换分支', 'POST', `/api/v1/workspaces/${workspaceId}/git/checkout`, { name: 'probe' }],
    ['列举工作树', 'GET', `/api/v1/projects/${projectId}/worktrees`, undefined],
    ['创建工作树', 'POST', `/api/v1/workspaces/${workspaceId}/worktrees`, { branch: 'probe' }],
    ['删除工作树', 'DELETE', `/api/v1/workspaces/${workspaceId}/worktrees/00000000-0000-4000-8000-000000000000`, undefined],
  ];
}

/** 启动子进程；dataDir 传入时覆盖 PI_WORKSPACE_DATA_DIR，否则移除继承值。 */
function start(port, dataDir, extraEnv = {}, nodeArgs = []) {
  const env = { ...process.env, PI_WORKSPACE_PORT: port, PI_WORKSPACE_ORIGIN: ORIGIN };
  if (dataDir === undefined) delete env.PI_WORKSPACE_DATA_DIR;
  else env.PI_WORKSPACE_DATA_DIR = dataDir;
  for (const key of MODEL_ENV) delete env[key];
  Object.assign(env, extraEnv);
  return spawn(process.execPath, [...nodeArgs, MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
}

function initializeAdmin(dataDir) {
  const password = randomBytes(24).toString('base64url');
  execFileSync(process.execPath, [MAIN, '--init-admin'], {
    input: `${password}\n`, env: { ...process.env, PI_WORKSPACE_DATA_DIR: dataDir }, timeout: 10_000,
  });
  return password;
}

/** 从 Fastify 日志里取出实际监听地址；进程提前退出则失败。pattern 默认匹配回环地址。 */
function readAddress(child, pattern = /http:\/\/127\.0\.0\.1:\d+/) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    child.once('close', (code) => {
      lines.close();
      reject(new Error(`Server exited before listening (${code})`));
    });
    lines.on('line', (line) => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      const match = String(entry.msg ?? '').match(pattern);
      if (match) resolve(match[0]);
    });
  });
}

/** 注册清理：测试结束强制杀掉并等待退出。 */
function cleanup(t, child, exited) {
  t.onTestFinished(async () => {
    child.kill('SIGKILL');
    await exited;
  });
}

test('server listens on loopback and shuts down on SIGTERM', { timeout: 10_000 }, async (t) => {
  const dataDir = await tempDir(t);
  const password = initializeAdmin(dataDir);
  const child = start('0', dataDir);
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  const address = await readAddress(child);
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);

  const health = await fetch(`${address}/health`, { signal: t.signal });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  assert.equal((await fetch(`${address}/api/v1/admin/session`, { signal: t.signal })).status, 401);
  const login = await fetch(`${address}/api/v1/admin/login`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ password }), signal: t.signal,
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  assert.equal((await fetch(`${address}/api/v1/admin/session`, { headers: { cookie }, signal: t.signal })).status, 200);

  // 未配置文本模型运行时：即使 SQLite 已可用也保持 503。
  const readiness = await fetch(`${address}/ready`, { signal: t.signal });
  assert.equal(readiness.status, 503);
  assert.deepEqual(await readiness.json(), { status: 'not_ready' });

  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
});

test('PI_WORKSPACE_HOST 显式绑定 0.0.0.0 后仍从回环地址可达', { timeout: 15_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const child = start('0', dataDir, { PI_WORKSPACE_HOST: '0.0.0.0' });
  const exited = once(child, 'close');
  cleanup(t, child, exited);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });

  // 绑定 0.0.0.0 时 Fastify 会按每个 IPv4 接口打印监听地址（回环也在其中），
  // 因此用回环地址取端口，再用日志里的接口地址证明真的绑到了通配地址。
  const address = await readAddress(child);
  const port = new URL(address).port;
  const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: t.signal });
  assert.equal(health.status, 200);

  // 等待同一批日志行全部到达（与首个地址同批写入）。
  await new Promise((resolve) => setTimeout(resolve, 100));
  const external = Object.values(networkInterfaces()).flat()
    .filter((iface) => iface !== undefined && iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
  for (const ip of external) {
    assert.ok(output.includes(`http://${ip}:${port}`), `0.0.0.0 绑定应覆盖接口地址 ${ip}`);
  }

  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
});

test('PI_WORKSPACE_HOST 严格拒绝非 IP 字面量', { timeout: 30_000 }, async (t) => {
  // 主机名、带端口的地址、越界 IPv4 与空串都不是合法的监听 IP。
  for (const host of ['localhost', '127.0.0.1:3000', '999.0.0.1', '']) {
    const dataDir = await tempDir(t);
    initializeAdmin(dataDir);
    const child = start('0', dataDir, { PI_WORKSPACE_HOST: host });
    const exited = once(child, 'close');
    cleanup(t, child, exited);
    child.stdout.resume();
    child.stderr.resume();
    assert.deepEqual(await exited, [1, null], `PI_WORKSPACE_HOST=${JSON.stringify(host)} 应拒绝启动`);
  }
});

test('PI_WORKSPACE_SHUTDOWN_GRACE_MS 严格拒绝非法值', { timeout: 30_000 }, async (t) => {
  // 负数、超过 60s 上限、非整数与非数字都必须在监听前失败。
  for (const grace of ['-1', '60001', '1.5', 'abc']) {
    const dataDir = await tempDir(t);
    initializeAdmin(dataDir);
    const child = start('0', dataDir, { PI_WORKSPACE_SHUTDOWN_GRACE_MS: grace });
    const exited = once(child, 'close');
    cleanup(t, child, exited);
    child.stdout.resume();
    child.stderr.resume();
    assert.deepEqual(await exited, [1, null], `PI_WORKSPACE_SHUTDOWN_GRACE_MS=${grace} 应拒绝启动`);
  }
});

test('配置宽限期后空闲服务仍在 SIGTERM 后立即退出', { timeout: 15_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const child = start('0', dataDir, { PI_WORKSPACE_SHUTDOWN_GRACE_MS: '60000' });
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  const address = await readAddress(child);
  assert.equal((await fetch(`${address}/health`, { signal: t.signal })).status, 200);

  const started = Date.now();
  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
  // 没有在途执行时宽限期不产生额外等待，避免关闭被固定拖满 60s。
  assert.ok(Date.now() - started < 5_000, '空闲关闭不应等待宽限期');
});

test('数据目录锁阻止第二个服务实例与 init-admin 并发，关闭后释放', { timeout: 30_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const first = start('0', dataDir);
  const firstExited = once(first, 'close');
  cleanup(t, first, firstExited);

  const address = await readAddress(first);
  assert.equal((await fetch(`${address}/health`, { signal: t.signal })).status, 200);

  // 第二个实例：同一数据目录必须启动失败，不能与首个实例共用 SQLite。
  const second = start('0', dataDir);
  const secondExited = once(second, 'close');
  cleanup(t, second, secondExited);
  second.stdout.resume();
  second.stderr.resume();
  assert.deepEqual(await secondExited, [1, null]);

  // init-admin 也要短暂互斥：服务持有锁时不能改写管理员凭据。
  assert.throws(() => execFileSync(process.execPath, [MAIN, '--init-admin'], {
    input: 'concurrent-password\n',
    env: { ...process.env, PI_WORKSPACE_DATA_DIR: dataDir },
    timeout: 10_000,
    stdio: 'ignore',
  }));

  assert.ok(first.kill('SIGTERM'));
  assert.deepEqual(await firstExited, [0, null]);

  // 锁随服务关闭释放：同一数据目录可以再次启动。
  const third = start('0', dataDir);
  const thirdExited = once(third, 'close');
  cleanup(t, third, thirdExited);
  const thirdAddress = await readAddress(third);
  assert.equal((await fetch(`${thirdAddress}/health`, { signal: t.signal })).status, 200);
  assert.ok(third.kill('SIGTERM'));
  assert.deepEqual(await thirdExited, [0, null]);
});

test('server reports ready when text model runtime and SQLite are usable', { timeout: 15_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  // 内置模型目录 + 字面量占位 Key：创建运行时全程离线，不发起任何外部模型调用。
  const child = start('0', dataDir, {
    PI_TEXT_MODEL_PROVIDER: 'openai',
    PI_TEXT_MODEL_MODEL: 'gpt-4o',
    PI_TEXT_MODEL_API_KEY: 'test-placeholder',
  });
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  const address = await readAddress(child);
  const readiness = await fetch(`${address}/ready`, { signal: t.signal });
  assert.equal(readiness.status, 200);
  assert.deepEqual(await readiness.json(), { status: 'ready' });

  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
});

test('P4 模型查询经真实启动入口提供离线目录与部署配置状态', { timeout: 30_000 }, async (t) => {
  for (const configured of [false, true]) {
    const dataDir = await tempDir(t);
    const password = initializeAdmin(dataDir);
    const marker = 'p4-startup-credential-marker';
    const child = start('0', dataDir, configured ? {
      PI_TEXT_MODEL_PROVIDER: 'openai',
      PI_TEXT_MODEL_MODEL: 'gpt-4o',
      PI_TEXT_MODEL_API_KEY: marker,
    } : {});
    const exited = once(child, 'close');
    cleanup(t, child, exited);
    const address = await readAddress(child);
    for (const path of ['/api/v1/models', '/api/v1/models/active']) {
      assert.equal((await request(address, undefined, 'GET', path)).status, 401);
    }
    const cookie = await login(address, password);
    const response = await request(address, cookie, 'GET', '/api/v1/models');
    assert.equal(response.status, 200);
    const catalog = await response.json();
    assert.ok(catalog.models.some((model) => model.provider === 'openai' && model.id === 'gpt-4o'));
    assert.equal(catalog.providers.find((provider) => provider.id === 'openai').credentialConfigured, configured);
    const expectedActive = configured ? { provider: 'openai', id: 'gpt-4o' } : null;
    assert.deepEqual(catalog.active, expectedActive);
    assert.equal(JSON.stringify(catalog).includes(marker), false);
    const activeResponse = await request(address, cookie, 'GET', '/api/v1/models/active');
    assert.equal(activeResponse.status, 200);
    assert.deepEqual(await activeResponse.json(), { active: expectedActive });
    assert.ok(child.kill('SIGTERM'));
    assert.deepEqual(await exited, [0, null]);
  }
});

test('server refuses to start with incomplete text model config', { timeout: 15_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const child = start('0', dataDir, { PI_TEXT_MODEL_PROVIDER: 'openai' });
  const exited = once(child, 'close');
  cleanup(t, child, exited);
  child.stdout.resume();
  child.stderr.resume();
  // 只设 provider、缺 model 与 apiKey：配置不完整必须在监听前失败。
  assert.deepEqual(await exited, [1, null]);
});

test('startup failure output does not expose the configured API key', { timeout: 15_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const apiKey = '{{SECRET_lifecycle_probe}}';
  const child = start('0', dataDir, {
    PI_TEXT_MODEL_PROVIDER: 'provider-that-does-not-exist',
    PI_TEXT_MODEL_MODEL: 'model-that-does-not-exist',
    PI_TEXT_MODEL_API_KEY: apiKey,
  });
  const exited = once(child, 'close');
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  assert.deepEqual(await exited, [1, null]);
  assert.doesNotMatch(output, /Server listening/);
  assert.equal(output.includes(apiKey), false);
});

test('startup creates a migrated SQLite database in the data directory', { timeout: 10_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const child = start('0', dataDir);
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  const address = await readAddress(child);
  assert.equal((await fetch(`${address}/health`, { signal: t.signal })).status, 200);

  const dbPath = join(dataDir, 'app.sqlite');
  const client = createClient({ url: `file:${dbPath}` });
  t.onTestFinished(() => client.close());

  const { rows: tables } = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  );
  const names = tables.map((row) => row.name);
  for (const name of ['machines', 'projects', 'workspaces', 'sessions', 'tasks']) {
    assert.ok(names.includes(name), `缺少表 ${name}`);
  }
  const { rows: migrated } = await client.execute(
    'SELECT count(*) AS c FROM __drizzle_migrations',
  );
  // 迁移总数应与 journal 条目数一致。
  const journal = JSON.parse(
    await readFile(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
  );
  assert.equal(Number(migrated[0].c), journal.entries.length);

  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
});

test('server refuses to listen when the data path is unusable', { timeout: 10_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  await mkdir(join(dataDir, 'app.sqlite'));
  const child = start('0', dataDir);
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.resume();

  assert.deepEqual(await exited, [1, null]);
  assert.doesNotMatch(stdout, /Server listening/);
});

test('server refuses to listen before administrator initialization', { timeout: 10_000 }, async (t) => {
  const child = start('0', await tempDir(t));
  const exited = once(child, 'close');
  cleanup(t, child, exited);
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.resume();
  assert.deepEqual(await exited, [1, null]);
  assert.doesNotMatch(stdout, /Server listening/);
});

test('server rejects an out-of-range port', { timeout: 10_000 }, async (t) => {
  const child = start('70000', await tempDir(t));
  const exited = once(child, 'close');
  cleanup(t, child, exited);
  child.stdout.resume();
  child.stderr.resume();
  assert.deepEqual(await exited, [1, null]);
});

test('SIGTERM 在初始化 await 期间按正常关闭收敛，不误用已关闭资源', { timeout: 20_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const hook = fileURLToPath(new URL('./fixtures/startup-signal-hook.mjs', import.meta.url));
  // 内置模型目录 + 字面量占位 Key：创建运行时离线，且会走到被注入 SIGTERM 的 ModelRuntime.create。
  const child = start('0', dataDir, {
    PI_TEXT_MODEL_PROVIDER: 'openai',
    PI_TEXT_MODEL_MODEL: 'gpt-4o',
    PI_TEXT_MODEL_API_KEY: 'test-placeholder',
  }, ['--import', hook]);
  const exited = once(child, 'close');
  cleanup(t, child, exited);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  // 关闭竞态应正常退出（0），而不是把信号后的收尾误报为启动失败。
  assert.deepEqual(await exited, [0, null]);
  assert.doesNotMatch(output, /Pi Workspace setup failed/);
  assert.doesNotMatch(output, /Server listening/);
});

test('SIGTERM 在真实 DB await 期间不会关闭连接（exit0 且无 closed client）', { timeout: 20_000 }, async (t) => {
  const dataDir = await tempDir(t);
  initializeAdmin(dataDir);
  const hook = fileURLToPath(new URL('./fixtures/startup-db-signal-hook.mjs', import.meta.url));
  // 无文本模型配置：ensureLocalMachine 仍会查询 machines 表，由 hook 在该 DB await 期间发信号。
  const child = start('0', dataDir, {}, ['--import', hook]);
  const exited = once(child, 'close');
  cleanup(t, child, exited);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  assert.deepEqual(await exited, [0, null]);
  assert.doesNotMatch(output, /Pi Workspace setup failed/);
  assert.doesNotMatch(output, /Client is closed|client is closed/i);
  assert.doesNotMatch(output, /Server listening/);
});

test('真实启动进程已接线 Git 写与 Worktree 六条路由，且认证与 Origin 生效', { timeout: 30_000 }, async (t) => {
  const { dataDir, repo } = await repoWorkspace(t);
  const password = initializeAdmin(dataDir);
  const child = start('0', dataDir);
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  const address = await readAddress(child);
  const cookie = await login(address, password);

  // 通过正常入口登记临时仓库：认证 + Origin 都由生产路由自己校验。
  const registered = await request(address, cookie, 'POST', '/api/v1/projects', {
    name: 'startup-git',
    rootPath: repo,
    authorize: true,
  });
  const registeredText = await registered.text();
  assert.equal(registered.status, 201, registeredText);
  const { project, workspace } = JSON.parse(registeredText);

  for (const [label, method, path, body] of sixWriteRoutes(workspace.id, project.id)) {
    // 未认证：401 证明路由存在且 guard 真的挂在上面（未注册会是 404）。
    const anonymous = await request(address, undefined, method, path, body);
    assert.equal(anonymous.status, 401, `${label} 未认证应为 401`);
    assert.equal((await anonymous.json()).error.code, 'UNAUTHENTICATED', `${label} 错误码`);

    // 已认证但 Origin 不符：写路由必须在触碰 git 之前拒绝。
    if (method !== 'GET') {
      const forbidden = await request(address, cookie, method, path, body, 'https://evil.example');
      assert.equal(forbidden.status, 403, `${label} Origin 不符应为 403`);
      assert.equal((await forbidden.json()).error.code, 'ORIGIN_FORBIDDEN', `${label} Origin 错误码`);
    }
  }

  // 探针请求不得留下任何副作用：既没有新分支，也没有工作树目录。
  assert.throws(() => execFileSync('git', ['rev-parse', '--verify', 'refs/heads/probe'], {
    cwd: repo, env: GIT_ENV, stdio: 'ignore',
  }));
  await assert.rejects(readFile(join(repo, '.worktrees/probe', 'a.txt'), 'utf8'));

  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
});

test('真实启动进程走通分支、提交、工作树创建/列举/删除与切换完整链路', { timeout: 30_000 }, async (t) => {
  const { dataDir, repo } = await repoWorkspace(t);
  const password = initializeAdmin(dataDir);
  const child = start('0', dataDir);
  const exited = once(child, 'close');
  cleanup(t, child, exited);

  const address = await readAddress(child);
  const cookie = await login(address, password);
  const registered = await request(address, cookie, 'POST', '/api/v1/projects', {
    name: 'startup-chain',
    rootPath: repo,
    authorize: true,
  });
  const registeredText = await registered.text();
  assert.equal(registered.status, 201, registeredText);
  const { project, workspace } = JSON.parse(registeredText);
  const workspaceId = workspace.id;

  // 1) 创建分支：起点为 HEAD。
  const branch = await request(address, cookie, 'POST', `/api/v1/workspaces/${workspaceId}/git/branches`, {
    name: 'p2-chain',
  });
  const branchText = await branch.text();
  assert.equal(branch.status, 201, branchText);
  const createdBranch = JSON.parse(branchText).branch;
  assert.equal(createdBranch.name, 'p2-chain');
  assert.match(createdBranch.headOid, /^[0-9a-f]{40}$/);

  // 2) 提交已跟踪文件的工作区内容（真实 git commit，不改用户暂存区）。
  await writeFile(join(repo, 'a.txt'), 'two\n');
  const commit = await request(address, cookie, 'POST', `/api/v1/workspaces/${workspaceId}/git/commits`, {
    message: 'p2 chain commit',
    paths: ['a.txt'],
  });
  const commitText = await commit.text();
  assert.equal(commit.status, 200, commitText);
  const committed = JSON.parse(commitText).commit;
  assert.match(committed.oid, /^[0-9a-f]{40}$/);
  assert.equal(committed.branch, 'main');
  assert.deepEqual(committed.paths, ['a.txt']);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: GIT_ENV }).toString().trim(), committed.oid);

  // 3) 创建工作树：分支已存在，落点为 <主仓库>/.worktrees/p2-chain。
  const created = await request(address, cookie, 'POST', `/api/v1/workspaces/${workspaceId}/worktrees`, {
    branch: 'p2-chain',
  });
  const createdText = await created.text();
  assert.equal(created.status, 201, createdText);
  assert.equal(createdText.includes(repo), false, '响应不得泄露本机绝对路径');
  const { worktree } = JSON.parse(createdText);
  assert.equal(worktree.branch, 'p2-chain');
  assert.equal(worktree.name, 'p2-chain');
  assert.equal(
    execFileSync('git', ['-C', join(repo, '.worktrees/p2-chain'), 'rev-parse', '--abbrev-ref', 'HEAD'], {
      env: GIT_ENV,
    }).toString().trim(),
    'p2-chain',
  );

  // 4) 列举工作树：真实 git worktree list 交叉校验出 headOid。
  const listed = await request(address, cookie, 'GET', `/api/v1/projects/${project.id}/worktrees`);
  const listedText = await listed.text();
  assert.equal(listed.status, 200, listedText);
  assert.equal(listedText.includes(repo), false, '列举结果不得泄露本机绝对路径');
  const { worktrees } = JSON.parse(listedText);
  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].workspaceId, worktree.workspaceId);
  assert.equal(worktrees[0].branch, 'p2-chain');
  assert.match(worktrees[0].headOid ?? '', /^[0-9a-f]{40}$/);

  // 5) 删除工作树：干净工作树直接删除，目录消失、登记行移除。
  const removed = await request(
    address, cookie, 'DELETE',
    `/api/v1/workspaces/${workspaceId}/worktrees/${worktree.workspaceId}`,
  );
  const removedText = await removed.text();
  assert.equal(removed.status, 200, removedText);
  assert.deepEqual(JSON.parse(removedText), { removed: true });
  await assert.rejects(readFile(join(repo, '.worktrees/p2-chain', 'a.txt'), 'utf8'));

  const afterDelete = await request(address, cookie, 'GET', `/api/v1/projects/${project.id}/worktrees`);
  const afterDeleteText = await afterDelete.text();
  assert.equal(afterDelete.status, 200, afterDeleteText);
  assert.deepEqual(JSON.parse(afterDeleteText).worktrees, []);

  // 6) 切换分支：工作树释放分支后可切换到 p2-chain。
  const checkout = await request(address, cookie, 'POST', `/api/v1/workspaces/${workspaceId}/git/checkout`, {
    name: 'p2-chain',
  });
  const checkoutText = await checkout.text();
  assert.equal(checkout.status, 200, checkoutText);
  assert.equal(JSON.parse(checkoutText).repository.branch, 'p2-chain');
  assert.equal(
    execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, env: GIT_ENV }).toString().trim(),
    'p2-chain',
  );

  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [0, null]);
});
