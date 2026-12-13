/**
 * 会话上下文占用与累计用量的安全投影测试。
 *
 * 上半部分用真实 Pi SDK + 本地假 Provider 产生已知 usage，证明统计确实来自 SDK；
 * 下半部分直接驱动 readState，覆盖缺省、抛错与非法统计维度的守卫。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { createTextSession, readState } from '../src/adapters/pi/text-session.ts';

function temporaryDirectory(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-workspace-context-'));
  t.onTestFinished(() => {
    assert.equal(dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true });
  });
  return dir;
}

/** 单块 SSE：usage 只在收尾块给出，与 OpenAI 流式响应的最终用量一致。 */
function chunk(delta, finish = null, usage) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage === undefined ? {} : { usage }),
  })}\n\n`;
}

/** 起一个本地 SSE 模型服务；费率非 0 以便断言 USD 估算来源。 */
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
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, contextWindow: 8192, maxTokens: 512 }],
  } } }));
  const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
  const model = modelRuntime.getModel('probe', 'probe');
  assert.ok(model);
  return { dir, modelRuntime, model, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

test('真实 SDK 的 usage 与上下文估算进入 getState，且不泄露会话身份或原始 stats', { timeout: 20_000 }, async (t) => {
  const probe = await startProbeModel(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      chunk({ role: 'assistant', content: 'hello' })
      + chunk({}, 'stop', {
        // prompt_tokens 含缓存命中/写入；SDK 会拆分出 input/cacheRead/cacheWrite。
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 },
      })
      + 'data: [DONE]\n\n',
    );
  });
  const session = await createTextSession({
    cwd: probe.dir,
    modelRuntime: probe.modelRuntime,
    model: probe.model,
    sessionManager: SessionManager.inMemory(probe.dir),
  });
  t.onTestFinished(() => session.dispose());

  await session.prompt('say hello');
  const state = session.getState();

  // usage 是 SDK 的真实累计值（含费率估算的 USD），不是本地构造。
  assert.deepEqual(state.usage, {
    input: 85, output: 20, cacheRead: 10, cacheWrite: 5, total: 120, costUsd: 0.000175,
  });
  assert.equal(state.usage.costUsd, 85 * 1e-6 + 20 * 2e-6 + 10 * 3e-6 + 5 * 4e-6);

  // 上下文估算来自 SDK：窗口来自模型目录，tokens/percent 同源。
  assert.equal(state.context.contextWindow, 8192);
  assert.equal(Number.isSafeInteger(state.context.tokens), true);
  assert.ok(state.context.tokens > 0);
  assert.equal(state.context.percent, (state.context.tokens / 8192) * 100);

  // 白名单投影：不出现会话文件路径、会话 ID、消息数组或 Provider 凭据/baseUrl。
  const serialized = JSON.stringify(state);
  for (const hidden of [probe.dir, probe.baseUrl, 'test-placeholder', 'sessionFile', 'sessionId', 'messages']) {
    assert.equal(serialized.includes(hidden), false, hidden);
  }
});

test('readState 忽略非法统计维度、保留模型/思考等级并透传未知值为 null', () => {
  const model = { provider: 'probe', id: 'probe' };

  // 既有会话桩没有 getSessionStats：只投影模型与思考等级，不报错。
  assert.deepEqual(readState({ model, thinkingLevel: 'off' }), { model, thinkingLevel: 'off' });

  // 统计读取抛错：不影响基础状态。
  assert.deepEqual(
    readState({ model, thinkingLevel: 'high', getSessionStats() { throw new Error('stats failed'); } }),
    { model, thinkingLevel: 'high' },
  );

  // 两个统计维度都非法：各自丢弃，模型/思考等级保留。
  assert.deepEqual(
    readState({
      model,
      thinkingLevel: 'off',
      getSessionStats: () => ({
        tokens: { input: -1, output: 2, cacheRead: 0, cacheWrite: 0, total: 1 },
        cost: Number.NaN,
        contextUsage: { tokens: 10, contextWindow: 0, percent: 5 },
      }),
    }),
    { model, thinkingLevel: 'off' },
  );

  // 上下文维度非法不影响 usage；压缩后的未知 tokens/percent 保留 null。
  const mixed = readState({
    model,
    thinkingLevel: 'off',
    getSessionStats: () => ({
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
      cost: 0.5,
      contextUsage: { tokens: null, contextWindow: 128000, percent: null },
    }),
  });
  assert.deepEqual(mixed.context, { tokens: null, contextWindow: 128000, percent: null });
  assert.deepEqual(mixed.usage, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, costUsd: 0.5 });

  // 估算值超过窗口时 percent 原样保留（协议允许 > 100）。
  const over = readState({
    model,
    thinkingLevel: 'off',
    getSessionStats: () => ({
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
      contextUsage: { tokens: 130000, contextWindow: 128000, percent: 101.6 },
    }),
  });
  assert.deepEqual(over.context, { tokens: 130000, contextWindow: 128000, percent: 101.6 });

  // SDK 未来新增字段不透出：只保留白名单维度。
  const extra = readState({
    model,
    thinkingLevel: 'off',
    getSessionStats: () => ({
      sessionFile: '/secret/transcript.jsonl',
      sessionId: 'pi-session-id',
      messages: [{ text: 'private' }],
      tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, raw: { secret: 'leak' } },
      cost: 0.25,
      contextUsage: { tokens: 4, contextWindow: 8192, percent: 0.05, raw: { secret: 'leak' } },
    }),
  });
  assert.deepEqual(Object.keys(extra).sort(), ['context', 'model', 'thinkingLevel', 'usage']);
  assert.deepEqual(extra.usage, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, costUsd: 0.25 });
  const serialized = JSON.stringify(extra);
  for (const hidden of ['/secret/transcript.jsonl', 'pi-session-id', 'private', 'leak']) {
    assert.equal(serialized.includes(hidden), false, hidden);
  }
});
