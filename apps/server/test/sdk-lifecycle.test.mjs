import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';

/**
 * 锁定 SDK 的会话替换与释放语义（只读验证）。
 *
 * 本文件只证明 Pi SDK 本身提供了什么能力：AgentSessionRuntime 的 newSession/switchSession
 * 会替换当前 AgentSession，订阅必须重新绑定到 runtime.session；dispose 会中止活动请求。
 * 应用当前没有会话替换入口（生产仍是 createTextSession 独立实例），此处不作任何产品声明。
 */

function temporaryDirectory(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-workspace-lifecycle-'));
  t.onTestFinished(() => {
    assert.equal(dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** 本地 SSE 模型服务：记录每个请求，并可用于观察 abort 时连接是否被断开。 */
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
  return { dir, modelRuntime, model };
}

/** 与生产同款的内存设置：关闭压缩、重试与缓存预热。 */
function isolatedSettings() {
  return SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
  });
}

/**
 * 构建 AgentSessionRuntime 的工厂：不加载任何扩展、技能、提示词模板、主题或上下文文件。
 * 每次替换会话都会重新执行本工厂，因此新会话同样是隔离的。
 */
function runtimeFactory({ modelRuntime, model }) {
  return async ({ cwd, agentDir, sessionManager }) => {
    const settingsManager = isolatedSettings();
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: 'Respond with plain text.',
      },
    });
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager, model, thinkingLevel: 'off', tools: [] })),
      services,
      diagnostics: services.diagnostics,
    };
  };
}

/** 在指定会话上收集文本增量，并记录全部事件类型，返回收集器与解绑函数。 */
function collectDeltas(session) {
  const deltas = [];
  const types = [];
  const unsubscribe = session.subscribe((event) => {
    types.push(event.type);
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      deltas.push(event.assistantMessageEvent.delta);
    }
  });
  return { deltas, types, unsubscribe };
}

