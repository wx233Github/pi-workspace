import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import { RuntimeStatsSchema } from '@pi-workspace/shared';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerRuntimeStatsHttp } from '../src/runtime-stats-http.ts';
import { machines, openStorage, projects, sessions, workspaces } from '../src/storage.ts';

/**
 * P6 运行资源统计 HTTP 路由：认证、进程采样、机器归属过滤与异常收敛。
 *
 * 断言来自需求：未登录 401 且不采样；认证后只返回本机已加载会话；
 * 未提供 usage 时缺省该字段；坏字段与数据库/回调失败统一安全 500，
 * 且不回显注入的 secret、路径或机器标识。
 */

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 一条合法的会话累计用量；用协议 schema 的字段集合。 */
const USAGE = { input: 10, output: 20, cacheRead: 5, cacheWrite: 2, total: 37, costUsd: 0.0012 };

/** 建临时库并写入两台机器链路：m1 属于本机，m2 属于其他机器。 */
async function seed(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-runtime-stats-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const storage = await openStorage({ dbPath: join(base, 'app.sqlite') });
  t.onTestFinished(() => {
    try {
      storage.close();
    } catch {
      // 用例可能已为数据库失败场景提前关闭。
    }
  });
  const { db } = storage;

  await db.insert(machines).values([
    { id: 'm1', name: 'local', kind: 'local', createdAt: NOW, lastSeenAt: NOW },
    { id: 'm2', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW },
  ]);
  await db.insert(projects).values([
    {
      id: 'p1',
      machineId: 'm1',
      name: 'p1',
      rootPath: '/repo1',
      repositoryRoot: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: 'p2',
      machineId: 'm2',
      name: 'p2',
      rootPath: '/repo2',
      repositoryRoot: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
  await db.insert(workspaces).values([
    {
      id: 'w1',
      projectId: 'p1',
      name: 'main',
      path: '/repo1',
      kind: 'primary',
      gitBranch: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: 'w2',
      projectId: 'p2',
      name: 'main',
      path: '/repo2',
      kind: 'primary',
      gitBranch: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
  const baseRow = {
    piSessionFile: '/pi/sessions/x.jsonl',
    modelProvider: null,
    modelId: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastActiveAt: NOW,
  };
  await db.insert(sessions).values([
    { ...baseRow, id: 's1', workspaceId: 'w1', piSessionId: 'pi-1', title: 'own', status: 'idle' },
    {
      ...baseRow,
      id: 's-other',
      workspaceId: 'w2',
      piSessionId: 'pi-2',
      title: 'other',
      status: 'idle',
    },
  ]);
  return storage;
}

/** 搭建临时存储 + 认证 + 统计路由；runtimeStates 逐用例注入。 */
async function setup(t, runtimeStates) {
  const storage = await seed(t);
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  registerRuntimeStatsHttp(app, {
    db: storage.db,
    machineId: await ensureLocalMachine(storage.db),
    guard: auth.guard,
    runtimeStates,
  });
  t.onTestFinished(async () => {
    await app.close();
  });
  const cookie = await login(app);
  return { app, cookie, storage };
}

async function login(app) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    headers: { origin: ORIGIN },
    payload: { password: PASSWORD },
  });
  assert.equal(response.statusCode, 200);
  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie.split(';')[0];
}

function get(app, cookie) {
  return app.inject({ method: 'GET', url: '/api/v1/runtime/stats', headers: { cookie } });
}

/** 断言安全 500：固定错误码与文案，且不回显 secret 或堆栈。 */
function assertSafeInternalError(response, secret) {
  assert.equal(response.statusCode, 500, response.body);
  const body = response.json();
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.equal(body.error.message, 'Internal server error');
  const text = JSON.stringify(body);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('stack'), false);
}

test('requires an admin session and does not sample state for anonymous requests', async (t) => {
  let calls = 0;
  const { app } = await setup(t, () => {
    calls += 1;
    return [];
  });

  const response = await app.inject({ method: 'GET', url: '/api/v1/runtime/stats' });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, 'UNAUTHENTICATED');
  assert.equal(calls, 0, '未认证请求不得读取运行时状态');
});

test('samples process counters and only this machine loaded sessions', async (t) => {
  const { app, cookie } = await setup(t, () => [
    {
      sessionId: 's1',
      state: {
        model: { provider: 'openai', id: 'gpt-4o' },
        thinkingLevel: 'high',
        context: { tokens: 1200, contextWindow: 128000, percent: 0.9375 },
        usage: USAGE,
      },
    },
    // 其他机器与库中不存在的会话都必须被筛掉。
    { sessionId: 's-other', state: { usage: USAGE } },
    { sessionId: 's-missing', state: { usage: USAGE } },
  ]);

  const response = await get(app, cookie);

  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.deepEqual(Object.keys(body), ['sampledAt', 'process', 'sessions']);
  assert.deepEqual(Object.keys(body.process), [
    'uptimeSeconds',
    'rssBytes',
    'heapUsedBytes',
    'cpuUserMicros',
    'cpuSystemMicros',
  ]);
  assert.ok(body.process.uptimeSeconds >= 0);
  assert.ok(Number.isInteger(body.process.rssBytes) && body.process.rssBytes > 0);
  assert.ok(Number.isInteger(body.process.heapUsedBytes) && body.process.heapUsedBytes > 0);
  assert.ok(Number.isInteger(body.process.cpuUserMicros) && body.process.cpuUserMicros >= 0);
  assert.ok(Number.isInteger(body.process.cpuSystemMicros) && body.process.cpuSystemMicros >= 0);
  assert.ok(Math.abs(body.sampledAt - Date.now()) < 60_000);

  assert.deepEqual(body.sessions, [{ sessionId: 's1', usage: USAGE }]);
  assert.deepEqual(RuntimeStatsSchema.parse(body), body);

  const text = JSON.stringify(body);
  for (const forbidden of ['/repo1', 'pi-1', 'modelProvider', 'm1']) {
    assert.equal(text.includes(forbidden), false, `响应不得包含 ${forbidden}`);
  }
});

test('omits usage when a loaded session has not reported it', async (t) => {
  const { app, cookie } = await setup(t, () => [{ sessionId: 's1', state: { thinkingLevel: 'off' } }]);

  const response = await get(app, cookie);

  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.deepEqual(body.sessions, [{ sessionId: 's1' }]);
  assert.equal('usage' in body.sessions[0], false);
});

test('returns an empty session list when no executor is configured', async (t) => {
  const { app, cookie } = await setup(t, () => []);

  const response = await get(app, cookie);

  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.deepEqual(body.sessions, []);
  assert.deepEqual(RuntimeStatsSchema.parse(body), body);
});

test('turns bad runtime state fields into a fixed 500 without echoing them', async (t) => {
  const secret = 'runtime-stats-secret-marker';
  const sources = [
    // 投影上多出的字段
    () => [{ sessionId: 's1', state: { apiKey: secret } }],
    // 用量字段类型错误与字段缺失
    () => [{ sessionId: 's1', state: { usage: { ...USAGE, input: secret } } }],
    () => [{ sessionId: 's1', state: { usage: { input: 1 } } }],
    // 会话 ID 超长
    () => [{ sessionId: 'x'.repeat(200) + secret, state: {} }],
    // 同步与异步回调失败
    () => {
      throw new Error(`state failed with ${secret}`);
    },
    async () => {
      throw new Error(`state failed with ${secret}`);
    },
  ];

  for (const runtimeStates of sources) {
    const { app, cookie } = await setup(t, runtimeStates);
    assertSafeInternalError(await get(app, cookie), secret);
  }
});

test('turns a database failure into a fixed 500 without leaking details', async (t) => {
  const { app, cookie, storage } = await setup(t, () => [{ sessionId: 's1', state: {} }]);
  storage.close();

  assertSafeInternalError(await get(app, cookie), 'SQLITE');
});
