import assert from 'node:assert/strict';
import { test } from 'vitest';
import { MAX_MODEL_ID_LENGTH } from '@pi-workspace/shared';
import { RealtimeHub } from '../src/realtime.ts';
import { TextSessionModelError } from '../src/adapters/pi/text-session.ts';
import { TextExecutionCoordinator } from '../src/text-execution-coordinator.ts';

/**
 * 构造受控的纯文本会话桩：prompt/abort/setModel 行为由用例注入，
 * 通过 emit 主动推送 TextSessionEvent，便于断言转发结果。
 */
function fakeTextSession({ onPrompt, onAbort, onSetModel } = {}) {
  const listeners = new Set();
  // 队列桩：模拟 SDK 的 steering/followUp 队列，供收敛与去重用例确定性控制。
  const queue = [];
  const stats = {
    prompts: 0, aborts: 0, disposes: 0, cleared: 0, texts: [],
    running: false, state: { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' },
    steers: [], followUps: [], persistRuntime: [], modelSelections: [],
  };
  const emit = (event) => {
    for (const listener of [...listeners]) listener(event);
  };
  const session = {
    async prompt(text) {
      stats.prompts += 1;
      stats.texts.push(text);
      stats.running = true;
      try {
        if (onPrompt) await onPrompt({ text, emit, stats });
      } finally {
        stats.running = false;
      }
    },
    async steer(text) {
      stats.steers.push(text);
      queue.push(text);
      return 'queued';
    },
    async followUp(text) {
      stats.followUps.push(text);
      queue.push(text);
      return 'queued';
    },
    async setModel(selection) {
      stats.modelSelections.push(selection);
      const state = { model: { provider: selection.provider, id: selection.id }, thinkingLevel: 'off' };
      if (onSetModel) return onSetModel({ selection, stats, state });
      stats.state = state;
      return state;
    },
    async abort() {
      stats.aborts += 1;
      if (onAbort) await onAbort({ emit, stats });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isRunning() {
      return stats.running;
    },
    clearQueue() {
      const dropped = queue.length;
      queue.length = 0;
      stats.cleared += dropped;
      return dropped;
    },
    getState() {
      return stats.state;
    },
    dispose() {
      stats.disposes += 1;
    },
  };
  return { session, stats, emit };
}

/** 收集某会话事件流上的应用事件值。 */
function captureStream(hub, sessionId) {
  const events = [];
  const unsubscribe = hub.stream(sessionId).subscribe((entry) => events.push(entry.value));
  return { events, unsubscribe };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('lifecycle publishes typed safe events and reuses the loaded session', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: ({ text, emit }) => {
      if (text !== 'hi') return;
      emit({ type: 'text_delta', delta: 'hello' });
      emit({ type: 'text_delta', delta: ' world' });
    },
  });
  const loadCalls = [];
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async (sessionId) => {
      loadCalls.push(sessionId);
      return sessionId === 's1' ? session : undefined;
    },
  });
  const stream = captureStream(hub, 's1');
  const local = [];
  const detach = coordinator.subscribe('s1', (event) => local.push(event));

  const first = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'hi' });
  const second = await coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'again' });
  detach();

  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.deepEqual(stats.texts, ['hi', 'again']);
  assert.deepEqual(loadCalls, ['s1']);

  const types = stream.events.map(({ type }) => type);
  // 每轮 Prompt 在正式开始前与 execute 收尾后各发布一次 runtime.updated：
  // 起始投影先于 agent.started，结束投影后于 agent.idle。
  assert.deepEqual(types, [
    'runtime.updated', 'agent.started', 'message.delta', 'message.delta', 'agent.idle', 'runtime.updated',
    'runtime.updated', 'agent.started', 'agent.idle', 'runtime.updated',
  ]);
  assert.equal(stream.events.filter(({ type }) => type === 'runtime.updated').length, 4);
  assert.deepEqual(stream.events[0].payload, {
    runtime: { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' },
  });
  assert.equal(
    stream.events.filter(({ type }) => type === 'message.delta').map(({ payload }) => payload.delta).join(''),
    'hello world',
  );
  assert.deepEqual(
    [...new Set(stream.events.filter(({ payload }) => payload.requestId !== undefined).map(({ payload }) => payload.requestId))],
    ['r1', 'r2'],
  );
  // 本地订阅者只收执行事件；runtime.updated 只进 hub journal，不回灌本地订阅者。
  assert.deepEqual(local.map(({ type }) => type), types.filter((type) => type !== 'runtime.updated'));
});

test('runtime.updated projects the loaded state at prompt start and the latest stats after execute', async () => {
  const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 };
  const latestUsage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12, costUsd: 0.001 };
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: ({ emit, stats: inner }) => {
      emit({ type: 'text_delta', delta: 'x' });
      // 模拟 SDK 在运行中累计 usage/更新上下文：只有收尾投影能看到最新值。
      inner.state = {
        ...inner.state,
        context: { tokens: 12, contextWindow: 8192, percent: 0.2 },
        usage: latestUsage,
      };
    },
  });
  stats.state = {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    context: { tokens: null, contextWindow: 8192, percent: null },
    usage: emptyUsage,
  };
  // 统计读取只在状态边界发生：delta 不得再扫描一次。
  let stateReads = 0;
  const originalGetState = session.getState;
  session.getState = () => { stateReads += 1; return originalGetState(); };
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });

  assert.equal(result.status, 'completed');
  const projected = stream.events.filter(({ type }) => type === 'runtime.updated');
  assert.equal(projected.length, 2);
  const base = { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' };
  assert.deepEqual(projected[0].payload.runtime, {
    ...base,
    context: { tokens: null, contextWindow: 8192, percent: null },
    usage: emptyUsage,
  });
  assert.deepEqual(projected[1].payload.runtime, {
    ...base,
    context: { tokens: 12, contextWindow: 8192, percent: 0.2 },
    usage: latestUsage,
  });
  // 两次边界读取（起、止），delta 与终态事件都不额外扫描统计。
  assert.equal(stateReads, 2);
});

test('failed and cancelled prompts still publish the terminal runtime projection', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session } = fakeTextSession({
    onPrompt: ({ text, emit }) => {
      emit(text === 'fail' ? { type: 'failed', message: 'ignored' } : { type: 'cancelled' });
    },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  assert.equal((await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'fail' })).status, 'failed');
  assert.equal((await coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'cancel' })).status, 'cancelled');

  const projected = stream.events.filter(({ type }) => type === 'runtime.updated');
  assert.equal(projected.length, 4);
  for (const event of projected) {
    assert.deepEqual(event.payload, {
      runtime: { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' },
    });
  }
});