test('SDK: newSession replaces the AgentSession and the old subscription stops responding', { timeout: 15_000 }, async (t) => {
  const probe = await startProbeModel(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'hello' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const runtime = await createAgentSessionRuntime(runtimeFactory(probe), {
    cwd: probe.dir,
    agentDir: probe.dir,
    sessionManager: SessionManager.create(probe.dir, probe.dir),
  });
  // 旧会话的监听独立保留（不解绑），用于证明替换后它不再被触发。
  const oldListener = collectDeltas(runtime.session);
  t.onTestFinished(() => oldListener.unsubscribe());
  const firstSession = runtime.session;
  const firstSessionFile = firstSession.sessionFile;
  assert.ok(firstSessionFile);

  await firstSession.prompt('before replacement');
  const oldCountBefore = oldListener.deltas.length;
  assert.equal(oldListener.deltas.join(''), 'hello');

  await runtime.newSession();

  // 替换后必须对新对象重新订阅；旧对象不是当前会话。
  const newSession = runtime.session;
  assert.notEqual(newSession, firstSession);
  const newListener = collectDeltas(newSession);
  t.onTestFinished(() => newListener.unsubscribe());
  // runtime 在全部订阅之后注册：逆序执行时它最先 dispose，随后才解绑各订阅，
  // 与迁移前 node:test 的「先 dispose 再解绑」执行顺序一致。
  t.onTestFinished(() => runtime.dispose());

  await newSession.prompt('after replacement');

  // 旧监听在替换后没有任何新增量（计数不变，而不是"数组被清过看起来没变"）。
  assert.equal(oldListener.deltas.length, oldCountBefore);
  assert.equal(oldListener.deltas.join(''), 'hello');
  // 新监听恰好收到一次预期文本。
  assert.deepEqual(newListener.deltas, ['hello']);

  // 旧会话文件仍可独立读回，身份与历史一致。
  assert.ok(firstSessionFile !== newSession.sessionFile);
  const archived = SessionManager.open(firstSessionFile);
  assert.equal(archived.getSessionId(), firstSession.sessionId);
  const archivedUserTexts = archived.buildSessionContext().messages
    .filter(({ role }) => role === 'user')
    .map(({ content }) => (typeof content === 'string' ? content : content.map((block) => block.text).join('')));
  assert.deepEqual(archivedUserTexts, ['before replacement']);
});

test('SDK: switchSession rebinds to the archived session and the replaced subscription stays silent', { timeout: 15_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModel(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const runtime = await createAgentSessionRuntime(runtimeFactory(probe), {
    cwd: probe.dir,
    agentDir: probe.dir,
    sessionManager: SessionManager.create(probe.dir, probe.dir),
  });
  const original = runtime.session;
  const originalFile = original.sessionFile;
  assert.ok(originalFile);
  const originalListener = collectDeltas(original);
  t.onTestFinished(() => originalListener.unsubscribe());
  await original.prompt('remember this');
  const originalCountBefore = originalListener.deltas.length;
  assert.equal(originalCountBefore, 1);

  await runtime.newSession();
  const betweenListener = collectDeltas(runtime.session);
  t.onTestFinished(() => betweenListener.unsubscribe());

  // 切回旧会话：runtime.session 指向存档文件的新 AgentSession。
  await runtime.switchSession(originalFile);
  assert.equal(runtime.session.sessionId, original.sessionId);
  assert.notEqual(runtime.session, original);

  // 切换前的那次订阅在切换后不得再收到任何事件。
  // 用 provider 侧计数确认这次 prompt 真的发出过请求，否则"没收到"可能只是没跑。
  const hitsBefore = requests.length;
  const betweenCountBefore = betweenListener.types.length;
  await runtime.session.prompt('continue from archive');
  assert.equal(requests.length, hitsBefore + 1, 'prompt must reach the provider');
  assert.equal(betweenListener.types.length, betweenCountBefore);
  // 旧会话对象自身的原监听也不会被当前会话驱动。
  assert.equal(originalListener.deltas.length, originalCountBefore);

  // 切回后重新订阅，恰好得到一组 agent_start/agent_end 与一次预期文本。
  const afterSwitch = collectDeltas(runtime.session);
  t.onTestFinished(() => afterSwitch.unsubscribe());
  // runtime 在全部订阅之后注册：逆序执行时它最先 dispose，随后才解绑各订阅，
  // 与迁移前 node:test 的「先 dispose 再解绑」执行顺序一致。
  t.onTestFinished(() => runtime.dispose());
  const hitsBeforeSecond = requests.length;
  await runtime.session.prompt('second turn after switch');
  assert.equal(requests.length, hitsBeforeSecond + 1, 'prompt must reach the provider');
  assert.deepEqual(afterSwitch.deltas, ['ok']);
  assert.equal(afterSwitch.types.filter((type) => type === 'agent_start').length, 1);
  assert.equal(afterSwitch.types.filter((type) => type === 'agent_end').length, 1);

  // 历史包含切换前后的两条用户消息。
  const users = requests.at(-1).messages
    .filter(({ role }) => role === 'user')
    .map(({ content }) => (typeof content === 'string' ? content : content.map((block) => block.text).join('')));
  assert.deepEqual(users, ['remember this', 'continue from archive', 'second turn after switch']);
});

test('SDK: dispose aborts the active run, cuts the local SSE stream and no longer delivers events', { timeout: 15_000 }, async (t) => {
  const closed = Promise.withResolvers();
  const probe = await startProbeModel(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.once('close', () => closed.resolve({ ended: res.writableEnded }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk({ role: 'assistant', content: 'started' }));
  });
  const runtime = await createAgentSessionRuntime(runtimeFactory(probe), {
    cwd: probe.dir,
    agentDir: probe.dir,
    sessionManager: SessionManager.create(probe.dir, probe.dir),
  });
  // 兜底：首次 delta 断言失败时也必须释放 runtime，避免残留 SSE/进程。
  t.onTestFinished(async () => {
    try {
      await runtime.dispose();
    } catch {
      // 已释放时忽略二次 dispose 的错误。
    }
  });
  const session = runtime.session;

  const listener = collectDeltas(session);
  const prompt = session.prompt('start then dispose');
  await Promise.race([
    (async () => {
      while (listener.deltas.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
    prompt.then(() => assert.fail('Prompt ended before first delta')),
  ]);
  assert.equal(listener.deltas[0], 'started');
  assert.equal(session.isStreaming, true);

  await runtime.dispose();

  // 活动请求被中止：本地 SSE 流断开且未正常结束。
  assert.deepEqual(await closed.promise, { ended: false });
  // Promise 收敛（不悬挂）。
  const settled = await prompt.then(() => 'settled', () => 'rejected');
  assert.ok(settled === 'settled' || settled === 'rejected');

  // dispose 之后用一个 SDK 可观测事件触发点验证监听已不再被调用：
  // clearQueue() 会同步 _emitQueueUpdate() -> _emit()，这是公开可直接触发的路径。
  const countAfterDispose = listener.types.length;
  session.clearQueue();
  assert.equal(listener.types.length, countAfterDispose);
  assert.equal(listener.types.includes('queue_update'), false);
});
