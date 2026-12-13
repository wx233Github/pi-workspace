import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { adaptPiSession } from '../src/adapters/pi/session-agent.ts';
import { SessionRuntime } from '../src/session-runtime.ts';

function temporaryDirectory(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-workspace-session-'));
  // 目录已清理时跳过。
  t.onTestFinished(() => {
    if (!existsSync(dir)) return;
    assert.equal(dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true });
  });
  return dir;
}

test('Pi writes the first message and restores it in a new process', (t) => {
  const dir = temporaryDirectory(t);
  const session = SessionManager.create(dir, dir);
  const file = session.getSessionFile();
  assert.ok(file);
  assert.equal(existsSync(file), false);

  const message = { role: 'user', content: 'restore-probe', timestamp: 1 };
  session.appendMessage(message);
  assert.equal(existsSync(file), true);

  const stored = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { SessionManager } from '@earendil-works/pi-coding-agent';
    const session = SessionManager.open(process.argv[1]);
    console.log(JSON.stringify(session.buildSessionContext().messages));
  `, file], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual(JSON.parse(stored), [message]);
});

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

async function createProbe(t, dir, sessionManager, handler) {
  const server = createServer(handler);
  // 后注册的资源先释放，临时目录最后清理。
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
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, model, modelRuntime, thinkingLevel: 'off', tools: [],
    sessionManager,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
    resourceLoader: {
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
    },
  });
  t.onTestFinished(() => session.dispose());
  return session;
}

test('Pi sends reopened history in the next provider request', { timeout: 10_000 }, async (t) => {
  const dir = temporaryDirectory(t);
  const original = SessionManager.create(dir, dir);
  original.appendMessage({ role: 'user', content: 'restore-probe', timestamp: 1 });
  const requests = [];
  const session = await createProbe(t, dir, SessionManager.open(original.getSessionFile()), async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  await session.prompt('next-probe');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'probe');
  assert.deepEqual(requests[0].messages.filter(({ role }) => role === 'user').map(({ content }) =>
    typeof content === 'string' ? content : content.map(({ text }) => text).join(''),
  ), ['restore-probe', 'next-probe']);
});


test('Pi abort closes an active model response', { timeout: 10_000 }, async (t) => {
  const dir = temporaryDirectory(t);
  const closed = Promise.withResolvers();
  const session = await createProbe(t, dir, SessionManager.inMemory(dir), async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    res.once('close', () => closed.resolve({ ended: res.writableEnded, model: JSON.parse(body).model }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk({ role: 'assistant', content: 'started' }));
  });
  const firstDelta = Promise.withResolvers();
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      firstDelta.resolve(event.assistantMessageEvent.delta);
    }
  });
  t.onTestFinished(unsubscribe);
  const runtime = new SessionRuntime(adaptPiSession(session));
  const states = [];
  const detach = runtime.subscribe((state) => states.push(state));
  t.onTestFinished(detach);
  const prompt = runtime.prompt('Start the test response.');
  await Promise.race([firstDelta.promise, prompt.then(() => assert.fail('Prompt ended before the first delta'))]);
  assert.equal(await firstDelta.promise, 'started');
  detach();
  assert.equal(runtime.state, 'running');
  assert.equal(session.isStreaming, true);
  await runtime.abort();
  await prompt;
  assert.deepEqual(await closed.promise, { ended: false, model: 'probe' });
  assert.equal(session.isStreaming, false);
  assert.equal(runtime.state, 'idle');
  assert.deepEqual(states, ['running']);
});
