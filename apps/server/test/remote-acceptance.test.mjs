import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'vitest';
import WebSocket from 'ws';
import { initializeAdminCredentials } from '../src/admin-credentials.ts';
import { startFakeProvider } from '../../../e2e/fake-provider.mjs';

/**
 * P6 远程网关生产链路验收：两个真实 `apps/server/src/main.ts` 进程。
 *
 * A 是远端实例（独立数据目录与工作区、模型经既有 `--import` hook 指向本地假 Provider），
 * B 是本机 controller（独立数据目录、不配置模型、只写 `remote-machines.json` 指向 A）。
 * 全程只绑临时 127.0.0.1 端口，只经 B 的机器代理访问 A，不伪造任何 socket 帧。
 *
 * 覆盖需求：
 * 1. B 登录后 `GET /machines` 回本机与配置远端；经代理在 A 建立项目/会话并读到 A 的真实文件，
 *    而 B 本地 `/projects` 仍为空（代理不复制远端资源）。
 * 2. 经 B 的 `proxy/ws` 用真实协议跑通 subscribe/prompt：Provider 收到一次文本、ACK 与流事件往返。
 * 3. 浏览器 socket 断开不 abort 远端 Agent：门控期间断开、重连后收到同一轮终态，Provider 只被调用一次。
 * 4. B 本地 logout 后旧 socket 收到 4401 且新命令不被转发，远端此前启动的执行仍继续到完成。
 */

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../src/main.ts');
const HOOK = join(here, '../../../e2e/provider-hook.mjs');
const PROVIDER = 'deepseek';
const MODEL = 'deepseek-flash';
/** 假 Provider 的占位 Key：不接触任何真实凭据。 */
const PLACEHOLDER_KEY = '{{SECRET_remote_acceptance}}';
/** 远端机器条目：ID 与展示名都来自本用例的临时配置。 */
const REMOTE_ID = 'remote-a';
const REMOTE_NAME = '远端 A 实例';
/** 远端密码只经该环境变量注入 B；配置文件与 DTO 都不出现密码。 */
const REMOTE_PASSWORD_ENV = 'PI_REMOTE_A_PASSWORD';
const FILE_NAME = 'hello.txt';
const FILE_TEXT = 'remote acceptance file\n';
const PROMPT_ONE = 'p6 remote acceptance first prompt';
const PROMPT_TWO = 'p6 remote acceptance second prompt';
const REQUEST_ONE = 'req-remote-one';
const REQUEST_TWO = 'req-remote-two';
const REQUEST_AFTER_LOGOUT = 'req-remote-after-logout';
/** 应用级关闭码：本地会话失效。与 machines-http 的 CLOSE_UNAUTHORIZED 一致。 */
const CLOSE_UNAUTHORIZED = 4401;
/** 文本模型环境变量；B 必须显式清空，保持「无模型 controller」。 */
const MODEL_ENV = [
  'PI_TEXT_MODEL_PROVIDER',
  'PI_TEXT_MODEL_MODEL',
  'PI_TEXT_MODEL_API_KEY',
  'E2E_PROVIDER_BASE_URL',
  'E2E_PROVIDER_MODEL_IDS',
];

/**
 * 同时取若干个互不相同的回环端口：全部监听成功后再统一释放，
 * 避免两次独立取端口返回同一个号。
 */
function freePorts(count) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const ports = [];
    const fail = (error) => {
      for (const server of servers) server.close();
      reject(error);
    };
    const listenNext = () => {
      if (servers.length === count) {
        Promise.all(servers.map((server) => new Promise((done) => server.close(done))))
          .then(() => resolve(ports), reject);
        return;
      }
      const server = createNetServer();
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => {
        servers.push(server);
        ports.push(server.address().port);
        listenNext();
      });
    };
    listenNext();
  });
}

/**
 * 轮询就绪端点，直到真实服务端完成存储迁移并开始监听。
 *
 * 无模型的 controller 按设计 `/ready` 返回 503，所以默认探 `/health`；
 * 远端实例用 `/ready` 额外证明模型配置已生效。
 */
async function waitReady(origin, log, { path = '/health', status = 200, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'unreachable';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}${path}`);
      lastStatus = String(response.status);
      // 只读状态码，正文显式取消，避免悬空连接。
      await response.body?.cancel().catch(() => undefined);
      if (response.status === status) return;
    } catch {
      // 尚未监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待 ${origin}${path} 就绪超时（最后状态 ${lastStatus}）\n${log.join('').slice(-2_000)}`);
}

