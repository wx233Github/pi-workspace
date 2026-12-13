import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { createTextSession, TextSessionModelError } from '../src/adapters/pi/text-session.ts';

function temporaryDirectory(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-workspace-model-'));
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

async function readBody(req) {
  let body = '';
  for await (const part of req) body += part;
  return body;
}

/** 单个 provider 的模型定义；两个模型共享同一部署 Provider 与凭据。 */
function probeModel(id) {
  return {
    id, name: id, reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 512,
  };
}

/**
 * 起一个本地 SSE 模型服务并返回隔离的模型运行时。
 *
 * `probe` 是部署 Provider，含 probe/probe2 两个内置模型；`other` 是另一个
 * 带独立凭据的 Provider，用于证明跨 Provider 选模被拒绝。
 */
async function startProbeModels(t, handler) {
  const dir = temporaryDirectory(t);
  const privateDir = join(dir, 'sessions');
  const workspace = join(dir, 'workspace');
  mkdirSync(privateDir);
  mkdirSync(workspace);
  const server = createServer(handler);
  t.onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const authPath = join(dir, 'auth.json');
  const modelsPath = join(dir, 'models.json');
  writeFileSync(authPath, '{}');
  writeFileSync(modelsPath, JSON.stringify({
    providers: {
      probe: {
        baseUrl, api: 'openai-completions', apiKey: 'test-placeholder',
        models: [probeModel('probe'), probeModel('probe2')],
      },
      other: {
        baseUrl, api: 'openai-completions', apiKey: 'other-placeholder',
        models: [probeModel('other')],
      },
    },
  }));
  const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
  const model = modelRuntime.getModel('probe', 'probe');
  assert.ok(model);
  return { dir, privateDir, workspace, authPath, modelsPath, baseUrl, modelRuntime, model };
}

/** 在私有会话目录中创建带原生头部的 Pi 会话管理器（空文件由 SDK 写成合法会话）。 */
function openSessionManager(probe, fileName) {
  const sessionFile = join(probe.privateDir, fileName);
  writeFileSync(sessionFile, '');
  return SessionManager.open(sessionFile, probe.privateDir, probe.workspace);
}

async function createProbeSession(t, probe, sessionManager) {
  const session = await createTextSession({
    cwd: probe.workspace,
    modelRuntime: probe.modelRuntime,
    model: probe.model,
    sessionManager,
  });
  t.onTestFinished(() => session.dispose());
  return session;
}

/** 读取原生会话文件里的全部条目，用于证明 model_change 由 SDK 真实持久化。 */
function sessionEntries(sessionFile) {
  return readFileSync(sessionFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** 默认模型回复：记录 provider 实际收到的请求体。 */
function respondOk(requests) {
  return async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  };
}

test('switching to another model of the deployment provider updates the SDK session and returns its state', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));
  const session = await createProbeSession(t, probe, openSessionManager(probe, 'switch.jsonl'));

  const initial = session.getState();
  assert.deepEqual(initial.model, { provider: 'probe', id: 'probe' });
  assert.equal(initial.thinkingLevel, 'off');
  const selected = await session.setModel({ provider: 'probe', id: 'probe2' });
  assert.deepEqual(selected.model, { provider: 'probe', id: 'probe2' });
  assert.equal(selected.thinkingLevel, 'off');
  assert.equal(selected.context?.contextWindow, 8192);
  assert.equal(selected.usage?.total, 0);

  await session.prompt('use the new model');
  // 正向证明真实 SDK 用了新模型：provider 收到的请求体 model 就是切换后的 id。
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'probe2');
  // 选模不打开任何工具。
  assert.deepEqual(requests[0].tools ?? [], []);
});

test('unknown and cross-provider models are rejected with a safe error and leave the session usable', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));
  const session = await createProbeSession(t, probe, openSessionManager(probe, 'reject.jsonl'));

  for (const selection of [
    { provider: 'probe', id: 'missing-model' },
    { provider: 'other', id: 'other' },
    { provider: 'other', id: 'missing-model' },
  ]) {
    await assert.rejects(session.setModel(selection), (error) => {
      assert.ok(error instanceof TextSessionModelError);
      assert.equal(error.code, 'MODEL_UNAVAILABLE');
      assert.equal(error.message, 'Selected model is unavailable');
      return true;
    });
  }
  await assert.rejects(session.setModel({ provider: 'probe', id: 42 }), TypeError);

  // 拒绝不改动当前模型，也不遗留任何 provider 请求。
  assert.deepEqual(session.getState().model, { provider: 'probe', id: 'probe' });
  assert.equal(requests.length, 0);
  await session.prompt('still works');
  assert.equal(requests[0].model, 'probe');
});