test('a throwing or invalid getState never changes the prompt result and logs a fixed message', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const hub = new RealtimeHub({ machineId: 'machine-1' });
    const broken = fakeTextSession({});
    broken.session.getState = () => { throw new Error('stats secret'); };
    const brokenCoordinator = new TextExecutionCoordinator({ hub, load: async () => broken.session });
    const brokenStream = captureStream(hub, 'broken');

    assert.equal((await brokenCoordinator.prompt({ sessionId: 'broken', requestId: 'r1', text: 'go' })).status, 'completed');
    assert.equal(brokenStream.events.some(({ type }) => type === 'runtime.updated'), false);
    assert.ok(warnings.length >= 2);
    assert.ok(warnings.every((line) => line === 'Text execution runtime projection failed'));
    assert.equal(warnings.join(' ').includes('stats secret'), false);

    const invalid = fakeTextSession({});
    invalid.stats.state = { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'ultra' };
    const invalidCoordinator = new TextExecutionCoordinator({ hub, load: async () => invalid.session });
    const invalidStream = captureStream(hub, 'invalid');

    assert.equal((await invalidCoordinator.prompt({ sessionId: 'invalid', requestId: 'r2', text: 'go' })).status, 'completed');
    assert.equal(invalidStream.events.some(({ type }) => type === 'runtime.updated'), false);
    // 非法思考等级也不能把原值透出到事件流。
    assert.equal(JSON.stringify(invalidStream.events).includes('ultra'), false);
  } finally {
    console.warn = originalWarn;
  }
});

test('a failed text event is forwarded with a fixed safe message and drives the result', async () => {
  const secret = 'provider-error-secret';
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: ({ emit }) => { emit({ type: 'failed', message: secret }); },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'boom' });

  assert.equal(result.status, 'failed');
  const errorEvents = stream.events.filter(({ type }) => type === 'agent.error');
  assert.equal(errorEvents.length, 1);
  assert.equal(errorEvents[0].payload.message, 'Text execution failed');
  assert.equal(JSON.stringify(stream.events).includes(secret), false);

  // 失败也记住 requestId，同一 ID 不得重跑。
  const replay = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'boom' });
  assert.equal(replay.status, 'duplicate');
  assert.equal(stats.prompts, 1);
});

test('a failed event followed by a prompt throw yields failed with only one terminal event', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: ({ emit }) => {
      emit({ type: 'failed', message: 'raw provider detail' });
      throw new Error('post-event failure');
    },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'boom' });

  assert.equal(result.status, 'failed');
  assert.equal(stream.events.filter(({ type }) => type === 'agent.error').length, 1);
  assert.equal(JSON.stringify(stream.events).includes('post-event failure'), false);
  assert.equal(await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'again' }).then((r) => r.status), 'duplicate');
  assert.equal(stats.prompts, 1);
});

test('a cancelled event that resolves the prompt yields cancelled, not completed', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: ({ emit }) => { emit({ type: 'cancelled' }); },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });

  assert.equal(result.status, 'cancelled');
  assert.equal(stream.events.filter(({ type }) => type === 'agent.aborted').length, 1);
  assert.equal(stream.events.filter(({ type }) => type === 'agent.error').length, 0);
  assert.equal(await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' }).then((r) => r.status), 'duplicate');
  assert.equal(stats.prompts, 1);
});

test('the same requestId is not executed twice, including while in flight', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({ onPrompt: async () => { await gate.promise; } });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });

  const first = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  const duplicateInFlight = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  gate.resolve();
  const [a, b] = await Promise.all([first, duplicateInFlight]);

  assert.equal(a.status, 'completed');
  assert.equal(b.status, 'completed');
  assert.equal(stats.prompts, 1);

  const duplicateDone = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  assert.equal(duplicateDone.status, 'duplicate');
  assert.equal(stats.prompts, 1);
});

test('the dedupe window is bounded and evicts the oldest requestId', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session, recentCapacity: 2 });

  await coordinator.prompt({ sessionId: 's1', requestId: 'a', text: '1' });
  await coordinator.prompt({ sessionId: 's1', requestId: 'b', text: '2' });
  await coordinator.prompt({ sessionId: 's1', requestId: 'c', text: '3' }); // 淘汰 a
  assert.equal(stats.prompts, 3);

  const replay = await coordinator.prompt({ sessionId: 's1', requestId: 'a', text: '4' });
  assert.equal(replay.status, 'completed');
  assert.equal(stats.prompts, 4);
});

test('unsubscribing a listener does not stop active text', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async ({ emit }) => {
      await gate.promise;
      emit({ type: 'text_delta', delta: 'after-unsubscribe' });
    },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');
  const local = [];
  const detach = coordinator.subscribe('s1', (event) => local.push(event));

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  detach();
  gate.resolve();
  const result = await run;

  assert.equal(result.status, 'completed');
  assert.equal(stats.aborts, 0);
  assert.equal(stats.disposes, 0);
  assert.ok(stream.events.some(({ type, payload }) => type === 'message.delta' && payload.delta === 'after-unsubscribe'));
  assert.equal(local.some(({ type }) => type === 'message.delta'), false);
});

test('abort cancels the active request and is idempotent when idle', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gate.resolve(); },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.equal(await coordinator.abort('s1'), true);
  const result = await run;

  assert.equal(result.status, 'cancelled');
  assert.equal(stats.aborts, 1);
  assert.equal(stream.events.filter(({ type }) => type === 'agent.aborted').length, 1);
  assert.equal(await coordinator.abort('s1'), false);

  // 中止也记住 requestId，同一 ID 不得重跑。
  const replay = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'again' });
  assert.equal(replay.status, 'duplicate');
  assert.equal(stats.prompts, 1);
});

test('close waits for the active request, disposes, and rejects new prompts', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  let closed = false;
  const closing = coordinator.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  gate.resolve();
  await closing;

  assert.equal(stats.disposes, 1);
  assert.equal(stats.aborts, 1);
  assert.equal((await run).status, 'completed');

  const late = await coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'x' });
  assert.equal(late.status, 'closed');
  assert.equal(stats.prompts, 1);
});

test('close with grace lets the active request finish without aborting', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
  });
  const states = [];
  const coordinator = new TextExecutionCoordinator({
    hub, load: async () => session, persistState: async (_id, state) => { states.push(state); },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  const closing = coordinator.close({ graceMs: 1000 });
  await tick();
  // 宽限期内不中止、不释放：执行仍被允许自然收尾。
  assert.equal(stats.aborts, 0);
  assert.equal(stats.disposes, 0);

  gate.resolve();
  await closing;
  assert.equal(stats.aborts, 0);
  assert.equal(stats.disposes, 1);
  assert.equal((await run).status, 'completed');
  // 自然完成的执行在关闭期间仍按 idle 收尾，不得被误标为 interrupted。
  assert.deepEqual(states, ['running', 'idle']);
});

test('close with grace aborts executions that outlive the grace period', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gate.resolve(); },
  });
  const states = [];
  const coordinator = new TextExecutionCoordinator({
    hub, load: async () => session, persistState: async (_id, state) => { states.push(state); },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  await coordinator.close({ graceMs: 20 });
  // 超时后沿既有链路收敛：abort -> interrupted -> dispose。
  assert.deepEqual(states, ['running', 'interrupted']);
  assert.equal(stats.aborts, 1);
  assert.equal(stats.disposes, 1);
  assert.equal((await run).status, 'cancelled');
});

