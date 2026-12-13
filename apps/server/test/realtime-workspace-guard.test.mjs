import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { registerRealtimeHttp } from '../src/realtime.ts';
import { machines, openStorage, projects, sessions, workspaces } from '../src/storage.ts';
import { TextExecutionCoordinator } from '../src/text-execution-coordinator.ts';

const ORIGIN = 'https://workspace.example';
const NOW = 1_700_000_000_000;

/** 受控纯文本会话桩：只统计被真正执行的 Prompt 次数。 */
function fakeTextSession() {
  const stats = { prompts: 0 };
  return {
    stats,
    session: {
      async prompt() { stats.prompts += 1; },
      async abort() {},
      subscribe() { return () => {}; },
      async steer() { return 'queued'; },
      async followUp() { return 'queued'; },
      isRunning() { return false; },
      clearQueue() { return 0; },
      getState() { return undefined; },
      dispose() {},
    },
  };
}

/** 简易消息队列：按条件取消息。 */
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
  return function next(predicate = () => true, timeout = 3000) {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, settle: null, fail: null };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('timeout'));
      }, timeout);
      waiter.settle = (v) => { clearTimeout(timer); resolve(v); };
      waiter.fail = (e) => { clearTimeout(timer); reject(e); };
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

test('每次 Prompt 都复检工作区路径，已缓存会话也不能跳过', { timeout: 10_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'pi-ws-guard-'));
  // 目录最先注册，因此最后清理；删除前核对父目录仍是临时目录。
  t.onTestFinished(async () => {
    if (!existsSync(base)) return;
    assert.equal(dirname(realpathSync(base)), realpathSync(tmpdir()));
    await rm(base, { recursive: true, force: true });
  });
  const root = join(base, 'repo');
  const other = join(base, 'other');
  const dataDir = join(base, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(other, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  t.onTestFinished(() => storage.close());

  const app = Fastify({ logger: false });
  t.onTestFinished(async () => { await app.close(); });
  await app.register(fastifyWebsocket, {
    preClose(done) {
      for (const client of app.websocketServer.clients) client.terminate();
      app.websocketServer.close(done);
    },
  });

  const { session, stats } = fakeTextSession();
  registerRealtimeHttp(app, {
    db: storage.db,
    machineId: 'm1',
    authorize: () => true,
    allowedOrigin: ORIGIN,
    createCoordinator: (hub) => new TextExecutionCoordinator({ hub, load: async () => session }),
  });

  await storage.db.insert(machines).values({
    id: 'm1', name: 'local', kind: 'local', createdAt: NOW, lastSeenAt: NOW,
  });
  await storage.db.insert(projects).values({
    id: 'p1', machineId: 'm1', name: 'demo', rootPath: root, repositoryRoot: null,
    createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w1', projectId: 'p1', name: 'demo', path: root, kind: 'primary', gitBranch: null,
    createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(sessions).values({
    id: 's1', workspaceId: 'w1', piSessionId: 'pi1', piSessionFile: join(root, 'x.jsonl'),
    title: 'demo', status: 'idle', modelProvider: null, modelId: null,
    createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
  });

  await app.ready();
  normalizeInjectUpgrade(app);

  const socket = await app.injectWS('/api/v1/ws', { headers: { origin: ORIGIN, cookie: 'pi_admin_session=x' } });
  t.onTestFinished(() => { try { socket.terminate(); } catch { /* 已关闭 */ } });
  const next = createChannel(socket);
  const command = (overrides) => JSON.stringify({ protocolVersion: 1, ...overrides });

  // 第一次 Prompt：路径规范，执行并让协调器缓存该会话。
  socket.send(command({ requestId: 'p1', type: 'agent.prompt', sessionId: 's1', payload: { text: 'hi' } }));
  const first = await next((v) => v.requestId === 'p1');
  assert.equal(first.ok, true);
  assert.equal(first.data.status, 'completed');
  assert.equal(stats.prompts, 1);

  // 事后把授权目录替换为指向别处的符号链接：realpath 不再等于登记路径。
  await rm(root, { recursive: true, force: true });
  await symlink(other, root, 'dir');

  // 第二次 Prompt：会话已被缓存（load 不再调用），仍必须拒绝且不执行。
  socket.send(command({ requestId: 'p2', type: 'agent.prompt', sessionId: 's1', payload: { text: 'again' } }));
  const second = await next((v) => v.requestId === 'p2');
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'WORKSPACE_PATH_CHANGED');
  assert.equal(stats.prompts, 1);
});
