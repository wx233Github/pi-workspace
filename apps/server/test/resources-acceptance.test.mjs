import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'vitest';
import { initializeAdminCredentials } from '../src/admin-credentials.ts';
import { startFakeProvider } from '../../../e2e/fake-provider.mjs';

/**
 * P4 生态生产链路验收：真实 `apps/server/src/main.ts` 子进程 + 真实 Pi SDK +
 * 真实 WebSocket，模型请求只经既有 `--import` hook 指向本地假 Provider。
 *
 * 只验证一条端到端链路：
 * 1. 应用自有 Skills 目录里的技能进入真实系统提示，Provider 收到的请求可证明；
 * 2. 应用自有 Extensions 配置加载真实扩展，扩展在 `before_agent_start` 发起普通
 *    confirm；确认前 Provider 收不到任何请求（运行确实被挡住）；
 * 3. 应用自有 MCP 配置完成真实 HTTP 握手（initialize + tools/list），
 *    真实 Provider 请求里能看到以 `mcp__<server>__<tool>` 命名的工具；
 * 4. 确认待答期间断开并重连真实 WebSocket，订阅 ACK 的 `extensionUi` 快照仍带回
 *    同一个待答请求；在新连接上回答后，同一个本地 Prompt 继续执行并完成，
 *    Provider 只收到一次该 Prompt，客户端也不重发 `agent.prompt`。
 *
 * MCP 只验证握手与工具暴露：既有假 Provider 的工具调用名固定为 `e2e_probe`，
 * 无法复用为对 MCP 工具的真实调用，因此不伪造工具调用结果。
 */

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../src/main.ts');
const HOOK = join(here, '../../../e2e/provider-hook.mjs');
const PROVIDER = 'deepseek';
const MODEL = 'deepseek-flash';
/** 本地假 Provider 的占位 Key：不接触任何真实凭据。 */
const PLACEHOLDER_KEY = '{{SECRET_resources_e2e}}';
const SKILL_NAME = 'acceptance-skill';
const SKILL_DESCRIPTION = 'acceptance fixture skill for P4 resources';
const SKILL_BODY = 'ACCEPTANCE-SKILL-BODY';
const MCP_SERVER = 'echo';
const MCP_TOOL_NAME = `mcp__${MCP_SERVER}__echo`;
const CONFIRM_TITLE = 'P4 resources acceptance';
const CONFIRM_MESSAGE = 'Continue with the local prompt?';
const PROMPT = 'run the acceptance local prompt';

