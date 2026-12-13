import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import WebSocket from 'ws';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { registerMachinesHttp } from '../src/machines-http.ts';
import {
  loadRemoteMachinesConfig,
  RemoteMachinesConfigError,
} from '../src/remote-machines.ts';

/**
 * P6 机器目录与远端转发。
 *
 * 断言来自需求：目录只回本机与配置远端且不宣称在线；代理只放行既有业务 API，
 * 拒绝认证/机器目录/路径逃逸；本地 401、Origin、机器不存在都在本机拦下；
 * 本地 Cookie/Authorization/Host 不进入远端；远端 401 最多重登一次；
 * WS 双向透传原协议信封，断开只关两条 socket、不发 abort；
 * 超时、重定向与远端异常都收敛为固定安全文案。
 */

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'local-password-for-tests';
const REMOTE_PASSWORD = 'remote-password-for-tests';
/** 凭据只经该环境变量注入；配置与 DTO 都不出现密码。 */
const REMOTE_ENV = 'PI_REMOTE_TEST_PASSWORD';
const REMOTE_ID = 'remote-1';
/** 远端与本地共用同一个管理员会话 cookie 名。 */
const SESSION_COOKIE_NAME = 'pi_admin_session';
const REMOTE_NAME = '远端实例';

/** 测试夹具兼容补丁：injectWS 的 Sec-WebSocket-Version 归一化（同 realtime 测试）。 */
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

/** 等待条件成立；超时抛错，避免测试静默通过。 */
function waitFor(predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('waitFor timeout'));
      }
    }, 10);
  });
}

/** 取一个刚释放的回环端口，用于模拟「远端不可达」。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 简易消息队列：按条件取消息，其余保留。 */
function createChannel(socket) {
  const queue = [];
  const waiters = [];
  socket.on('message', (data) => {
    const value = JSON.parse(Buffer.from(data).toString('utf8'));
    const index = waiters.findIndex((waiter) => waiter.predicate(value));
    if (index >= 0) waiters.splice(index, 1)[0].settle(value);
    else queue.push(value);
  });
  socket.on('close', () => {
    for (const waiter of waiters.splice(0)) waiter.fail(new Error('websocket closed'));
  });
  return {
    next(predicate = () => true, timeout = 3000) {
      const index = queue.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, settle: resolve, fail: reject };
        const timer = setTimeout(() => {
          const pending = waiters.indexOf(waiter);
          if (pending >= 0) waiters.splice(pending, 1);
          reject(new Error('message timeout'));
        }, timeout);
        waiter.settle = (value) => { clearTimeout(timer); resolve(value); };
        waiter.fail = (error) => { clearTimeout(timer); reject(error); };
        waiters.push(waiter);
      });
    },
  };
}

/**
 * 本地假的远端 Pi Workspace 实例。
 *
 * 真实监听 127.0.0.1 随机端口，用同一套管理员登录路由与 cookie 名；
 * 业务路由只记录收到的请求头与请求体，便于断言不转发本地凭据。
 */
