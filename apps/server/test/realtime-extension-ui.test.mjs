import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerRealtimeHttp } from '../src/realtime.ts';
import { openStorage, projects, sessions, workspaces } from '../src/storage.ts';

const ORIGIN = 'https://workspace.example';
const NOW = 1_700_000_000_000;
const SESSION_ID = 's1';
const PENDING_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const SECRET = 'user-typed-secret-9f3c';

/**
 * 受控扩展 UI 端口：记录转交的响应，并按 requestId/method 模拟桥的接受规则。
 *
 * `pending` 以 sessionId 为键，对应真实桥"一个会话一个待答请求"的语义。
 */
function createFakePort() {
  const state = {
    pending: new Map(),
    responses: [],
    snapshotThrows: false,
  };
  return {
    state,
    snapshot(sessionId) {
      if (state.snapshotThrows) throw new Error('snapshot failed');
      return state.pending.get(sessionId);
    },
    respond(sessionId, response) {
      state.responses.push({ sessionId, response });
      const request = state.pending.get(sessionId);
      if (request === undefined) return false;
      if (request.requestId !== response.requestId || request.method !== response.method) return false;
      state.pending.delete(sessionId);
      return true;
    },
  };
}

function pendingRequest(overrides = {}) {
  return {
    type: 'extension_ui_request',
    requestId: PENDING_ID,
    method: 'input',
    title: 'Enter a value',
    placeholder: 'type here',
    ...overrides,
  };
}

/** 简易消息队列：按断言条件取消息，其余消息留在队列里。 */
function createChannel(socket) {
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
    if (index >= 0) waiters.splice(index, 1)[0].settle(value);
    else queue.push(value);
  });
  socket.on('close', () => { for (const waiter of waiters.splice(0)) waiter.fail(new Error('closed')); });
  return function next(predicate = () => true, timeout = 2000) {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, settle: null, fail: null };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('timeout waiting for websocket message'));
      }, timeout);
      waiter.settle = (value) => { clearTimeout(timer); resolve(value); };
      waiter.fail = (error) => { clearTimeout(timer); reject(error); };
      waiters.push(waiter);
    });
  };
}

/** injectWS 兼容补丁：把 sec-websocket-version 数字归一化为字符串。 */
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

/**
 * 搭建最小实时环境：只注册 /api/v1/ws，直接写入本机机、项目、工作区与会话。
 * 不启动会话 HTTP 与 PTY，定向验证扩展 UI 的鉴权、快照与应答转交流程。
 */