test('close rejects an out-of-range grace value before touching resources', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => undefined });

  await assert.rejects(coordinator.close({ graceMs: -1 }), /Invalid graceMs/);
  await assert.rejects(coordinator.close({ graceMs: 60_001 }), /Invalid graceMs/);
  await assert.rejects(coordinator.close({ graceMs: 1.5 }), /Invalid graceMs/);
  // 校验失败不得让协调器进入关闭态：之后的正常 close 仍然可用。
  await coordinator.close();
});

test('beginShutdown rejects new prompts while the active run continues', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
  });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  coordinator.beginShutdown();

  const late = await coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'x' });
  assert.equal(late.status, 'closed');
  assert.equal(stats.prompts, 1);

  const closing = coordinator.close();
  gate.resolve();
  await closing;
  assert.equal((await run).status, 'completed');
  assert.equal(stats.disposes, 1);
});

test('an already-aborted signal cancels without loading the session', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const loadCalls = [];
  const coordinator = new TextExecutionCoordinator({
    hub, load: async (sessionId) => { loadCalls.push(sessionId); return undefined; },
  });
  const controller = new AbortController();
  controller.abort();

  const result = await coordinator.prompt({
    sessionId: 's1', requestId: 'r1', text: 'go', signal: controller.signal,
  });
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(loadCalls, []);

  await assert.rejects(
    coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'go', signal: {} }),
    /Invalid signal/,
  );
});

test('a signal aborted during load prevents dispatch and persists nothing', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const states = [];
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => { await gate.promise; return session; },
    persistState: async (_id, state) => { states.push(state); },
  });
  const controller = new AbortController();

  const pending = coordinator.prompt({
    sessionId: 's1', requestId: 'r1', text: 'go', signal: controller.signal,
  });
  await tick();
  controller.abort();
  gate.resolve();

  assert.equal((await pending).status, 'cancelled');
  assert.equal(stats.prompts, 0);
  assert.deepEqual(states, []);
  // 取消后同 requestId 不会被重放。
  const replay = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  assert.equal(replay.status, 'duplicate');
  await coordinator.close();
});

test('a signal cancelled during load does not swallow a session abort for the next request', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub, load: async () => { await gate.promise; return session; },
  });
  const controller = new AbortController();

  // 同一会话共享同一次 load：signal 取消的请求与按会话 abort 的标记互不消费。
  const pending = coordinator.prompt({
    sessionId: 's1', requestId: 'r1', text: 'go', signal: controller.signal,
  });
  await tick();
  assert.equal(await coordinator.abort('s1'), true);
  controller.abort();
  gate.resolve();

  assert.equal((await pending).status, 'cancelled');
  // 按会话 abort 的标记仍留给下一个请求：它不进入模型执行，直接取消。
  const next = await coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'next' });
  assert.equal(next.status, 'cancelled');
  assert.equal(stats.prompts, 0);
  await coordinator.close();
});

test('aborting a signal cancels only its own request', async () => {
  const gateA = Promise.withResolvers();
  const gateB = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const first = fakeTextSession({
    onPrompt: async () => { await gateA.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gateA.resolve(); },
  });
  const second = fakeTextSession({ onPrompt: async () => { await gateB.promise; } });
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async (sessionId) => (sessionId === 's1' ? first.session : second.session),
  });
  const controller = new AbortController();

  const runA = coordinator.prompt({
    sessionId: 's1', requestId: 'r1', text: 'a', signal: controller.signal,
  });
  const runB = coordinator.prompt({ sessionId: 's2', requestId: 'r2', text: 'b' });
  await tick();
  // 同 requestId 的在途请求仍复用同一结果，不被新信号的取消语义打断。
  const abortedAgain = new AbortController();
  abortedAgain.abort();
  const reused = coordinator.prompt({
    sessionId: 's1', requestId: 'r1', text: 'a', signal: abortedAgain.signal,
  });

  controller.abort();
  assert.equal((await runA).status, 'cancelled');
  assert.equal((await reused).status, 'cancelled');
  assert.equal(first.stats.aborts, 1);
  assert.equal(second.stats.aborts, 0);
  assert.equal(second.stats.running, true);

  gateB.resolve();
  assert.equal((await runB).status, 'completed');
  assert.equal(second.stats.aborts, 0);
  await coordinator.close();
});

test('aborting a signal after the run finished has no effect', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const states = [];
  const coordinator = new TextExecutionCoordinator({
    hub, load: async () => session, persistState: async (_id, state) => { states.push(state); },
  });
  const controller = new AbortController();

  const result = await coordinator.prompt({
    sessionId: 's1', requestId: 'r1', text: 'go', signal: controller.signal,
  });
  assert.equal(result.status, 'completed');
  controller.abort();
  await tick();
  assert.equal(stats.aborts, 0);
  assert.deepEqual(states, ['running', 'idle']);
  await coordinator.close();
});

test('runtimeStates projects only loaded sessions with readable adapter state', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });

  assert.deepEqual(coordinator.runtimeStates(), []);
  await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'hi' });
  const states = coordinator.runtimeStates();
  assert.equal(states.length, 1);
  assert.equal(states[0].sessionId, 's1');
  assert.equal(states[0].state.model.provider, 'probe');

  // 适配器读取异常：跳过该会话，不向统计调用方抛错。
  session.getState = () => { throw new Error('adapter failed'); };
  assert.deepEqual(coordinator.runtimeStates(), []);
  await coordinator.close();
});

test('a missing or unauthorized session yields not_found without loading twice', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const loadCalls = [];
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async (sessionId) => { loadCalls.push(sessionId); return undefined; },
  });

  const result = await coordinator.prompt({ sessionId: 'missing', requestId: 'r1', text: 'go' });
  assert.equal(result.status, 'not_found');
  assert.deepEqual(loadCalls, ['missing']);
  assert.equal(await coordinator.abort('missing'), false);
});

test('a loader failure yields failed instead of throwing', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => { throw new Error('storage unavailable'); },
  });

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  assert.equal(result.status, 'failed');
});

test('prompt validates its trust-boundary inputs', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => undefined });

  await assert.rejects(coordinator.prompt({ sessionId: '', requestId: 'r1', text: 'go' }), RangeError);
  await assert.rejects(coordinator.prompt({ sessionId: 's1', requestId: 'bad\u0000id', text: 'go' }), RangeError);
  await assert.rejects(coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 42 }), TypeError);
});

test('persists running before execution and idle after completion', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const order = [];
  const { session } = fakeTextSession({ onPrompt: () => { order.push('prompt'); } });
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => { order.push(`persist:${state}`); },
  });

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(order, ['persist:running', 'prompt', 'persist:idle']);
});