/** 结束子进程：SIGTERM → 等真实退出 → SIGKILL 兜底。 */
function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      setTimeout(resolve, 1_000);
    }, 15_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/**
 * 启动一个真实 main 子进程。
 *
 * 先清空本机可能存在的模型配置，再按 `env` 注入；`hook` 只给需要假 Provider 的实例开。
 */
function startServer({ port, origin, dataDir, hook = false, env = {} }) {
  const childEnv = {
    ...process.env,
    PI_WORKSPACE_PORT: String(port),
    PI_WORKSPACE_ORIGIN: origin,
    PI_WORKSPACE_DATA_DIR: dataDir,
  };
  for (const key of MODEL_ENV) delete childEnv[key];
  Object.assign(childEnv, env);
  const args = hook ? ['--import', pathToFileURL(HOOK).href, MAIN] : [MAIN];
  const child = spawn(process.execPath, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => { log.push(data); });
  }
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, log, exited };
}

/**
 * 读一次 HTTP 响应：先取 text 再解析，既保证每个 Response 只消费一次，
 * 也让断言失败时能看到原始正文。
 */
async function readJson(response, expectedStatus, label) {
  const text = await response.text();
  assert.equal(response.status, expectedStatus, `${label} 状态码不符：${text}`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} 响应不是 JSON：${text}`, { cause: error });
  }
}

/** 登录并返回会话 cookie。 */
async function login(origin, password) {
  const response = await fetch(`${origin}/api/v1/admin/login`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `登录失败：${text}`);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie;
}

/** 打开经 B 代理的远端实时连接；Origin 与本地 cookie 都由客户端显式携带。 */
function connectProxySocket({ port, machineId, origin, cookie }) {
  const url = `ws://127.0.0.1:${port}/api/v1/machines/${machineId}/proxy/ws`;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { origin, cookie } });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('代理 WebSocket 打开超时'));
    }, 10_000);
    socket.once('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** 简易消息队列：按断言条件取消息，其余留在队列里；同时记录关闭码。 */
function createChannel(socket) {
  const queue = [];
  const waiters = [];
  const closeWaiters = [];
  let closeInfo;
  socket.on('message', (data) => {
    let value;
    try {
      value = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
    } catch {
      return;
    }
    const index = waiters.findIndex((waiter) => waiter.predicate(value));
    if (index >= 0) waiters.splice(index, 1)[0].settle(value);
    else queue.push(value);
  });
  socket.on('close', (code) => {
    closeInfo = { code };
    for (const settle of closeWaiters.splice(0)) settle(closeInfo);
    for (const waiter of waiters.splice(0)) waiter.fail(new Error(`WebSocket 已关闭：${code}`));
  });
  return {
    next(predicate = () => true, timeout = 20_000) {
      const index = queue.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, settle: null, fail: null };
        const timer = setTimeout(() => {
          const pending = waiters.indexOf(waiter);
          if (pending >= 0) waiters.splice(pending, 1);
          reject(new Error('等待 WebSocket 消息超时'));
        }, timeout);
        waiter.settle = (value) => { clearTimeout(timer); resolve(value); };
        waiter.fail = (error) => { clearTimeout(timer); reject(error); };
        waiters.push(waiter);
      });
    },
    /** 等待本端连接被对端关闭，返回关闭码。 */
    waitClose(timeout = 10_000) {
      if (closeInfo) return Promise.resolve(closeInfo);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 WebSocket 关闭超时')), timeout);
        closeWaiters.push((info) => { clearTimeout(timer); resolve(info); });
      });
    },
  };
}

/** 记录本端发出的命令帧，用于证明客户端没有重发 Prompt。 */
function trackOutbound(socket) {
  const frames = [];
  const rawSend = socket.send.bind(socket);
  socket.send = (data) => {
    try { frames.push(JSON.parse(data)); } catch { /* 非 JSON 帧忽略 */ }
    return rawSend(data);
  };
  return frames;
}

/** 关闭本端连接并等待关闭完成。 */
function closeSocket(socket) {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once('close', () => resolve());
    socket.close();
  });
}

/** 轮询会话状态直到到达期望值；超时抛错并带上最后一次响应。 */
async function waitSessionStatus(url, headers, expected, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const body = await readJson(await fetch(url, { headers }), 200, '读取远端会话');
    last = body.session;
    if (last.status === expected) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`远端会话未在超时内变为 ${expected}：${JSON.stringify(last)}`);
}

