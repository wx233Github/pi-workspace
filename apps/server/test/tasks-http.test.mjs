import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerTasksHttp } from '../src/tasks-http.ts';
import { createTaskQueue } from '../src/task-queue.ts';
import { machines, openStorage, projects, sessions, tasks, workspaces } from '../src/storage.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 记录执行器调用次数；HTTP 层测试不让调度器启动，任务保持 queued。 */
function createExecutor() {
  const calls = [];
  return {
    calls,
    prompt: async (input) => {
      calls.push(input);
      return 'completed';
    },
    abort: async (sessionId, requestId) => {
      calls.push({ abort: true, sessionId, requestId });
    },
  };
}

/** 直接落库建出 machine/project/workspace/session，避免为任务测试拉起 Pi 会话文件。 */
async function seedSession(storage, { machineId, projectId, workspaceId, sessionId, path }) {
  await storage.db.insert(projects).values({
    id: projectId,
    machineId,
    name: projectId,
    rootPath: path,
    repositoryRoot: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: workspaceId,
    projectId,
    name: workspaceId,
    path,
    kind: 'local',
    gitBranch: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await storage.db.insert(sessions).values({
    id: sessionId,
    workspaceId,
    piSessionId: `pi-${sessionId}`,
    piSessionFile: join(path, '.pi', `${sessionId}.jsonl`),
    title: sessionId,
    status: 'idle',
    modelProvider: null,
    modelId: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastActiveAt: NOW,
  });
}

/** 搭建临时存储 + 认证 + 任务路由（真实 TaskQueue + 真实 SQLite）。 */
async function setup(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-task-http-'));
  const root = join(base, 'repo');
  const dataDir = join(base, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  const canonicalRoot = await realpath(root);
  await seedSession(storage, {
    machineId,
    projectId: 'p1',
    workspaceId: 'w1',
    sessionId: 's1',
    path: canonicalRoot,
  });
  // 另一台机器的会话：同一路径但归属不同 machine，用于跨机器 404。
  await storage.db.insert(machines).values({
    id: 'm2',
    name: 'other',
    kind: 'local',
    createdAt: NOW,
    lastSeenAt: NOW,
  });
  await seedSession(storage, {
    machineId: 'm2',
    projectId: 'p2',
    workspaceId: 'w2',
    sessionId: 's2',
    path: canonicalRoot,
  });

  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const executor = createExecutor();
  const queue = options.withQueue === false
    ? undefined
    : createTaskQueue({ db: storage.db, machineId, executor, now: () => NOW });
  const common = {
    db: storage.db,
    machineId,
    guard: auth.guard,
    allowedOrigin: ORIGIN,
  };
  registerTasksHttp(app, queue ? { ...common, queue } : common);

  t.onTestFinished(async () => {
    if (queue) await queue.close();
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  return { app, storage, queue, executor, machineId, canonicalRoot };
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

/** 统一的写请求构造：默认带 Origin，可显式覆盖为 null 表示缺失。 */
function writeTask(app, cookie, sessionId, payload, origin = ORIGIN) {
  const headers = {};
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const request = { method: 'POST', url: `/api/v1/sessions/${sessionId}/tasks`, headers };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    request.payload = payload;
  }
  return app.inject(request);
}

function readTasks(app, cookie, sessionId, query = '') {
  return app.inject({
    method: 'GET',
    url: `/api/v1/sessions/${sessionId}/tasks${query}`,
    headers: cookie ? { cookie } : {},
  });
}

function cancelTask(app, cookie, taskId, payload, origin = ORIGIN) {
  const headers = {};
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const request = { method: 'POST', url: `/api/v1/tasks/${taskId}/cancel`, headers };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    request.payload = payload;
  }
  return app.inject(request);
}

test('未认证访问任务路由一律 401，且不写库', async (t) => {
  const { app, storage } = await setup(t);

  const list = await readTasks(app, undefined, 's1');
  assert.equal(list.statusCode, 401);
  assert.equal(list.json().error.code, 'UNAUTHENTICATED');

  const create = await writeTask(app, undefined, 's1', { requestId: 'r1', title: 't', prompt: 'p' });
  assert.equal(create.statusCode, 401);

  const cancel = await cancelTask(app, undefined, 't1');
  assert.equal(cancel.statusCode, 401);

  assert.equal((await storage.db.select().from(tasks)).length, 0);
});

test('创建任务返回 201 与白名单 DTO，prompt 落库但不回传', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);

  const created = await writeTask(app, cookie, 's1', {
    requestId: 'req-1', title: '  修复登录  ', prompt: '请修复登录问题',
  });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.task.sessionId, 's1');
  assert.equal(body.task.title, '修复登录');
  assert.equal(body.task.status, 'queued');
  assert.equal(body.task.createdAt, NOW);
  assert.equal(body.task.startedAt, null);
  assert.equal(body.task.finishedAt, null);
  assert.equal(body.task.summary, null);
  assert.deepEqual(
    Object.keys(body.task).sort(),
    ['createdAt', 'finishedAt', 'id', 'sessionId', 'startedAt', 'status', 'summary', 'title'],
  );
  assert.equal('prompt' in body.task, false, '不得回传 prompt');
  assert.equal('requestId' in body.task, false, '不得回传 requestId');

  const rows = await storage.db.select().from(tasks).where(eq(tasks.id, body.task.id));
  assert.equal(rows[0].prompt, '请修复登录问题');
  assert.equal(rows[0].requestId, 'req-1');
});

test('同 requestId 幂等重放 200，载荷不同 409', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);
  const payload = { requestId: 'req-1', title: '任务', prompt: '执行' };

  const first = await writeTask(app, cookie, 's1', payload);
  assert.equal(first.statusCode, 201);

  const replay = await writeTask(app, cookie, 's1', payload);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().task.id, first.json().task.id);

  const conflict = await writeTask(app, cookie, 's1', { ...payload, prompt: '换个说法' });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'REQUEST_ID_CONFLICT');
  assert.equal((await storage.db.select().from(tasks)).length, 1);
});