test('failure persists error, normal cancel persists idle', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });

  const failedStates = [];
  const failed = fakeTextSession({ onPrompt: ({ emit }) => { emit({ type: 'failed', message: 'raw' }); } });
  const failing = new TextExecutionCoordinator({
    hub, load: async () => failed.session, persistState: async (_id, s) => { failedStates.push(s); },
  });
  assert.equal((await failing.prompt({ sessionId: 's1', requestId: 'r1', text: 'x' })).status, 'failed');
  assert.deepEqual(failedStates, ['running', 'error']);

  const cancelledStates = [];
  const cancelled = fakeTextSession({ onPrompt: ({ emit }) => { emit({ type: 'cancelled' }); } });
  const cancelling = new TextExecutionCoordinator({
    hub, load: async () => cancelled.session, persistState: async (_id, s) => { cancelledStates.push(s); },
  });
  assert.equal((await cancelling.prompt({ sessionId: 's2', requestId: 'r2', text: 'x' })).status, 'cancelled');
  assert.deepEqual(cancelledStates, ['running', 'idle']);
});

test('closing an active request persists interrupted and waits for the tail write', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gate.resolve(); },
  });
  const states = [];
  const coordinator = new TextExecutionCoordinator({
    hub, load: async () => session, persistState: async (_id, s) => { states.push(s); },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  await coordinator.close();
  assert.deepEqual(states, ['running', 'interrupted']);
  assert.equal(stats.disposes, 1);
  assert.equal((await run).status, 'cancelled');
});

test('a failed running-state write prevents model execution', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => { if (state === 'running') throw new Error('db down'); },
  });

  const result = await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  assert.equal(result.status, 'failed');
  assert.equal(stats.prompts, 0);
});

test('a failed terminal-state write is not swallowed', async () => {
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => { if (state === 'idle') throw new Error('final write failed'); },
  });

  await assert.rejects(
    coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' }),
    /final write failed/,
  );
  // 模型可能已执行：终态写失败后同一 requestId 不得被当作可重发，仍需按重复请求拒绝。
  assert.equal(
    (await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' })).status,
    'duplicate',
  );
  assert.equal(stats.prompts, 1);
});

test('concurrent requests stay single-flight and busy does not clear the in-flight state', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({ onPrompt: async () => { await gate.promise; } });
  let runningWrites = 0;
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => { if (state === 'running') runningWrites += 1; },
  });

  const first = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'a' });
  const second = coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'b' });
  await tick();
  gate.resolve();
  const results = await Promise.all([first, second]);

  assert.equal(stats.prompts, 1);
  assert.equal(runningWrites, 1);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['busy', 'completed']);
});

test('close waits for the final persistence before disposing the session', async () => {
  const finalGate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  let finalPersisted = false;
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => {
      if (state === 'idle') { await finalGate.promise; finalPersisted = true; }
    },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  let closed = false;
  const closing = coordinator.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  assert.equal(finalPersisted, false);
  assert.equal(stats.disposes, 0);

  finalGate.resolve();
  await closing;
  assert.equal(finalPersisted, true);
  assert.equal(stats.disposes, 1);
  assert.equal((await run).status, 'completed');
});

test('a prompt racing with close reports closed, not not_found', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => { await gate.promise; return session; },
  });

  const pending = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  const closing = coordinator.close();
  gate.resolve();

  assert.equal((await pending).status, 'closed');
  await closing;
  assert.equal(stats.disposes, 1);
  assert.equal(stats.prompts, 0);
});

test('close rejects on terminal write failure only after all resources converge', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({
    onPrompt: async () => { await gate.promise; },
    onAbort: ({ emit }) => { emit({ type: 'cancelled' }); gate.resolve(); },
  });
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => { if (state === 'interrupted') throw new Error('interrupted write failed'); },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  const settled = run.then((value) => value, (error) => error);
  await tick();

  await assert.rejects(coordinator.close(), /interrupted write failed/);
  // close 抛错时资源必须已收敛：会话释放、输入已结束。
  assert.equal(stats.disposes, 1);
  const outcome = await settled;
  assert.ok(outcome instanceof Error);
  assert.match(outcome.message, /interrupted write failed/);
});

test('abort during running-state persistence cancels before model dispatch', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const states = [];
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => session,
    persistState: async (_id, state) => {
      states.push(state);
      if (state === 'running') { entered.resolve(); await release.promise; }
    },
  });
  const stream = captureStream(hub, 's1');

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await entered.promise;
  assert.equal(await coordinator.abort('s1'), true);
  release.resolve();
  const result = await run;

  assert.equal(result.status, 'cancelled');
  assert.equal(stats.prompts, 0);
  assert.equal(stats.aborts, 0); // 未进入 runtime，不调用适配器 abort
  assert.ok(states.includes('idle')); // 运行态收敛为 idle
  assert.ok(!stream.events.some(({ type }) => type === 'agent.started'));
  assert.ok(stream.events.some(({ type, payload }) => type === 'agent.aborted' && payload.requestId === 'r1'));

  // 取消也进入去重窗口：同一 requestId 不再执行。
  assert.equal((await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' })).status, 'duplicate');
  assert.equal(stats.prompts, 0);
});

test('abort while loading cancels before dispatch and does not leak to the next prompt', async () => {
  const loadGate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => { await loadGate.promise; return session; },
  });
  const stream = captureStream(hub, 's1');

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.equal(await coordinator.abort('s1'), true);
  loadGate.resolve();
  const result = await run;

  assert.equal(result.status, 'cancelled');
  assert.equal(stats.prompts, 0);
  assert.ok(stream.events.some(({ type, payload }) => type === 'agent.aborted' && payload.requestId === 'r1'));

  // 取消标记不遗留：后续请求正常执行。
  const next = await coordinator.prompt({ sessionId: 's1', requestId: 'r2', text: 'go again' });
  assert.equal(next.status, 'completed');
  assert.equal(stats.prompts, 1);
});

test('cancel during one session precheck does not affect a concurrent other session', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const s1 = fakeTextSession({});
  const s2 = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async (sessionId) => (sessionId === 's1' ? s1.session : s2.session),
    persistState: async (sessionId, state) => {
      if (sessionId === 's1' && state === 'running') { entered.resolve(); await release.promise; }
    },
  });

  const first = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'a' });
  await entered.promise;
  // 另一会话的请求应正常完成，不被 s1 的取消牵连。
  const other = await coordinator.prompt({ sessionId: 's2', requestId: 'r2', text: 'b' });
  assert.equal(other.status, 'completed');
  assert.equal(s2.stats.prompts, 1);

  assert.equal(await coordinator.abort('s1'), true);
  release.resolve();
  assert.equal((await first).status, 'cancelled');
  assert.equal(s1.stats.prompts, 0);
});

