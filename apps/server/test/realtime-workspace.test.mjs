import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine, registerProjectHttp } from '../src/project-http.ts';
import { registerRealtimeHttp } from '../src/realtime.ts';
import { registerSessionHttp } from '../src/session-http.ts';
import { openStorage } from '../src/storage.ts';
import { TerminalService } from '../src/terminal-service.ts';

/**
 * 工作区变更监听的 WebSocket 接线。
 *
 * 断言全部来自契约：
 * - 工作区命令使用独立信封（workspaceId，不收 sessionId），请求必须回填 requestId；
 * - 事件走独立工作区流，序号单调、带 workspaceId、不带 sessionId；
 * - 按连接订阅数有界，断线只解绑订阅；
 * - 异步查库/建立监听之后复检身份，未认证不得订阅。
 */

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 临时存储 + 认证 + 项目/会话/实时路由；返回登记工作区与连接辅助函数。 */
async function setup(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-ws-watch-'));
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
  registerRealtimeHttp(app, {
    db: storage.db,
    machineId,
    authorize: auth.authorize,
    allowedOrigin: ORIGIN,
    ...(options.createTerminalService ? { createTerminalService: options.createTerminalService } : {}),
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

  return { app, base, root, machineId, connect };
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
  return cookie.split(';')[0];
}

/** 登记项目并返回其 primary workspace。 */
async function createWorkspace(app, cookie, rootPath, name = 'demo') {
  const project = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    payload: { name, rootPath, authorize: true },
  });
  assert.equal(project.statusCode, 201, project.body);
  return project.json().workspace;
}

/** 简易消息队列：按条件取消息，其余留在队列中。 */
function createChannel(socket, defaultTimeout = 4000) {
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

async function sendCommand(socket, channel, data) {
  socket.send(JSON.stringify(command(data)));
  return channel.next((value) => value.requestId === data.requestId);
}

/** 归一化 injectWS 的升级头；见 realtime.test.mjs 中同一夹具说明。 */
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

// ── 正常路径 ──────────────────────────────────────────────────────────

test('订阅工作区后收到确认，工作区变更推送独立事件流', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({
    requestId: 'w1',
    type: 'workspace.subscribe',
    workspaceId: workspace.id,
  })));

  const ack = await channel.next((value) => value.requestId === 'w1');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.workspaceId, workspace.id);
  assert.equal(ack.data.mode, 'live');
  assert.equal(ack.data.latestSequence, 0);
  assert.equal(typeof ack.data.epoch, 'string');

  await writeFile(join(ctx.root, 'a.txt'), 'a');
  const event = await channel.next((value) => value.type === 'workspace.changed');
  assert.equal(event.protocolVersion, 1);
  assert.equal(event.workspaceId, workspace.id);
  assert.equal(event.sequence, 1);
  assert.equal(event.machineId, ctx.machineId);
  assert.equal(event.projectId, workspace.projectId);
  assert.match(event.eventId, /^[0-9a-f-]{36}$/);
  assert.equal('sessionId' in event, false, '工作区事件不得携带 sessionId');
  assert.equal(event.payload.reason, 'changed');
  assert.equal(typeof event.payload.revision, 'number');
  assert.equal('path' in event.payload, false, '不得下发单文件路径');
});

test('同一工作区多次变更产生递增的序号与 revision', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  await channel.next((value) => value.requestId === 'w1');

  await writeFile(join(ctx.root, 'a.txt'), 'a');
  const first = await channel.next((value) => value.type === 'workspace.changed');
  // 等第一波事件落定，避免两次写入被合并成一条。
  await new Promise((resolve) => setTimeout(resolve, 400));
  await writeFile(join(ctx.root, 'b.txt'), 'b');
  const second = await channel.next((value) => value.type === 'workspace.changed' && value.sequence > first.sequence);

  assert.equal(second.sequence, first.sequence + 1);
  assert.ok(second.payload.revision > first.payload.revision);
});

test('切走工作区时 workspace.unsubscribe 立即退订，之后不再收到事件', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  await channel.next((value) => value.requestId === 'w1');

  socket.send(JSON.stringify(command({
    requestId: 'w2',
    type: 'workspace.unsubscribe',
    workspaceId: workspace.id,
  })));
  const ack = await channel.next((value) => value.requestId === 'w2');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.unsubscribed, true);

  // 取消订阅后底层监听应被释放；事件流本身不再推送。
  await writeFile(join(ctx.root, 'after-unsub.txt'), 'x');
  await assert.rejects(
    channel.next((value) => value.type === 'workspace.changed', 600),
    /timeout/,
  );
});

