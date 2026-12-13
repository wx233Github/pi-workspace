import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { createTextSession } from '../src/adapters/pi/text-session.ts';
import { ensureLocalMachine, registerProjectHttp } from '../src/project-http.ts';
import { registerRealtimeHttp } from '../src/realtime.ts';
import { registerSessionHttp } from '../src/session-http.ts';
import { setSessionState } from '../src/session-state.ts';
import { machines, openStorage, projects, sessions, workspaces } from '../src/storage.ts';
import { TextExecutionCoordinator } from '../src/text-execution-coordinator.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * 搭建临时存储 + 认证 + 项目/会话/实时路由。
 * createCoordinator 控制是否注入纯文本协调器；authorize 可替换以模拟登录态变化。
 */
async function setup(t, { createCoordinator, authorize, journalCapacity } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-realtime-agent-'));
  const root = join(base, 'repo');
  const dataDir = join(base, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  await app.register(fastifyWebsocket, {
    preClose(done) {
      for (const client of app.websocketServer.clients) client.terminate();
      app.websocketServer.close(done);
    },
  });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  const common = { db: storage.db, machineId, guard: auth.guard, allowedOrigin: ORIGIN, dataDir };
  registerProjectHttp(app, common);
  registerSessionHttp(app, common);
  const hub = registerRealtimeHttp(app, {
    db: storage.db,
    machineId,
    authorize: authorize ?? auth.authorize,
    allowedOrigin: ORIGIN,
    journalCapacity,
    ...(createCoordinator ? { createCoordinator } : {}),
  });
  await app.ready();
  normalizeInjectUpgrade(app);

  const sockets = [];
  t.onTestFinished(async () => {
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* 已关闭 */ }
    }
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  async function connect(cookie, origin = ORIGIN) {
    const headers = { origin };
    if (cookie) headers.cookie = cookie;
    const socket = await app.injectWS('/api/v1/ws', { headers });
    sockets.push(socket);
    return socket;
  }

  return { app, storage, hub, base, root, dataDir, machineId, connect };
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

async function createSessionId(app, cookie, root) {
  const project = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    payload: { name: 'demo', rootPath: root, authorize: true },
  });
  assert.equal(project.statusCode, 201, project.body);
  const { workspace } = project.json();
  const created = await app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${workspace.id}/sessions`,
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().session.id;
}

/** 简易消息队列：按断言条件取消息，其余留在队列里。 */
function createChannel(socket, defaultTimeout = 3000) {
  const queue = [];
  const waiters = [];
  socket.on('message', (data) => {
    let value;
    try {
      value = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      return;
    }
    const index = waiters.findIndex((waiter) => waiter.predicate(value));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter.settle(value);
    } else {
      queue.push(value);
    }
  });
  socket.on('close', () => {
    for (const waiter of waiters.splice(0)) waiter.fail(new Error('websocket closed'));
  });

  function next(predicate = () => true, timeout = defaultTimeout) {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, settle: null, fail: null };
      const timer = setTimeout(() => {
        const pendingIndex = waiters.indexOf(waiter);
        if (pendingIndex >= 0) waiters.splice(pendingIndex, 1);
        reject(new Error('timeout waiting for websocket message'));
      }, timeout);
      waiter.settle = (value) => { clearTimeout(timer); resolve(value); };
      waiter.fail = (error) => { clearTimeout(timer); reject(error); };
      waiters.push(waiter);
    });
  }

  return { next };
}

/** 记录连接上收到的全部消息，便于在测试末尾整体断言。 */
function collect(socket) {
  const seen = [];
  socket.on('message', (data) => {
    try {
      seen.push(JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')));
    } catch {
      // 非 JSON 帧忽略
    }
  });
  return seen;
}

function command(overrides) {
  return { protocolVersion: 1, ...overrides };
}

async function waitFor(predicate, timeout = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('timeout waiting for condition');
    await tick();
  }
}

/**
 * 测试夹具兼容补丁：@fastify/websocket 的 injectWS 把 Sec-WebSocket-Version
 * 写成数字 13，ws 8.23 要求字符串；生产路径不受影响，这里归一化以便 injectWS。
 */
function normalizeInjectUpgrade(app) {
  const server = app.websocketServer;
  const original = server.handleUpgrade.bind(server);
  server.handleUpgrade = (req, socket, head, callback) => {
    const headers = req.headers;
    if (headers && typeof headers['sec-websocket-version'] === 'number') {
      headers['sec-websocket-version'] = String(headers['sec-websocket-version']);
    }
    return original(req, socket, head, callback);
  };
}

/** 受控纯文本会话桩：prompt/abort 由用例注入，emit 主动推送文本事件。 */
function fakeTextSession({ onPrompt, onAbort } = {}) {
  const listeners = new Set();
  const stats = { prompts: 0, aborts: 0, disposes: 0, texts: [], steers: [], followUps: [] };
  const emit = (event) => { for (const listener of [...listeners]) listener(event); };
  const session = {
    async prompt(text) {
      stats.prompts += 1;
      stats.texts.push(text);
      if (onPrompt) await onPrompt({ text, emit, stats });
    },
    async abort() {
      stats.aborts += 1;
      if (onAbort) await onAbort({ emit, stats });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async steer(text) { stats.steers.push(text); return 'queued'; },
    async followUp(text) { stats.followUps.push(text); return 'queued'; },
    isRunning() { return false; },
    clearQueue() { return 0; },
    getState() { return { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' }; },
    dispose() {
      stats.disposes += 1;
    },
  };
  return { session, stats };
}

/**
 * 贴近 TextExecutionCoordinator 接口的桩。
 *
 * 只记录选模入参并回放预设结果；其余方法保持最小真实语义，
 * 让测试聚焦实时层的校验、分发与广播，而不依赖 core 的选模实现细节。
 */
function fakeCoordinator({ setModel } = {}) {
  const calls = { setModel: [], prompts: 0 };
  const coordinator = {
    async prompt() {
      calls.prompts += 1;
      return { status: 'completed' };
    },
    async steer() { return { status: 'not_running' }; },
    async followUp() { return { status: 'not_running' }; },
    async abort() { return false; },
    runtimeState() { return undefined; },
    async setModel(input) {
      calls.setModel.push(input);
      if (setModel) return setModel(input);
      return {
        status: 'changed',
        runtime: { model: { provider: input.provider, id: input.id }, thinkingLevel: 'off' },
      };
    },
    async close() {},
  };
  return { coordinator, calls };
}

/** 本地 OpenAI 兼容探针模型服务，用于真实 Pi SDK 联测。 */
function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

async function startProbeModel(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-probe-model-'));
  const server = createServer(handler);
  t.onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const authPath = join(dir, 'auth.json');
  const modelsPath = join(dir, 'models.json');
  writeFileSync(authPath, '{}');
  writeFileSync(modelsPath, JSON.stringify({ providers: { probe: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    api: 'openai-completions', apiKey: 'test-placeholder',
    models: [{ id: 'probe', name: 'Probe', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
  } } }));
  const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
  const model = modelRuntime.getModel('probe', 'probe');
  assert.ok(model);
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return { dir, modelRuntime, model };
}

test('agent.prompt 经真实 Pi SDK 与本地模型服务流式推送且不启用工具', { timeout: 20_000 }, async (t) => {
  const requests = [];
  const { dir, modelRuntime, model } = await startProbeModel(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'hel' }) + chunk({ content: 'lo' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const textSession = await createTextSession({
    cwd: dir, modelRuntime, model, sessionManager: SessionManager.inMemory(dir),
  });

  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => textSession }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const seen = collect(socket);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'say hello' } })));

  const ack = await channel.next((value) => value.requestId === 'p1' && value.ok === true);
  assert.equal(ack.data.status, 'completed');
  assert.equal(seen.filter(({ type }) => type === 'message.delta').map(({ payload }) => payload.delta).join(''), 'hello');
  assert.ok(seen.some(({ type }) => type === 'agent.started'));
  assert.ok(seen.some(({ type }) => type === 'agent.idle'));
  assert.equal(seen.some(({ type }) => type === 'agent.error'), false);
  // 不启用任何工具：发往模型的请求里 tools 为空。
  assert.deepEqual(requests.map(({ tools }) => tools ?? []), [[]]);
});

test('agent.prompt / agent.abort 严格校验 payload，拒绝路径、模型与凭据字段', async (t) => {
  const { session, stats } = fakeTextSession({});
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  const cases = [
    ['missing', { type: 'agent.prompt', sessionId }],
    ['nonstring', { type: 'agent.prompt', sessionId, payload: { text: 42 } }],
    ['cwd', { type: 'agent.prompt', sessionId, payload: { text: 'hi', cwd: '/tmp/escape' } }],
    ['model', { type: 'agent.prompt', sessionId, payload: { text: 'hi', model: 'x', apiKey: 'sk-secret' } }],
    ['abort-payload', { type: 'agent.abort', sessionId, payload: { force: true } }],
  ];
  for (const [name, over] of cases) {
    socket.send(JSON.stringify(command({ requestId: `bad-${name}`, ...over })));
    const result = await channel.next((value) => value.requestId === `bad-${name}`);
    assert.equal(result.ok, false, name);
    assert.equal(result.error.code, 'INVALID_COMMAND', name);
  }
  assert.equal(stats.prompts, 0);

  // 非法命令后合法命令仍可执行，且只把文本交给协调器。
  socket.send(JSON.stringify(command({ requestId: 'good', type: 'agent.prompt', sessionId, payload: { text: 'hello' } })));
  const good = await channel.next((value) => value.requestId === 'good' && value.ok === true);
  assert.equal(good.data.status, 'completed');
  assert.deepEqual(stats.texts, ['hello']);
});

test('agent.abort 经实时通道中止活动请求并回报结果', async (t) => {
  const gate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gate.resolve(); },
  });
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  await channel.next((value) => value.type === 'agent.started');

  socket.send(JSON.stringify(command({ requestId: 'a1', type: 'agent.abort', sessionId })));
  const abortAck = await channel.next((value) => value.requestId === 'a1');
  assert.equal(abortAck.ok, true);
  assert.equal(abortAck.data.aborted, true);
  const promptAck = await channel.next((value) => value.requestId === 'p1');
  assert.equal(promptAck.data.status, 'cancelled');
  assert.equal(stats.aborts, 1);
});

test('agent.prompt 不执行其他机器的会话（资源归属校验）', async (t) => {
  const { session, stats } = fakeTextSession({});
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);

  await ctx.storage.db.insert(machines).values({
    id: 'm2', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW,
  });
  await ctx.storage.db.insert(projects).values({
    id: 'p-other', machineId: 'm2', name: 'other', rootPath: '/elsewhere', repositoryRoot: null,
    createdAt: NOW, updatedAt: NOW,
  });
  await ctx.storage.db.insert(workspaces).values({
    id: 'w-other', projectId: 'p-other', name: 'other', path: '/elsewhere', kind: 'primary',
    gitBranch: null, createdAt: NOW, updatedAt: NOW,
  });
  await ctx.storage.db.insert(sessions).values({
    id: 's-other', workspaceId: 'w-other', piSessionId: 'pi-other', piSessionFile: '/elsewhere/x.jsonl',
    title: 'other', status: 'idle', modelProvider: null, modelId: null,
    createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
  });

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({
    requestId: 'p-other', type: 'agent.prompt', sessionId: 's-other', payload: { text: 'go' },
  })));
  const result = await channel.next((value) => value.requestId === 'p-other');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RESOURCE_NOT_FOUND');
  assert.equal(stats.prompts, 0);
});

test('资源查找后复检 cookie：登录态被注销则拒绝执行并关闭连接', async (t) => {
  const { session, stats } = fakeTextSession({});
  let calls = 0;
  const ctx = await setup(t, {
    // 首次调用（升级校验）通过，之后（资源查找后的复检）返回未认证。
    authorize: () => { calls += 1; return calls === 1; },
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const closed = once(socket, 'close');

  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  const [code] = await closed;
  assert.equal(code, 4401);
  assert.equal(stats.prompts, 0);
});

test('流式执行中断线不中止 Agent，重连后按序补收遗漏事件', { timeout: 20_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({
    onPrompt: async ({ emit }) => {
      emit({ type: 'text_delta', delta: 'first' });
      await gate.promise;
      emit({ type: 'text_delta', delta: 'second' });
    },
  });
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);

  const socketA = await ctx.connect(cookie);
  const channelA = createChannel(socketA);
  socketA.send(JSON.stringify(command({ requestId: 'subA', type: 'stream.subscribe', sessionId })));
  await channelA.next((value) => value.requestId === 'subA');
  socketA.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  const firstEvent = await channelA.next((value) => value.type === 'message.delta' && value.payload.delta === 'first');

  // 客户端断线：协调器与 Agent 必须继续执行（不 abort）。
  const closedA = once(socketA, 'close');
  socketA.terminate();
  await closedA;
  gate.resolve();
  await waitFor(() => ctx.hub.stream(sessionId).cursor.sequence >= firstEvent.sequence + 2);
  assert.equal(stats.aborts, 0);
  // 断线不得释放会话：dispose 会中止活动请求，绝不能当断线清理用。
  assert.equal(stats.disposes, 0);

  // 新连接从已收到的 sequence 续传，应补齐后续 delta 与 idle，且不重复已收事件。
  const socketB = await ctx.connect(cookie);
  const channelB = createChannel(socketB);
  socketB.send(JSON.stringify(command({
    requestId: 'resume', type: 'stream.resume', sessionId, payload: { lastSequence: firstEvent.sequence },
  })));
  const ack = await channelB.next((value) => value.requestId === 'resume');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.mode, 'replay');

  const replayedDelta = await channelB.next((value) => value.type === 'message.delta');
  assert.equal(replayedDelta.payload.delta, 'second');
  assert.equal(replayedDelta.sequence, firstEvent.sequence + 1);
  const idle = await channelB.next((value) => value.type === 'agent.idle');
  assert.equal(idle.sequence, firstEvent.sequence + 2);
});

test('运行中会话的数据库状态与快照反映 running 和模型信息', { timeout: 20_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const { session } = fakeTextSession({
    onPrompt: async ({ emit }) => { emit({ type: 'text_delta', delta: 'x' }); await gate.promise; },
  });
  // 协调器在 setup 中构造，persistState 只在 prompt 时调用，此时 db 已注入。
  let db;
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({
      hub,
      load: async () => session,
      persistState: async (sessionId, state) => {
        await setSessionState(db, sessionId, state, { modelProvider: 'probe', modelId: 'probe-1' });
      },
    }),
  });
  db = ctx.storage.db;
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  await channel.next((value) => value.type === 'agent.started');

  const running = (await db.select().from(sessions).where(eq(sessions.id, sessionId)))[0];
  assert.equal(running.status, 'running');
  assert.equal(running.modelProvider, 'probe');
  assert.equal(running.modelId, 'probe-1');

  const detail = await ctx.app.inject({
    method: 'GET', url: `/api/v1/sessions/${sessionId}`, headers: { origin: ORIGIN, cookie },
  });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().session.status, 'running');
  assert.equal(detail.json().session.modelProvider, 'probe');

  gate.resolve();
  const ack = await channel.next((value) => value.requestId === 'p1' && value.ok === true);
  assert.equal(ack.data.status, 'completed');
  const done = (await db.select().from(sessions).where(eq(sessions.id, sessionId)))[0];
  assert.equal(done.status, 'idle');
});

test('服务关闭把在途执行写为 interrupted，且持久化先于数据库关闭完成', { timeout: 20_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const { session } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gate.resolve(); },
  });
  let db;
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({
      hub,
      load: async () => session,
      persistState: async (sessionId, state) => {
        await setSessionState(db, sessionId, state, { modelProvider: 'probe', modelId: 'probe-1' });
      },
    }),
  });
  db = ctx.storage.db;
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  await channel.next((value) => value.type === 'agent.started');

  // 触发真实 onClose 顺序：协调器尾部持久化必须早于 closeStorage。
  await ctx.app.close();

  const client = createClient({ url: `file:${join(ctx.dataDir, 'app.sqlite')}` });
  t.onTestFinished(() => client.close());
  const { rows } = await client.execute({ sql: 'SELECT status FROM sessions WHERE id = ?', args: [sessionId] });
  assert.equal(rows[0].status, 'interrupted');
});

test('agent.abort 在运行态持久化预检阶段阻止模型 dispatch', { timeout: 20_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { session, stats } = fakeTextSession({});
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({
      hub,
      load: async () => session,
      persistState: async (_id, state) => {
        if (state === 'running') { entered.resolve(); await release.promise; }
      },
    }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));

  await entered.promise;
  socket.send(JSON.stringify(command({ requestId: 'a1', type: 'agent.abort', sessionId })));
  const abortAck = await channel.next((value) => value.requestId === 'a1');
  assert.equal(abortAck.ok, true);
  assert.equal(abortAck.data.aborted, true);

  release.resolve();
  const promptAck = await channel.next((value) => value.requestId === 'p1');
  assert.equal(promptAck.ok, true);
  assert.equal(promptAck.data.status, 'cancelled');
  assert.equal(stats.prompts, 0);
});

// ---------------------------------------------------------------------------
// agent.steer / agent.followUp 实时命令
// ---------------------------------------------------------------------------

/** 真实 SDK 文本会话，两次运行之间用一个闸门控制第一个 provider 请求何时结束。 */
async function streamingSession(t, chunk) {
  const requests = [];
  const release = Promise.withResolvers();
  const { dir, modelRuntime, model } = await startProbeModel(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      res.write(chunk({ role: 'assistant', content: 'working' }));
      await release.promise;
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'done' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const session = await createTextSession({
    cwd: dir, modelRuntime, model, sessionManager: SessionManager.inMemory(dir),
  });
  t.onTestFinished(() => session.dispose());
  return { session, requests, release };
}

/** 从 provider 请求里取用户消息文本。 */
function requestUserTexts(request) {
  return (request.messages ?? [])
    .filter(({ role }) => role === 'user')
    .map(({ content }) => (typeof content === 'string'
      ? content
      : content.filter((block) => block.type === 'text').map((block) => block.text).join('')));
}

test('agent.steer 在运行中入队并经同一 run 投递到下一次 provider 请求', { timeout: 20_000 }, async (t) => {
  const { session, requests, release } = await streamingSession(t, chunk);
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const seen = collect(socket);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'original' } })));
  await channel.next((value) => value.type === 'message.delta' && value.payload.delta === 'working');

  socket.send(JSON.stringify(command({ requestId: 'q1', type: 'agent.steer', sessionId, payload: { text: 'steer me' } })));
  const ack = await channel.next((value) => value.requestId === 'q1');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.status, 'queued');

  release.resolve();
  const promptAck = await channel.next((value) => value.requestId === 'p1');
  assert.equal(promptAck.data.status, 'completed');

  // steer 文本确实进入了下一次 provider 请求。
  assert.equal(requests.length, 2);
  assert.deepEqual(requestUserTexts(requests[1]), ['original', 'steer me']);
  // 只有一组 started/idle：队列命令不另起运行。
  assert.equal(seen.filter(({ type }) => type === 'agent.started').length, 1);
  assert.equal(seen.filter(({ type }) => type === 'agent.idle').length, 1);
  // 队列命令不产生自己的事件：所有事件都归属原 prompt 的 requestId。
  assert.equal(seen.filter(({ payload }) => payload?.requestId === 'q1').length, 0);
});

test('agent.followUp 在运行收尾后被消费，且不重发原 prompt', { timeout: 20_000 }, async (t) => {
  const { session, requests, release } = await streamingSession(t, chunk);
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const seen = collect(socket);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'original' } })));
  await channel.next((value) => value.type === 'message.delta' && value.payload.delta === 'working');

  socket.send(JSON.stringify(command({ requestId: 'q1', type: 'agent.followUp', sessionId, payload: { text: 'then this' } })));
  assert.equal((await channel.next((value) => value.requestId === 'q1')).data.status, 'queued');

  release.resolve();
  await channel.next((value) => value.requestId === 'p1');

  assert.equal(requests.length, 2);
  assert.deepEqual(requestUserTexts(requests[1]), ['original', 'then this']);
  // 原 prompt 只发送一次：直到 provider 侧接收的原 prompt 也只出现一次。
  assert.equal(requests.flatMap(requestUserTexts).filter((text) => text === 'original').length, 2);
  assert.equal(requests.filter((request) => requestUserTexts(request)[0] === 'original').length, 2);
  assert.equal(seen.filter(({ type }) => type === 'agent.started').length, 1);
});

test('agent.steer 在非运行状态返回 not_running，且不转成 Prompt', async (t) => {
  const { session, stats } = fakeTextSession({});
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  // 会话真实存在但从未加载/运行：应明确未执行，绝不能被误报为 RESOURCE_NOT_FOUND，
  // 也不得因为队列命令而新建会话或偷偷转成 Prompt。
  socket.send(JSON.stringify(command({ requestId: 'q1', type: 'agent.steer', sessionId, payload: { text: 'x' } })));
  const result = await channel.next((value) => value.requestId === 'q1');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.status, 'not_running');
  assert.equal(stats.prompts, 0);
  assert.deepEqual(stats.steers, []);
  assert.deepEqual(stats.followUps, []);
});

test('agent.steer / agent.followUp 严格复用 prompt 的 payload 校验', async (t) => {
  const { session, stats } = fakeTextSession({});
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  // payload 校验在资源查找之前完成，无需先加载会话。
  for (const type of ['agent.steer', 'agent.followUp']) {
    // 携带模型/凭据/路径字段一律拒绝。
    for (const payload of [
      { text: 'x', model: 'evil' },
      { text: 'x', apiKey: 'secret' },
      { text: 'x', cwd: '/etc' },
      { text: '' },
      {},
    ]) {
      socket.send(JSON.stringify(command({ requestId: `bad-${type}`, type, sessionId, payload })));
      const result = await channel.next((value) => value.requestId === `bad-${type}`);
      assert.equal(result.ok, false, `${type} ${JSON.stringify(payload)}`);
      assert.equal(result.error.code, 'INVALID_COMMAND');
    }
  }
  assert.deepEqual(stats.steers, []);
  assert.equal(stats.prompts, 0);
});

test('agent.steer 拒绝其他机器的会话与失效 cookie', async (t) => {
  const { session } = fakeTextSession({});
  let calls = 0;
  const ctx = await setup(t, {
    // 首次调用（升级校验）通过，之后（资源查找后的复检）返回未认证。
    authorize: () => { calls += 1; return calls === 1; },
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const closed = once(socket, 'close');

  socket.send(JSON.stringify(command({ requestId: 'q1', type: 'agent.steer', sessionId, payload: { text: 'x' } })));
  const [code] = await closed;
  assert.equal(code, 4401);
});

test('agent.steer 工作区路径不再是规范路径时拒绝', { timeout: 10_000 }, async (t) => {
  const { session, stats } = fakeTextSession({});
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  // 在登记路径位置放一个符号链接指向别处：realpath 不再等于登记值，但路径仍存在且是目录。
  const real = join(ctx.root, '..', 'elsewhere');
  await mkdir(real, { recursive: true });
  await rm(ctx.root, { recursive: true, force: true });
  await symlink(real, ctx.root);

  socket.send(JSON.stringify(command({ requestId: 'q1', type: 'agent.steer', sessionId, payload: { text: 'x' } })));
  const result = await channel.next((value) => value.requestId === 'q1');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'WORKSPACE_PATH_CHANGED');
  assert.deepEqual(stats.steers, []);
});

test('断线不影响运行与已入队指令', { timeout: 20_000 }, async (t) => {
  const { session, requests, release } = await streamingSession(t, chunk);
  const ctx = await setup(t, {
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);

  const socketA = await ctx.connect(cookie);
  const channelA = createChannel(socketA);
  socketA.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channelA.next((value) => value.requestId === 'sub');
  socketA.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'original' } })));
  const first = await channelA.next((value) => value.type === 'message.delta');
  socketA.send(JSON.stringify(command({ requestId: 'q1', type: 'agent.steer', sessionId, payload: { text: 'after drop' } })));
  await channelA.next((value) => value.requestId === 'q1');

  // 断线：不得中止运行，也不得丢弃已入队指令。
  const closedA = once(socketA, 'close');
  socketA.terminate();
  await closedA;
  release.resolve();
  await waitFor(() => ctx.hub.stream(sessionId).cursor.sequence >= first.sequence + 1);

  assert.equal(requests.length, 2);
  assert.deepEqual(requestUserTexts(requests[1]), ['original', 'after drop']);
});

test('快照在会话已加载时附带 runtime 能力字段，未加载时缺省且 session 形状不变', { timeout: 20_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const { session } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
  });
  // journalCapacity=1：发布两条事件即超出保留窗口，resume 稳定落入 snapshot 分支。
  const ctx = await setup(t, {
    journalCapacity: 1,
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  const requestSnapshot = async (requestId) => {
    ctx.hub.publish(sessionId, { type: 'probe.a', payload: null });
    ctx.hub.publish(sessionId, { type: 'probe.b', payload: null });
    socket.send(JSON.stringify(command({
      requestId, type: 'stream.resume', sessionId, payload: { lastSequence: 0 },
    })));
    const ack = await channel.next((value) => value.requestId === requestId);
    assert.equal(ack.data.mode, 'snapshot');
    return channel.next((value) => value.type === 'runtime.snapshot');
  };

  // 未加载：快照显式缺省 runtime，客户端据此判定 unknown。
  const before = await requestSnapshot('r0');
  assert.equal('runtime' in before.payload, false);
  // session 子对象形状保持现有兼容集，未被新字段污染。
  assert.deepEqual(Object.keys(before.payload.session).sort(), [
    'createdAt', 'id', 'lastActiveAt', 'modelId', 'modelProvider',
    'piSessionId', 'status', 'title', 'updatedAt', 'workspaceId',
  ]);

  // 触发一次运行让会话被协调器加载。
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  await channel.next((value) => value.type === 'agent.started');

  const after = await requestSnapshot('r1');
  // 只投影 provider/id/thinkingLevel，不含 Model 实例、凭据或 baseUrl。
  assert.deepEqual(after.payload.runtime, {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
  });
  const serialized = JSON.stringify(after.payload);
  assert.equal(serialized.includes('test-placeholder'), false);
  assert.equal(serialized.includes('baseUrl'), false);
  assert.equal(serialized.includes('apiKey'), false);
  // session 子对象仍不含 runtime 字段。
  assert.equal('runtime' in after.payload.session, false);

  gate.resolve();
});

test('runtime.snapshot 与 agent.setModel ACK 带安全上下文/用量字段且不泄露敏感值', { timeout: 20_000 }, async (t) => {
  const contextUsage = { tokens: 1234, contextWindow: 8192, percent: 15.06 };
  const sessionUsage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, costUsd: 0.5 };
  const { session } = fakeTextSession({});
  // 只投影白名单统计；模型对象上的凭据/baseUrl 与会话身份绝不能进入协议。
  session.getState = () => ({
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    context: contextUsage,
    usage: sessionUsage,
  });
  // journalCapacity=1：发布两条事件即超出保留窗口，resume 稳定落入 snapshot 分支。
  const ctx = await setup(t, {
    journalCapacity: 1,
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  await channel.next((value) => value.requestId === 'sub');
  // 先触发一次运行，让会话被协调器加载并产生可回放的 runtime 事件。
  socket.send(JSON.stringify(command({ requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: 'go' } })));
  await channel.next((value) => value.type === 'agent.idle');

  const firstUpdated = await channel.next((value) => value.type === 'runtime.updated');
  assert.deepEqual(firstUpdated.payload.runtime, {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    context: contextUsage,
    usage: sessionUsage,
  });

  // 超出保留窗口后取快照：runtime 投影必须同样带上新增维度。
  ctx.hub.publish(sessionId, { type: 'probe.a', payload: null });
  ctx.hub.publish(sessionId, { type: 'probe.b', payload: null });
  socket.send(JSON.stringify(command({ requestId: 'resume', type: 'stream.resume', sessionId, payload: { lastSequence: 0 } })));
  const ack = await channel.next((value) => value.requestId === 'resume');
  assert.equal(ack.data.mode, 'snapshot');
  const snapshot = await channel.next((value) => value.type === 'runtime.snapshot');
  assert.deepEqual(snapshot.payload.runtime, {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    context: contextUsage,
    usage: sessionUsage,
  });
  const serialized = JSON.stringify(snapshot.payload.runtime);
  for (const hidden of ['sessionFile', 'sessionId', 'messages', 'apiKey', 'baseUrl']) {
    assert.equal(serialized.includes(hidden), false, hidden);
  }

  // agent.setModel ACK 与广播事件使用同一份安全投影。
  const { coordinator } = fakeCoordinator({
    setModel: async (input) => ({
      status: 'changed',
      runtime: {
        model: { provider: input.provider, id: input.id },
        thinkingLevel: 'off',
        context: contextUsage,
        usage: sessionUsage,
      },
    }),
  });
  const selectedCtx = await setup(t, { createCoordinator: () => coordinator });
  const selectedCookie = await login(selectedCtx.app);
  const selectedSessionId = await createSessionId(selectedCtx.app, selectedCookie, selectedCtx.root);
  const selectedSocket = await selectedCtx.connect(selectedCookie);
  const selectedChannel = createChannel(selectedSocket);
  selectedSocket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: selectedSessionId })));
  await selectedChannel.next((value) => value.requestId === 'sub');
  selectedSocket.send(JSON.stringify(command({
    requestId: 'm1', type: 'agent.setModel', sessionId: selectedSessionId, payload: { provider: 'probe', id: 'probe' },
  })));
  const selectedAck = await selectedChannel.next((value) => value.requestId === 'm1');
  assert.equal(selectedAck.ok, true);
  const expectedRuntime = {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    context: contextUsage,
    usage: sessionUsage,
  };
  assert.deepEqual(selectedAck.data.runtime, expectedRuntime);
  const broadcast = await selectedChannel.next((value) => value.type === 'runtime.updated');
  assert.deepEqual(broadcast.payload, { runtime: expectedRuntime });
});

// ---------------------------------------------------------------------------
// agent.setModel 实时命令
// ---------------------------------------------------------------------------

test('agent.setModel 成功切换：ACK、runtime.updated 广播与断线回放', async (t) => {
  const { coordinator, calls } = fakeCoordinator();
  const ctx = await setup(t, { createCoordinator: () => coordinator });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);

  const socketA = await ctx.connect(cookie);
  const channelA = createChannel(socketA);
  socketA.send(JSON.stringify(command({ requestId: 'subA', type: 'stream.subscribe', sessionId })));
  await channelA.next((value) => value.requestId === 'subA');
  const socketB = await ctx.connect(cookie);
  const channelB = createChannel(socketB);
  socketB.send(JSON.stringify(command({ requestId: 'subB', type: 'stream.subscribe', sessionId })));
  await channelB.next((value) => value.requestId === 'subB');

  socketA.send(JSON.stringify(command({
    requestId: 'm1', type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'probe' },
  })));
  const ack = await channelA.next((value) => value.requestId === 'm1');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.deepEqual(ack.data, {
    sessionId,
    runtime: { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' },
  });
  // 协调器只收到会话 ID 与目标模型，没有任何凭据或路径。
  assert.deepEqual(calls.setModel, [{ sessionId, provider: 'probe', id: 'probe' }]);

  const eventA = await channelA.next((value) => value.type === 'runtime.updated');
  const eventB = await channelB.next((value) => value.type === 'runtime.updated');
  assert.equal(eventA.sequence, eventB.sequence);
  assert.deepEqual(eventA.payload, ack.data.runtime === undefined ? null : { runtime: ack.data.runtime });
  assert.deepEqual(eventB.payload, eventA.payload);

  // 事件信封带登记的项目与工作区归属，客户端据此判定资源。
  const sessionRow = (await ctx.storage.db.select().from(sessions).where(eq(sessions.id, sessionId)))[0];
  const workspaceRow = (await ctx.storage.db.select().from(workspaces)
    .where(eq(workspaces.id, sessionRow.workspaceId)))[0];
  assert.equal(eventA.workspaceId, sessionRow.workspaceId);
  assert.equal(eventA.projectId, workspaceRow.projectId);

  // 断线回放：新连接从 0 续传应拿到同一条事件，且不重复已收事件。
  const socketC = await ctx.connect(cookie);
  const channelC = createChannel(socketC);
  socketC.send(JSON.stringify(command({
    requestId: 'resume', type: 'stream.resume', sessionId, payload: { lastSequence: 0 },
  })));
  const resumeAck = await channelC.next((value) => value.requestId === 'resume');
  assert.equal(resumeAck.data.mode, 'replay');
  const replayed = await channelC.next((value) => value.type === 'runtime.updated');
  assert.equal(replayed.sequence, eventA.sequence);
  assert.deepEqual(replayed.payload, eventA.payload);
});

test('agent.setModel 忙/关闭/不可选/失败映射为固定错误码且不发布事件', async (t) => {
  let status = 'busy';
  const { coordinator, calls } = fakeCoordinator({ setModel: async () => ({ status }) });
  const ctx = await setup(t, { createCoordinator: () => coordinator });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const seen = collect(socket);
  const channel = createChannel(socket);

  const cases = [
    ['busy', 'AGENT_BUSY'],
    ['closed', 'SERVICE_CLOSED'],
    ['unavailable', 'MODEL_UNAVAILABLE'],
    ['failed', 'MODEL_SELECTION_FAILED'],
  ];
  for (const [value, code] of cases) {
    status = value;
    socket.send(JSON.stringify(command({
      requestId: `m-${value}`, type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'nope' },
    })));
    const result = await channel.next((message) => message.requestId === `m-${value}`);
    assert.equal(result.ok, false, value);
    assert.equal(result.error.code, code, value);
  }
  assert.equal(calls.setModel.length, cases.length);
  // 失败不得伪造状态事件：客户端保留当前显示。
  assert.equal(seen.filter(({ type }) => type === 'runtime.updated').length, 0);
});

test('agent.setModel 拒绝不存在与其他机器的会话', async (t) => {
  const { coordinator, calls } = fakeCoordinator();
  const ctx = await setup(t, { createCoordinator: () => coordinator });
  const cookie = await login(ctx.app);

  await ctx.storage.db.insert(machines).values({
    id: 'm2', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW,
  });
  await ctx.storage.db.insert(projects).values({
    id: 'p-other', machineId: 'm2', name: 'other', rootPath: '/elsewhere', repositoryRoot: null,
    createdAt: NOW, updatedAt: NOW,
  });
  await ctx.storage.db.insert(workspaces).values({
    id: 'w-other', projectId: 'p-other', name: 'other', path: '/elsewhere', kind: 'primary',
    gitBranch: null, createdAt: NOW, updatedAt: NOW,
  });
  await ctx.storage.db.insert(sessions).values({
    id: 's-other', workspaceId: 'w-other', piSessionId: 'pi-other', piSessionFile: '/elsewhere/x.jsonl',
    title: 'other', status: 'idle', modelProvider: null, modelId: null,
    createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
  });

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  for (const [requestId, sessionId] of [['m-missing', 's-missing'], ['m-other', 's-other']]) {
    socket.send(JSON.stringify(command({
      requestId, type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'probe' },
    })));
    const result = await channel.next((value) => value.requestId === requestId);
    assert.equal(result.ok, false, sessionId);
    assert.equal(result.error.code, 'RESOURCE_NOT_FOUND', sessionId);
  }
  assert.deepEqual(calls.setModel, []);
});

test('agent.setModel 严格拒绝凭据、URL 与路径字段', async (t) => {
  const { coordinator, calls } = fakeCoordinator();
  const ctx = await setup(t, { createCoordinator: () => coordinator });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  const payloads = [
    { provider: 'probe', id: 'probe', apiKey: 'sk-secret' },
    { provider: 'probe', id: 'probe', baseUrl: 'http://evil' },
    { provider: 'probe', id: 'probe', cwd: '/etc' },
    { provider: 'probe' },
  ];
  for (const [index, payload] of payloads.entries()) {
    socket.send(JSON.stringify(command({
      requestId: `bad-${index}`, type: 'agent.setModel', sessionId, payload,
    })));
    const result = await channel.next((value) => value.requestId === `bad-${index}`);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, 'INVALID_COMMAND', JSON.stringify(payload));
  }
  assert.deepEqual(calls.setModel, []);
});

test('agent.setModel 未启用协调器时返回 AGENT_UNAVAILABLE', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({
    requestId: 'm1', type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'probe' },
  })));
  const result = await channel.next((value) => value.requestId === 'm1');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'AGENT_UNAVAILABLE');
});

test('agent.setModel 在资源查找后复检 cookie：登录态被注销则拒绝并关闭连接', async (t) => {
  const { coordinator, calls } = fakeCoordinator();
  let calls_ = 0;
  const ctx = await setup(t, {
    authorize: () => { calls_ += 1; return calls_ === 1; },
    createCoordinator: () => coordinator,
  });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const closed = once(socket, 'close');

  socket.send(JSON.stringify(command({
    requestId: 'm1', type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'probe' },
  })));
  const [code] = await closed;
  assert.equal(code, 4401);
  assert.deepEqual(calls.setModel, []);
});

test('agent.setModel 工作区路径不再是规范路径时拒绝', { timeout: 10_000 }, async (t) => {
  const { coordinator, calls } = fakeCoordinator();
  const ctx = await setup(t, { createCoordinator: () => coordinator });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  const real = join(ctx.root, '..', 'elsewhere');
  await mkdir(real, { recursive: true });
  await rm(ctx.root, { recursive: true, force: true });
  await symlink(real, ctx.root);

  socket.send(JSON.stringify(command({
    requestId: 'm1', type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'probe' },
  })));
  const result = await channel.next((value) => value.requestId === 'm1');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'WORKSPACE_PATH_CHANGED');
  assert.deepEqual(calls.setModel, []);
});

test('agent.setModel 已受理后登录态失效：旧连接无 ACK，其他订阅者仍收到更新', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { coordinator } = fakeCoordinator({
    setModel: async (input) => {
      entered.resolve();
      await release.promise;
      return {
        status: 'changed',
        runtime: { model: { provider: input.provider, id: input.id }, thinkingLevel: 'high' },
      };
    },
  });
  const ctx = await setup(t, { createCoordinator: () => coordinator });
  // 两个独立登录会话：注销其中一个不能影响另一个连接。
  const cookieA = await login(ctx.app);
  const cookieB = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookieA, ctx.root);

  const socketA = await ctx.connect(cookieA);
  const seenA = collect(socketA);
  const channelA = createChannel(socketA);
  socketA.send(JSON.stringify(command({ requestId: 'subA', type: 'stream.subscribe', sessionId })));
  await channelA.next((value) => value.requestId === 'subA');
  const socketB = await ctx.connect(cookieB);
  const channelB = createChannel(socketB);
  socketB.send(JSON.stringify(command({ requestId: 'subB', type: 'stream.subscribe', sessionId })));
  await channelB.next((value) => value.requestId === 'subB');

  socketA.send(JSON.stringify(command({
    requestId: 'm1', type: 'agent.setModel', sessionId, payload: { provider: 'probe', id: 'probe' },
  })));
  await entered.promise;
  const closedA = once(socketA, 'close');
  const logout = await ctx.app.inject({
    method: 'POST', url: '/api/v1/admin/logout', headers: { origin: ORIGIN, cookie: cookieA },
  });
  assert.equal(logout.statusCode, 200);
  release.resolve();

  const [code] = await closedA;
  assert.equal(code, 4401);
  // 已受理的操作不因断线回滚，但失效连接不再收到回执。
  assert.equal(seenA.some((value) => value.requestId === 'm1'), false);
  const event = await channelB.next((value) => value.type === 'runtime.updated');
  assert.deepEqual(event.payload, { runtime: { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'high' } });
});