async function startRemote(t, options = {}) {
  const state = {
    logins: 0,
    requests: [],
    wsCommands: [],
    wsOpened: 0,
    wsClosed: 0,
    wsOrigin: null,
    wsCookie: null,
    abortReceived: false,
    token: 'fake-remote-token',
    tokenValid: true,
    rejectAll: false,
    delayMs: 0,
    loginDelayMs: 0,
    redirect: false,
  };
  const app = Fastify({ logger: false, forceCloseConnections: true });
  await app.register(fastifyWebsocket, {
    preClose(done) {
      for (const client of app.websocketServer.clients) client.terminate();
      app.websocketServer.close(done);
    },
  });

  app.post('/api/v1/admin/login', async (request, reply) => {
    state.logins += 1;
    if (state.loginDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.loginDelayMs));
    if (request.body?.password !== REMOTE_PASSWORD) {
      return reply.code(401).send({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid credentials', requestId: request.id } });
    }
    state.token = `remote-token-${state.logins}`;
    state.tokenValid = true;
    reply.header('set-cookie', `${SESSION_COOKIE_NAME}=${state.token}; Path=/; HttpOnly; SameSite=Strict`);
    return { authenticated: true };
  });

  /** 统一记录请求并判断远端自身认证；返回 true 表示已拒绝。 */
  const reject = (request, reply) => {
    state.requests.push({
      method: request.method,
      url: request.url,
      headers: { ...request.headers },
      body: request.body,
    });
    if (state.rejectAll || !state.tokenValid || request.headers.cookie !== `${SESSION_COOKIE_NAME}=${state.token}`) {
      reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required', requestId: request.id } });
      return true;
    }
    return false;
  };

  app.get('/api/v1/projects', async (request, reply) => {
    if (reject(request, reply)) return;
    return {
      projects: [],
      seen: {
        origin: request.headers.origin ?? null,
        cookie: request.headers.cookie ?? null,
        authorization: request.headers.authorization ?? null,
      },
    };
  });

  app.post('/api/v1/projects', async (request, reply) => {
    if (reject(request, reply)) return;
    return reply.code(201).send({ created: true, body: request.body });
  });

  app.get('/api/v1/workspaces/:workspaceId/files/content', async (request, reply) => {
    if (reject(request, reply)) return;
    return { query: request.query };
  });

  app.get('/api/v1/runtime/stats', async (request, reply) => {
    if (reject(request, reply)) return;
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.redirect) return reply.redirect('/api/v1/projects');
    return { stats: { ok: true } };
  });

  app.get('/api/v1/models', async (request, reply) => {
    if (reject(request, reply)) return;
    return reply.code(400).send({
      error: { code: 'INVALID_INPUT', message: 'remote internal detail', requestId: 'remote-request-id' },
    });
  });

  app.get('/api/v1/ws', {
    websocket: true,
    preValidation: async (request, reply) => {
      if (request.headers.origin !== remoteOrigin) {
        reply.code(403).send({ error: { code: 'ORIGIN_FORBIDDEN', message: 'Origin not allowed', requestId: request.id } });
        return;
      }
      if (state.rejectAll || !state.tokenValid || request.headers.cookie !== `${SESSION_COOKIE_NAME}=${state.token}`) {
        reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required', requestId: request.id } });
      }
    },
  }, (socket, request) => {
    state.wsOpened += 1;
    state.wsOrigin = request.headers.origin ?? null;
    state.wsCookie = request.headers.cookie ?? null;
    socket.on('message', (data) => {
      const command = JSON.parse(Buffer.from(data).toString('utf8'));
      state.wsCommands.push(command);
      if (command.type === 'agent.abort') state.abortReceived = true;
      socket.send(JSON.stringify({
        protocolVersion: 1,
        eventId: 'remote-event-1',
        type: 'stream.ack',
        timestamp: 1,
        sequence: 1,
        machineId: 'remote-machine',
        payload: { requestId: command.requestId },
      }));
    });
    socket.on('close', () => { state.wsClosed += 1; });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const remoteOrigin = `http://127.0.0.1:${app.server.address().port}`;
  t.onTestFinished(async () => {
    await app.close();
  });
  return { app, state, origin: remoteOrigin, ...options };
}

/** 本地服务：认证 + 机器路由；返回登录 cookie 与远端夹具。 */
async function setup(t, options = {}) {
  const remote = await startRemote(t, options);
  const base = await mkdtemp(join(tmpdir(), 'pi-machines-'));
  const app = Fastify({ logger: false, forceCloseConnections: true });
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
  const machines = [
    { id: REMOTE_ID, name: REMOTE_NAME, origin: remote.origin, passwordEnv: REMOTE_ENV },
    ...(options.extraMachines ?? []),
  ];
  registerMachinesHttp(app, {
    guard: auth.guard,
    authorize: auth.authorize,
    allowedOrigin: ORIGIN,
    machines,
    requestTimeoutMs: options.requestTimeoutMs ?? 2000,
  });
  await app.ready();
  // 真实 loopback 监听：WS 代理用例用真实 ws 客户端，避免 injectWS 虚拟 duplex 的时序干扰。
  await app.listen({ host: '127.0.0.1', port: 0 });
  normalizeInjectUpgrade(app);

  process.env[REMOTE_ENV] = REMOTE_PASSWORD;
  t.onTestFinished(async () => {
    delete process.env[REMOTE_ENV];
    await app.close();
    await rm(base, { recursive: true, force: true });
  });

  const cookie = await login(app);
  return { app, remote, cookie, base };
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
  const value = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(value, '登录应下发会话 cookie');
  return value.split(';')[0];
}

function proxyGet(app, cookie, path, headers = {}) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/machines/${REMOTE_ID}/proxy/${path}`,
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  });
}

/** 用真实 ws 客户端连接本地代理 WS 路由；返回已打开的连接。 */
async function connectProxyWs(app, cookie, machineId = REMOTE_ID) {
  const { port } = app.server.address();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/machines/${machineId}/proxy/ws`, {
    headers: { origin: ORIGIN, cookie },
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

// ---------------------------------------------------------------------------
// 机器目录
// ---------------------------------------------------------------------------

test('机器目录：未认证 401，认证后只回本机与配置远端且不宣称在线', async (t) => {
  const { app, remote, cookie } = await setup(t);

  const anonymous = await app.inject({ method: 'GET', url: '/api/v1/machines' });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().error.code, 'UNAUTHENTICATED');

  const response = await app.inject({ method: 'GET', url: '/api/v1/machines', headers: { cookie } });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(body, {
    machines: [
      { id: 'local', name: '本机', kind: 'local' },
      { id: REMOTE_ID, name: REMOTE_NAME, kind: 'remote' },
    ],
  });
  // 不探测远端：目录请求不得触达远端。
  assert.equal(remote.state.logins, 0);
  assert.equal(remote.state.requests.length, 0);
});

// ---------------------------------------------------------------------------
// HTTP 代理：本地守卫、路径与凭据边界
// ---------------------------------------------------------------------------

test('代理：未认证 401、机器不存在 404，且都不触达远端', async (t) => {
  const { app, remote, cookie } = await setup(t);

  const anonymous = await proxyGet(app, undefined, 'projects');
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().error.code, 'UNAUTHENTICATED');

  const unknown = await app.inject({
    method: 'GET',
    url: '/api/v1/machines/no-such-machine/proxy/projects',
    headers: { cookie },
  });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().error.code, 'MACHINE_NOT_FOUND');

  const localId = await app.inject({
    method: 'GET',
    url: '/api/v1/machines/local/proxy/projects',
    headers: { cookie },
  });
  assert.equal(localId.statusCode, 404);

  assert.equal(remote.state.requests.length, 0);
  assert.equal(remote.state.logins, 0);
});