async function setup(t, { extensionUi } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-realtime-extui-'));
  const root = join(base, 'repo');
  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const storage = await openStorage({ dbPath: join(base, 'app.sqlite') });

  const logChunks = [];
  const app = Fastify({
    logger: { level: 'trace', stream: { write: (chunk) => { logChunks.push(String(chunk)); } } },
  });
  await app.register(fastifyWebsocket, {
    preClose(done) {
      for (const client of app.websocketServer.clients) client.terminate();
      app.websocketServer.close(done);
    },
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  await storage.db.insert(projects).values({
    id: 'p1', machineId, name: 'demo', rootPath: canonicalRoot,
    repositoryRoot: null, createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w1', projectId: 'p1', name: 'demo', path: canonicalRoot,
    kind: 'primary', gitBranch: null, createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(sessions).values({
    id: SESSION_ID, workspaceId: 'w1', piSessionId: 'pi-1',
    piSessionFile: join(base, 'pi-1.jsonl'), title: 'demo', status: 'idle',
    modelProvider: null, modelId: null, createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
  });

  const auth = { allowed: true };
  const hub = registerRealtimeHttp(app, {
    db: storage.db,
    machineId,
    authorize: () => auth.allowed,
    allowedOrigin: ORIGIN,
    ...(extensionUi === undefined ? {} : { extensionUi }),
  });
  await app.ready();
  normalizeInjectUpgrade(app);

  const warnings = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => { warnings.push(args.join(' ')); });
  const sockets = [];
  t.onTestFinished(async () => {
    warn.mockRestore();
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* 已关闭 */ }
    }
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  async function connect() {
    const socket = await app.injectWS('/api/v1/ws', { headers: { origin: ORIGIN } });
    sockets.push(socket);
    const received = [];
    socket.on('message', (data) => {
      received.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    });
    return { socket, channel: { next: createChannel(socket) }, received };
  }

  return { app, hub, auth, connect, logChunks, warnings };
}

function command(overrides) {
  return { protocolVersion: 1, ...overrides };
}

test('待答快照进入订阅 ACK，并与 latestSequence 同帧；replay 时同样携带', { timeout: 10_000 }, async (t) => {
  const port = createFakePort();
  const ctx = await setup(t, { extensionUi: port });
  port.state.pending.set(SESSION_ID, pendingRequest());

  // 先写入一条历史事件，让 resume 进入 replay。
  ctx.hub.publish(SESSION_ID, { type: 'agent.started', payload: null });

  const live = await ctx.connect();
  live.socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: SESSION_ID })));
  const liveAck = await live.channel.next((value) => value.requestId === 'sub');
  assert.equal(liveAck.ok, true);
  assert.equal(liveAck.data.mode, 'live');
  assert.equal(liveAck.data.latestSequence, 1);
  assert.deepEqual(liveAck.data.extensionUi, pendingRequest());

  const replay = await ctx.connect();
  replay.socket.send(JSON.stringify(command({
    requestId: 'resume', type: 'stream.resume', sessionId: SESSION_ID, payload: { lastSequence: 0 },
  })));
  const replayAck = await replay.channel.next((value) => value.requestId === 'resume');
  assert.equal(replayAck.ok, true);
  assert.equal(replayAck.data.mode, 'replay');
  assert.equal(replayAck.data.latestSequence, 1);
  assert.deepEqual(replayAck.data.extensionUi, pendingRequest());

  // 端口存在但没有待答请求：字段为 null，客户端据此清空而不是保持旧提示。
  port.state.pending.delete(SESSION_ID);
  live.socket.send(JSON.stringify(command({ requestId: 'sub-empty', type: 'stream.subscribe', sessionId: SESSION_ID })));
  const emptyAck = await live.channel.next((value) => value.requestId === 'sub-empty');
  assert.equal(emptyAck.ok, true);
  assert.equal(emptyAck.data.extensionUi, null);
});

test('未注入端口时 ACK 省略 extensionUi，且 extension.uiRespond 不支持', { timeout: 10_000 }, async (t) => {
  const ctx = await setup(t);
  const { socket, channel } = await ctx.connect();
  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: SESSION_ID })));
  const ack = await channel.next((value) => value.requestId === 'sub');
  assert.equal(ack.ok, true);
  assert.equal('extensionUi' in ack.data, false);

  socket.send(JSON.stringify(command({
    requestId: 'respond',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: SECRET },
  })));
  const result = await channel.next((value) => value.requestId === 'respond');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'UNSUPPORTED_COMMAND');
});

test('有效响应只回 sessionId，值不进入回执、日志、告警或事件流', { timeout: 10_000 }, async (t) => {
  const port = createFakePort();
  const ctx = await setup(t, { extensionUi: port });
  port.state.pending.set(SESSION_ID, pendingRequest());
  const { socket, channel, received } = await ctx.connect();
  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: SESSION_ID })));
  await channel.next((value) => value.requestId === 'sub');

  const payload = { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: SECRET };
  socket.send(JSON.stringify(command({
    requestId: 'respond-ok', type: 'extension.uiRespond', sessionId: SESSION_ID, payload,
  })));
  const ack = await channel.next((value) => value.requestId === 'respond-ok');
  // 回执精确相等：不带 value，也不带端口内部状态。
  assert.deepEqual(ack, { requestId: 'respond-ok', ok: true, data: { sessionId: SESSION_ID } });
  assert.equal(port.state.responses.length, 1);
  assert.deepEqual(port.state.responses[0], { sessionId: SESSION_ID, response: payload });
  assert.equal(port.state.pending.has(SESSION_ID), false, '受理后应结算待答请求');

  // 值不得出现在任何出站帧、日志或告警里。
  assert.equal(received.some((message) => message.includes(SECRET)), false);
  assert.equal(ctx.logChunks.join('').includes(SECRET), false);
  assert.equal(ctx.warnings.join('').includes(SECRET), false);
});

