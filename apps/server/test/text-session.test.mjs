import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { createTextSession, subscribeTextEvents } from '../src/adapters/pi/text-session.ts';
import { RealtimeHub } from '../src/realtime.ts';
import { TextExecutionCoordinator } from '../src/text-execution-coordinator.ts';

function temporaryDirectory(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-workspace-text-'));
  t.onTestFinished(() => {
    assert.equal(dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true });
  });
  return dir;
}

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** 单块 tool_call 增量：让真实 SDK 在 assistant 消息里生成一个工具调用。 */
function toolCallChunk({ id, name, args }) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{
      index: 0,
      delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] },
      finish_reason: null,
    }],
  })}\n\n`;
}

async function readBody(req) {
  let body = '';
  for await (const part of req) body += part;
  return body;
}

/** 收集一次 provider 请求里用户消息的文本。 */
function userTexts(request) {
  return (request.messages ?? [])
    .filter(({ role }) => role === 'user')
    .map(({ content }) => (typeof content === 'string'
      ? content
      : content.filter((block) => block.type === 'text').map((block) => block.text).join('')));
}

/** 起一个本地 SSE 模型服务，返回隔离的模型运行时与选中模型。 */
async function startProbeModel(t, handler) {
  const dir = temporaryDirectory(t);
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
  return { dir, modelRuntime, model, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function createSession(t, handler) {
  const { dir, modelRuntime, model } = await startProbeModel(t, handler);
  const session = await createTextSession({
    cwd: dir, modelRuntime, model, sessionManager: SessionManager.inMemory(dir),
  });
  t.onTestFinished(() => session.dispose());
  return session;
}

/** 与生产 createTextSession 一致的空资源加载器：无扩展、技能、提示词模板与上下文文件。 */
function emptyResourceLoader() {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => 'Respond with plain text.',
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

/**
 * 无副作用探针工具：只回显参数，可通过 onUpdate 触发一次增量，marker 为 fail 时抛出。
 * 仅存在于测试进程，生产 createTextSession 仍以 tools: [] 创建会话。
 */
const probeTool = {
  name: 'probe_echo',
  label: 'Probe Echo',
  description: 'Echo a marker. No side effects.',
  parameters: {
    type: 'object',
    properties: { marker: { type: 'string' } },
    required: ['marker'],
    additionalProperties: false,
  },
  async execute(_toolCallId, params, _signal, onUpdate) {
    onUpdate?.({ content: [{ type: 'text', text: 'partial' }], details: undefined });
    if (params.marker === 'fail') throw new Error('probe tool failure');
    return { content: [{ type: 'text', text: `echo:${params.marker}` }], details: undefined };
  },
};

/**
 * 用真实 SDK 创建带隔离探针工具的会话，并只允许该工具处于活动状态。
 * 返回原始 AgentSession，供 subscribeTextEvents（生产映射函数）直接订阅。
 */
async function createToolSession(t, handler) {
  const probe = await startProbeModel(t, handler);
  const { session } = await createAgentSession({
    cwd: probe.dir,
    agentDir: probe.dir,
    model: probe.model,
    modelRuntime: probe.modelRuntime,
    thinkingLevel: 'off',
    // 白名单只有探针工具：内置 read/bash/edit/write 不会被启用。
    tools: ['probe_echo'],
    customTools: [probeTool],
    sessionManager: SessionManager.inMemory(probe.dir),
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false, provider: { maxRetries: 0 } },
      cacheWarming: 'off',
    }),
    resourceLoader: emptyResourceLoader(),
  });
  t.onTestFinished(() => session.dispose());
  return { session, ...probe };
}

test('text session streams text deltas only', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const session = await createSession(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'hello' }) + chunk({ content: ' world' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const events = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  t.onTestFinished(unsubscribe);

  await session.prompt('say hello');

  assert.equal(events.filter(({ type }) => type === 'text_delta').map(({ delta }) => delta).join(''), 'hello world');
  assert.equal(events.some(({ type }) => type === 'failed' || type === 'cancelled'), false);
  assert.deepEqual(requests.map(({ tools }) => tools ?? []), [[]]);
});

test('text session reports a safe terminal failure without leaking provider text', { timeout: 10_000 }, async (t) => {
  const secret = 'sk-secret-should-not-leak';
  const session = await createSession(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `boom ${secret}` } }));
  });
  const events = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  t.onTestFinished(unsubscribe);

  await session.prompt('trigger failure');

  assert.deepEqual(events, [{ type: 'failed', message: 'Pi session failed' }]);
  assert.equal(JSON.stringify(events).includes(secret), false);
});

test('the execution coordinator records a real SDK failure and does not dispatch the same request twice', { timeout: 10_000 }, async (t) => {
  let requests = 0;
  const session = await createSession(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    requests++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'provider-only diagnostic' } }));
  });
  const hub = new RealtimeHub({ machineId: 'test-machine' });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  t.onTestFinished(() => coordinator.close());
  const input = { sessionId: 'test-session', requestId: 'test-request', text: 'trigger failure' };
  const stream = hub.stream(input.sessionId);
  const cursor = stream.cursor;

  assert.equal((await coordinator.prompt(input)).status, 'failed');
  assert.equal((await coordinator.prompt(input)).status, 'duplicate');
  assert.equal(requests, 1);
  const replay = stream.replay(cursor);
  assert.ok(replay);
  // 起止两个状态边界各发布一次可回放的运行时投影。
  assert.deepEqual(replay.map(({ value }) => value.type), [
    'runtime.updated', 'agent.started', 'agent.error', 'agent.idle', 'runtime.updated',
  ]);
  assert.equal(JSON.stringify(replay).includes('provider-only diagnostic'), false);
});

test('text session maps abort to cancellation', { timeout: 10_000 }, async (t) => {
  const session = await createSession(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk({ role: 'assistant', content: 'started' }));
  });
  const events = [];
  const firstDelta = Promise.withResolvers();
  const unsubscribe = session.subscribe((event) => {
    events.push(event);
    if (event.type === 'text_delta') firstDelta.resolve(event.delta);
  });
  t.onTestFinished(unsubscribe);

  const prompt = session.prompt('start then abort');
  await Promise.race([firstDelta.promise, prompt.then(() => assert.fail('Prompt ended before first delta'))]);
  assert.equal(await firstDelta.promise, 'started');
  await session.abort();
  await prompt;

  assert.equal(events.some(({ type }) => type === 'cancelled'), true);
  assert.equal(events.some(({ type }) => type === 'failed'), false);
});

test('steer during a streaming run is queued into the same run and never starts a second prompt', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const releaseFirst = Promise.withResolvers();
  const session = await createSession(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      res.write(chunk({ role: 'assistant', content: 'working' }));
      await releaseFirst.promise;
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'done' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const firstDelta = Promise.withResolvers();
  const events = [];
  const unsubscribe = session.subscribe((event) => {
    events.push(event);
    if (event.type === 'text_delta') firstDelta.resolve(event.delta);
  });
  t.onTestFinished(unsubscribe);

  const prompt = session.prompt('original task');
  await Promise.race([firstDelta.promise, prompt.then(() => assert.fail('Prompt ended before first delta'))]);

  // 运行中投递：SDK 只入队，不另起一次 prompt（disposition 只有 queued/handled）。
  assert.equal(await session.steer('change of plan'), 'queued');
  releaseFirst.resolve();
  await prompt;

  // 同一次运行产生两个 provider 请求，第二个请求的上下文已含 steer 文本。
  assert.equal(requests.length, 2);
  assert.deepEqual(userTexts(requests[1]), ['original task', 'change of plan']);
  // 全程只有一次运行：没有出现第二段独立回复之外的终止/失败。
  assert.equal(events.some(({ type }) => type === 'failed'), false);
});

test('followUp during a streaming run is consumed by the SDK after the assistant turn', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const releaseFirst = Promise.withResolvers();
  const session = await createSession(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      res.write(chunk({ role: 'assistant', content: 'working' }));
      await releaseFirst.promise;
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'summary' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const firstDelta = Promise.withResolvers();
  const events = [];
  const unsubscribe = session.subscribe((event) => {
    events.push(event);
    if (event.type === 'text_delta') firstDelta.resolve(event.delta);
  });
  t.onTestFinished(unsubscribe);

  const prompt = session.prompt('original task');
  await Promise.race([firstDelta.promise, prompt.then(() => assert.fail('Prompt ended before first delta'))]);
  assert.equal(await session.followUp('summarize'), 'queued');
  releaseFirst.resolve();
  await prompt;

  // 正向证明队列被消费：provider 确实收到第二个请求，且其上下文含 followUp 文本。
  assert.equal(requests.length, 2);
  assert.deepEqual(userTexts(requests[1]), ['original task', 'summarize']);
  // 两段助手回复都被流式输出，说明 followUp 的回复真的发生了。
  assert.deepEqual(events.filter(({ type }) => type === 'text_delta').map(({ delta }) => delta), ['working', 'summary']);
});

test('getState projects only whitelisted state dimensions and never leaks credentials, baseUrl or session identity', { timeout: 10_000 }, async (t) => {
  const probe = await startProbeModel(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const session = await createTextSession({
    cwd: probe.dir, modelRuntime: probe.modelRuntime, model: probe.model, sessionManager: SessionManager.inMemory(probe.dir),
  });
  t.onTestFinished(() => session.dispose());

  const state = session.getState();
  // 新会话的统计是真实 SDK 值：上下文估算与累计用量都是 0，而不是缺省。
  assert.deepEqual(state, {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    context: { tokens: 0, contextWindow: 8192, percent: 0 },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 },
  });
  const serialized = JSON.stringify(state);
  assert.equal(serialized.includes('test-placeholder'), false);
  assert.equal(serialized.includes(probe.baseUrl), false);
  assert.equal(serialized.includes('apiKey'), false);
  assert.equal(serialized.includes('sessionFile'), false);
  assert.equal(serialized.includes('sessionId'), false);
  assert.equal(serialized.includes('messages'), false);
});

test('empty resource loader keeps slash-prefixed prompt, steer and followUp text verbatim', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const releaseFirst = Promise.withResolvers();
  const session = await createSession(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      res.write(chunk({ role: 'assistant', content: 'working' }));
      await releaseFirst.promise;
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const firstDelta = Promise.withResolvers();
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'text_delta') firstDelta.resolve(event.delta);
  });
  t.onTestFinished(unsubscribe);

  // prompt 走 expandPromptTemplates:false；steer/followUp 没有该开关，只能靠空加载器保证原样。
  const prompt = session.prompt('/deploy now');
  await Promise.race([firstDelta.promise, prompt.then(() => assert.fail('Prompt ended before first delta'))]);
  assert.equal(await session.steer('/skill:deploy later'), 'queued');
  assert.equal(await session.followUp('/skill:deploy summary'), 'queued');
  releaseFirst.resolve();
  await prompt;

  // steer 在本次运行的下一个请求前投递；followUp 在运行收尾后才开启第三次请求。
  assert.deepEqual(userTexts(requests[0]), ['/deploy now']);
  assert.deepEqual(userTexts(requests[1]), ['/deploy now', '/skill:deploy later']);
  assert.deepEqual(userTexts(requests[2]), ['/deploy now', '/skill:deploy later', '/skill:deploy summary']);
});

test('production event mapper reports tool start/update/end through the real SDK subscription', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const { session } = await createToolSession(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      res.end(
        toolCallChunk({ id: 'call_1', name: 'probe_echo', args: JSON.stringify({ marker: 'args-must-not-leak' }) })
        + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      );
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'tool done' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });

  const events = [];
  const unsubscribe = subscribeTextEvents(session, (event) => events.push(event));
  t.onTestFinished(unsubscribe);

  await session.prompt('use the probe tool');

  // 该用例确实启用了探针工具（证明这是隔离测试，而不是生产 tools: []）。
  assert.deepEqual(requests.map(({ tools }) => (tools ?? []).map((tool) => tool.function?.name)), [['probe_echo'], ['probe_echo']]);

  const started = events.find(({ type }) => type === 'tool_started');
  assert.deepEqual(started, { type: 'tool_started', toolCallId: 'call_1', toolName: 'probe_echo' });
  const updated = events.find(({ type }) => type === 'tool_updated');
  assert.deepEqual(updated, { type: 'tool_updated', toolCallId: 'call_1', toolName: 'probe_echo' });
  const completed = events.find(({ type }) => type === 'tool_completed');
  assert.equal(completed.toolCallId, 'call_1');
  assert.equal(completed.toolName, 'probe_echo');
  assert.equal(Number.isFinite(completed.durationMs), true);
  assert.equal(events.some(({ type }) => type === 'tool_failed'), false);

  // 只透出安全状态字段：调用参数与工具结果都不能出现在事件流里。
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('args-must-not-leak'), false);
  assert.equal(serialized.includes('echo:'), false);
  assert.equal(serialized.includes('partial'), false);
});

test('production event mapper reports a failing tool as tool_failed, not tool_completed', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const { session } = await createToolSession(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      res.end(
        toolCallChunk({ id: 'call_fail', name: 'probe_echo', args: JSON.stringify({ marker: 'fail' }) })
        + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      );
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'recovered' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });

  const events = [];
  const unsubscribe = subscribeTextEvents(session, (event) => events.push(event));
  t.onTestFinished(unsubscribe);

  await session.prompt('use the probe tool and fail');

  const failed = events.find(({ type }) => type === 'tool_failed');
  assert.equal(failed.toolCallId, 'call_fail');
  assert.equal(failed.toolName, 'probe_echo');
  assert.equal(Number.isFinite(failed.durationMs), true);
  assert.equal(events.some(({ type }) => type === 'tool_completed'), false);
  // 工具失败不应污染文本终态：运行继续并输出后续文本。
  assert.equal(events.some(({ type }) => type === 'failed'), false);
  assert.equal(events.filter(({ type }) => type === 'text_delta').map(({ delta }) => delta).join(''), 'recovered');
});

test('a tool event is forwarded as a tool event and never mistaken for cancellation', async () => {
  const listeners = new Set();
  const emit = (event) => { for (const listener of [...listeners]) listener(event); };
  const session = {
    async prompt() {
      emit({ type: 'tool_started', toolCallId: 'call_1', toolName: 'probe_echo' });
      emit({ type: 'tool_completed', toolCallId: 'call_1', toolName: 'probe_echo', durationMs: 4 });
      emit({ type: 'text_delta', delta: 'ok' });
    },
    async abort() {},
    async steer() { return 'queued'; },
    async followUp() { return 'queued'; },
    isRunning() { return false; },
    clearQueue() { return 0; },
    getState() { return { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' }; },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {},
  };
  const hub = new RealtimeHub({ machineId: 'test-machine' });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = hub.stream('tool-session');
  const cursor = stream.cursor;

  const result = await coordinator.prompt({ sessionId: 'tool-session', requestId: 'r1', text: 'go' });

  // 工具事件不得落入「非 failed 即 cancelled」分支：运行必须以 completed 结束。
  assert.equal(result.status, 'completed');
  const replay = stream.replay(cursor);
  assert.ok(replay);
  assert.deepEqual(replay.map(({ value }) => value.type), [
    'runtime.updated', 'agent.started', 'tool.started', 'tool.completed', 'message.delta', 'agent.idle', 'runtime.updated',
  ]);
  assert.equal(replay.some(({ value }) => value.type === 'agent.aborted'), false);
  const completedPayload = replay.find(({ value }) => value.type === 'tool.completed').value.payload;
  assert.deepEqual(completedPayload, { requestId: 'r1', toolCallId: 'call_1', toolName: 'probe_echo', durationMs: 4 });
});