test('load-cancel runs through pending: close waits for its idle write, same requestId reuses cancelled', async () => {
  const loadGate = Promise.withResolvers();
  const idleEntered = Promise.withResolvers();
  const idleRelease = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub,
    load: async () => { await loadGate.promise; return session; },
    persistState: async (_id, state) => {
      if (state === 'idle') { idleEntered.resolve(); await idleRelease.promise; }
    },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.equal(await coordinator.abort('s1'), true);
  loadGate.resolve();
  await idleEntered.promise; // run 已进入 idle 持久化（登记在 pending）

  // 同 requestId 在途应复用 cancelled 结果，不重复 dispatch。
  const sameRequest = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });

  let closed = false;
  const closing = coordinator.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  assert.equal(stats.disposes, 0);

  // 严格在 close()（closing 已置 true）之后、仍在途时发起的同 requestId 调用，应复用原请求终态。
  const afterCloseSameRequest = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });

  idleRelease.resolve();
  await closing;
  assert.equal(stats.disposes, 1);
  assert.equal((await run).status, 'cancelled');
  assert.equal((await sameRequest).status, 'cancelled');
  assert.equal((await afterCloseSameRequest).status, 'cancelled');
  assert.equal(stats.prompts, 0);
});

// ---------------------------------------------------------------------------
// 队列命令（steer / followUp）与运行退出收敛
// ---------------------------------------------------------------------------

/**
 * 可挂起队列调用的文本会话桩：steer/followUp 由用例通过 deferred 精确控制完成时机，
 * 用于确定性地复现"注入期间原运行已结束"的竞态。
 */
function gatedTextSession() {
  const listeners = new Set();
  const stats = { prompts: 0, clears: 0, running: false, steers: [], followUps: [] };
  const queue = [];
  let gate;
  // 运行闸门：prompt 挂起直到用例显式结束本轮，才能观察"运行仍在进行"的中间态。
  let runGate = Promise.withResolvers();
  const emit = (event) => { for (const listener of [...listeners]) listener(event); };
  const session = {
    async prompt() {
      stats.prompts += 1;
      stats.running = true;
      emit({ type: 'text_delta', delta: `run-${stats.prompts}` });
      await runGate.promise;
    },
    async steer(text) {
      stats.steers.push(text);
      // 模拟 SDK _queueUserInput 的 await 让出：完成前原运行可能已收尾。
      await (gate ??= Promise.withResolvers()).promise;
      queue.push(text);
      return 'queued';
    },
    async followUp(text) {
      stats.followUps.push(text);
      queue.push(text);
      return 'queued';
    },
    async abort() {
      // 关闭时 SessionRuntime 会中止当前运行：模拟模型被中止后收尾。
      stats.running = false;
      runGate.resolve();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isRunning() { return stats.running; },
    clearQueue() {
      const dropped = queue.length;
      queue.length = 0;
      stats.clears += dropped;
      return dropped;
    },
    getState() { return { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' }; },
    dispose() {},
  };
  return {
    session,
    stats,
    queue,
    openGate() { (gate ??= Promise.withResolvers()).resolve(); },
    /** 原运行自然收尾：标记不在运行，并让 prompt 返回，模拟模型自然结束。 */
    endRun() {
      stats.running = false;
      runGate.resolve();
      runGate = Promise.withResolvers();
    },
  };
}

test('a queue command is refused with not_running when the session is not in a real run', async () => {
  const { session, stats } = fakeTextSession({});
  const hub = new RealtimeHub({ machineId: 'test-machine' });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });

  // 已加载但从未运行：getState 已可用，但队列命令必须拒绝，且不得转成 Prompt。
  await coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });
  assert.equal((await coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'x' })).status, 'not_running');
  assert.equal((await coordinator.followUp({ sessionId: 's1', requestId: 'q2', text: 'y' })).status, 'not_running');
  assert.deepEqual(stats.steers, []);
  assert.deepEqual(stats.followUps, []);
  assert.equal(stats.prompts, 1);
});

test('a queue command for an unloaded session never loads or creates one', async () => {
  let loads = 0;
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => { loads += 1; return undefined; },
  });
  // 资源存在性由调用方（lookupOwnedSession）确认；协调器不得因为没加载而报 not_found，
  // 也不得为了队列命令去调用 load 建立新会话。
  assert.equal((await coordinator.steer({ sessionId: 'ghost', requestId: 'q1', text: 'x' })).status, 'not_running');
  assert.equal(loads, 0);
});

test('queue requestIds dedupe against in-flight, completed and the active prompt id', async () => {
  const gate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({
    onPrompt: async ({ emit }) => { emit({ type: 'text_delta', delta: 'x' }); await gate.promise; },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  const run = coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });
  await tick();

  // 同 id 并发：复用同一结果，只入队一次。
  const [a, b] = await Promise.all([
    coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'steer-1' }),
    coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'steer-1' }),
  ]);
  assert.equal(a.status, 'queued');
  assert.equal(b.status, 'queued');
  assert.deepEqual(stats.steers, ['steer-1']);

  // 与当前运行占位同 id：属于原 Prompt，不得再作为队列命令执行。
  assert.equal((await coordinator.steer({ sessionId: 's1', requestId: 'p1', text: 'x' })).status, 'duplicate');
  assert.deepEqual(stats.steers, ['steer-1']);

  gate.resolve();
  await run;
  // 完成后再来同 id：duplicate，不重复入队。
  assert.equal((await coordinator.followUp({ sessionId: 's1', requestId: 'q1', text: 'steer-1' })).status, 'duplicate');
  assert.deepEqual(stats.followUps, []);
});

test('a late steer is reported not_running and its residue never reaches the next prompt', async () => {
  const gated = gatedTextSession();
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => gated.session,
  });

  // 第一轮运行开始，注入挂在 await 上。
  const firstRun = coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'first' });
  await tick();
  const steer = coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'late' });

  // 原运行在此期间自然收尾（例如 abort 或模型结束）。
  gated.endRun();

  // 旧 run 尚未结束：新 Prompt 仍然 busy，占位不被队列命令抢占。
  assert.equal((await coordinator.prompt({ sessionId: 's1', requestId: 'p2', text: 'second' })).status, 'busy');

  // 队列调用完成后：运行已结束，明确 not_running，不假装 queued。
  gated.openGate();
  assert.equal((await steer).status, 'not_running');
  await firstRun;

  // 旧 run 退出时已清残余：下一轮 Prompt 取不到任何残留输入。
  assert.equal(gated.queue.length, 0);
  assert.ok(gated.stats.clears >= 1);
  assert.equal(gated.stats.prompts, 1);
});