test('仍有其他连接订阅时，断线重连按真实游标续传（replay）', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  // 两条连接观察同一工作区：只要还有一条在，监听就不会停，事件继续记录。
  const keeper = await ctx.connect(cookie);
  const keeperChannel = createChannel(keeper);
  keeper.send(JSON.stringify(command({ requestId: 'k1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  await keeperChannel.next((value) => value.requestId === 'k1');

  const first = await ctx.connect(cookie);
  const firstChannel = createChannel(first);
  first.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  const ack = await firstChannel.next((value) => value.requestId === 'w1');

  await writeFile(join(ctx.root, 'a.txt'), 'a');
  const received = await firstChannel.next((value) => value.type === 'workspace.changed');
  first.terminate();

  // 断开期间监听仍在（keeper 还在），因此这段时间的变更被记录。
  await writeFile(join(ctx.root, 'b.txt'), 'b');
  const missed = await keeperChannel.next(
    (value) => value.type === 'workspace.changed' && value.sequence > received.sequence,
  );

  const second = await ctx.connect(cookie);
  const secondChannel = createChannel(second);
  second.send(JSON.stringify(command({
    requestId: 'r1',
    type: 'workspace.resume',
    workspaceId: workspace.id,
    // 真实游标：最后一条已收到的序号，而不是 0。
    payload: { lastSequence: received.sequence, epoch: ack.data.epoch },
  })));
  const resumeAck = await secondChannel.next((value) => value.requestId === 'r1');
  assert.equal(resumeAck.ok, true, JSON.stringify(resumeAck));
  assert.equal(resumeAck.data.mode, 'replay');

  const replayed = await secondChannel.next((value) => value.type === 'workspace.changed');
  assert.equal(replayed.sequence, missed.sequence);
});

test('最后一个订阅者离开后监听停止，离线变更无记录，resume 必须走 snapshot', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const first = await ctx.connect(cookie);
  const firstChannel = createChannel(first);
  first.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  const ack = await firstChannel.next((value) => value.requestId === 'w1');

  await writeFile(join(ctx.root, 'a.txt'), 'a');
  const received = await firstChannel.next((value) => value.type === 'workspace.changed');
  first.terminate();

  // 等清理钩子跑完：最后一个订阅者离开即释放监听并标记失效。
  await new Promise((resolve) => setTimeout(resolve, 300));
  // 离线期间的真实变更没有任何事件记录。
  await writeFile(join(ctx.root, 'offline.txt'), 'offline');
  await new Promise((resolve) => setTimeout(resolve, 300));

  const second = await ctx.connect(cookie);
  const secondChannel = createChannel(second);
  second.send(JSON.stringify(command({
    requestId: 'r1',
    type: 'workspace.resume',
    workspaceId: workspace.id,
    payload: { lastSequence: received.sequence, epoch: ack.data.epoch },
  })));
  const resumeAck = await secondChannel.next((value) => value.requestId === 'r1');
  assert.equal(resumeAck.ok, true, JSON.stringify(resumeAck));
  // 不能因为"没有可回放事件"就宣称客户端已是最新。
  assert.equal(resumeAck.data.mode, 'snapshot');

  const snapshot = await secondChannel.next((value) => value.type === 'workspace.snapshot');
  assert.equal(snapshot.workspaceId, workspace.id);
  assert.equal(snapshot.payload.epoch, resumeAck.data.epoch);
});

test('从未订阅过的工作区直接 resume 也走 snapshot', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({
    requestId: 'r1',
    type: 'workspace.resume',
    workspaceId: workspace.id,
    payload: { lastSequence: 0 },
  })));
  const ack = await channel.next((value) => value.requestId === 'r1');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.mode, 'snapshot');
  const snapshot = await channel.next((value) => value.type === 'workspace.snapshot');
  assert.equal(snapshot.workspaceId, workspace.id);
});