test('代理：拒绝路径逃逸、任意 URL、双斜杠、反斜杠与白名单外路径', async (t) => {
  const { app, remote, cookie } = await setup(t);
  const urls = [
    `/api/v1/machines/${REMOTE_ID}/proxy/../../etc/passwd`,
    `/api/v1/machines/${REMOTE_ID}/proxy/%2e%2e/%2e%2e/etc/passwd`,
    `/api/v1/machines/${REMOTE_ID}/proxy/projects//list`,
    `/api/v1/machines/${REMOTE_ID}/proxy/projects%5C..%5Cadmin`,
    `/api/v1/machines/${REMOTE_ID}/proxy/http://evil.example/api/v1/projects`,
    `/api/v1/machines/${REMOTE_ID}/proxy/auth/session`,
    `/api/v1/machines/${REMOTE_ID}/proxy/admin/session`,
    `/api/v1/machines/${REMOTE_ID}/proxy/machines`,
    `/api/v1/machines/${REMOTE_ID}/proxy/projects?x=\\evil`,
  ];
  for (const url of urls) {
    const response = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(
      [400, 403, 404].includes(response.statusCode),
      true,
      `${url} 应以 400/403/404 拒绝，实际 ${response.statusCode}`,
    );
    assert.notEqual(response.json().error?.code, 'UPSTREAM_UNAVAILABLE', `${url} 不应到达远端`);
  }
  assert.equal(remote.state.requests.length, 0);
});