test('run exit clears unconsumed residue only after every in-flight queue call settles', async () => {
  const gated = gatedTextSession();
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => gated.session,
  });
  const events = [];
  coordinator.subscribe('s1', (event) => events.push(event));

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });
  await tick();
  const steer = coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'late' });

  let runSettled = false;
  void run.then(() => { runSettled = true; });
  await tick();
  // 队列调用仍挂起时，run 的 finally 必须等待，不得先行退出。
  assert.equal(runSettled, false);

  gated.endRun();
  gated.openGate();
  assert.equal((await steer).status, 'not_running');
  await run;

  // 收敛后残余清零，且只清一次（不会为了"清洞"反复清）。
  assert.equal(gated.queue.length, 0);
  assert.equal(gated.stats.clears, 1);
  // 队列命令不产生 agent.started/idle：事件只属于原 Prompt 的运行。
  // runtime.updated 只发布到 hub journal，不经过本地订阅者，因此不在本列表中出现。
  assert.deepEqual(events.map(({ type }) => type), [
    'agent.started', 'message.delta', 'agent.idle',
  ]);
});

test('persist receives the adapter safe runtime projection on every state boundary', async () => {
  const seen = [];
  const latestUsage = { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, costUsd: 0.0004 };
  const { session, stats } = fakeTextSession({
    onPrompt: ({ stats: inner }) => { inner.state = { ...inner.state, usage: latestUsage }; },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
    persistState: async (_sessionId, state, runtime) => { seen.push({ state, runtime }); },
  });

  await coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });

  assert.deepEqual(seen.map(({ state }) => state), ['running', 'idle']);
  // 起止两个状态边界都带真实投影；终态不再省略模型/统计。
  assert.deepEqual(seen[0].runtime, { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' });
  assert.deepEqual(seen[1].runtime, {
    model: { provider: 'probe', id: 'probe' },
    thinkingLevel: 'off',
    usage: latestUsage,
  });
  assert.equal(stats.texts.length, 1);
});

test('runtimeState is undefined until a session is loaded', async () => {
  const { session } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  // 未加载：明确 unknown，而不是伪造空模型。
  assert.equal(coordinator.runtimeState('s1'), undefined);
  await coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });
  assert.deepEqual(coordinator.runtimeState('s1'), { model: { provider: 'probe', id: 'probe' }, thinkingLevel: 'off' });
});

test('close waits for in-flight queue calls before disposing', async () => {
  const gated = gatedTextSession();
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => gated.session,
  });
  const run = coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });
  await tick();
  const steer = coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'late' });
  await tick();

  const closing = coordinator.close();
  gated.endRun();
  gated.openGate();
  await steer;
  await run;
  await closing;
  assert.equal(gated.queue.length, 0);
});

test('clearQueue failure still releases the active slot so the session is not permanently busy', async () => {
  let clearCalls = 0;
  const { session, stats } = fakeTextSession({});
  const failing = {
    ...session,
    clearQueue() {
      clearCalls += 1;
      // 只在首轮抛错：用于验证占位仍被释放，后续 Prompt 可以正常执行。
      if (clearCalls === 1) throw new Error('clearQueue exploded');
      return 0;
    },
  };
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => failing,
  });

  // 首轮：清理抛错必须向上传播，不被吞掉。
  await assert.rejects(
    () => coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' }),
    /clearQueue exploded/,
  );
  assert.equal(clearCalls, 1);

  // 关键断言：占位已释放，下一次 Prompt 不是 busy 而是真正执行。
  const second = await coordinator.prompt({ sessionId: 's1', requestId: 'p2', text: 'again' });
  assert.notEqual(second.status, 'busy');
  assert.equal(stats.prompts, 2);
  assert.equal(second.status, 'completed');
});

test('a queue command that throws after enqueueing reports failed and is not injected twice on retry', async () => {
  const gate = Promise.withResolvers();
  let steerCalls = 0;
  // 模拟 SDK 已产生副作用（入队）后才抛错。
  const queue = [];
  const { session } = fakeTextSession({
    onPrompt: async ({ emit }) => { emit({ type: 'text_delta', delta: 'x' }); await gate.promise; },
  });
  const throwing = {
    ...session,
    async steer(text) {
      steerCalls += 1;
      queue.push(text);
      throw new Error('sdk exploded after queueing');
    },
  };
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => throwing,
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'go' });
  await tick();

  const first = await coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'steer me' });
  // 失败可见，且不被伪装成 not_running（运行其实仍在进行）。
  assert.equal(first.status, 'failed');
  assert.equal(steerCalls, 1);

  // 重试同 id：duplicate，不再注入第二次。
  const retry = await coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'steer me' });
  assert.equal(retry.status, 'duplicate');
  assert.equal(steerCalls, 1);
  assert.equal(queue.length, 1);

  gate.resolve();
  await run;
});

test('a prompt whose requestId is held by an in-flight queue command stays safe', async () => {
  const gated = gatedTextSession();
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => gated.session,
  });
  const run = coordinator.prompt({ sessionId: 's1', requestId: 'p1', text: 'first' });
  await tick();
  // 队列命令占住 q1（挂起中）。
  const steer = coordinator.steer({ sessionId: 's1', requestId: 'q1', text: 'queued' });
  await tick();

  // 新 Prompt 在旧运行占位期间一律 busy，不会真的 dispatch。
  const concurrent = await coordinator.prompt({ sessionId: 's1', requestId: 'p2', text: 'second' });
  assert.equal(concurrent.status, 'busy');
  assert.equal(gated.stats.prompts, 1);

  gated.endRun();
  gated.openGate();
  await steer;
  await run;
  assert.equal(gated.stats.prompts, 1);
});

// ---------------------------------------------------------------------------
// 会话选模（setModel）与 Prompt 的执行互斥
// ---------------------------------------------------------------------------

test('a running prompt rejects model selection as busy', async () => {
  const gate = Promise.withResolvers();
  const hub = new RealtimeHub({ machineId: 'machine-1' });
  const { session, stats } = fakeTextSession({ onPrompt: async () => { await gate.promise; } });
  const coordinator = new TextExecutionCoordinator({ hub, load: async () => session });
  const stream = captureStream(hub, 's1');

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'busy' },
  );
  assert.equal(stats.modelSelections.length, 0);

  gate.resolve();
  assert.equal((await run).status, 'completed');
  const promptEvents = stream.events.length;
  assert.ok(promptEvents > 0);

  const changed = await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' });
  assert.equal(changed.status, 'changed');
  assert.deepEqual(changed.runtime.model, { provider: 'probe', id: 'probe2' });
  // 选模不自造事件：事件流只由 Prompt 产生。
  assert.equal(stream.events.length, promptEvents);
});