test('重放窗口不足时 workspace.resume 下发 workspace.snapshot', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const first = await ctx.connect(cookie);
  const channel = createChannel(first);
  first.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  await channel.next((value) => value.requestId === 'w1');
  first.terminate();

  // 用不可能存在的 epoch 触发"无法完整重放"。
  const second = await ctx.connect(cookie);
  const secondChannel = createChannel(second);
  second.send(JSON.stringify(command({
    requestId: 'r1',
    type: 'workspace.resume',
    workspaceId: workspace.id,
    payload: { lastSequence: 0, epoch: 'stale-epoch' },
  })));
  const ack = await secondChannel.next((value) => value.requestId === 'r1');
  assert.equal(ack.ok, true);
  assert.equal(ack.data.mode, 'snapshot');

  const snapshot = await secondChannel.next((value) => value.type === 'workspace.snapshot');
  assert.equal(snapshot.workspaceId, workspace.id);
  assert.equal('sessionId' in snapshot, false);
  assert.equal(typeof snapshot.payload.latestSequence, 'number');
});

// ── 无效输入与越权 ────────────────────────────────────────────────────

test('未知或别台机器的工作区返回 RESOURCE_NOT_FOUND，不泄露存在性', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  await createWorkspace(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({
    requestId: 'bad1',
    type: 'workspace.subscribe',
    workspaceId: '2f1c2b1a-0000-4000-8000-000000000000',
  })));
  const ack = await channel.next((value) => value.requestId === 'bad1');
  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, 'RESOURCE_NOT_FOUND');
});

test('工作区命令拒绝 sessionId 与未知字段', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({
    requestId: 'bad2',
    type: 'workspace.subscribe',
    workspaceId: workspace.id,
    sessionId: workspace.id,
  })));
  const withSession = await channel.next((value) => value.requestId === 'bad2');
  assert.equal(withSession.ok, false);
  assert.equal(withSession.error.code, 'INVALID_COMMAND');

  socket.send(JSON.stringify(command({
    requestId: 'bad3',
    type: 'workspace.subscribe',
    workspaceId: workspace.id,
    path: '/etc',
  })));
  const withExtra = await channel.next((value) => value.requestId === 'bad3');
  assert.equal(withExtra.ok, false);
  assert.equal(withExtra.error.code, 'INVALID_COMMAND');
});

test('workspace.resume 缺少 lastSequence 时拒绝', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  socket.send(JSON.stringify(command({
    requestId: 'bad4',
    type: 'workspace.resume',
    workspaceId: workspace.id,
    payload: {},
  })));
  const ack = await channel.next((value) => value.requestId === 'bad4');
  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, 'INVALID_COMMAND');
});

test('未认证连接不能订阅工作区', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  // 先登记一个真实工作区，确保后续断言校验的是鉴权而不是资源不存在。
  await createWorkspace(ctx.app, cookie, ctx.root);
  // 无 cookie 的升级请求在握手阶段即被拒绝。
  await assert.rejects(ctx.connect(undefined), /401/);
  // 跨源同样拒绝。
  await assert.rejects(ctx.connect(cookie, 'https://evil.example'), /403/);
});

// ── 资源有界 ─────────────────────────────────────────────────────────

test('单连接工作区订阅数超限时返回 TOO_MANY_SUBSCRIPTIONS', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);

  const workspaceIds = [];
  for (let index = 0; index < 9; index += 1) {
    const dir = join(ctx.base, `ws${index}`);
    await mkdir(dir, { recursive: true });
    const workspace = await createWorkspace(ctx.app, cookie, dir, `p${index}`);
    workspaceIds.push(workspace.id);
  }

  for (let index = 0; index < 8; index += 1) {
    socket.send(JSON.stringify(command({
      requestId: `ok${index}`,
      type: 'workspace.subscribe',
      workspaceId: workspaceIds[index],
    })));
    const ack = await channel.next((value) => value.requestId === `ok${index}`);
    assert.equal(ack.ok, true, JSON.stringify(ack));
  }

  socket.send(JSON.stringify(command({
    requestId: 'over',
    type: 'workspace.subscribe',
    workspaceId: workspaceIds[8],
  })));
  const ack = await channel.next((value) => value.requestId === 'over');
  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, 'TOO_MANY_SUBSCRIPTIONS');
});
test('断线后释放该连接的工作区订阅，重连可再次订阅', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const first = await ctx.connect(cookie);
  const firstChannel = createChannel(first);
  first.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  await firstChannel.next((value) => value.requestId === 'w1');
  first.terminate();
  // 等清理钩子跑完：最后一个订阅者离开即释放底层监听。
  await new Promise((resolve) => setTimeout(resolve, 200));

  // 重连后同一工作区可再次订阅，且能收到新事件（说明监听已重建而非僵死）。
  const second = await ctx.connect(cookie);
  const secondChannel = createChannel(second);
  second.send(JSON.stringify(command({ requestId: 'w2', type: 'workspace.subscribe', workspaceId: workspace.id })));
  const ack = await secondChannel.next((value) => value.requestId === 'w2');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.mode, 'live');

  await writeFile(join(ctx.root, 'after-reconnect.txt'), 'x');
  const event = await secondChannel.next((value) => value.type === 'workspace.changed');
  assert.equal(event.workspaceId, workspace.id);
});