test('代理：GET 转发远端 Cookie 与远端 Origin，不转发本地凭据', async (t) => {
  const { app, remote, cookie } = await setup(t);

  const response = await proxyGet(app, cookie, 'projects', {
    authorization: 'Bearer local-only-token',
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.projects.length, 0);
  // 远端看到的是它自己的 Origin 与自己的会话 Cookie。
  assert.equal(body.seen.origin, remote.origin);
  assert.equal(body.seen.cookie, `${SESSION_COOKIE_NAME}=${remote.state.token}`);
  assert.equal(body.seen.cookie.includes(cookie), false, '不得把本地会话 cookie 转发给远端');
  assert.equal(body.seen.authorization, null, '不得把本地 Authorization 转发给远端');
  // 远端登录响应里的 set-cookie 不回浏览器。
  assert.equal(response.headers['set-cookie'], undefined);
  // 远端只收到一次业务请求，路径与 query 原样。
  assert.equal(remote.state.requests.length, 1);
  assert.equal(remote.state.requests[0].url, '/api/v1/projects');
});

test('代理：写操作先校验本地 Origin，再以远端 Origin 覆盖', async (t) => {
  const { app, remote, cookie } = await setup(t);

  const withoutOrigin = await app.inject({
    method: 'POST',
    url: `/api/v1/machines/${REMOTE_ID}/proxy/projects`,
    headers: { cookie, 'content-type': 'application/json' },
    payload: { name: 'demo', rootPath: '/tmp/demo', authorize: true },
  });
  assert.equal(withoutOrigin.statusCode, 403);
  assert.equal(withoutOrigin.json().error.code, 'ORIGIN_FORBIDDEN');
  assert.equal(remote.state.requests.length, 0, 'Origin 拒绝时不得触达远端');

  const crossOrigin = await app.inject({
    method: 'POST',
    url: `/api/v1/machines/${REMOTE_ID}/proxy/projects`,
    headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
    payload: { name: 'demo' },
  });
  assert.equal(crossOrigin.statusCode, 403);
  assert.equal(remote.state.requests.length, 0);

  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/machines/${REMOTE_ID}/proxy/projects`,
    headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' },
    payload: { name: 'demo', rootPath: '/tmp/demo', authorize: true },
  });
  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json().body, { name: 'demo', rootPath: '/tmp/demo', authorize: true });
  assert.equal(remote.state.requests.length, 1);
  assert.equal(remote.state.requests[0].headers.origin, remote.origin);
});

test('代理：query 原样转发到远端业务路由', async (t) => {
  const { app, remote, cookie } = await setup(t);

  const response = await proxyGet(app, cookie, 'workspaces/ws-1/files/content?path=src%2Fmain.ts');
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().query.path, 'src/main.ts');
  assert.equal(remote.state.requests[0].url, '/api/v1/workspaces/ws-1/files/content?path=src%2Fmain.ts');
});

test('代理：远端 401 时重新登录一次并重放请求', async (t) => {
  const { app, remote, cookie } = await setup(t);
  // 首次登录后使远端会话失效：第一次转发 401，触发一次重登。
  const first = await proxyGet(app, cookie, 'projects');
  assert.equal(first.statusCode, 200);
  assert.equal(remote.state.logins, 1);
  remote.state.tokenValid = false;

  const retried = await proxyGet(app, cookie, 'projects');
  assert.equal(retried.statusCode, 200);
  assert.equal(remote.state.logins, 2, '401 后应重新登录一次');
  assert.equal(retried.json().seen.cookie, `${SESSION_COOKIE_NAME}=${remote.state.token}`);
});

test('代理：并发首次请求共用一次远端登录', async (t) => {
  const { app, remote, cookie } = await setup(t);
  const responses = await Promise.all([
    proxyGet(app, cookie, 'projects'),
    proxyGet(app, cookie, 'projects'),
    proxyGet(app, cookie, 'projects'),
  ]);
  for (const response of responses) assert.equal(response.statusCode, 200);
  assert.equal(remote.state.logins, 1, '并发请求应共用同一次登录');
});

test('代理：远端持续 401 时最多重登一次并回固定 502', async (t) => {
  const { app, remote, cookie } = await setup(t);
  remote.state.rejectAll = true;

  const response = await proxyGet(app, cookie, 'projects');
  assert.equal(response.statusCode, 502);
  const body = response.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(body.error.code, 'UPSTREAM_UNAUTHORIZED');
  assert.equal(body.error.message, 'Remote authentication failed');
  assert.equal(remote.state.logins, 2, '最多刷新一次，不能无限重登');
  const text = JSON.stringify(body);
  for (const marker of ['remote-token', 'Invalid credentials', 'UNAUTHENTICATED']) {
    assert.equal(text.includes(marker), false, `错误响应不得回显 ${marker}`);
  }
});

test('代理：远端重定向与超时都收敛为固定安全文案', async (t) => {
  const { app, remote, cookie } = await setup(t, { requestTimeoutMs: 150 });

  remote.state.redirect = true;
  const redirected = await proxyGet(app, cookie, 'runtime/stats');
  assert.equal(redirected.statusCode, 502);
  assert.equal(redirected.json().error.code, 'UPSTREAM_UNAVAILABLE');

  remote.state.redirect = false;
  remote.state.delayMs = 600;
  const timedOut = await proxyGet(app, cookie, 'runtime/stats');
  assert.equal(timedOut.statusCode, 504);
  assert.equal(timedOut.json().error.code, 'UPSTREAM_TIMEOUT');
  assert.equal(timedOut.json().error.message, 'Remote machine timed out');
});

test('代理：远端不可达回固定 502，不泄露异常原文', async (t) => {
  const closedOrigin = `http://127.0.0.1:${await freePort()}`;
  const { app, cookie } = await setup(t, {
    requestTimeoutMs: 300,
    extraMachines: [{ id: 'closed', name: '不可达', origin: closedOrigin, passwordEnv: REMOTE_ENV }],
  });

  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/machines/closed/proxy/projects',
    headers: { cookie },
  });
  assert.equal(response.statusCode, 502);
  const body = response.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(body.error.code, 'UPSTREAM_UNAVAILABLE');
  assert.equal(body.error.message, 'Remote machine is unavailable');
  const text = JSON.stringify(body);
  for (const marker of ['ECONNREFUSED', '127.0.0.1', 'fetch failed', 'stack']) {
    assert.equal(text.includes(marker), false, `错误响应不得包含 ${marker}`);
  }
});