test('an in-flight model selection rejects prompts and concurrent selections', async () => {
  const gate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({
    onSetModel: async ({ state }) => { await gate.promise; return state; },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });

  const selection = coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' });
  // 同步占位：紧随其后的 Prompt 与第二次选模都必须 busy，不等待本次操作。
  assert.equal((await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' })).status, 'busy');
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'busy' },
  );
  gate.resolve();

  const changed = await selection;
  assert.equal(changed.status, 'changed');
  assert.equal(stats.prompts, 0);

  // 选模结束后 Prompt 正常执行。
  assert.equal((await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' })).status, 'completed');
  assert.equal(stats.prompts, 1);
});

test('a session still loading rejects model selection as busy', async () => {
  const loadGate = Promise.withResolvers();
  const { session } = fakeTextSession({});
  const loadCalls = [];
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async (sessionId) => { loadCalls.push(sessionId); await loadGate.promise; return session; },
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'busy' },
  );

  loadGate.resolve();
  assert.equal((await run).status, 'completed');
  assert.deepEqual(loadCalls, ['s1']);
  assert.equal(
    (await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' })).status,
    'changed',
  );
});

test('a missing session or loader failure yields failed without publishing events', async () => {
  const hub = new RealtimeHub({ machineId: 'test-machine' });
  const missingStream = captureStream(hub, 'missing');
  const missing = new TextExecutionCoordinator({ hub, load: async () => undefined });
  assert.deepEqual(
    await missing.setModel({ sessionId: 'missing', provider: 'probe', id: 'probe2' }),
    { status: 'failed' },
  );
  assert.deepEqual(missingStream.events, []);

  const failureStream = captureStream(hub, 's1');
  const failing = new TextExecutionCoordinator({
    hub,
    load: async () => { throw new Error('storage unavailable'); },
  });
  assert.deepEqual(
    await failing.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'failed' },
  );
  assert.deepEqual(failureStream.events, []);
});

test('an unavailable selection keeps the session loaded and a later selection can retry', async () => {
  let attempts = 0;
  const { session, stats } = fakeTextSession({
    onSetModel: async ({ selection, state }) => {
      attempts += 1;
      if (selection.id === 'missing-model') throw new TextSessionModelError();
      return state;
    },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });

  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'missing-model' }),
    { status: 'unavailable' },
  );
  assert.equal(stats.disposes, 0);
  assert.equal(
    (await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' })).status,
    'changed',
  );
  assert.equal(attempts, 2);
  assert.equal(stats.disposes, 0);
});

test('an SDK selection failure unloads the entry so the next operation reloads from disk', async () => {
  let loads = 0;
  const loaded = [];
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => {
      loads += 1;
      const fake = fakeTextSession({
        // 非 TextSessionModelError：SDK 可能已替换内存模型但写盘失败。
        onSetModel: async ({ state }) => {
          if (loads === 1) throw new Error('disk full');
          return state;
        },
      });
      loaded.push(fake);
      return fake.session;
    },
  });

  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'failed' },
  );
  assert.equal(loads, 1);
  assert.equal(loaded[0].stats.disposes, 1);

  // 失败后可以重试：重新加载会话后再切换成功。
  assert.equal(
    (await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' })).status,
    'changed',
  );
  assert.equal(loads, 2);

  // 后续 Prompt 复用重载后的会话，而不是失败后残留的内存会话。
  assert.equal(
    (await coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'continue' })).status,
    'completed',
  );
  assert.equal(loads, 2);
  assert.equal(loaded[1].stats.prompts, 1);
});

test('abort during model-selection load cancels it without leaking to the next selection', async () => {
  const loadGate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => { await loadGate.promise; return session; },
  });

  const selection = coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' });
  await tick();
  assert.equal(await coordinator.abort('s1'), true);
  loadGate.resolve();

  assert.deepEqual(await selection, { status: 'failed' });
  assert.equal(stats.modelSelections.length, 0);
  assert.equal(
    (await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' })).status,
    'changed',
  );
});

test('close waits for an in-flight model selection before disposing the session', async () => {
  const gate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({
    onSetModel: async ({ state }) => { await gate.promise; return state; },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });

  const selection = coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' });
  await tick();
  let closed = false;
  const closing = coordinator.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  assert.equal(stats.disposes, 0);

  gate.resolve();
  const result = await selection;
  await closing;
  assert.equal(result.status, 'changed');
  assert.equal(stats.disposes, 1);
  // 关闭后的选模直接拒绝，不再加载会话。
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'closed' },
  );
});

test('setModel validates its trust-boundary inputs', async () => {
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => undefined,
  });

  await assert.rejects(coordinator.setModel({ sessionId: '', provider: 'probe', id: 'probe2' }), RangeError);
  await assert.rejects(
    coordinator.setModel({ sessionId: 's1', provider: 'bad\u0000provider', id: 'probe2' }),
    RangeError,
  );
  await assert.rejects(
    coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'bad\u0000id' }),
    RangeError,
  );
});

test('a session whose SDK stream is already running rejects model selection as busy', async () => {
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });

  // 先建立 entry；随后只让适配器报告运行中，runtime 状态仍为 idle（模拟状态尚未更新）。
  assert.equal(
    (await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' })).status,
    'changed',
  );
  stats.running = true;
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe' }),
    { status: 'busy' },
  );
  assert.equal(stats.modelSelections.length, 1);

  stats.running = false;
  assert.equal(
    (await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe' })).status,
    'changed',
  );
});

test('model selection tokens use the shared 200-character model id limit', async () => {
  const { session, stats } = fakeTextSession({
    // 模拟适配器：只有部署 Provider 内的 probe2 能解析，其余是 MODEL_UNAVAILABLE。
    onSetModel: async ({ selection, state }) => {
      if (selection.provider !== 'probe' || selection.id !== 'probe2') throw new TextSessionModelError();
      return state;
    },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  const maxToken = 'a'.repeat(MAX_MODEL_ID_LENGTH);
  const tooLong = 'a'.repeat(MAX_MODEL_ID_LENGTH + 1);

  // 200 字符通过入参校验：模型不存在时得到 unavailable，而不是 RangeError。
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: maxToken }),
    { status: 'unavailable' },
  );
  // Provider 与模型 ID 使用同一上限。
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: maxToken, id: 'probe2' }),
    { status: 'unavailable' },
  );
  // 201 字符在 trust boundary 直接拒绝。
  await assert.rejects(
    coordinator.setModel({ sessionId: 's1', provider: 'probe', id: tooLong }),
    RangeError,
  );
  await assert.rejects(
    coordinator.setModel({ sessionId: 's1', provider: tooLong, id: 'probe2' }),
    RangeError,
  );
  assert.equal(stats.modelSelections.length, 2);
});

test('a prompt that yields on an already-loaded entry loses the microtask race to model selection', async () => {
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  // 预热：entry 已加载且当前空闲，prompt 只在 resolveEntry 的微任务处让出。
  assert.equal(
    (await coordinator.prompt({ sessionId: 's1', requestId: 'warmup', text: 'warm' })).status,
    'completed',
  );
  assert.equal(stats.prompts, 1);

  // 同一个 tick 内：prompt 先让出，setModel 同步占位；prompt 恢复后必须 busy。
  const prompt = coordinator.prompt({ sessionId: 's1', requestId: 'race', text: 'go' });
  const selection = coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' });
  const [promptResult, selectionResult] = await Promise.all([prompt, selection]);

  assert.equal(promptResult.status, 'busy');
  assert.equal(selectionResult.status, 'changed');
  assert.deepEqual(selectionResult.runtime.model, { provider: 'probe', id: 'probe2' });
  // 只有预热那一次进入模型执行，竞态中的 Prompt 没有被受理。
  assert.equal(stats.prompts, 1);
  assert.equal(stats.modelSelections.length, 1);
});