test('非法响应被拒绝且不转交端口，待答请求保持', { timeout: 10_000 }, async (t) => {
  const port = createFakePort();
  const ctx = await setup(t, { extensionUi: port });
  port.state.pending.set(SESSION_ID, pendingRequest());
  const { socket, channel } = await ctx.connect();
  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: SESSION_ID })));
  await channel.next((value) => value.requestId === 'sub');

  socket.send(JSON.stringify(command({
    requestId: 'unknown-field',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: 'ok', extra: true },
  })));
  const unknown = await channel.next((value) => value.requestId === 'unknown-field');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'INVALID_COMMAND');
  assert.equal(unknown.error.message, 'Unknown response field');

  socket.send(JSON.stringify(command({
    requestId: 'bad-shape',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: 42 },
  })));
  const badShape = await channel.next((value) => value.requestId === 'bad-shape');
  assert.equal(badShape.ok, false);
  assert.equal(badShape.error.code, 'INVALID_COMMAND');

  assert.equal(port.state.responses.length, 0);
  assert.equal(port.state.pending.has(SESSION_ID), true);
});

test('过期或不属于该会话的响应返回 STALE，且不改变待答请求', { timeout: 10_000 }, async (t) => {
  const port = createFakePort();
  const ctx = await setup(t, { extensionUi: port });
  port.state.pending.set(SESSION_ID, pendingRequest());
  const { socket, channel } = await ctx.connect();
  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: SESSION_ID })));
  await channel.next((value) => value.requestId === 'sub');

  socket.send(JSON.stringify(command({
    requestId: 'stale-id',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: OTHER_ID, method: 'input', value: 'late' },
  })));
  const staleId = await channel.next((value) => value.requestId === 'stale-id');
  assert.equal(staleId.ok, false);
  assert.equal(staleId.error.code, 'EXTENSION_UI_STALE');
  assert.equal(port.state.pending.has(SESSION_ID), true);

  // 已结算后再回答同样视为过期。
  port.state.pending.delete(SESSION_ID);
  socket.send(JSON.stringify(command({
    requestId: 'stale-settled',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: 'done' },
  })));
  const settled = await channel.next((value) => value.requestId === 'stale-settled');
  assert.equal(settled.ok, false);
  assert.equal(settled.error.code, 'EXTENSION_UI_STALE');
});

test('未订阅该会话的连接不能作答', { timeout: 10_000 }, async (t) => {
  const port = createFakePort();
  const ctx = await setup(t, { extensionUi: port });
  port.state.pending.set(SESSION_ID, pendingRequest());
  const { socket, channel } = await ctx.connect();

  socket.send(JSON.stringify(command({
    requestId: 'not-subscribed',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: 'x' },
  })));
  const result = await channel.next((value) => value.requestId === 'not-subscribed');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'EXTENSION_UI_NOT_SUBSCRIBED');
  assert.equal(port.state.responses.length, 0);
});

test('登录态在订阅后失效时关闭连接，不转交答案', { timeout: 10_000 }, async (t) => {
  const port = createFakePort();
  const ctx = await setup(t, { extensionUi: port });
  port.state.pending.set(SESSION_ID, pendingRequest());
  const { socket, channel } = await ctx.connect();
  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId: SESSION_ID })));
  await channel.next((value) => value.requestId === 'sub');

  ctx.auth.allowed = false;
  const closed = once(socket, 'close');
  socket.send(JSON.stringify(command({
    requestId: 'after-logout',
    type: 'extension.uiRespond',
    sessionId: SESSION_ID,
    payload: { type: 'extension_ui_response', requestId: PENDING_ID, method: 'input', value: 'x' },
  })));
  const [code] = await closed;
  assert.equal(code, 4401);
  assert.equal(port.state.responses.length, 0);
  assert.equal(port.state.pending.has(SESSION_ID), true);
});
