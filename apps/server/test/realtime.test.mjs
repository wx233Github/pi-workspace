import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine, registerProjectHttp } from '../src/project-http.ts';
import { registerRealtimeHttp } from '../src/realtime.ts';
import { registerSessionHttp } from '../src/session-http.ts';
import { machines, openStorage, projects, sessions, workspaces } from '../src/storage.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 搭建临时存储 + 认证 + 项目/会话/实时路由，返回可复用的句柄。 */
async function setup(t, { journalCapacity } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-realtime-'));
  const root = join(base, 'repo');
  const dataDir = join(base, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  // 插件必须先于所有路由加载，才能拦截升级请求。
  // 注入式连接没有真实 TCP 关闭握手，自定义 preClose 直接 terminate，避免 30s 关闭计时器。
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
    authorize: auth.authorize,
    allowedOrigin: ORIGIN,
    journalCapacity,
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

  /** 用有效 cookie 与精确 Origin 建立 WebSocket 连接。 */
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

/** 简易消息队列：按断言条件取消息，其余消息留在队列里。 */
function createChannel(socket, defaultTimeout = 2000) {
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

function command(overrides) {
  return { protocolVersion: 1, ...overrides };
}

/**
 * 测试夹具兼容补丁：@fastify/websocket 11.3.7 的 injectWS 把
 * Sec-WebSocket-Version 写成数字 13，而 ws 8.23 要求字符串 '13'，
 * 导致插件自带的 injectWS 用例也返回 400。真实 HTTP 解析器给出的是字符串，
 * 生产路径不受影响；这里仅在测试夹具里归一化该头，以便使用 injectWS。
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

test('未认证、缺失 Origin 或跨源升级都被拒绝', async (t) => {
  const ctx = await setup(t);

  await assert.rejects(ctx.connect(undefined), /401/);
  const cookie = await login(ctx.app);
  await assert.rejects(ctx.connect(cookie, 'https://evil.example'), /403/);

  const noOrigin = ctx.app.injectWS('/api/v1/ws', { headers: { cookie } });
  await assert.rejects(noOrigin, /403/);
});

test('授权连接订阅后按序收到该会话事件', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'r1', type: 'stream.subscribe', sessionId })));
  const ack = await channel.next((value) => value.requestId === 'r1');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.sessionId, sessionId);
  assert.equal(ack.data.mode, 'live');
  assert.equal(ack.data.latestSequence, 0);

  ctx.hub.publish(sessionId, { type: 'message.delta', payload: { text: 'hello' } });
  const event = await channel.next((value) => value.type === 'message.delta');
  assert.equal(event.protocolVersion, 1);
  assert.equal(event.sequence, 1);
  assert.equal(event.sessionId, sessionId);
  assert.equal(event.machineId, ctx.machineId);
  assert.match(event.eventId, /^[0-9a-f-]{36}$/);
  assert.equal(typeof event.timestamp, 'number');
  assert.deepEqual(event.payload, { text: 'hello' });
});

test('断线后 stream.resume 从 lastSequence 续传且不漏不重', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  ctx.hub.publish(sessionId, { type: 'agent.started', payload: null });
  ctx.hub.publish(sessionId, { type: 'message.delta', payload: { text: 'a' } });
  ctx.hub.publish(sessionId, { type: 'message.completed', payload: { text: 'a' } });

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({
    requestId: 'resume-1', type: 'stream.resume', sessionId, payload: { lastSequence: 1 },
  })));

  const ack = await channel.next((value) => value.requestId === 'resume-1');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.mode, 'replay');
  assert.equal(ack.data.latestSequence, 3);

  const replayed = [
    (await channel.next((value) => value.type === 'message.delta')).sequence,
    (await channel.next((value) => value.type === 'message.completed')).sequence,
  ];
  assert.deepEqual(replayed, [2, 3]);

  ctx.hub.publish(sessionId, { type: 'agent.idle', payload: null });
  const live = await channel.next((value) => value.type === 'agent.idle');
  assert.equal(live.sequence, 4);
});

test('日志超窗或纪元不符时发送 runtime.snapshot 并从当前游标续推', async (t) => {
  const ctx = await setup(t, { journalCapacity: 2 });
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  ctx.hub.publish(sessionId, { type: 'message.delta', payload: { text: '1' } });
  ctx.hub.publish(sessionId, { type: 'message.delta', payload: { text: '2' } });
  ctx.hub.publish(sessionId, { type: 'message.delta', payload: { text: '3' } });

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({
    requestId: 'resume-old', type: 'stream.resume', sessionId, payload: { lastSequence: 0 },
  })));

  const ack = await channel.next((value) => value.requestId === 'resume-old');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.mode, 'snapshot');
  assert.equal(ack.data.latestSequence, 3);

  const snapshot = await channel.next((value) => value.type === 'runtime.snapshot');
  assert.equal(snapshot.sequence, 3);
  assert.equal(snapshot.sessionId, sessionId);
  assert.equal(snapshot.payload.session.id, sessionId);
  assert.equal(snapshot.payload.latestSequence, 3);
  assert.equal(snapshot.payload.snapshotUrl, `/api/v1/sessions/${sessionId}/snapshot`);

  ctx.hub.publish(sessionId, { type: 'agent.idle', payload: null });
  const live = await channel.next((value) => value.type === 'agent.idle');
  assert.equal(live.sequence, 4);
});

test('携带过期纪元的 resume 也回退到快照', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  ctx.hub.publish(sessionId, { type: 'agent.started', payload: null });

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({
    requestId: 'resume-epoch',
    type: 'stream.resume',
    sessionId,
    payload: { lastSequence: 1, epoch: 'stale-epoch' },
  })));

  const ack = await channel.next((value) => value.requestId === 'resume-epoch');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.mode, 'snapshot');
  const snapshot = await channel.next((value) => value.type === 'runtime.snapshot');
  assert.equal(snapshot.payload.latestSequence, 1);
});

test('无法订阅其他机器的会话，返回统一 404 且不泄露存在性', async (t) => {
  const ctx = await setup(t);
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
  socket.send(JSON.stringify(command({ requestId: 'forbidden', type: 'stream.subscribe', sessionId: 's-other' })));
  const ack = await channel.next((value) => value.requestId === 'forbidden');
  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, 'RESOURCE_NOT_FOUND');
});

test('非法命令与未知字段被拒绝，且不影响后续合法命令', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({ requestId: 'bad-type', type: 'agent.prompt', sessionId })));
  assert.equal((await channel.next((value) => value.requestId === 'bad-type')).error.code, 'UNSUPPORTED_COMMAND');

  socket.send(JSON.stringify({ requestId: 'no-version', type: 'stream.subscribe', sessionId }));
  assert.equal((await channel.next((value) => value.requestId === 'no-version')).error.code, 'UNSUPPORTED_PROTOCOL_VERSION');

  socket.send(JSON.stringify(command({ requestId: 'extra-field', type: 'stream.subscribe', sessionId, extra: true })));
  assert.equal((await channel.next((value) => value.requestId === 'extra-field')).error.code, 'INVALID_COMMAND');

  socket.send(JSON.stringify(command({ requestId: 'no-sequence', type: 'stream.resume', sessionId })));
  assert.equal((await channel.next((value) => value.requestId === 'no-sequence')).error.code, 'INVALID_COMMAND');

  socket.send(JSON.stringify(command({ requestId: 'good', type: 'stream.subscribe', sessionId })));
  assert.equal((await channel.next((value) => value.requestId === 'good')).ok, true);
});

test('会话被注销后不再向该连接发送异步结果', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const sessionId = await createSessionId(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);

  const logout = await ctx.app.inject({
    method: 'POST', url: '/api/v1/admin/logout', headers: { origin: ORIGIN, cookie },
  });
  assert.equal(logout.statusCode, 200);

  const closed = once(socket, 'close');
  socket.send(JSON.stringify(command({ requestId: 'after-logout', type: 'stream.subscribe', sessionId })));
  const [code] = await closed;
  assert.equal(code, 4401);
});