// ---------------------------------------------------------------------------
// 会话分支（fork）与执行互斥：forkExclusive
// ---------------------------------------------------------------------------

test('forkExclusive holds the slot synchronously, runs the task and releases it on settle', async () => {
  const { session } = fakeTextSession({});
  const loadCalls = [];
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async (sessionId) => { loadCalls.push(sessionId); return session; },
  });
  const gate = Promise.withResolvers();
  let starts = 0;
  const first = coordinator.forkExclusive('s1', () => {
    starts += 1;
    return gate.promise;
  });

  // 占位在任何 await 之前生效：同 tick 的第二次 fork 直接 busy，不等待第一次完成。
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'never'),
    { ok: false, reason: 'busy' },
  );
  assert.equal(starts, 1);

  gate.resolve('done');
  assert.deepEqual(await first, { ok: true, value: 'done' });
  // 释放后可再次进入；fork 本身不加载会话，避免与运行时加载竞争。
  assert.deepEqual(await coordinator.forkExclusive('s1', async () => 'again'), { ok: true, value: 'again' });
  assert.deepEqual(loadCalls, []);
});

test('a running or occupied prompt rejects forkExclusive, and the slot recovers afterwards', async () => {
  const runGate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({ onPrompt: async () => { await runGate.promise; } });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });

  const run = coordinator.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'forked'),
    { ok: false, reason: 'busy' },
  );

  runGate.resolve();
  assert.equal((await run).status, 'completed');
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'forked'),
    { ok: true, value: 'forked' },
  );
  assert.equal(stats.prompts, 1);
});

test('a session that is still loading or persisting its running state rejects forkExclusive', async () => {
  const loadGate = Promise.withResolvers();
  const { session } = fakeTextSession({});
  const loading = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => { await loadGate.promise; return session; },
  });
  const run = loading.prompt({ sessionId: 's1', requestId: 'r1', text: 'go' });
  await tick();
  assert.deepEqual(
    await loading.forkExclusive('s1', async () => 'forked'),
    { ok: false, reason: 'busy' },
  );
  loadGate.resolve();
  await run;

  // 持久化预检阶段（已占住 activeRequestId、runtime 尚未 running）同样拒绝。
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { session: session2 } = fakeTextSession({});
  const precheck = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session2,
    persistState: async (_id, state) => {
      if (state === 'running') { entered.resolve(); await release.promise; }
    },
  });
  const second = precheck.prompt({ sessionId: 's1', requestId: 'r2', text: 'go' });
  await entered.promise;
  assert.deepEqual(
    await precheck.forkExclusive('s1', async () => 'forked'),
    { ok: false, reason: 'busy' },
  );
  release.resolve();
  assert.equal((await second).status, 'completed');
});

test('an in-flight model selection rejects forkExclusive and vice versa', async () => {
  const selectionGate = Promise.withResolvers();
  const { session, stats } = fakeTextSession({
    onSetModel: async ({ state }) => { await selectionGate.promise; return state; },
  });
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });

  const selection = coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' });
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'forked'),
    { ok: false, reason: 'busy' },
  );
  selectionGate.resolve();
  assert.equal((await selection).status, 'changed');

  // 反方向：占住 fork 后选模必须 busy，且不调用适配器。
  const forkGate = Promise.withResolvers();
  const forked = coordinator.forkExclusive('s1', () => forkGate.promise);
  assert.deepEqual(
    await coordinator.setModel({ sessionId: 's1', provider: 'probe', id: 'probe2' }),
    { status: 'busy' },
  );
  forkGate.resolve('done');
  assert.deepEqual(await forked, { ok: true, value: 'done' });
  assert.equal(stats.modelSelections.length, 1);
});

test('a fork admitted in the same tick wins over a prompt that yields on an already-loaded entry', async () => {
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  // 预热：entry 已建立。
  assert.equal(
    (await coordinator.prompt({ sessionId: 's1', requestId: 'warmup', text: 'warm' })).status,
    'completed',
  );

  // 同一 tick：prompt 只在 resolveEntry 的微任务处让出，fork 同步占位；
  // prompt 恢复后必须重新检查 fork 占位并返回 busy。
  const prompt = coordinator.prompt({ sessionId: 's1', requestId: 'race', text: 'go' });
  const forked = coordinator.forkExclusive('s1', async () => 'forked');
  assert.deepEqual(await forked, { ok: true, value: 'forked' });
  assert.equal((await prompt).status, 'busy');
  // 只有预热那次真正进入模型执行。
  assert.equal(stats.prompts, 1);
});

test('forkExclusive also refuses when the adapter reports an already-running stream', async () => {
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  // 先建立 entry（空闲）。
  await coordinator.prompt({ sessionId: 's1', requestId: 'warmup', text: 'warm' });

  // 模拟 SDK 已在流式运行、而 runtime 状态尚未更新的窗口。
  stats.running = true;
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'forked'),
    { ok: false, reason: 'busy' },
  );
  stats.running = false;
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'forked'),
    { ok: true, value: 'forked' },
  );
});

test('close waits for an in-flight fork task before disposing the session', async () => {
  const { session, stats } = fakeTextSession({});
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => session,
  });
  await coordinator.prompt({ sessionId: 's1', requestId: 'warmup', text: 'warm' });

  const gate = Promise.withResolvers();
  const forked = coordinator.forkExclusive('s1', () => gate.promise);
  await tick();

  let closed = false;
  const closing = coordinator.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  assert.equal(stats.disposes, 0);

  // 关闭中不再受理新的 fork。
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'late'),
    { ok: false, reason: 'closed' },
  );

  gate.resolve('done');
  assert.deepEqual(await forked, { ok: true, value: 'done' });
  await closing;
  assert.equal(stats.disposes, 1);
});

test('a throwing fork task releases the slot and later forks still run', async () => {
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => undefined,
  });

  await assert.rejects(
    coordinator.forkExclusive('s1', async () => { throw new Error('fork exploded'); }),
    /fork exploded/,
  );
  assert.deepEqual(
    await coordinator.forkExclusive('s1', async () => 'ok'),
    { ok: true, value: 'ok' },
  );
});

test('forkExclusive validates its session token', async () => {
  const coordinator = new TextExecutionCoordinator({
    hub: new RealtimeHub({ machineId: 'test-machine' }),
    load: async () => undefined,
  });

  await assert.rejects(coordinator.forkExclusive('', async () => 'x'), RangeError);
  await assert.rejects(coordinator.forkExclusive(`s${'a'.repeat(64)}`, async () => 'x'), RangeError);
  await assert.rejects(coordinator.forkExclusive('bad\u0000id', async () => 'x'), RangeError);
});