test('P6 远程网关：真实双实例经代理建资源并跑通实时链路，断线与本地登出不中断远端 Agent', { timeout: 150_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'pi-remote-acceptance-'));
  const remoteDataDir = join(base, 'remote-data');
  const remoteRepo = join(base, 'remote-repo');
  const controllerDataDir = join(base, 'controller-data');
  // 数据目录按其余验收用例的权限收紧；仓库目录放一个真实文件供代理读取。
  await mkdir(remoteRepo, { recursive: true });
  await mkdir(remoteDataDir, { recursive: true, mode: 0o700 });
  await mkdir(controllerDataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(remoteRepo, FILE_NAME), FILE_TEXT);

  const remotePassword = randomBytes(18).toString('base64url');
  const controllerPassword = randomBytes(18).toString('base64url');
  await initializeAdminCredentials(join(remoteDataDir, 'admin.credentials'), remotePassword);
  await initializeAdminCredentials(join(controllerDataDir, 'admin.credentials'), controllerPassword);

  const provider = await startFakeProvider();
  const [remotePort, controllerPort] = await freePorts(2);
  const remoteOrigin = `http://127.0.0.1:${remotePort}`;
  const controllerOrigin = `http://127.0.0.1:${controllerPort}`;

  // controller 的远端目录是启动期只读快照，必须在启动前写好。
  await writeFile(
    join(controllerDataDir, 'remote-machines.json'),
    JSON.stringify({
      version: 1,
      machines: [{ id: REMOTE_ID, name: REMOTE_NAME, origin: remoteOrigin, passwordEnv: REMOTE_PASSWORD_ENV }],
    }),
  );

  const remote = startServer({
    port: remotePort,
    origin: remoteOrigin,
    dataDir: remoteDataDir,
    hook: true,
    env: {
      PI_TEXT_MODEL_PROVIDER: PROVIDER,
      PI_TEXT_MODEL_MODEL: MODEL,
      PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
      E2E_PROVIDER_BASE_URL: provider.url,
    },
  });
  const controller = startServer({
    port: controllerPort,
    origin: controllerOrigin,
    dataDir: controllerDataDir,
    env: { [REMOTE_PASSWORD_ENV]: remotePassword },
  });

  /** 删除前核验 canonical 路径仍是本次临时目录，避免误删。 */
  const cleanupBase = async () => {
    const canonical = await realpath(base).catch(() => undefined);
    // 用例末尾已清理过：onTestFinished 兜底时直接返回，不重复报错。
    if (canonical === undefined) return;
    const tmpRoot = await realpath(tmpdir());
    assert.equal(dirname(canonical), tmpRoot, `拒绝清理非本次临时目录：${canonical}`);
    assert.equal(canonical.startsWith(join(tmpRoot, 'pi-remote-acceptance-')), true);
    await rm(canonical, { recursive: true, force: true });
  };

  let remoteSocket;
  t.onTestFinished(async () => {
    try { remoteSocket?.terminate(); } catch { /* 已关闭 */ }
    await terminate(remote.child);
    await terminate(controller.child);
    await provider.close();
    await cleanupBase();
  });

  await waitReady(remoteOrigin, remote.log, { path: '/ready', status: 200 });
  await waitReady(controllerOrigin, controller.log);

  // 1. controller 登录后看机器目录：本机固定在前，远端来自配置文件。
  const controllerCookie = await login(controllerOrigin, controllerPassword);
  const headers = { origin: controllerOrigin, cookie: controllerCookie, 'content-type': 'application/json' };
  // 只读请求不带 content-type：空 JSON 正文会被 Fastify 的内容解析器判为非法。
  const readHeaders = { origin: controllerOrigin, cookie: controllerCookie, };
  const catalog = await readJson(
    await fetch(`${controllerOrigin}/api/v1/machines`, { headers: readHeaders }),
    200,
    '机器目录',
  );
  assert.deepEqual(catalog.machines, [
    { id: 'local', name: '本机', kind: 'local' },
    { id: REMOTE_ID, name: REMOTE_NAME, kind: 'remote' },
  ]);

  const proxyBase = `${controllerOrigin}/api/v1/machines/${REMOTE_ID}/proxy`;

  // 经 B 代理在 A 建立项目与会话：请求体是真实业务 schema。
  const created = await readJson(
    await fetch(`${proxyBase}/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'remote-acceptance', rootPath: remoteRepo, authorize: true }),
    }),
    201,
    '代理创建项目',
  );
  assert.equal(created.project.name, 'remote-acceptance');
  const workspaceId = created.workspace.id;
  assert.equal(created.workspace.projectId, created.project.id);

  // 代理读 A 的真实目录列表与文件正文。
  const listing = await readJson(
    await fetch(`${proxyBase}/workspaces/${workspaceId}/files`, { headers: readHeaders }),
    200,
    '代理目录列表',
  );
  const entry = listing.entries.find((item) => item.name === FILE_NAME);
  assert.ok(entry, `A 的目录应包含 ${FILE_NAME}：${JSON.stringify(listing.entries)}`);
  assert.equal(entry.kind, 'file');
  const content = await readJson(
    await fetch(`${proxyBase}/workspaces/${workspaceId}/files/content?path=${encodeURIComponent(FILE_NAME)}`, {
      headers: readHeaders,
    }),
    200,
    '代理读取文件',
  );
  assert.equal(content.file.text, FILE_TEXT);

  const session = await readJson(
    await fetch(`${proxyBase}/workspaces/${workspaceId}/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    }),
    201,
    '代理创建会话',
  );
  const sessionId = session.session.id;
  assert.equal(session.session.workspaceId, workspaceId);
  assert.equal(session.session.status, 'idle');

  // 代理不复制远端资源：controller 本地项目列表仍为空。
  const localProjects = await readJson(
    await fetch(`${controllerOrigin}/api/v1/projects`, { headers: readHeaders }),
    200,
    'controller 本地项目',
  );
  assert.deepEqual(localProjects.projects, []);

  // 2. 经代理的实时通道：真实协议信封，Provider 门控期间先断开。
  provider.closeGate();
  remoteSocket = await connectProxySocket({
    port: controllerPort,
    machineId: REMOTE_ID,
    origin: controllerOrigin,
    cookie: controllerCookie,
  });
  let channel = createChannel(remoteSocket);
  const outbound = trackOutbound(remoteSocket);

  remoteSocket.send(JSON.stringify({ protocolVersion: 1, requestId: 'sub-1', type: 'stream.subscribe', sessionId }));
  const subscribed = await channel.next((value) => value.requestId === 'sub-1');
  assert.equal(subscribed.ok, true, `订阅应成功：${JSON.stringify(subscribed)}`);
  assert.equal(subscribed.data.sessionId, sessionId);
  assert.equal(subscribed.data.mode, 'live');
  const firstSequence = subscribed.data.latestSequence;

  remoteSocket.send(JSON.stringify({
    protocolVersion: 1,
    requestId: REQUEST_ONE,
    type: 'agent.prompt',
    sessionId,
    payload: { text: PROMPT_ONE },
  }));

  // Provider 收到请求即证明 Prompt 经两跳到达真实 SDK；门控让它停在流中。
  await provider.waitFor((state) => state.calls.length === 1);
  assert.equal(provider.state.calls[0], PROMPT_ONE);
  const started = await channel.next((value) => value.type === 'agent.started');
  assert.equal(started.payload.requestId, REQUEST_ONE);
  const lastSeenSequence = Math.max(firstSequence, started.sequence);
  assert.equal(typeof lastSeenSequence, 'number');

  // 浏览器 socket 断开：只解绑订阅，不 abort 远端 Agent。
  await closeSocket(remoteSocket);
  assert.equal(provider.state.aborted, 0, '浏览器断开不应 abort 远端 Provider 请求');

  // 新 socket 重连并恢复同一轮状态：Provider 仍只有一次调用。
  remoteSocket = await connectProxySocket({
    port: controllerPort,
    machineId: REMOTE_ID,
    origin: controllerOrigin,
    cookie: controllerCookie,
  });
  channel = createChannel(remoteSocket);
  const outboundAfterReconnect = trackOutbound(remoteSocket);
  remoteSocket.send(JSON.stringify({ protocolVersion: 1, requestId: 'sub-2', type: 'stream.subscribe', sessionId }));
  const resubscribed = await channel.next((value) => value.requestId === 'sub-2');
  assert.equal(resubscribed.ok, true, `重连订阅应成功：${JSON.stringify(resubscribed)}`);
  assert.equal(resubscribed.data.sessionId, sessionId);
  assert.ok(
    resubscribed.data.latestSequence >= lastSeenSequence,
    `重连后的游标不应倒退：${resubscribed.data.latestSequence} < ${lastSeenSequence}`,
  );
  assert.equal(provider.state.calls.length, 1, '重连不得重发 Prompt');

  // 放行后同一轮在新 socket 上继续并收到终态。
  provider.openGate();
  const delta = await channel.next((value) => value.type === 'message.delta');
  assert.equal(delta.payload.requestId, REQUEST_ONE);
  assert.equal(typeof delta.payload.delta, 'string');
  const idle = await channel.next((value) => value.type === 'agent.idle');
  assert.equal(idle.payload.requestId, REQUEST_ONE);
  await provider.waitFor((state) => state.completed === 1);
  assert.equal(provider.state.calls.length, 1, 'Provider 只应被调用一次');
  assert.equal(provider.state.aborted, 0);
  assert.equal(provider.state.delivered[0], `E2E-ECHO ${PROMPT_ONE}`);
  await waitSessionStatus(`${proxyBase}/sessions/${sessionId}`, readHeaders, 'idle');

  // 3. 本地 logout 期间远端执行继续：再跑一轮，登出后旧 socket 4401 且新命令不转发。
  provider.closeGate();
  remoteSocket.send(JSON.stringify({
    protocolVersion: 1,
    requestId: REQUEST_TWO,
    type: 'agent.prompt',
    sessionId,
    payload: { text: PROMPT_TWO },
  }));
  await provider.waitFor((state) => state.calls.length === 2);
  assert.equal(provider.state.calls[1], PROMPT_TWO);

  const logout = await fetch(`${controllerOrigin}/api/v1/admin/logout`, {
    method: 'POST',
    headers: readHeaders,
  });
  assert.equal(logout.status, 200, await logout.text());

  // 旧连接上的新命令不得进入远端：连接先被本地会话复检关闭。
  // 这里发 abort 而不是普通命令：若它被转发就会中断本轮，后面的完整文本断言会失配。
  remoteSocket.send(JSON.stringify({
    protocolVersion: 1,
    requestId: REQUEST_AFTER_LOGOUT,
    type: 'agent.abort',
    sessionId,
    payload: {},
  }));
  const closed = await channel.waitClose();
  assert.equal(closed.code, CLOSE_UNAUTHORIZED, `logout 后旧 socket 应以 4401 关闭，实际 ${closed.code}`);
  assert.equal(provider.state.calls.length, 2, 'logout 后的命令不得被转发');

  // 远端本轮仍继续到完成：没有 abort，Provider 正常写完。
  provider.openGate();
  await provider.waitFor((state) => state.completed === 2);
  assert.equal(provider.state.aborted, 0, '本地 logout 不应 abort 远端 Provider 请求');
  assert.equal(provider.state.calls.length, 2);

  // 重新登录后用新会话经代理确认 A 的会话已回到 idle。
  const renewedCookie = await login(controllerOrigin, controllerPassword);
  const renewedHeaders = { origin: controllerOrigin, cookie: renewedCookie };
  await waitSessionStatus(`${proxyBase}/sessions/${sessionId}`, renewedHeaders, 'idle');
  assert.equal(provider.state.delivered[1], `E2E-ECHO ${PROMPT_TWO}`);

  // 客户端从未重发 Prompt：每条连接各发一次，重连后没有补发。
  assert.equal(
    outbound.filter((value) => value.type === 'agent.prompt').length,
    1,
    '第一个连接应只发一次 agent.prompt',
  );
  assert.deepEqual(
    outboundAfterReconnect.map((value) => value.type),
    ['stream.subscribe', 'agent.prompt', 'agent.abort'],
    '重连后的连接只应发订阅、第二条 Prompt 与登出后的那条命令',
  );

  // 4. SIGTERM 两个实例，退出码为 0。
  remote.child.kill('SIGTERM');
  const remoteExit = await remote.exited;
  assert.equal(remoteExit.code, 0, `远端实例应正常退出：${JSON.stringify(remoteExit)}\n${remote.log.join('').slice(-1_500)}`);
  controller.child.kill('SIGTERM');
  const controllerExit = await controller.exited;
  assert.equal(controllerExit.code, 0, `controller 应正常退出：${JSON.stringify(controllerExit)}\n${controller.log.join('').slice(-1_500)}`);

  // 自有临时目录清理后不应残留。
  await cleanupBase();
  assert.equal(await lstat(base).catch(() => undefined), undefined, '临时目录应已删除');
});