test('a model change persisted by the native SDK restores after reopen', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));
  const manager = openSessionManager(probe, 'restore.jsonl');
  const first = await createTextSession({
    cwd: probe.workspace, modelRuntime: probe.modelRuntime, model: probe.model, sessionManager: manager,
  });

  await first.prompt('hello');
  assert.equal((await first.setModel({ provider: 'probe', id: 'probe2' })).model.id, 'probe2');
  const sessionFile = manager.getSessionFile();
  first.dispose();

  // 证明持久化走的是 Pi 原生 model_change，而不是个人设置或应用旁路存储。
  const changes = sessionEntries(sessionFile)
    .filter((entry) => entry.type === 'model_change')
    .map(({ provider, modelId }) => `${provider}/${modelId}`);
  assert.deepEqual(changes, ['probe/probe', 'probe/probe2']);

  const reopenedManager = SessionManager.open(sessionFile, probe.privateDir, probe.workspace);
  assert.deepEqual(reopenedManager.buildSessionContext().model, { provider: 'probe', modelId: 'probe2' });
  const reopened = await createProbeSession(t, probe, reopenedManager);

  assert.deepEqual(reopened.getState().model, { provider: 'probe', id: 'probe2' });
  await reopened.prompt('after reopen');
  assert.equal(requests.at(-1).model, 'probe2');
});

test('a selection on an empty conversation survives reopen even though only model_change exists', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));
  const manager = openSessionManager(probe, 'empty.jsonl');
  const first = await createTextSession({
    cwd: probe.workspace, modelRuntime: probe.modelRuntime, model: probe.model, sessionManager: manager,
  });

  await first.setModel({ provider: 'probe', id: 'probe2' });
  const sessionFile = manager.getSessionFile();
  first.dispose();

  const context = SessionManager.open(sessionFile, probe.privateDir, probe.workspace).buildSessionContext();
  assert.equal(context.messages.length, 0);
  assert.deepEqual(context.model, { provider: 'probe', modelId: 'probe2' });

  const reopened = await createProbeSession(t, probe, SessionManager.open(sessionFile, probe.privateDir, probe.workspace));
  assert.deepEqual(reopened.getState().model, { provider: 'probe', id: 'probe2' });
  await reopened.prompt('first message after reopen');
  assert.equal(requests.at(-1).model, 'probe2');
});

test('foreign-provider or unknown model changes in the transcript fall back to the deployment model', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));

  const foreignManager = openSessionManager(probe, 'foreign.jsonl');
  foreignManager.appendModelChange('other', 'other');
  const foreign = await createProbeSession(t, probe, foreignManager);
  assert.deepEqual(foreign.getState().model, { provider: 'probe', id: 'probe' });

  const unknownManager = openSessionManager(probe, 'unknown.jsonl');
  unknownManager.appendModelChange('probe', 'retired-model');
  const unknown = await createProbeSession(t, probe, unknownManager);
  assert.deepEqual(unknown.getState().model, { provider: 'probe', id: 'probe' });

  await foreign.prompt('fallback works');
  assert.equal(requests.at(-1).model, 'probe');
});

test('model selection never reads or writes personal settings', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));
  // 项目级个人设置：若适配器改用可持久化的 SettingsManager，这里会被改写。
  const settingsDir = join(probe.workspace, '.pi');
  mkdirSync(settingsDir);
  const settingsPath = join(settingsDir, 'settings.json');
  const personalSettings = JSON.stringify({ defaultProvider: 'other', defaultModel: 'other' });
  writeFileSync(settingsPath, personalSettings);
  const authContents = readFileSync(probe.authPath, 'utf8');
  const modelsContents = readFileSync(probe.modelsPath, 'utf8');

  const session = await createProbeSession(t, probe, openSessionManager(probe, 'settings.jsonl'));
  await session.setModel({ provider: 'probe', id: 'probe2' });

  assert.equal(readFileSync(settingsPath, 'utf8'), personalSettings);
  assert.equal(readFileSync(probe.authPath, 'utf8'), authContents);
  assert.equal(readFileSync(probe.modelsPath, 'utf8'), modelsContents);
});

test('an SDK transcript write failure leaves the transient model unusable instead of executing it', { timeout: 10_000 }, async (t) => {
  const requests = [];
  const probe = await startProbeModels(t, respondOk(requests));
  const manager = openSessionManager(probe, 'append-failure.jsonl');
  const session = await createProbeSession(t, probe, manager);

  // 真实 SDK 的 setModel 先替换内存模型再写 model_change；这里只让写盘失败。
  manager.appendModelChange = () => { throw new Error('disk full'); };
  await assert.rejects(
    session.setModel({ provider: 'probe', id: 'probe2' }),
    (error) => error instanceof Error && error.message === 'Session is unavailable',
  );

  // 内存里的暂态模型不得再被执行：会话必须保持不可用，等待从磁盘重开。
  await assert.rejects(session.prompt('use transient model'), /Session is unavailable/);
  assert.equal(requests.length, 0);
});