// ---------------------------------------------------------------------------
// WebSocket 代理
// ---------------------------------------------------------------------------

test('WS 代理：未认证 401、跨源 403、机器不存在 404', async (t) => {
  const { app, cookie } = await setup(t);

  await assert.rejects(
    app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, { headers: { origin: ORIGIN } }),
    /401/,
  );
  await assert.rejects(
    app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, {
      headers: { origin: 'https://evil.example', cookie },
    }),
    /403/,
  );
  await assert.rejects(
    app.injectWS('/api/v1/machines/no-such-machine/proxy/ws', { headers: { origin: ORIGIN, cookie } }),
    /404/,
  );
});

test('代理：上游 4xx 只保留安全 code，文案固定', async (t) => {
  const { app, cookie } = await setup(t);
  const response = await proxyGet(app, cookie, 'models');
  assert.equal(response.statusCode, 400);
  const body = response.json();
  assert.equal(body.error.code, 'INVALID_INPUT');
  assert.equal(body.error.message, 'Remote request failed');
  const text = JSON.stringify(body);
  for (const marker of ['remote internal detail', 'remote-request-id']) {
    assert.equal(text.includes(marker), false, `错误响应不得包含 ${marker}`);
  }
});

test('WS 代理：远端登录延迟时立即订阅不丢命令', async (t) => {
  const { app, remote, cookie } = await setup(t);
  remote.state.loginDelayMs = 200;
  const socket = await app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, {
    headers: { origin: ORIGIN, cookie },
  });
  t.onTestFinished(() => socket.terminate());
  const channel = createChannel(socket);

  const command = { protocolVersion: 1, requestId: 'early', type: 'stream.subscribe', sessionId: 's1' };
  socket.send(JSON.stringify(command));
  const event = await channel.next((value) => value.eventId === 'remote-event-1');
  assert.deepEqual(event.payload, { requestId: 'early' });
  assert.deepEqual(remote.state.wsCommands, [command], '握手期间暂存的命令应按序补发');
});

test('WS 代理：握手期间断开不会遗留远端连接', async (t) => {
  const { app, remote, cookie } = await setup(t);
  remote.state.loginDelayMs = 200;
  const socket = await app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, {
    headers: { origin: ORIGIN, cookie },
  });
  socket.close(1000);

  // 延迟登录完成后建立的远端连接必须被立即收掉，且不转发任何命令。
  await waitFor(() => remote.state.wsClosed >= 1);
  assert.equal(remote.state.wsCommands.length, 0);
  assert.equal(remote.state.abortReceived, false);
});