test('列表按创建顺序返回，支持 limit 且有上界', async (t) => {
  const { app } = await setup(t);
  const cookie = await login(app);

  const ids = [];
  for (const requestId of ['r1', 'r2', 'r3']) {
    const created = await writeTask(app, cookie, 's1', { requestId, title: requestId, prompt: requestId });
    assert.equal(created.statusCode, 201, created.body);
    ids.push(created.json().task.id);
  }

  const all = await readTasks(app, cookie, 's1');
  assert.equal(all.statusCode, 200);
  assert.deepEqual(all.json().tasks.map((task) => task.id), ids);

  const limited = await readTasks(app, cookie, 's1', '?limit=2');
  assert.equal(limited.statusCode, 200);
  assert.deepEqual(limited.json().tasks.map((task) => task.id), ids.slice(1));

  const tooMany = await readTasks(app, cookie, 's1', '?limit=201');
  assert.equal(tooMany.statusCode, 400);
  const notNumber = await readTasks(app, cookie, 's1', '?limit=abc');
  assert.equal(notNumber.statusCode, 400);
});

test('取消排队任务落 aborted，重复取消幂等 200', async (t) => {
  const { app } = await setup(t);
  const cookie = await login(app);
  const created = await writeTask(app, cookie, 's1', { requestId: 'r1', title: '任务', prompt: '执行' });
  const taskId = created.json().task.id;

  const cancelled = await cancelTask(app, cookie, taskId);
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json().task.status, 'aborted');
  assert.equal(cancelled.json().task.finishedAt, NOW);

  const again = await cancelTask(app, cookie, taskId);
  assert.equal(again.statusCode, 200, '终态取消按幂等语义返回当前状态');
  assert.equal(again.json().task.status, 'aborted');
  assert.equal(again.json().task.id, taskId);
});

