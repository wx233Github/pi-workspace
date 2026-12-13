import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerWorkflowsHttp } from '../src/workflows-http.ts';
import { createTaskQueue } from '../src/task-queue.ts';
import { machines, openStorage, projects, sessions, tasks, workspaces } from '../src/storage.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;
/** 固定 UUID：requestId 同时作为 workflowId。 */
const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111';

/** 步骤 requestId 由服务端生成，测试按同一规则推导。 */
function stepRequestId(workflowId, index) {
  return `workflow:${workflowId}:${index}`;
}

/** 记录执行器调用顺序；failOn 命中的 prompt 返回 failed，用于验证失败传播。 */
function createExecutor(storage) {
  const calls = [];
  /** 每次 prompt 时快照全表，用于证明调度到第一步时整个工作流已落库。 */
  const rowsAtPrompt = [];
  return {
    calls,
    rowsAtPrompt,
    prompt: async (input) => {
      calls.push(input);
      rowsAtPrompt.push(await storage.db.select().from(tasks));
      if (input.text.includes('失败')) return 'failed';
      return 'completed';
    },
    abort: async () => {},
  };
}

/** 直接落库建出 project；同一机器下 rootPath 唯一，因此每个项目只建一次。 */
async function seedProject(storage, { machineId, projectId, path }) {
  await storage.db.insert(projects).values({
    id: projectId,
    machineId,
    name: projectId,
    rootPath: path,
    repositoryRoot: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

/** 直接落库建出 workspace/session，避免为工作流测试拉起 Pi 会话文件。 */
async function seedSession(storage, { projectId, workspaceId, sessionId, path }) {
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

/**
 * 搭建临时存储 + 认证 + 工作流路由（真实 SQLite + 真实 TaskQueue）。
 * options.withQueue=false 时不注入队列，用于验证 503 与历史查询。
 * options.startQueue=true 时启动调度，用于验证串行执行与失败传播。
 */
async function setup(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-workflow-http-'));
  const root = join(base, 'repo');
  const dataDir = join(base, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  const canonicalRoot = await realpath(root);
  // 同一机器下 rootPath 唯一：多个会话共用一个项目，各自挂一个工作区。
  await seedProject(storage, { machineId, projectId: 'p1', path: canonicalRoot });
  for (const [index, sessionId] of ['s1', 's2', 's3'].entries()) {
    await seedSession(storage, {
      projectId: 'p1',
      workspaceId: `w${index + 1}`,
      sessionId,
      path: canonicalRoot,
    });
  }
  // 另一台机器的会话：同一路径但归属不同 machine，用于跨机器隔离。
  await storage.db.insert(machines).values({
    id: 'm2',
    name: 'other',
    kind: 'local',
    createdAt: NOW,
    lastSeenAt: NOW,
  });
  await seedProject(storage, { machineId: 'm2', projectId: 'p9', path: canonicalRoot });
  await seedSession(storage, {
    projectId: 'p9',
    workspaceId: 'w9',
    sessionId: 's9',
    path: canonicalRoot,
  });

  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const executor = createExecutor(storage);
  const queue = options.withQueue === false
    ? undefined
    : createTaskQueue({
      db: storage.db,
      machineId: options.machineId ?? machineId,
      executor,
      now: () => NOW,
      tickIntervalMs: 5,
    });
  if (queue && options.startQueue) queue.start();
  const common = {
    db: storage.db,
    machineId: options.machineId ?? machineId,
    guard: auth.guard,
    allowedOrigin: ORIGIN,
  };
  registerWorkflowsHttp(app, queue ? { ...common, queue } : common);

  t.onTestFinished(async () => {
    if (queue) await queue.close();
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  return { app, storage, queue, executor, machineId, canonicalRoot, base };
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
function writeWorkflow(app, cookie, payload, origin = ORIGIN) {
  const headers = {};
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const request = { method: 'POST', url: '/api/v1/workflows', headers };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    request.payload = payload;
  }
  return app.inject(request);
}

function readWorkflow(app, cookie, workflowId) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/workflows/${workflowId}`,
    headers: cookie ? { cookie } : {},
  });
}

function cancelWorkflow(app, cookie, workflowId, payload, origin = ORIGIN) {
  const headers = {};
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const request = { method: 'POST', url: `/api/v1/workflows/${workflowId}/cancel`, headers };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    request.payload = payload;
  }
  return app.inject(request);
}

/** 三步工作流：默认全部落在 s1，可按需覆盖。 */
function threeSteps(overrides = {}) {
  return [
    { sessionId: 's1', title: '第一步', prompt: '创建目录', ...overrides[0] },
    { sessionId: 's1', title: '第二步', prompt: '写入文件', ...overrides[1] },
    { sessionId: 's1', title: '第三步', prompt: '运行校验', ...overrides[2] },
  ];
}

/** 轮询等待条件成立；超时即失败，避免依赖固定 sleep 的偶发通过。 */
async function waitFor(check, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function workflowRows(storage, workflowId) {
  const rows = (await storage.db.select().from(tasks)).filter((row) => row.workflowId === workflowId);
  // 按步骤 requestId 的序号排序，不依赖数据库返回顺序。
  const indexOf = (row) => Number(row.requestId.split(':').at(-1));
  return rows.sort((a, b) => indexOf(a) - indexOf(b));
}

test('未认证访问工作流路由一律 401，且不写库', async (t) => {
  const { app, storage } = await setup(t);

  const created = await writeWorkflow(app, undefined, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 401);
  assert.equal(created.json().error.code, 'UNAUTHENTICATED');

  const read = await readWorkflow(app, undefined, WORKFLOW_ID);
  assert.equal(read.statusCode, 401);

  const cancel = await cancelWorkflow(app, undefined, WORKFLOW_ID);
  assert.equal(cancel.statusCode, 401);

  assert.equal((await storage.db.select().from(tasks)).length, 0);
});

test('写接口严格校验 Origin', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);

  const missing = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() }, null);
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().error.code, 'ORIGIN_FORBIDDEN');

  const foreign = await writeWorkflow(
    app,
    cookie,
    { requestId: WORKFLOW_ID, steps: threeSteps() },
    'https://evil.example',
  );
  assert.equal(foreign.statusCode, 403);

  const cancel = await cancelWorkflow(app, cookie, WORKFLOW_ID, {}, null);
  assert.equal(cancel.statusCode, 403);

  assert.equal((await storage.db.select().from(tasks)).length, 0);
});

test('创建工作流返回 201 与白名单 DTO，prompt 落库但不回传', async (t) => {
  const { app, storage, canonicalRoot } = await setup(t);
  const cookie = await login(app);

  const created = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.workflowId, WORKFLOW_ID);
  assert.equal(body.tasks.length, 3);
  for (const task of body.tasks) {
    assert.deepEqual(
      Object.keys(task).sort(),
      ['createdAt', 'finishedAt', 'id', 'sessionId', 'startedAt', 'status', 'summary', 'title'],
    );
    assert.equal(task.status, 'queued');
    assert.equal(task.sessionId, 's1');
  }
  // 不泄漏 prompt 与本机路径。
  const text = created.body;
  assert.ok(!text.includes('创建目录'));
  assert.ok(!text.includes(canonicalRoot));

  const rows = await workflowRows(storage, WORKFLOW_ID);
  assert.equal(rows.length, 3);
  // 步骤 requestId 与依赖链按顺序生成。
  rows.forEach((row, index) => {
    assert.equal(row.requestId, stepRequestId(WORKFLOW_ID, index));
    assert.equal(row.dependsOnTaskId, index === 0 ? null : rows[index - 1].id);
    assert.equal(row.prompt, threeSteps()[index].prompt);
  });
});

test('同 requestId 同步骤幂等返回同一工作流，内容不同 409', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);
  const payload = { requestId: WORKFLOW_ID, steps: threeSteps() };

  const first = await writeWorkflow(app, cookie, payload);
  assert.equal(first.statusCode, 201);
  const firstIds = first.json().tasks.map((task) => task.id);

  const replay = await writeWorkflow(app, cookie, payload);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().workflowId, WORKFLOW_ID);
  assert.deepEqual(replay.json().tasks.map((task) => task.id), firstIds);

  const changed = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps({ 1: { title: '改过的第二步' } }),
  });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().error.code, 'REQUEST_ID_CONFLICT');

  assert.equal((await workflowRows(storage, WORKFLOW_ID)).length, 3);
});

test('并发提交同 requestId 只落一份完整工作流，不部分创建', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);
  const payload = { requestId: WORKFLOW_ID, steps: threeSteps() };

  const [a, b] = await Promise.all([
    writeWorkflow(app, cookie, payload),
    writeWorkflow(app, cookie, payload),
  ]);
  assert.equal(a.statusCode, 201, a.body);
  assert.equal(b.statusCode, 200, b.body);
  assert.deepEqual(
    a.json().tasks.map((task) => task.id),
    b.json().tasks.map((task) => task.id),
  );
  assert.equal((await workflowRows(storage, WORKFLOW_ID)).length, 3);

  // 并发不同内容：一个成功，另一个按冲突拒绝，库里仍只有一份。
  const otherId = randomUUID();
  const [ok, conflict] = await Promise.all([
    writeWorkflow(app, cookie, { requestId: otherId, steps: threeSteps() }),
    writeWorkflow(app, cookie, {
      requestId: otherId,
      steps: threeSteps({ 0: { prompt: '完全不同的第一步' } }),
    }),
  ]);
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal((await workflowRows(storage, otherId)).length, 3);
});

test('任一步校验失败都不插入任何任务', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);

  const unknownSession = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps({ 2: { sessionId: 'nope' } }),
  });
  assert.equal(unknownSession.statusCode, 404, unknownSession.body);
  assert.equal(unknownSession.json().error.code, 'RESOURCE_NOT_FOUND');

  // 他机会话按不存在处理，不泄露其存在性。
  const foreignSession = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps({ 1: { sessionId: 's9' } }),
  });
  assert.equal(foreignSession.statusCode, 404, foreignSession.body);

  assert.equal((await storage.db.select().from(tasks)).length, 0);
});

test('工作区路径不再是规范绝对路径时拒绝创建', async (t) => {
  const { app, storage, base, machineId } = await setup(t);
  const cookie = await login(app);
  // 以符号链接路径登记会话：realpath 与库内值不一致。
  const link = join(base, 'repo-link');
  await symlink(join(base, 'repo'), link);
  await seedProject(storage, { machineId, projectId: 'p8', path: link });
  await seedSession(storage, {
    projectId: 'p8',
    workspaceId: 'w8',
    sessionId: 's8',
    path: link,
  });

  const created = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps({ 1: { sessionId: 's8' } }),
  });
  assert.equal(created.statusCode, 409, created.body);
  assert.equal(created.json().error.code, 'WORKSPACE_PATH_CHANGED');
  assert.equal((await storage.db.select().from(tasks)).length, 0);
});

test('插入冲突时零行落库，不留半份工作流', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);
  // 预先占用第二步的 requestId：多行 INSERT 必然唯一冲突。
  await storage.db.insert(tasks).values({
    id: 'blocker',
    sessionId: 's1',
    title: '占位任务',
    status: 'completed',
    createdAt: NOW,
    startedAt: NOW,
    finishedAt: NOW,
    summary: null,
    prompt: '占位',
    requestId: stepRequestId(WORKFLOW_ID, 1),
    workflowId: null,
    dependsOnTaskId: null,
  });

  const created = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 409, created.body);
  assert.equal(created.json().error.code, 'REQUEST_ID_CONFLICT');
  // 单语句原子：一步都没落库，占位任务本身不受影响。
  assert.equal((await workflowRows(storage, WORKFLOW_ID)).length, 0);
  const all = await storage.db.select().from(tasks);
  assert.equal(all.length, 1);
  assert.equal(all[0].id, 'blocker');
});

test('请求体严格校验：步数上限、UUID、未知字段', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);

  const tooMany = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: Array.from({ length: 17 }, (_, index) => ({ sessionId: 's1', title: `步骤${index}`, prompt: 'p' })),
  });
  assert.equal(tooMany.statusCode, 400);
  assert.equal(tooMany.json().error.code, 'INVALID_INPUT');

  const empty = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: [] });
  assert.equal(empty.statusCode, 400);

  const notUuid = await writeWorkflow(app, cookie, { requestId: 'not-a-uuid', steps: threeSteps() });
  assert.equal(notUuid.statusCode, 400);

  const unknownField = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps(),
    workflowId: WORKFLOW_ID,
  });
  assert.equal(unknownField.statusCode, 400);

  const blankTitle = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps({ 0: { title: '   ' } }),
  });
  assert.equal(blankTitle.statusCode, 400);

  // 上限内（16 步）正常创建。
  const max = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: Array.from({ length: 16 }, (_, index) => ({ sessionId: 's1', title: `步骤${index}`, prompt: 'p' })),
  });
  assert.equal(max.statusCode, 201, max.body);
  assert.equal(max.json().tasks.length, 16);
  assert.equal((await storage.db.select().from(tasks)).length, 16);
});

test('GET 返回按步骤顺序的工作流，缺失或跨机器 404', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);

  const created = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 201);
  const expectedIds = created.json().tasks.map((task) => task.id);

  const read = await readWorkflow(app, cookie, WORKFLOW_ID);
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().workflowId, WORKFLOW_ID);
  assert.deepEqual(read.json().tasks.map((task) => task.id), expectedIds);
  assert.deepEqual(read.json().tasks.map((task) => task.title), ['第一步', '第二步', '第三步']);

  const missing = await readWorkflow(app, cookie, randomUUID());
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND');

  // 同一数据库、另一台机器视角：历史工作流不可见。
  const otherApp = Fastify({ logger: false });
  const otherAuth = registerAdminAuth(otherApp, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  registerWorkflowsHttp(otherApp, {
    db: storage.db,
    machineId: 'm2',
    guard: otherAuth.guard,
    allowedOrigin: ORIGIN,
  });
  t.onTestFinished(async () => {
    await otherApp.close();
  });
  const otherCookie = await login(otherApp);
  const foreignRead = await readWorkflow(otherApp, otherCookie, WORKFLOW_ID);
  assert.equal(foreignRead.statusCode, 404, foreignRead.body);
});

test('队列未配置时 POST 与取消回 503，GET 仍可查询历史', async (t) => {
  const { app, storage, canonicalRoot } = await setup(t);
  const cookie = await login(app);
  const created = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 201);

  const bare = Fastify({ logger: false });
  const auth = registerAdminAuth(bare, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  registerWorkflowsHttp(bare, {
    db: storage.db,
    machineId: await ensureLocalMachine(storage.db, { now: () => NOW }),
    guard: auth.guard,
    allowedOrigin: ORIGIN,
  });
  t.onTestFinished(async () => {
    await bare.close();
  });
  const bareCookie = await login(bare);

  const post = await writeWorkflow(bare, bareCookie, {
    requestId: randomUUID(),
    steps: threeSteps(),
  });
  assert.equal(post.statusCode, 503, post.body);
  assert.equal(post.json().error.code, 'TASK_EXECUTOR_UNAVAILABLE');

  const cancel = await cancelWorkflow(bare, bareCookie, WORKFLOW_ID, {});
  assert.equal(cancel.statusCode, 503);

  const read = await readWorkflow(bare, bareCookie, WORKFLOW_ID);
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().tasks.length, 3);
  assert.ok(!read.body.includes(canonicalRoot));
  assert.equal((await storage.db.select().from(tasks)).length, 3);
});

test('取消从后到前收敛全部步骤，且幂等返回真实状态', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);
  const created = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 201);

  const cancelled = await cancelWorkflow(app, cookie, WORKFLOW_ID, {});
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json().workflowId, WORKFLOW_ID);
  assert.deepEqual(cancelled.json().tasks.map((task) => task.status), ['aborted', 'aborted', 'aborted']);

  // 重复取消：仍 200，返回同一批真实终态。
  const again = await cancelWorkflow(app, cookie, WORKFLOW_ID, {});
  assert.equal(again.statusCode, 200);
  assert.deepEqual(
    again.json().tasks.map((task) => task.id),
    cancelled.json().tasks.map((task) => task.id),
  );
  assert.deepEqual(again.json().tasks.map((task) => task.status), ['aborted', 'aborted', 'aborted']);

  const rows = await workflowRows(storage, WORKFLOW_ID);
  assert.ok(rows.every((row) => row.status === 'aborted' && row.finishedAt !== null));

  const missing = await cancelWorkflow(app, cookie, randomUUID(), {});
  assert.equal(missing.statusCode, 404);
});

test('真实队列按步骤串行执行，调度到首步时整个工作流已落库', async (t) => {
  const { app, storage, executor } = await setup(t, { startQueue: true });
  const cookie = await login(app);

  const created = await writeWorkflow(app, cookie, { requestId: WORKFLOW_ID, steps: threeSteps() });
  assert.equal(created.statusCode, 201, created.body);

  await waitFor(async () => {
    const rows = await workflowRows(storage, WORKFLOW_ID);
    return rows.length === 3 && rows.every((row) => row.status === 'completed');
  });

  // 执行顺序等于步骤顺序（依赖链门控）。
  assert.deepEqual(executor.calls.map((call) => call.text), ['创建目录', '写入文件', '运行校验']);
  // 第一次执行时三步全部已在库：不会调度到半个工作流。
  assert.equal(executor.rowsAtPrompt[0].length, 3);

  const read = await readWorkflow(app, cookie, WORKFLOW_ID);
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json().tasks.map((task) => task.status), ['completed', 'completed', 'completed']);
  assert.ok(read.json().tasks.every((task) => task.startedAt !== null && task.finishedAt !== null));
});

test('前置步骤失败时后继步骤传播为 aborted，不再执行', async (t) => {
  const { app, storage, executor } = await setup(t, { startQueue: true });
  const cookie = await login(app);

  const created = await writeWorkflow(app, cookie, {
    requestId: WORKFLOW_ID,
    steps: threeSteps({ 1: { prompt: '这一步会失败' } }),
  });
  assert.equal(created.statusCode, 201, created.body);

  await waitFor(async () => {
    const rows = await workflowRows(storage, WORKFLOW_ID);
    return rows.length === 3 && rows.every((row) => ['completed', 'failed', 'aborted'].includes(row.status));
  });

  const read = await readWorkflow(app, cookie, WORKFLOW_ID);
  assert.deepEqual(read.json().tasks.map((task) => task.status), ['completed', 'failed', 'aborted']);
  // 第三步被门控拦下，从未交给执行器。
  assert.deepEqual(executor.calls.map((call) => call.text), ['创建目录', '这一步会失败']);
});