test('WS 代理：本机 logout 后旧连接不得再控制远端', async (t) => {
  const { app, remote, cookie } = await setup(t);
  const socket = await app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, {
    headers: { origin: ORIGIN, cookie },
  });
  t.onTestFinished(() => socket.terminate());
  const channel = createChannel(socket);

  const first = { protocolVersion: 1, requestId: 'r1', type: 'stream.subscribe', sessionId: 's1' };
  socket.send(JSON.stringify(first));
  await channel.next((value) => value.eventId === 'remote-event-1');
  assert.equal(remote.state.wsCommands.length, 1);

  const logout = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/logout',
    headers: { origin: ORIGIN, cookie },
  });
  assert.equal(logout.statusCode, 200);

  const closed = once(socket, 'close');
  socket.send(JSON.stringify({ ...first, requestId: 'r2' }));
  const [code] = await closed;
  assert.equal(code, 4401);
  assert.equal(remote.state.wsCommands.length, 1, 'logout 后的命令不得转发');
});

test('WS 代理：双向透传原协议信封，使用远端 Origin 与远端 Cookie', async (t) => {
  const { app, remote, cookie } = await setup(t);
  const socket = await app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, {
    headers: { origin: ORIGIN, cookie },
  });
  t.onTestFinished(() => socket.terminate());
  const channel = createChannel(socket);

  const command = { protocolVersion: 1, requestId: 'r1', type: 'stream.subscribe', sessionId: 's1' };
  socket.send(JSON.stringify(command));

  const event = await channel.next((value) => value.eventId === 'remote-event-1');
  assert.equal(event.type, 'stream.ack');
  assert.deepEqual(event.payload, { requestId: 'r1' });
  assert.deepEqual(remote.state.wsCommands, [command], '本机命令应原样到达远端');
  assert.equal(remote.state.wsOrigin, remote.origin);
  assert.equal(remote.state.wsCookie, `${SESSION_COOKIE_NAME}=${remote.state.token}`);
  assert.equal(remote.state.wsCookie.includes(cookie), false);
});

test('WS 代理：远端认证失败或不可达时安全关闭，不回异常文本', async (t) => {
  const closedOrigin = `http://127.0.0.1:${await freePort()}`;
  const { app, remote, cookie } = await setup(t, {
    extraMachines: [{ id: 'closed', name: '不可达', origin: closedOrigin, passwordEnv: REMOTE_ENV }],
  });

  remote.state.rejectAll = true;
  const authFailed = await app.injectWS(`/api/v1/machines/${REMOTE_ID}/proxy/ws`, {
    headers: { origin: ORIGIN, cookie },
  });
  const [authCode, authReason] = await once(authFailed, 'close');
  assert.equal(authCode, 1011);
  assert.equal(authReason.toString(), '');
  assert.equal(remote.state.logins, 2, 'WS 握手 401 最多重登一次');

  const unreachable = await app.injectWS('/api/v1/machines/closed/proxy/ws', {
    headers: { origin: ORIGIN, cookie },
  });
  const [code, reason] = await once(unreachable, 'close');
  assert.equal(code, 1011);
  assert.equal(reason.toString(), '');
});

test('WS 代理：非法命令回固定错误且不转发，断开只关 socket 不发 abort', async (t) => {
  const { app, remote, cookie } = await setup(t);
  // 真实 ws 客户端 + 真实 loopback 监听：本地断开必须能观察到远端 close。
  const socket = await connectProxyWs(app, cookie);
  t.onTestFinished(() => socket.terminate());
  const channel = createChannel(socket);

  socket.send(JSON.stringify({ requestId: 'bad', type: 'stream.subscribe' }));
  const error = await channel.next((value) => value.ok === false);
  assert.equal(error.requestId, 'bad');
  assert.equal(error.error.code, 'INVALID_COMMAND');
  await waitFor(() => remote.state.wsCommands.length === 0);
  assert.equal(remote.state.wsCommands.length, 0, '非法命令不得转发');

  socket.close(1000);
  await waitFor(() => remote.state.wsClosed >= 1);
  assert.equal(remote.state.abortReceived, false, '断开不得向远端发 abort');
  assert.equal(
    remote.state.wsCommands.some((command) => command.type === 'agent.abort'),
    false,
  );
});

// ---------------------------------------------------------------------------
// 配置加载
// ---------------------------------------------------------------------------