/** 取一个可用端口，取到后立即释放。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 轮询就绪端点，直到真实服务端完成存储迁移与模型配置。 */
async function waitReady(origin, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/ready`);
      if (response.status === 200) return;
    } catch {
      // 尚未监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('等待服务端就绪超时');
}

/** 结束子进程：SIGTERM → 等真实退出 → SIGKILL 兜底。 */
function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      setTimeout(resolve, 1_000);
    }, 8_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/** 登录并返回会话 cookie。 */
async function login(origin, password) {
  const response = await fetch(`${origin}/api/v1/admin/login`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie;
}

/** 简易消息队列：按断言条件取消息，其余留在队列里。 */
function createChannel(socket) {
  const queue = [];
  const waiters = [];
  socket.addEventListener('message', (event) => {
    let value;
    try {
      value = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    } catch {
      return;
    }
    const index = waiters.findIndex((waiter) => waiter.predicate(value));
    if (index >= 0) waiters.splice(index, 1)[0].settle(value);
    else queue.push(value);
  });
  return function next(predicate = () => true, timeout = 20_000) {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, settle: null };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('timeout waiting for websocket message'));
      }, timeout);
      waiter.settle = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      waiters.push(waiter);
    });
  };
}

/** 打开真实 WebSocket：Origin 与登录 cookie 都必须由客户端显式携带。 */
function connect(origin, cookie) {
  const url = `${origin.replace('http', 'ws')}/api/v1/ws`;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { origin, cookie } });
    const timer = setTimeout(() => reject(new Error('websocket open timeout')), 10_000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(socket);
    }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('websocket error'));
    }, { once: true });
  });
}

function command(overrides) {
  return { protocolVersion: 1, ...overrides };
}

/**
 * 本地假 MCP Streamable HTTP 服务：只实现握手与工具列表（echo 工具仅暴露、不调用）。
 *
 * 记录收到的 JSON-RPC 方法，供断言真实客户端确实完成 `initialize` 与 `tools/list`。
 */
async function startFakeMcp(t) {
  const state = { methods: [] };
  const server = createHttpServer(async (req, res) => {
    if (req.method === 'GET' || req.method === 'DELETE') {
      res.writeHead(req.method === 'DELETE' ? 200 : 405);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    let raw = '';
    for await (const part of req) raw += part;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const method = message?.method;
    state.methods.push(method);
    const reply = (result) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    };
    if (method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'acceptance' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'acceptance-echo', version: '1.0.0' },
        },
      }));
      return;
    }
    if (method === 'tools/list') {
      reply({
        tools: [{
          name: 'echo',
          description: 'Echo text back',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
          },
        }],
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.onTestFinished(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, state };
}

/** 关闭真实 WebSocket 并等待对端确认关闭。 */
function closeSocket(socket) {
  if (socket.readyState === 3) return Promise.resolve();
  return new Promise((resolve) => {
    socket.addEventListener('close', () => resolve(), { once: true });
    socket.close();
  });
}

test('生产 main：扩展确认经真实 WebSocket 放行本地 Prompt，Provider 收到应用技能与扩展标记', { timeout: 90_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'pi-resources-acceptance-'));
  const dataDir = join(base, 'data');
  const repoDir = join(base, 'repo');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(repoDir, { recursive: true });

  const password = randomBytes(18).toString('base64url');
  await initializeAdminCredentials(join(dataDir, 'admin.credentials'), password);

  // 应用自有 Skills 与 Extensions 夹具，全部位于本次临时数据目录内。
  const skillDir = join(dataDir, 'pi-agent', 'skills', SKILL_NAME);
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, 'SKILL.md');
  await writeFile(
    skillFile,
    `---\nname: ${SKILL_NAME}\ndescription: ${SKILL_DESCRIPTION}\n---\n\n${SKILL_BODY}\n`,
  );
  const extensionsDir = join(dataDir, 'pi-agent', 'extensions');
  await mkdir(extensionsDir, { recursive: true });
  await writeFile(join(extensionsDir, 'confirm.ts'), `/**
 * P4 验收扩展：在 before_agent_start 里发起一次普通确认。
 * 未确认时抛出，运行不得继续；确认后只追加一个可断言的系统提示标记。
 */
export default function acceptanceConfirm(pi) {
  pi.on('before_agent_start', async (event, ctx) => {
    const confirmed = await ctx.ui.confirm(${JSON.stringify(CONFIRM_TITLE)}, ${JSON.stringify(CONFIRM_MESSAGE)});
    if (!confirmed) throw new Error('acceptance confirm declined');
    return { systemPrompt: \`\${event.systemPrompt}\\n\\nE2E_EXTENSION_CONFIRMED\` };
  });
}
`);
  const mcp = await startFakeMcp(t);
  await writeFile(
    join(dataDir, 'pi-agent', 'workspace-resources.json'),
    JSON.stringify({
      extensions: ['confirm.ts'],
      mcpServers: { [MCP_SERVER]: { url: mcp.url } },
    }),
  );

  const provider = await startFakeProvider();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const serverLog = [];
  const server = spawn(process.execPath, ['--import', pathToFileURL(HOOK).href, MAIN], {
    env: {
      ...process.env,
      PI_WORKSPACE_PORT: String(port),
      PI_WORKSPACE_ORIGIN: origin,
      PI_WORKSPACE_DATA_DIR: dataDir,
      PI_TEXT_MODEL_PROVIDER: PROVIDER,
      PI_TEXT_MODEL_MODEL: MODEL,
      PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
      E2E_PROVIDER_BASE_URL: provider.url,
      E2E_PROVIDER_MODEL_IDS: JSON.stringify([MODEL]),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [server.stdout, server.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => { serverLog.push(data); });
  }
  let socket;
  t.onTestFinished(async () => {
    try { socket?.close(); } catch { /* 已关闭 */ }
    await terminate(server);
    await provider.close();
    // 删除前核验：canonical 路径仍在系统临时目录内，且名称带本次前缀。
    const canonical = await realpath(base);
    const tmpRoot = await realpath(tmpdir());
    assert.equal(dirname(canonical), tmpRoot, `拒绝清理非本次临时目录：${canonical}`);
    assert.equal(canonical.startsWith(join(tmpRoot, 'pi-resources-acceptance-')), true);
    await rm(canonical, { recursive: true, force: true });
  });

  try {
    await waitReady(origin);
  } catch (error) {
    throw new Error(
      `${error.message}\n--- server log ---\n${serverLog.join('').slice(-3_000)}`,
      { cause: error },
    );
  }
  const cookie = await login(origin, password);

  // 资源清单：未认证 401；认证后只返回 id/kind（扩展、MCP、技能），不带 URL、路径或 header。
  const anonymousCatalog = await fetch(`${origin}/api/v1/resources`);
  assert.equal(anonymousCatalog.status, 401);
  const catalogResponse = await fetch(`${origin}/api/v1/resources`, { headers: { origin, cookie } });
  assert.equal(catalogResponse.status, 200);
  assert.deepEqual(await catalogResponse.json(), {
    resources: [
      { id: 'confirm', kind: 'extension' },
      { id: MCP_SERVER, kind: 'mcp' },
      { id: SKILL_NAME, kind: 'skill' },
    ],
  });

  const headers = { origin, cookie, 'content-type': 'application/json' };
  const project = await fetch(`${origin}/api/v1/projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'acceptance', rootPath: repoDir, authorize: true }),
  });
  const projectBody = await project.text();
  assert.equal(project.status, 201, projectBody);
  const { workspace } = JSON.parse(projectBody);
  const created = await fetch(`${origin}/api/v1/workspaces/${workspace.id}/sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody);
  const sessionId = JSON.parse(createdBody).session.id;

  socket = await connect(origin, cookie);
  let next = createChannel(socket);
  // 直接记录本端发出的命令帧，用于证明客户端没有重发 Prompt。
  const outbound = [];
  const track = (target) => {
    const rawSend = target.send.bind(target);
    target.send = (data) => {
      try { outbound.push(JSON.parse(data)); } catch { /* 非 JSON 帧忽略 */ }
      return rawSend(data);
    };
  };
  track(socket);

  socket.send(JSON.stringify(command({ requestId: 'sub', type: 'stream.subscribe', sessionId })));
  const subscribed = await next((value) => value.requestId === 'sub');
  assert.equal(subscribed.ok, true);

  socket.send(JSON.stringify(command({
    requestId: 'p1', type: 'agent.prompt', sessionId, payload: { text: PROMPT },
  })));

  // 扩展的普通确认先到达；此时 Provider 还没收到任何请求，说明运行确实被挡住。
  const requestEvent = await next((value) => value.type === 'extension.uiRequest');
  const request = requestEvent.payload;
  assert.equal(request.type, 'extension_ui_request');
  assert.equal(request.method, 'confirm');
  assert.equal(request.title, CONFIRM_TITLE);
  assert.equal(request.message, CONFIRM_MESSAGE);
  assert.equal(provider.state.calls.length, 0, '确认前 Provider 不应收到请求');

  // 确认待答期间断开并重连：新连接订阅 ACK 的 extensionUi 快照必须还是同一个请求。
  await closeSocket(socket);
  socket = await connect(origin, cookie);
  next = createChannel(socket);
  track(socket);
  socket.send(JSON.stringify(command({ requestId: 'sub2', type: 'stream.subscribe', sessionId })));
  const resubscribed = await next((value) => value.requestId === 'sub2');
  assert.equal(resubscribed.ok, true);
  assert.equal(resubscribed.data.extensionUi?.requestId, request.requestId);
  assert.equal(resubscribed.data.extensionUi?.method, 'confirm');

  socket.send(JSON.stringify(command({
    requestId: 'answer',
    type: 'extension.uiRespond',
    sessionId,
    payload: { type: 'extension_ui_response', requestId: request.requestId, method: 'confirm', confirmed: true },
  })));
  const answered = await next((value) => value.requestId === 'answer');
  assert.equal(answered.ok, true);
  assert.deepEqual(answered.data, { sessionId });

  // 同一个本地 Prompt 继续执行并完成；原连接的 Prompt ACK 随断线丢弃，改由终态事件证明。
  await next((value) => value.type === 'agent.idle');
  await next((value) => value.type === 'extension.uiSettled'
    && value.payload.requestId === request.requestId
    && value.payload.reason === 'answered');

  assert.equal(provider.state.calls.length, 1, 'Provider 只应收到一次本地 Prompt');
  assert.equal(provider.state.calls[0], PROMPT);

  // 技能进入真实系统提示，扩展在确认后追加的标记也进入了同一份提示。
  // 假 Provider 的 `all` 把每条消息压成 `role: text`，system 消息在最前。
  const system = provider.state.all[0];
  assert.match(system, new RegExp(`<name>${SKILL_NAME}</name>`));
  assert.match(system, new RegExp(`<description>${SKILL_DESCRIPTION}</description>`));
  assert.equal(system.includes(skillFile), true);
  assert.match(system, /E2E_EXTENSION_CONFIRMED/);

  // 应用自有 MCP 端点完成真实握手，工具以 `mcp__<server>__<tool>` 暴露给真实 Provider 请求。
  assert.equal(mcp.state.methods.includes('initialize'), true, 'MCP 客户端应完成 initialize');
  assert.equal(mcp.state.methods.includes('tools/list'), true, 'MCP 客户端应请求 tools/list');
  assert.equal(provider.state.tools[0].includes(MCP_TOOL_NAME), true, `Provider 工具列表应包含 ${MCP_TOOL_NAME}`);

  const promptFrames = outbound.filter((value) => value.type === 'agent.prompt');
  assert.equal(promptFrames.length, 1, '客户端不得重发 agent.prompt');
  if (serverLog.some((chunk) => chunk.includes('error'))) {
    console.log(`--- server stderr ---\n${serverLog.join('').slice(-1_500)}`);
  }
});