test('目录数超过上限时订阅返回不可重试的 WORKSPACE_TOO_LARGE', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);
  // 直接在根下建大量子目录，超出默认单工作区目录预算（2000）。
  for (let index = 0; index < 2100; index += 1) {
    await mkdir(join(ctx.root, `d${index}`));
  }

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket, 20000);
  socket.send(JSON.stringify(command({ requestId: 'big', type: 'workspace.subscribe', workspaceId: workspace.id })));
  const ack = await channel.next((value) => value.requestId === 'big', 20000);
  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, 'WORKSPACE_TOO_LARGE');
  assert.equal(ack.error.retryable, false);
});

// ── 源码复核补充：订阅计数与监听重建 ──────────────────────────────────

test('同一连接重复订阅同一工作区后断线，观察者计数仍能归零', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const first = await ctx.connect(cookie);
  const channel = createChannel(first);
  // 同一条连接对同一工作区订阅两次：观察者计数必须按连接计，不能按命令计。
  for (const requestId of ['w1', 'w2']) {
    first.send(JSON.stringify(command({ requestId, type: 'workspace.subscribe', workspaceId: workspace.id })));
    const ack = await channel.next((value) => value.requestId === requestId);
    assert.equal(ack.ok, true, JSON.stringify(ack));
  }

  await writeFile(join(ctx.root, 'a.txt'), 'a');
  const received = await channel.next((value) => value.type === 'workspace.changed');
  first.terminate();
  await new Promise((resolve) => setTimeout(resolve, 300));

  // 若计数被加了两遍却只减一遍，监听不会释放，resume 会错误地走 replay。
  await writeFile(join(ctx.root, 'offline.txt'), 'offline');
  await new Promise((resolve) => setTimeout(resolve, 300));

  const second = await ctx.connect(cookie);
  const secondChannel = createChannel(second);
  second.send(JSON.stringify(command({
    requestId: 'r1',
    type: 'workspace.resume',
    workspaceId: workspace.id,
    payload: { lastSequence: received.sequence, epoch: received.epoch ?? undefined },
  })));
  const ack = await secondChannel.next((value) => value.requestId === 'r1');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.mode, 'snapshot', '断线后必须整体重取');
});

test('根被替换导致监听停止后，重新订阅会重建监听而不是复用失效缓存', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root);

  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  socket.send(JSON.stringify(command({ requestId: 'w1', type: 'workspace.subscribe', workspaceId: workspace.id })));
  await channel.next((value) => value.requestId === 'w1');

  // 根整体改名，再在原位置建同名目录：监听会收到 root-changed 并停止。
  await rename(ctx.root, `${ctx.root}-moved`);
  await mkdir(ctx.root);
  await channel.next((value) => value.type === 'workspace.changed' && value.payload.reason === 'root-changed');

  // 重新订阅：缓存的 unsubscribe 已对应已停止的监听，必须重建而非复用。
  socket.send(JSON.stringify(command({ requestId: 'w2', type: 'workspace.subscribe', workspaceId: workspace.id })));
  const ack = await channel.next((value) => value.requestId === 'w2');
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.mode, 'live');

  // 新根上的改动应能再次收到，证明监听真的重建了。
  await writeFile(join(ctx.root, 'after-rebuild.txt'), 'x');
  const event = await channel.next(
    (value) => value.type === 'workspace.changed' && value.payload.reason === 'changed',
  );
  assert.equal(event.workspaceId, workspace.id);
});