/** 临时数据目录；清理前核对路径与前缀。 */
async function withDataDir(t, run) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pi-machines-config-')));
  t.onTestFinished(async () => {
    assert.equal(basename(base).startsWith('pi-machines-config-'), true, `拒绝删除异常目录: ${base}`);
    assert.equal(base.startsWith(`${await realpath(tmpdir())}${sep}`), true);
    await rm(base, { recursive: true, force: true });
  });
  return run(base);
}

async function writeConfig(dataDir, content) {
  await mkdir(dataDir, { recursive: true });
  const file = join(dataDir, 'remote-machines.json');
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

const VALID_CONFIG = {
  version: 1,
  machines: [
    { id: REMOTE_ID, name: REMOTE_NAME, origin: 'https://remote.example', passwordEnv: 'PI_REMOTE_ONE' },
  ],
};

test('配置：缺失文件为空目录，合法配置不含密码字段', async (t) => {
  await withDataDir(t, async (dataDir) => {
    assert.deepEqual(await loadRemoteMachinesConfig(dataDir), []);
    await writeConfig(dataDir, VALID_CONFIG);
    const machines = await loadRemoteMachinesConfig(dataDir);
    assert.deepEqual(machines, VALID_CONFIG.machines);
    // 只允许 passwordEnv 这个键名，绝不含 password 字段。
    assert.deepEqual(Object.keys(machines[0]), ['id', 'name', 'origin', 'passwordEnv']);
  });
});

test('配置：版本、重复 ID、local、越界、未知字段与危险 origin 一律拒绝', async (t) => {
  await withDataDir(t, async (dataDir) => {
    const invalid = [
      { version: 2, machines: [] },
      { version: 1 },
      { version: 1, machines: [VALID_CONFIG.machines[0], VALID_CONFIG.machines[0]] },
      {
        version: 1,
        machines: [{ ...VALID_CONFIG.machines[0], id: 'local' }],
      },
      {
        version: 1,
        machines: Array.from({ length: 9 }, (_, index) => ({
          ...VALID_CONFIG.machines[0],
          id: `remote-${index}`,
        })),
      },
      {
        version: 1,
        machines: [{ ...VALID_CONFIG.machines[0], password: 'literal' }],
      },
      {
        version: 1,
        machines: [{ ...VALID_CONFIG.machines[0], origin: 'http://remote.example' }],
      },
      {
        version: 1,
        machines: [{ ...VALID_CONFIG.machines[0], origin: 'https://user@remote.example' }],
      },
      {
        version: 1,
        machines: [{ ...VALID_CONFIG.machines[0], origin: 'https://remote.example/' }],
      },
      {
        version: 1,
        machines: [{ ...VALID_CONFIG.machines[0], passwordEnv: 'REMOTE_PASSWORD' }],
      },
    ];
    for (const content of invalid) {
      await writeConfig(dataDir, content);
      await assert.rejects(
        loadRemoteMachinesConfig(dataDir),
        (error) => {
          assert.equal(error instanceof RemoteMachinesConfigError, true);
          assert.equal(error.code, 'CONFIG_INVALID');
          assert.equal(error.message, 'Remote machines config is invalid');
          return true;
        },
      );
    }
    // 回环 HTTP 与 HTTPS 都允许。
    await writeConfig(dataDir, {
      version: 1,
      machines: [{ ...VALID_CONFIG.machines[0], origin: 'http://127.0.0.1:3000' }],
    });
    assert.equal((await loadRemoteMachinesConfig(dataDir)).length, 1);
  });
});

test('配置：符号链接文件不可读，错误文案固定且不含路径', async (t) => {
  await withDataDir(t, async (dataDir) => {
    const target = join(dataDir, 'real.json');
    await writeFile(target, JSON.stringify(VALID_CONFIG));
    await symlink(target, join(dataDir, 'remote-machines.json'));
    await assert.rejects(
      loadRemoteMachinesConfig(dataDir),
      (error) => {
        assert.equal(error instanceof RemoteMachinesConfigError, true);
        assert.equal(error.code, 'CONFIG_UNREADABLE');
        assert.equal(error.message, 'Remote machines config is unreadable');
        assert.equal(error.message.includes(dataDir), false);
        return true;
      },
    );
  });
});