test('写请求严格校验 Origin；缺失或错误一律 403 且不写库', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);
  const payload = { requestId: 'r1', title: '任务', prompt: '执行' };

  assert.equal((await writeTask(app, cookie, 's1', payload, null)).statusCode, 403);
  assert.equal((await writeTask(app, cookie, 's1', payload, 'https://evil.example')).statusCode, 403);
  assert.equal((await cancelTask(app, cookie, 't1', undefined, null)).statusCode, 403);
  assert.equal((await storage.db.select().from(tasks)).length, 0);
});

test('创建体与取消体严格校验，非法输入 400', async (t) => {
  const { app } = await setup(t);
  const cookie = await login(app);
  const valid = { requestId: 'r1', title: '任务', prompt: '执行' };

  for (const payload of [
    undefined,
    { ...valid, requestId: '' },
    { ...valid, requestId: 'a'.repeat(129) },
    { ...valid, requestId: 'bad\nid' },
    { ...valid, title: '   ' },
    { ...valid, prompt: '' },
    { ...valid, prompt: 'a'.repeat(4001) },
    { ...valid, cwd: '/tmp' },
    { ...valid, prompt: 123 },
  ]) {
    const response = await writeTask(app, cookie, 's1', payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload)?.slice(0, 80));
    assert.equal(response.json().error.code, 'INVALID_INPUT');
  }

  const created = await writeTask(app, cookie, 's1', valid);
  const taskId = created.json().task.id;
  const withBody = await cancelTask(app, cookie, taskId, { reason: 'x' });
  assert.equal(withBody.statusCode, 400);
  const emptyBody = await cancelTask(app, cookie, taskId, {});
  assert.equal(emptyBody.statusCode, 200, '空对象等同未提供载荷');
});

test('未知会话、跨机器会话与未知任务一律 404', async (t) => {
  const { app } = await setup(t);
  const cookie = await login(app);

  assert.equal((await readTasks(app, cookie, 'missing')).statusCode, 404);
  assert.equal((await writeTask(app, cookie, 'missing', { requestId: 'r1', title: 't', prompt: 'p' })).statusCode, 404);
  // s2 属于另一台机器：本机路由必须按不存在处理，不泄露其任务。
  assert.equal((await readTasks(app, cookie, 's2')).statusCode, 404);
  assert.equal((await writeTask(app, cookie, 's2', { requestId: 'r1', title: 't', prompt: 'p' })).statusCode, 404);
  assert.equal((await cancelTask(app, cookie, 'missing-task')).statusCode, 404);
});

test('无执行器时三条路由统一 503；队列关闭后写入 503', async (t) => {
  const { app, queue } = await setup(t, { withQueue: false });
  const cookie = await login(app);

  for (const response of [
    await readTasks(app, cookie, 's1'),
    await writeTask(app, cookie, 's1', { requestId: 'r1', title: 't', prompt: 'p' }),
    await cancelTask(app, cookie, 't1'),
  ]) {
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().error.code, 'TASK_EXECUTOR_UNAVAILABLE');
  }

  // 同一套路由再挂真实队列：关闭后写入回 503，读取仍可用。
  const { app: liveApp, queue: liveQueue } = await setup(t);
  const liveCookie = await login(liveApp);
  const created = await writeTask(liveApp, liveCookie, 's1', { requestId: 'r1', title: 't', prompt: 'p' });
  assert.equal(created.statusCode, 201);
  liveQueue.stopDispatch();
  const closed = await writeTask(liveApp, liveCookie, 's1', { requestId: 'r2', title: 't', prompt: 'p' });
  assert.equal(closed.statusCode, 503);
  assert.equal(closed.json().error.code, 'SERVICE_CLOSED');
  assert.equal((await readTasks(liveApp, liveCookie, 's1')).statusCode, 200);
  assert.ok(queue === undefined);
});