test('terminal.* 经同一 WebSocket 创建 PTY、输入、resize、断线重连回放与显式关闭', async (t) => {
  const terminalService = new TerminalService({ shell: '/bin/sh' });
  const ctx = await setup(t, { createTerminalService: () => terminalService });
  const cookie = await login(ctx.app);
  const workspace = await createWorkspace(ctx.app, cookie, ctx.root, 'terminal-e2e');

  const firstSocket = await ctx.connect(cookie);
  const firstChannel = createChannel(firstSocket);
  const created = await sendCommand(firstSocket, firstChannel, {
    requestId: 'terminal-create',
    type: 'terminal.create',
    workspaceId: workspace.id,
    payload: { cols: 90, rows: 30 },
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.data.descriptor.workspaceId, workspace.id);
  assert.equal(created.data.descriptor.cols, 90);
  assert.equal(created.data.descriptor.rows, 30);
  assert.equal('cwd' in created.data.descriptor, false);
  assert.equal('pid' in created.data.descriptor, false);
  const terminalId = created.data.descriptor.terminalId;

  const readyOutput = firstChannel.next((value) => value.type === 'terminal.output'
    && value.terminalId === terminalId && value.payload.data.includes('P3_READY'));
  const input = await sendCommand(firstSocket, firstChannel, {
    requestId: 'terminal-input',
    type: 'terminal.input',
    workspaceId: workspace.id,
    terminalId,
    payload: { data: "printf 'P3_READY\\n'; while :; do printf 'P3_TICK\\n'; sleep 0.05; done\n" },
  });
  assert.equal(input.ok, true, JSON.stringify(input));
  assert.ok(input.data.bytes > 0);
  const ready = await readyOutput;

  const resize = await sendCommand(firstSocket, firstChannel, {
    requestId: 'terminal-resize',
    type: 'terminal.resize',
    workspaceId: workspace.id,
    terminalId,
    payload: { cols: 100, rows: 40 },
  });
  assert.deepEqual(resize.data, { terminalId, cols: 100, rows: 40 });

  const detached = await sendCommand(firstSocket, firstChannel, {
    requestId: 'terminal-detach',
    type: 'terminal.detach',
    workspaceId: workspace.id,
    terminalId,
  });
  assert.equal(detached.data.detached, true);
  firstSocket.close(1000, 'detach-test');
  await new Promise((resolve) => setTimeout(resolve, 100));

  const secondSocket = await ctx.connect(cookie);
  const secondChannel = createChannel(secondSocket);
  const list = await sendCommand(secondSocket, secondChannel, {
    requestId: 'terminal-list',
    type: 'terminal.list',
    workspaceId: workspace.id,
    payload: {},
  });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.data.terminals.length, 1);
  assert.equal(list.data.terminals[0].terminalId, terminalId);
  assert.equal(list.data.terminals[0].status, 'running', '断线不能结束 PTY');

  const replay = secondChannel.next((value) => value.type === 'terminal.output'
    && value.terminalId === terminalId && value.sequence > ready.sequence);
  const attached = await sendCommand(secondSocket, secondChannel, {
    requestId: 'terminal-attach',
    type: 'terminal.attach',
    workspaceId: workspace.id,
    terminalId,
    payload: { afterSequence: ready.sequence },
  });
  assert.equal(attached.ok, true, JSON.stringify(attached));
  assert.equal(attached.data.descriptor.terminalId, terminalId);
  assert.ok(attached.data.latestSequence >= ready.sequence);
  const replayed = await replay;
  assert.match(replayed.payload.data, /P3_TICK/);

  const closeAck = await sendCommand(secondSocket, secondChannel, {
    requestId: 'terminal-close',
    type: 'terminal.close',
    workspaceId: workspace.id,
    terminalId,
    payload: {},
  });
  assert.equal(closeAck.ok, true, JSON.stringify(closeAck));
  assert.equal(closeAck.data.closed, true);
  const exited = await secondChannel.next((value) => value.type === 'terminal.exit' && value.terminalId === terminalId);
  assert.equal(exited.payload.signal, null);
  assert.equal(terminalService.size, 0);
});

test('terminal commands require an authorized local workspace', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx.app);
  const socket = await ctx.connect(cookie);
  const channel = createChannel(socket);
  const reply = await sendCommand(socket, channel, {
    requestId: 'terminal-not-found',
    type: 'terminal.list',
    workspaceId: 'unknown-workspace',
    payload: {},
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'RESOURCE_NOT_FOUND');
});
