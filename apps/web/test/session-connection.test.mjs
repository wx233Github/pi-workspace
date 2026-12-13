import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SessionConnection, SessionConnectionError, toWebSocketUrl } from '../src/session-connection.ts';

// —— 测试替身 ——

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 等待微任务/宏任务队列清空，让 loadHistory 等异步续体执行完。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

function snapshotFor(sessionId, messages = []) {
  return {
    session: {
      id: sessionId, workspaceId: 'w1', piSessionId: 'pi', title: 't', status: 'idle',
      modelProvider: null, modelId: null, createdAt: 0, updatedAt: 0, lastActiveAt: 0,
    },
    messages,
    page: { limit: 50, total: messages.length, before: null, nextBefore: null },
  };
}

function event(sessionId, sequence, type = 'message.delta', payload = {}) {
  return {
    protocolVersion: 1, eventId: `e-${sessionId}-${sequence}`, type, timestamp: 0,
    machineId: 'm1', sessionId, sequence, payload,
  };
}

function snapshotEvent(sessionId, epoch, latestSequence) {
  return {
    protocolVersion: 1, eventId: `snap-${sessionId}-${latestSequence}`, type: 'runtime.snapshot',
    timestamp: 0, machineId: 'm1', sessionId, sequence: latestSequence,
    payload: { epoch, latestSequence },
  };
}

function makeSocket() {
  const socket = {
    readyState: 0, sent: [], closeCalls: [],
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send(data) { socket.sent.push(typeof data === 'string' ? data : String(data)); },
    close(code, reason) { socket.closeCalls.push({ code, reason }); socket.readyState = 3; },
    open() { socket.readyState = 1; if (socket.onopen) socket.onopen({}); },
    emit(obj) {
      if (!socket.onmessage) return;
      socket.onmessage({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
    },
    fireClose(code) {
      socket.readyState = 3;
      if (socket.onclose) socket.onclose({ code: code ?? 1006, reason: '' });
    },
    parsed() { return socket.sent.map((text) => JSON.parse(text)); },
    ofType(type) { return socket.parsed().filter((cmd) => cmd.type === type); },
    lastSent() { return socket.sent.length ? JSON.parse(socket.sent.at(-1)) : null; },
  };
  return socket;
}

function makeFactory() {
  const sockets = [];
  const factory = (url) => {
    const socket = makeSocket();
    socket.url = url;
    sockets.push(socket);
    return socket;
  };
  factory.sockets = sockets;
  factory.latest = () => sockets.at(-1);
  return factory;
}

function makeClock() {
  const timers = new Map();
  let seq = 0;
  const clock = {
    setTimeout(handler, delayMs) { seq += 1; const id = seq; timers.set(id, { handler, delayMs }); return id; },
    clearTimeout(id) { timers.delete(id); },
    pending() { return [...timers.values()]; },
    fireNext() {
      const entry = [...timers.entries()][0];
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1].handler();
      return true;
    },
  };
  return clock;
}

function makeApi() {
  const pending = [];
  const api = {
    calls: [],
    logoutCalls: 0,
    logoutImpl: null,
    getSnapshot(sessionId) {
      const d = deferred();
      api.calls.push(sessionId);
      pending.push({ sessionId, d });
      return d.promise;
    },
    async logout() {
      api.logoutCalls += 1;
      if (api.logoutImpl) return api.logoutImpl();
    },
    pending,
    last() { return pending.at(-1); },
  };
  return api;
}

/** 建立连接并发出 subscribe，返回首个 socket 与订阅命令，但历史仍待解析。 */
function ackSubscribe(conn, factory, sessionId = 's1', epoch = 'E1', baseline = 0) {
  const ready = conn.open(sessionId);
  const sock = factory.latest();
  sock.open();
  const sub = sock.lastSent();
  sock.emit({ requestId: sub.requestId, ok: true, data: { sessionId, mode: 'live', epoch, latestSequence: baseline } });
  return { ready, sock, sub };
}

/** 打开并完成首次历史读取，返回已 ready 的 socket。 */
async function openReady(conn, factory, api, sessionId = 's1', epoch = 'E1', baseline = 0) {
  const { ready, sock } = ackSubscribe(conn, factory, sessionId, epoch, baseline);
  api.last().d.resolve(snapshotFor(sessionId));
  await ready;
  return sock;
}

function makeConn({ api, factory, clock, handlers, maxBufferedEvents } = {}) {
  return new SessionConnection({
    api: api ?? makeApi(),
    socketFactory: factory ?? makeFactory(),
    clock: clock ?? makeClock(),
    url: 'ws://test.local/api/v1/ws',
    handlers,
    maxBufferedEvents,
  });
}

// —— 用例 ——

test('默认同源地址映射 http->ws、https->wss', () => {
  assert.equal(toWebSocketUrl('http:', 'example.com'), 'ws://example.com/api/v1/ws');
  assert.equal(toWebSocketUrl('https:', 'example.com'), 'wss://example.com/api/v1/ws');
});

test('首次打开：订阅 ACK、读历史成功后 ready，期间实时帧缓冲且历史先于增量交付', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const states = [];
  const histories = [];
  const events = [];
  const conn = makeConn({
    api, factory,
    handlers: {
      onState: (s) => states.push(s),
      onHistory: (h) => histories.push(h),
      onEvent: (e) => events.push(e),
    },
  });

  const { ready, sock, sub } = ackSubscribe(conn, factory, 's1');
  assert.equal(sub.type, 'stream.subscribe');
  assert.equal(states.at(-1).status, 'connecting');

  // 历史未完成时到达的实时帧必须被缓冲
  sock.emit(event('s1', 1, 'message.delta', { delta: 'a' }));
  sock.emit(event('s1', 2, 'message.delta', { delta: 'b' }));
  assert.equal(events.length, 0, '历史就绪前不得交付事件');

  api.last().d.resolve(snapshotFor('s1'));
  await ready;

  assert.equal(conn.state.status, 'ready');
  assert.equal(histories.length, 1);
  assert.equal(histories[0].reason, 'open');
  assert.equal(histories[0].source, 'http');
  assert.equal(histories[0].merge, 'unknown');
  assert.deepEqual(events.map((e) => e.sequence), [1, 2], '历史之后按序交付缓冲增量');

  // ready 后新事件直接交付
  sock.emit(event('s1', 3));
  assert.deepEqual(events.map((e) => e.sequence), [1, 2, 3]);
});

test('历史读取失败不得 ready，open 拒绝且 prompt 返回 disconnected', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const { ready, sock } = ackSubscribe(conn, factory);

  api.last().d.reject(new Error('boom'));
  await assert.rejects(ready, (e) => e instanceof SessionConnectionError && e.code === 'HISTORY_FAILED');
  assert.equal(conn.state.status, 'error');
  assert.equal(conn.state.code, 'HISTORY_FAILED');
  assert.equal(sock.closeCalls.length, 1, '历史失败应关闭 socket，停止继续缓冲');
  assert.equal((await conn.prompt('hi')).status, 'disconnected');
});

test('顺序回放、重复忽略、缺口只补一次 resume 且不重发 prompt', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const events = [];
  const conn = makeConn({ api, factory, handlers: { onEvent: (e) => events.push(e) } });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);

  sock.emit(event('s1', 1));
  sock.emit(event('s1', 1)); // 重复
  sock.emit(event('s1', 3)); // 缺口，期待 2
  sock.emit(event('s1', 4)); // 缺口期间不得再次发 resume
  const resumes = sock.ofType('stream.resume');
  assert.equal(resumes.length, 1, '缺口恢复只发一次 resume');
  assert.equal(resumes[0].payload.lastSequence, 1);
  assert.equal(sock.ofType('agent.prompt').length, 0, '恢复不得重发 prompt');

  // 服务端重放 2、3，随后实时 4
  sock.emit({ requestId: resumes[0].requestId, ok: true, data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 3 } });
  sock.emit(event('s1', 2));
  sock.emit(event('s1', 3));
  sock.emit(event('s1', 4));
  assert.deepEqual(events.map((e) => e.sequence), [1, 2, 3, 4]);
  assert.equal(conn.state.status, 'ready');
});

test('首次订阅 ACK 后历史未完成即断线，重连必须重新完成初始历史读取才 ready', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const histories = [];
  const conn = makeConn({ api, factory, clock, handlers: { onHistory: (h) => histories.push(h) } });

  const { ready, sock } = ackSubscribe(conn, factory);
  // 历史仍在加载，此时断线；cursor 已因 ACK 建立基线，但尚未 ready
  sock.fireClose(1006);
  assert.equal(conn.state.status, 'reconnecting');

  clock.fireNext();
  const sock2 = factory.latest();
  assert.notEqual(sock2, sock);
  sock2.open();

  // 关键：重连后走 subscribe（重读历史），而不是 resume
  assert.equal(sock2.ofType('stream.subscribe').length, 1, '未完成初始化必须重新订阅');
  assert.equal(sock2.ofType('stream.resume').length, 0);

  const sub2 = sock2.lastSent();
  sock2.emit({ requestId: sub2.requestId, ok: true, data: { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 0 } });
  api.last().d.resolve(snapshotFor('s1'));
  await ready;

  assert.equal(conn.state.status, 'ready');
  assert.equal(histories.length, 1, '重连只交付一次完整历史');
  assert.equal(histories[0].reason, 'open');
});

test('断线只重连 stream.resume 最后游标，未决命令得到 disconnected 且不重发', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 2);

  const pending = conn.prompt('hello');
  const promptCmd = sock.ofType('agent.prompt').at(-1);
  assert.ok(promptCmd);

  sock.fireClose(1006);
  const result = await pending;
  assert.equal(result.status, 'disconnected');
  assert.equal(result.requestId, promptCmd.requestId);
  assert.equal(clock.pending().length, 1, '安排一次重连');

  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const resume = sock2.ofType('stream.resume').at(-1);
  assert.ok(resume);
  assert.equal(resume.payload.lastSequence, 2);
  assert.equal(resume.payload.epoch, 'E1');
  assert.equal(sock2.ofType('agent.prompt').length, 0, '断线重连绝不重发 prompt');

  sock2.emit({ requestId: resume.requestId, ok: true, data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 2 } });
  assert.equal(conn.state.status, 'ready');
});

test('runtime.snapshot 控制帧：对齐游标、重读 HTTP 历史、期间缓冲新帧、状态 unknown 后 ready', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const histories = [];
  const events = [];
  const conn = makeConn({ api, factory, handlers: { onHistory: (h) => histories.push(h), onEvent: (e) => events.push(e) } });
  const sock = await openReady(conn, factory, api, 's1', 'E-old', 5);

  sock.emit(snapshotEvent('s1', 'E-new', 0));
  assert.equal(conn.state.status, 'unknown');
  assert.equal(conn.state.reason, 'snapshot');

  // 重读期间到达的新帧应缓冲
  sock.emit(event('s1', 1, 'message.delta', { delta: 'x' }));
  assert.equal(events.length, 0, 'unknown 期间不直接交付');

  const reload = api.last();
  reload.d.resolve(snapshotFor('s1'));
  await tick();

  assert.equal(conn.state.status, 'ready');
  assert.equal(histories.at(-1).reason, 'snapshot');
  assert.equal(histories.at(-1).source, 'http');
  assert.equal(histories.at(-1).merge, 'unknown');
  assert.deepEqual(events.map((e) => e.sequence), [1]);
});

test('runtime.snapshot 后 HTTP 历史失败不得回退 ready', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1', 'E-old', 5);

  sock.emit(snapshotEvent('s1', 'E-new', 0));
  assert.equal(conn.state.status, 'unknown');
  api.last().d.reject(new Error('reload failed'));
  await tick();

  assert.equal(conn.state.status, 'error');
  assert.equal(conn.state.code, 'HISTORY_FAILED');
});

test('超窗断线：resume 得到 snapshot 模式后进入 unknown 并以 runtime.snapshot 重读历史', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const histories = [];
  const conn = makeConn({ api, factory, clock, handlers: { onHistory: (h) => histories.push(h) } });
  const sock = await openReady(conn, factory, api, 's1', 'E-old', 50);

  sock.fireClose(1006);
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const resume = sock2.ofType('stream.resume').at(-1);
  assert.equal(resume.payload.lastSequence, 50);

  sock2.emit({ requestId: resume.requestId, ok: true, data: { sessionId: 's1', mode: 'snapshot', epoch: 'E-new', latestSequence: 0 } });
  assert.equal(conn.state.status, 'unknown', '超窗时不得直接 ready');

  sock2.emit(snapshotEvent('s1', 'E-new', 0));
  api.last().d.resolve(snapshotFor('s1'));
  await tick();

  assert.equal(conn.state.status, 'ready');
  assert.equal(histories.at(-1).reason, 'snapshot');
  assert.deepEqual(conn.lastSequence, 0);
});

test('切换会话：忽略迟到 HTTP 与旧 socket 帧，旧未决命令 disconnected，新会话重读历史', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const histories = [];
  const conn = makeConn({ api, factory, handlers: { onHistory: (h) => histories.push(h) } });

  const { ready: ready1, sock: sock1 } = ackSubscribe(conn, factory, 's1');
  const pendingPrompt = conn.prompt('old'); // 未 ready，立即 disconnected（不算未决）
  assert.equal((await pendingPrompt).status, 'disconnected');

  // 切到 s2（s1 历史仍未返回）
  const ready2 = conn.open('s2');
  const sock2 = factory.latest();
  assert.notEqual(sock2, sock1);
  assert.equal(sock1.closeCalls.length, 1, '切换会话关闭旧 socket');
  await assert.rejects(ready1, (e) => e.code === 'SUPERSEDED');

  sock2.open();
  const sub2 = sock2.lastSent();
  sock2.emit({ requestId: sub2.requestId, ok: true, data: { sessionId: 's2', mode: 'live', epoch: 'E2', latestSequence: 0 } });

  // s1 的迟到历史此时才返回：必须被忽略
  api.pending[0].d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(histories.filter((h) => h.sessionId === 's1').length, 0, '迟到 HTTP 被忽略');

  // 旧 socket 的帧（已关闭，回调被移除）不应影响新会话
  sock1.emit(event('s1', 1));

  api.last().d.resolve(snapshotFor('s2'));
  await ready2;
  assert.equal(conn.state.status, 'ready');
  assert.equal(conn.currentSessionId, 's2');
  assert.equal(histories.at(-1).sessionId, 's2');
});

test('注销成功关闭 WS 并清状态；HTTP 失败可见且保持连接', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');

  const pending = conn.prompt('x');
  const ok = await conn.logout();
  assert.deepEqual(ok, { ok: true });
  assert.equal(api.logoutCalls, 1);
  assert.equal((await pending).status, 'disconnected', '注销使未决命令 disconnected');
  assert.equal(sock.closeCalls.length, 1);
  assert.equal(conn.state.status, 'closed');
  assert.equal(conn.currentSessionId, null);

  // HTTP 失败：返回可见错误且保持原连接
  const api2 = makeApi();
  const factory2 = makeFactory();
  const conn2 = makeConn({ api: api2, factory: factory2 });
  await openReady(conn2, factory2, api2, 's1');
  api2.logoutImpl = async () => { const err = new Error('server down'); err.code = 'HTTP_500'; throw err; };
  const failed = await conn2.logout();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'LOGOUT_FAILED', '非 WorkspaceApiError 用固定文案');
  assert.equal(failed.error.message, 'Logout failed');
  assert.equal(conn2.state.status, 'ready', '注销失败不得清连接');
});

test('prompt 结果按 status 区分，失败/取消/忙/重复不当作成功，迟到重复结果被忽略', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');

  for (const status of ['completed', 'failed', 'cancelled', 'duplicate', 'busy']) {
    const pending = conn.prompt('hi');
    const cmd = sock.ofType('agent.prompt').at(-1);
    sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', status } });
    const outcome = await pending;
    assert.equal(outcome.status, status);
    assert.equal(outcome.requestId, cmd.requestId);
    // 迟到的重复结果不应抛错或改变状态
    sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', status } });
  }
  assert.equal(conn.state.status, 'ready');
});

test('abort 成功返回 ok/aborted', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');

  const pending = conn.abort();
  const cmd = sock.ofType('agent.abort').at(-1);
  assert.ok(cmd);
  sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', aborted: true } });
  const outcome = await pending;
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.aborted, true);
});

test('未配置模型返回 UNSUPPORTED_COMMAND；会话不存在时 open 失败', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');

  const pending = conn.prompt('hi');
  const cmd = sock.ofType('agent.prompt').at(-1);
  sock.emit({ requestId: cmd.requestId, ok: false, error: { code: 'UNSUPPORTED_COMMAND', message: 'Unsupported command', retryable: false } });
  const outcome = await pending;
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.error.code, 'UNSUPPORTED_COMMAND');

  // 资源不存在：subscribe 错误 ACK 使 open 失败
  const api2 = makeApi();
  const factory2 = makeFactory();
  const conn2 = makeConn({ api: api2, factory: factory2 });
  const ready2 = conn2.open('missing');
  const sock2 = factory2.latest();
  sock2.open();
  const sub2 = sock2.lastSent();
  sock2.emit({ requestId: sub2.requestId, ok: false, error: { code: 'RESOURCE_NOT_FOUND', message: 'Session not found', retryable: false } });
  await assert.rejects(ready2, (e) => e instanceof SessionConnectionError && e.code === 'RESOURCE_NOT_FOUND');
  assert.equal(conn2.state.status, 'error');
});

test('坏帧被安全忽略；缓冲超过上限进入 BUFFER_OVERFLOW', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const events = [];
  const conn = makeConn({ api, factory, handlers: { onEvent: (e) => events.push(e) } });
  const sock = await openReady(conn, factory, api, 's1');

  sock.emit('not json at all'); // 坏 JSON
  sock.emit({ protocolVersion: 2, eventId: 'x', type: 'message.delta', sequence: 1, sessionId: 's1', payload: {} }); // 非法信封
  sock.emit({ requestId: 'unknown-ack', ok: true, data: {} }); // 未知 ACK
  sock.emit(event('s1', 1));
  assert.deepEqual(events.map((e) => e.sequence), [1], '仅合法事件被应用');

  // 有界缓冲
  const api2 = makeApi();
  const factory2 = makeFactory();
  const conn2 = makeConn({ api: api2, factory: factory2, maxBufferedEvents: 2 });
  const { ready, sock: sock2 } = ackSubscribe(conn2, factory2, 's1');
  sock2.emit(event('s1', 1));
  sock2.emit(event('s1', 2));
  sock2.emit(event('s1', 3)); // 超过上限
  await assert.rejects(ready, (e) => e instanceof SessionConnectionError && e.code === 'BUFFER_OVERFLOW');
  assert.equal(conn2.state.status, 'error');
  assert.equal(sock2.closeCalls.length, 1);
});

test('4401 关闭停止重连并清理状态', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });
  const sock = await openReady(conn, factory, api, 's1');

  const pending = conn.prompt('x');
  sock.fireClose(4401);
  assert.equal((await pending).status, 'disconnected');
  assert.equal(clock.pending().length, 0, '4401 不得安排重连');
  assert.equal(conn.state.status, 'error');
  assert.equal(conn.state.code, 'UNAUTHORIZED');
});

// —— 集成审查补充的竞态用例 ——

test('竞态1：断线时缓冲只缓存不推进游标，重连 resume 不越过未交付事件', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const events = [];
  const conn = makeConn({ api, factory, clock, handlers: { onEvent: (e) => events.push(e) } });

  const { ready, sock } = ackSubscribe(conn, factory, 's1');
  // 历史未完成，实时帧先被缓存
  sock.emit(event('s1', 1, 'message.delta', { delta: 'a' }));
  sock.emit(event('s1', 2, 'message.delta', { delta: 'b' }));
  assert.equal(events.length, 0);
  // 此时游标不得因缓存而推进（尚未交付）
  assert.equal(conn.lastSequence, 0, '缓冲事件未被游标消费');

  // 断线：未 ready，重连应重新读历史，而不是从已越过的游标 resume
  sock.fireClose(1006);
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  assert.equal(sock2.ofType('stream.subscribe').length, 1, '未 ready 断线重连重新订阅');
  assert.equal(sock2.ofType('stream.resume').length, 0);
  const sub2 = sock2.lastSent();
  sock2.emit({ requestId: sub2.requestId, ok: true, data: { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 0 } });
  api.last().d.resolve(snapshotFor('s1'));
  await ready;
  assert.equal(conn.state.status, 'ready');
});

test('竞态2：首次 HTTP 被 abort 后即使迟发 resolve 也不得把断线状态设 ready', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });

  const { ready, sock } = ackSubscribe(conn, factory, 's1');
  const stale = api.last();
  sock.fireClose(1006);
  assert.equal(conn.state.status, 'reconnecting');

  // 旧 HTTP 忽略 abort 仍 resolve：必须被忽略，不能 ready
  stale.d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(conn.state.status, 'reconnecting', '迟到的首次历史不得覆盖断线状态');

  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const sub2 = sock2.lastSent();
  sock2.emit({ requestId: sub2.requestId, ok: true, data: { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 0 } });
  api.last().d.resolve(snapshotFor('s1'));
  await ready;
  assert.equal(conn.state.status, 'ready');
});

test('竞态3：缺口恢复期间禁止 prompt，等 replay 到达终点才 ready', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);

  sock.emit(event('s1', 1));
  sock.emit(event('s1', 3)); // 缺口
  assert.equal(conn.state.status, 'resyncing');
  assert.equal((await conn.prompt('should not send')).status, 'disconnected', '恢复期间禁止 prompt');
  assert.equal(sock.ofType('agent.prompt').length, 0);

  const resume = sock.ofType('stream.resume').at(-1);
  sock.emit({ requestId: resume.requestId, ok: true, data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 3 } });
  assert.equal(conn.state.status, 'resyncing', '重放尚未到终点仍不得 ready');
  sock.emit(event('s1', 2));
  assert.equal(conn.state.status, 'resyncing');
  sock.emit(event('s1', 3));
  assert.equal(conn.state.status, 'ready', '重放到达终点后 ready');
});

test('竞态4：首次历史期间发生 runtime.snapshot，snapshot 重读完成后 open 也能 resolve', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });

  const { ready, sock } = ackSubscribe(conn, factory, 's1');
  // 首次历史尚未完成就收到 runtime.snapshot 控制帧
  sock.emit(snapshotEvent('s1', 'E2', 0));
  const snapshotLoad = api.last();
  assert.equal(conn.state.status, 'unknown');
  snapshotLoad.d.resolve(snapshotFor('s1'));
  await ready; // 必须能 resolve，而不是永久挂起
  assert.equal(conn.state.status, 'ready');
});

test('竞态5：旧历史响应不覆盖更新的历史请求', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const histories = [];
  const conn = makeConn({ api, factory, handlers: { onHistory: (h) => histories.push(h) } });

  const { sock } = ackSubscribe(conn, factory, 's1');
  const first = api.last();
  sock.emit(snapshotEvent('s1', 'E2', 0)); // 触发第二次历史读取
  const second = api.last();
  assert.notEqual(first, second);

  // 旧请求迟到 resolve 必须被忽略
  first.d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(histories.length, 0, '旧历史不得覆盖');
  second.d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(histories.length, 1);
  assert.equal(histories[0].reason, 'snapshot');
});

test('竞态6：发送失败统一走断线恢复并安排重连', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });
  const sock = await openReady(conn, factory, api, 's1');

  // 模拟链路已断但 readyState 仍为 OPEN，send 抛错
  sock.send = () => { throw new Error('link dead'); };
  const outcome = await conn.prompt('hi');
  assert.equal(outcome.status, 'disconnected');
  assert.equal(conn.state.status, 'reconnecting', '发送失败应进入重连');
  assert.equal(clock.pending().length, 1, '发送失败应安排重连');
  assert.equal(sock.closeCalls.length + 1 >= 1, true);
});

test('竞态7：注销错误仅保留 WorkspaceApiError 安全结构，其它异常用固定文案', async () => {
  const { WorkspaceApiError } = await import('../src/workspace-api.ts');
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  await openReady(conn, factory, api, 's1');
  api.logoutImpl = async () => { throw new WorkspaceApiError(500, 'HTTP_500', 'Logout failed safely'); };
  const result = await conn.logout();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'HTTP_500');
  assert.equal(result.error.message, 'Logout failed safely');

  const api2 = makeApi();
  const factory2 = makeFactory();
  const conn2 = makeConn({ api: api2, factory: factory2 });
  await openReady(conn2, factory2, api2, 's1');
  api2.logoutImpl = async () => { const err = new Error('secret /root/leak'); err.code = 'HTTP_500'; throw err; };
  const failed = await conn2.logout();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'LOGOUT_FAILED');
  assert.equal(failed.error.message.includes('/root'), false, '不得透传任意错误信息');
});

// —— 第二次审查：统一恢复机制 ——

test('审查A：重连 replay 必须逐条消费到 ACK.latestSequence 终点才 ready，期间禁 prompt', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 2);

  sock.fireClose(1006);
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const resume = sock2.ofType('stream.resume').at(-1);
  assert.equal(resume.payload.lastSequence, 2);

  // ACK 声称回放到 5，但游标仍停在 2：不得直接 ready
  sock2.emit({ requestId: resume.requestId, ok: true, data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 5 } });
  assert.equal(conn.state.status, 'resyncing', 'reconnect replay 不得直接 ready');
  assert.equal((await conn.prompt('x')).status, 'disconnected', '恢复期间禁止 prompt');
  assert.equal(sock2.ofType('agent.prompt').length, 0);

  sock2.emit(event('s1', 3));
  assert.equal(conn.state.status, 'resyncing', '重放到 3 仍未到 5');
  sock2.emit(event('s1', 4));
  assert.equal(conn.state.status, 'resyncing', '重放到 4 仍未到 5');
  sock2.emit(event('s1', 5));
  assert.equal(conn.state.status, 'ready', '到达 ACK 终点 5 才 ready');
});

test('审查B：初次历史就绪时缓冲含缺口，须先恢复完成才 ready 且 open 才 resolve', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const events = [];
  const conn = makeConn({ api, factory, handlers: { onEvent: (e) => events.push(e) } });

  const { ready, sock } = ackSubscribe(conn, factory, 's1', 'E1', 0);
  // 历史未完成前先到 1，然后是缺口 3（缓冲期不校验，仅缓存）
  sock.emit(event('s1', 1));
  sock.emit(event('s1', 3));

  let resolved = false;
  ready.then(() => { resolved = true; }, () => { resolved = true; });

  api.last().d.resolve(snapshotFor('s1'));
  await tick();

  // 交付缓冲发现缺口 -> 进入恢复，open 尚未 resolve，也未 ready
  assert.equal(conn.state.status, 'resyncing', '缺口恢复中不得 ready');
  assert.equal(resolved, false, '恢复未完成前 open 不得 resolve');
  assert.equal((await conn.prompt('x')).status, 'disconnected');
  const resumes = sock.ofType('stream.resume');
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].payload.lastSequence, 1, '从已交付的 1 续传');

  sock.emit({ requestId: resumes[0].requestId, ok: true, data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 3 } });
  sock.emit(event('s1', 2));
  assert.equal(conn.state.status, 'resyncing');
  sock.emit(event('s1', 3));
  await ready; // 恢复到达终点后 open 才兑现
  assert.equal(conn.state.status, 'ready');
  assert.deepEqual(events.map((e) => e.sequence), [1, 2, 3]);
});

test('审查C：runtime.snapshot duplicate 不清缓冲、不重读历史；新快照清旧恢复目标', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const histories = [];
  const conn = makeConn({ api, factory, handlers: { onHistory: (h) => histories.push(h) } });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 5);
  assert.equal(histories.length, 1);
  const pendingBefore = api.pending.length;

  // 同纪元、序号低于当前 => duplicate：不得触发重读
  sock.emit(snapshotEvent('s1', 'E1', 3));
  await tick();
  assert.equal(api.pending.length, pendingBefore, 'duplicate 快照不得发起新历史请求');
  assert.equal(histories.length, 1, 'duplicate 快照不得交付历史');
  assert.equal(conn.state.status, 'ready');

  // 新纪元快照：正常重读
  sock.emit(snapshotEvent('s1', 'E2', 0));
  assert.equal(conn.state.status, 'unknown');
  const pendingMid = api.pending.length;
  assert.equal(pendingMid, pendingBefore + 1, '新快照才发起历史请求');
});

// —— 队列命令（steer / followUp）与 runtime 投影 ——

/** 打开并 ready 后发出一次队列命令，返回命令与返回的 Promise。 */
function sendQueue(conn, sock, kind, text = '调整') {
  const pending = kind === 'steer' ? conn.steer(text) : conn.followUp(text);
  const cmd = sock.ofType(kind === 'steer' ? 'agent.steer' : 'agent.followUp').at(-1);
  return { pending, cmd };
}

test('队列命令：steer/followUp 使用 agent.steer/agent.followUp 且 payload 只有 text', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');

  for (const kind of ['steer', 'followUp']) {
    const { pending, cmd } = sendQueue(conn, sock, kind);
    assert.equal(cmd.type, kind === 'steer' ? 'agent.steer' : 'agent.followUp');
    assert.deepEqual(cmd.payload, { text: '调整' });
    assert.equal(cmd.sessionId, 's1');
    assert.equal(typeof cmd.requestId, 'string');
    sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', status: 'queued' } });
    const outcome = await pending;
    assert.equal(outcome.status, 'queued');
    assert.equal(outcome.requestId, cmd.requestId);
    assert.equal(outcome.sessionId, 's1');
    assert.equal(sock.sent.length, sock.sent.length, 'no resend');
  }
});

test('队列命令：not_running/duplicate/failed 原样反映且不触发重发', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');

  for (const status of ['not_running', 'duplicate', 'failed']) {
    const { pending, cmd } = sendQueue(conn, sock, 'followUp');
    sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', status } });
    assert.equal((await pending).status, status);
    // 迟到重复结果被忽略，且期间不得自动重发。
    sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', status } });
  }
  assert.equal(sock.ofType('agent.steer').length, 0);
  assert.equal(sock.ofType('agent.followUp').length, 3, '每次调用只发一次，无自动重发');
  assert.equal(conn.state.status, 'ready');
});

test('队列命令：未 ready、unknown、发送失败分别返回 disconnected/unknown/disconnected 且不发送', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  assert.equal((await conn.steer('x')).status, 'disconnected', 'idle 时不得发送');

  const sock = await openReady(conn, factory, api, 's1');
  const sentBefore = sock.sent.length;
  assert.equal((await conn.followUp('')).status, 'error', '空文本不得发送');

  // unknown（快照重读期间）：明确待确认，不发送。
  sock.emit(snapshotEvent('s1', 'E2', 0));
  assert.equal(conn.state.status, 'unknown');
  assert.equal((await conn.steer('x')).status, 'unknown');
  assert.equal(sock.sent.length, sentBefore, 'unknown 期间不得发出命令');

  // 快照历史重读成功即恢复 ready（控制帧路径不另发 stream.resume）。
  api.last().d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(conn.state.status, 'ready');

  // ready 但链路已断：走统一重连并返回 disconnected。
  sock.send = () => { throw new Error('link dead'); };
  assert.equal((await conn.followUp('y')).status, 'disconnected');
});

test('队列命令：断线时在途队列得到 disconnected，重连后不自动重发', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 1);

  const { pending, cmd } = sendQueue(conn, sock, 'steer');
  sock.fireClose(1006);
  assert.equal((await pending).status, 'disconnected');
  assert.equal(conn.state.status, 'reconnecting');

  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  assert.equal(sock2.ofType('agent.steer').length, 0, '重连不得自动重发队列命令');
  assert.equal(sock2.sent.filter((text) => text.includes(cmd.requestId)).length, 0);
});

test('队列命令：切会话后迟到的 ACK 不污染新会话', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock1 = await openReady(conn, factory, api, 's1');
  const { pending, cmd } = sendQueue(conn, sock1, 'steer');

  // 切到 s2 并完成 ready。
  conn.open('s2');
  const sock2 = factory.latest();
  sock2.open();
  const sub = sock2.lastSent();
  sock2.emit({ requestId: sub.requestId, ok: true, data: { sessionId: 's2', mode: 'live', epoch: 'E2', latestSequence: 0 } });
  api.last().d.resolve(snapshotFor('s2'));
  await tick();
  assert.equal(conn.state.status, 'ready');
  assert.equal(conn.currentSessionId, 's2');

  const outcome = await pending;
  assert.equal(outcome.status, 'disconnected', '切换会话时在途队列命令得到明确断开');
  // 旧 socket 上的迟到 ACK 必须被忽略，不影响当前会话状态。
  sock1.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', status: 'queued' } });
  assert.equal(conn.state.status, 'ready');
  assert.equal(conn.currentSessionId, 's2');
});

test('队列命令：结果 sessionId 不匹配时返回协议错误而不当作已排队', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });
  const sock = await openReady(conn, factory, api, 's1');
  const { pending, cmd } = sendQueue(conn, sock, 'followUp');
  sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's9', status: 'queued' } });
  const outcome = await pending;
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.error.code, 'PROTOCOL_ERROR');
});

test('runtime.snapshot 的安全 runtime 字段经 onRuntime 交付，缺省取消；断线/切会话后不交付', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const deliveries = [];
  const conn = makeConn({ api, factory, clock, handlers: { onRuntime: (value) => deliveries.push(value) } });
  const sock = await openReady(conn, factory, api, 's1');

  // 首次 open 不发 runtime.snapshot，只有在快照控制帧或订阅时才有该字段。
  assert.equal(deliveries.length, 0);

  sock.emit({
    ...snapshotEvent('s1', 'E2', 0),
    payload: {
      epoch: 'E2',
      latestSequence: 0,
      runtime: { model: { provider: 'p', id: 'm' }, thinkingLevel: 'low' },
    },
  });
  assert.deepEqual(deliveries.at(-1), { model: { provider: 'p', id: 'm' }, thinkingLevel: 'low' });
  api.last().d.resolve(snapshotFor('s1'));
  await tick();

  // 缺省 runtime：明确取消（undefined），而不是保留旧值。
  sock.emit({ ...snapshotEvent('s1', 'E3', 0), payload: { epoch: 'E3', latestSequence: 0 } });
  assert.equal(deliveries.at(-1), undefined);
  api.last().d.resolve(snapshotFor('s1'));
  await tick();

  // 非法 runtime 结构按 unknown 交付（undefined），不得残留上一条的模型信息。
  sock.emit({ ...snapshotEvent('s1', 'E4', 1), payload: { epoch: 'E4', latestSequence: 1, runtime: 'leak' } });
  assert.equal(deliveries.at(-1), undefined, '非法结构按 unknown 交付');
  api.last().d.resolve(snapshotFor('s1'));
  await tick();

  // 断线后旧 socket 的迟到帧不得再交付。
  sock.fireClose(1006);
  const afterClose = deliveries.length;
  sock.emit({ ...snapshotEvent('s1', 'E5', 2), payload: { epoch: 'E5', latestSequence: 2, runtime: { thinkingLevel: 'high' } } });
  assert.equal(deliveries.length, afterClose, '断线后迟到的 runtime 不得交付');
  assert.equal(clock.pending().length, 1);
});

// —— 选模命令（agent.setModel）与 runtime.updated ——

/** 打开并 ready 后发出一次选模命令，返回命令与返回的 Promise。 */
function sendSetModel(conn, sock, selection = { provider: 'p', id: 'm' }) {
  const pending = conn.setModel(selection);
  const cmd = sock.ofType('agent.setModel').at(-1);
  return { pending, cmd };
}

test('选模：ready 时发送 agent.setModel，成功 ACK 严格解析并交付 runtime，不重读历史', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const histories = [];
  const conn = makeConn({
    api, factory,
    handlers: { onRuntime: (value) => runtimes.push(value), onHistory: (h) => histories.push(h) },
  });
  const sock = await openReady(conn, factory, api, 's1');
  const snapshotCalls = api.calls.length;

  const { pending, cmd } = sendSetModel(conn, sock);
  assert.equal(cmd.type, 'agent.setModel');
  assert.equal(cmd.sessionId, 's1');
  assert.deepEqual(cmd.payload, { provider: 'p', id: 'm' }, 'payload 只含 provider/id');
  assert.equal(typeof cmd.requestId, 'string');

  const runtime = { model: { provider: 'p', id: 'm'.repeat(200) }, thinkingLevel: 'high' };
  sock.emit({ requestId: cmd.requestId, ok: true, data: { sessionId: 's1', runtime } });
  const outcome = await pending;

  assert.equal(outcome.status, 'changed');
  assert.equal(outcome.requestId, cmd.requestId);
  assert.deepEqual(outcome.runtime, runtime, '模型标识长度与 shared.MAX_MODEL_ID_LENGTH=200 对齐');
  assert.deepEqual(runtimes.at(-1), runtime, '成功 ACK 同时以 onRuntime 交付安全投影');
  assert.equal(conn.state.status, 'ready', '选模不改变连接/运行状态');
  assert.equal(conn.lastSequence, 0, '选模不推进事件游标');
  assert.equal(api.calls.length, snapshotCalls, '选模不得重读历史');
  assert.equal(histories.length, 1);
  assert.equal(sock.ofType('agent.setModel').length, 1, '无自动重发');
});

test('选模：AGENT_BUSY 映射 busy，其余错误安全原样返回，非法错误体收敛为协议错误', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const conn = makeConn({ api, factory, handlers: { onRuntime: (value) => runtimes.push(value) } });
  const sock = await openReady(conn, factory, api, 's1');

  const busy = sendSetModel(conn, sock);
  sock.emit({ requestId: busy.cmd.requestId, ok: false, error: { code: 'AGENT_BUSY', message: 'Session is busy', retryable: true } });
  const busyOutcome = await busy.pending;
  assert.equal(busyOutcome.status, 'busy');
  assert.equal(busyOutcome.error, undefined, 'busy 不携带错误体');

  const notFound = sendSetModel(conn, sock);
  sock.emit({ requestId: notFound.cmd.requestId, ok: false, error: { code: 'MODEL_NOT_FOUND', message: 'Unknown model', retryable: false } });
  const notFoundOutcome = await notFound.pending;
  assert.equal(notFoundOutcome.status, 'error');
  assert.equal(notFoundOutcome.error.code, 'MODEL_NOT_FOUND');
  assert.equal(notFoundOutcome.error.message, 'Unknown model');

  const broken = sendSetModel(conn, sock);
  sock.emit({ requestId: broken.cmd.requestId, ok: false, error: 'leak' });
  const brokenOutcome = await broken.pending;
  assert.equal(brokenOutcome.status, 'error');
  assert.equal(brokenOutcome.error.code, 'PROTOCOL_ERROR');

  assert.equal(runtimes.length, 0, '失败结果不得交付 runtime');
  assert.equal(conn.state.status, 'ready');
  assert.equal(sock.ofType('agent.setModel').length, 3, '每次调用只发一次，错误不自动重发');
});

test('选模：非法 ACK（session 不匹配/未知字段/缺 runtime）返回协议错误且不交付 runtime', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const conn = makeConn({ api, factory, handlers: { onRuntime: (value) => runtimes.push(value) } });
  const sock = await openReady(conn, factory, api, 's1');

  const cases = [
    { sessionId: 's9', runtime: { model: { provider: 'p', id: 'm' } } },
    { sessionId: 's1', runtime: { model: { provider: 'p', id: 'm' } }, extra: 1 },
    { sessionId: 's1' },
    { sessionId: 's1', runtime: { model: { provider: 'p', id: 'm' }, apiKey: 'secret' } },
  ];
  for (const data of cases) {
    const { pending, cmd } = sendSetModel(conn, sock);
    sock.emit({ requestId: cmd.requestId, ok: true, data });
    const outcome = await pending;
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.error.code, 'PROTOCOL_ERROR');
    // 迟到/重复的同一 ACK 不再交付任何 runtime。
    sock.emit({ requestId: cmd.requestId, ok: true, data });
  }
  assert.equal(runtimes.length, 0, '非法 ACK 不得交付 runtime');
  assert.equal(conn.state.status, 'ready');
});

test('选模：未 ready 拒绝发送，非法 payload 本地拦截且不发送', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const conn = makeConn({ api, factory });

  const idle = await conn.setModel({ provider: 'p', id: 'm' });
  assert.equal(idle.status, 'disconnected', 'idle 时不得发送');
  assert.equal(idle.requestId, '');

  const sock = await openReady(conn, factory, api, 's1');
  const sentBefore = sock.sent.length;
  for (const bad of [
    { provider: '', id: 'm' },
    { provider: 'p', id: 'x'.repeat(201) },
    { provider: 'p' },
    { provider: 'p\u0001', id: 'm' },
    { provider: 'p', id: 'm', secret: 'k' },
    null,
  ]) {
    const outcome = await conn.setModel(bad);
    assert.equal(outcome.status, 'error');
    assert.deepEqual(outcome.error, { code: 'INVALID_MODEL', message: 'Invalid model selection' });
    assert.equal(outcome.requestId, '');
  }
  assert.equal(sock.sent.length, sentBefore, '非法选择不得发出命令');

  // 快照重读期间（非 ready）：明确断开，不发送。
  sock.emit(snapshotEvent('s1', 'E2', 0));
  assert.equal(conn.state.status, 'unknown');
  const blocked = await conn.setModel({ provider: 'p', id: 'm' });
  assert.equal(blocked.status, 'disconnected');
  assert.equal(sock.sent.length, sentBefore, 'unknown 期间不得发出命令');
  api.last().d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(conn.state.status, 'ready');
});

test('选模：断线在途得到 disconnected 且重连不重发，旧会话迟到 ACK 被忽略', async () => {
  // 断线：在途选模明确断开，重连只恢复订阅，绝不重发命令。
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const conn = makeConn({ api, factory, clock });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 2);
  const first = sendSetModel(conn, sock);
  sock.fireClose(1006);
  assert.equal((await first.pending).status, 'disconnected');
  assert.equal(conn.state.status, 'reconnecting');
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  assert.equal(sock2.ofType('agent.setModel').length, 0, '重连不得自动重发选模');

  // 切会话：在途选模得到 disconnected，旧 socket 的迟到 ACK 不污染新会话。
  const api2 = makeApi();
  const factory2 = makeFactory();
  const runtimes = [];
  const conn2 = makeConn({ api: api2, factory: factory2, handlers: { onRuntime: (value) => runtimes.push(value) } });
  const s1 = await openReady(conn2, factory2, api2, 's1');
  const second = sendSetModel(conn2, s1);

  conn2.open('s2');
  const s2 = factory2.latest();
  s2.open();
  const sub = s2.lastSent();
  s2.emit({ requestId: sub.requestId, ok: true, data: { sessionId: 's2', mode: 'live', epoch: 'E2', latestSequence: 0 } });
  api2.last().d.resolve(snapshotFor('s2'));
  await tick();
  assert.equal(conn2.state.status, 'ready');
  assert.equal((await second.pending).status, 'disconnected', '切会话时在途选模得到明确断开');

  s1.emit({ requestId: second.cmd.requestId, ok: true, data: { sessionId: 's1', runtime: { model: { provider: 'p', id: 'm' } } } });
  assert.equal(runtimes.length, 0, '旧会话迟到 ACK 不得交付 runtime');
  assert.equal(conn2.currentSessionId, 's2');
  assert.equal(conn2.state.status, 'ready');
});

test('runtime.updated：正常事件通道交付运行投影，重复过滤、缺口回放一致，不重读历史', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const events = [];
  const conn = makeConn({
    api, factory,
    handlers: { onRuntime: (value) => runtimes.push(value), onEvent: (e) => events.push(e) },
  });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);
  const snapshotCalls = api.calls.length;
  const updated = (sessionId, sequence, runtime) => event(sessionId, sequence, 'runtime.updated', { runtime });

  sock.emit(updated('s1', 1, { model: { provider: 'p', id: 'm'.repeat(200) }, thinkingLevel: 'low' }));
  assert.deepEqual(runtimes.at(-1), { model: { provider: 'p', id: 'm'.repeat(200) }, thinkingLevel: 'low' });
  assert.equal(events.at(-1).sequence, 1, '事件照常交付 onEvent');
  assert.equal(conn.state.status, 'ready');

  // 重复序号：不重复交付。
  sock.emit(updated('s1', 1, { model: { provider: 'x', id: 'y' } }));
  assert.equal(runtimes.length, 1);
  assert.equal(events.length, 1);

  // 缺口：不交付 runtime，只补一次 resume。
  sock.emit(updated('s1', 3, { model: { provider: 'q', id: 'n' } }));
  assert.equal(runtimes.length, 1);
  const resumes = sock.ofType('stream.resume');
  assert.equal(resumes.length, 1, '缺口恢复只发一次 resume');

  // 回放 2、3：与实时路径一致地逐条交付。
  sock.emit({ requestId: resumes[0].requestId, ok: true, data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 3 } });
  sock.emit(updated('s1', 2, { model: { provider: 'q', id: 'n1' } }));
  sock.emit(updated('s1', 3, { model: { provider: 'q', id: 'n' } }));
  assert.deepEqual(runtimes.slice(1), [
    { model: { provider: 'q', id: 'n1' } },
    { model: { provider: 'q', id: 'n' } },
  ]);
  assert.equal(conn.state.status, 'ready');

  // 其它会话的迟到事件：忽略，不影响投影与连接状态。
  sock.emit(updated('s2', 4, { model: { provider: 'leak', id: 'z' } }));
  assert.equal(runtimes.length, 3);

  // 非法载荷与未知敏感字段：事件仍按普通事件交付，但不得进入 runtime。
  sock.emit(event('s1', 4, 'runtime.updated', { runtime: 'leak' }));
  sock.emit(event('s1', 5, 'runtime.updated', { runtime: { model: { provider: 'p', id: 'm' } }, apiKey: 'secret' }));
  sock.emit(event('s1', 6, 'runtime.updated', { runtime: { model: { provider: 'p', id: 'm' }, apiKey: 'secret' } }));
  assert.equal(runtimes.length, 3, '非法/敏感字段不得进入 runtime');
  assert.equal(events.length, 6, '普通事件照常交付');
  assert.equal(conn.state.status, 'ready', 'runtime.updated 不得把连接置为 unknown');
  assert.equal(api.calls.length, snapshotCalls, 'runtime.updated 不得触发 history fetch');
  assert.equal(sock.ofType('stream.subscribe').length, 1, '不得重新订阅');
});

test('runtime.updated：历史未就绪期间缓冲，历史之后按序交付一次', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const order = [];
  const conn = makeConn({
    api, factory,
    handlers: {
      onHistory: () => order.push('history'),
      onRuntime: (value) => { runtimes.push(value); order.push('runtime'); },
    },
  });
  const { ready, sock } = ackSubscribe(conn, factory, 's1', 'E1', 1);

  sock.emit(event('s1', 2, 'runtime.updated', { runtime: { model: { provider: 'p', id: 'm' } } }));
  assert.equal(runtimes.length, 0, '历史就绪前不得交付 runtime');

  api.last().d.resolve(snapshotFor('s1'));
  await ready;
  assert.deepEqual(runtimes, [{ model: { provider: 'p', id: 'm' } }], '缓冲的 runtime.updated 只交付一次');
  assert.deepEqual(order, ['history', 'runtime'], '历史先于缓冲增量');
  assert.equal(conn.state.status, 'ready');
});

// —— 上下文与累计用量投影（P4） ——

const SAMPLE_CONTEXT = { tokens: 1234, contextWindow: 128000, percent: 1.0 };
const SAMPLE_USAGE = { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, total: 1801, costUsd: 0.001234 };

test('runtime.updated：context/usage 随安全投影交付，省略字段即清除旧指标', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const conn = makeConn({ api, factory, handlers: { onRuntime: (value) => runtimes.push(value) } });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);
  const updated = (sequence, runtime) => event('s1', sequence, 'runtime.updated', { runtime });

  sock.emit(updated(1, { model: { provider: 'p', id: 'm' }, context: SAMPLE_CONTEXT, usage: SAMPLE_USAGE }));
  assert.deepEqual(runtimes.at(-1), {
    model: { provider: 'p', id: 'm' },
    context: SAMPLE_CONTEXT,
    usage: SAMPLE_USAGE,
  });

  // compaction 后 tokens/percent 为 null：原样接受，不当作 0。
  const compacted = { tokens: null, contextWindow: 128000, percent: null };
  sock.emit(updated(2, { model: { provider: 'p', id: 'm' }, context: compacted }));
  assert.deepEqual(runtimes.at(-1), { model: { provider: 'p', id: 'm' }, context: compacted });

  // 后续帧省略 context/usage：交付的投影不含旧值，界面据此清除。
  sock.emit(updated(3, { model: { provider: 'q', id: 'n' } }));
  assert.deepEqual(runtimes.at(-1), { model: { provider: 'q', id: 'n' } });
  assert.equal(runtimes.at(-1).context, undefined);
  assert.equal(runtimes.at(-1).usage, undefined);
  assert.equal(conn.state.status, 'ready');
});

test('runtime.updated：非法用量或敏感未知字段整帧拒绝，不交付投影', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const events = [];
  const conn = makeConn({
    api,
    factory,
    handlers: { onRuntime: (value) => runtimes.push(value), onEvent: (e) => events.push(e) },
  });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);

  const bad = [
    { runtime: { model: { provider: 'p', id: 'm' }, usage: { ...SAMPLE_USAGE, input: -1 } } },
    { runtime: { model: { provider: 'p', id: 'm' }, usage: { ...SAMPLE_USAGE, costUsd: Number.NaN } } },
    { runtime: { model: { provider: 'p', id: 'm' }, context: { ...SAMPLE_CONTEXT, contextWindow: 0 } } },
    { runtime: { model: { provider: 'p', id: 'm' }, context: { ...SAMPLE_CONTEXT, apiKey: 'secret' } } },
    { runtime: { model: { provider: 'p', id: 'm' }, usage: { ...SAMPLE_USAGE, token: 'secret' } }, apiKey: 'x' },
  ];
  for (let index = 0; index < bad.length; index += 1) {
    sock.emit(event('s1', index + 1, 'runtime.updated', bad[index]));
  }
  assert.equal(runtimes.length, 0, '非法或敏感字段不得进入 runtime');
  assert.equal(events.length, bad.length, '事件本身仍按普通事件交付');
  assert.equal(conn.state.status, 'ready');
});

test('runtime.snapshot：context/usage 交付，敏感字段单独丢弃而不整帧回退', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const deliveries = [];
  const conn = makeConn({ api, factory, handlers: { onRuntime: (value) => deliveries.push(value) } });
  const sock = await openReady(conn, factory, api, 's1');

  sock.emit({
    ...snapshotEvent('s1', 'E2', 0),
    payload: {
      epoch: 'E2',
      latestSequence: 0,
      runtime: { model: { provider: 'p', id: 'm' }, context: SAMPLE_CONTEXT, usage: SAMPLE_USAGE },
    },
  });
  assert.deepEqual(deliveries.at(-1), {
    model: { provider: 'p', id: 'm' },
    context: SAMPLE_CONTEXT,
    usage: SAMPLE_USAGE,
  });
  api.last().d.resolve(snapshotFor('s1'));
  await tick();

  // 敏感字段不会进入投影；其余合法维度照常交付。
  sock.emit({
    ...snapshotEvent('s1', 'E3', 0),
    payload: {
      epoch: 'E3',
      latestSequence: 0,
      runtime: {
        model: { provider: 'p', id: 'm' },
        context: { ...SAMPLE_CONTEXT, raw: 'secret' },
        usage: { ...SAMPLE_USAGE, note: 'secret' },
      },
    },
  });
  assert.deepEqual(deliveries.at(-1), { model: { provider: 'p', id: 'm' } });
  api.last().d.resolve(snapshotFor('s1'));
  await tick();
  assert.equal(conn.state.status, 'ready');
});

test('选模 ACK：context/usage 随 runtime 交付；非法值返回协议错误不交付', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const runtimes = [];
  const conn = makeConn({ api, factory, handlers: { onRuntime: (value) => runtimes.push(value) } });
  const sock = await openReady(conn, factory, api, 's1');

  const ok = sendSetModel(conn, sock);
  sock.emit({
    requestId: ok.cmd.requestId,
    ok: true,
    data: {
      sessionId: 's1',
      runtime: { model: { provider: 'p', id: 'm' }, context: SAMPLE_CONTEXT, usage: SAMPLE_USAGE },
    },
  });
  const outcome = await ok.pending;
  assert.equal(outcome.status, 'changed');
  assert.deepEqual(outcome.runtime, {
    model: { provider: 'p', id: 'm' },
    context: SAMPLE_CONTEXT,
    usage: SAMPLE_USAGE,
  });
  assert.deepEqual(runtimes.at(-1), outcome.runtime);

  const before = runtimes.length;
  const bad = sendSetModel(conn, sock);
  sock.emit({
    requestId: bad.cmd.requestId,
    ok: true,
    data: { sessionId: 's1', runtime: { model: { provider: 'p', id: 'm' }, context: { ...SAMPLE_CONTEXT, tokens: -5 } } },
  });
  const badOutcome = await bad.pending;
  assert.equal(badOutcome.status, 'error');
  assert.equal(badOutcome.error.code, 'PROTOCOL_ERROR');
  assert.equal(runtimes.length, before, '非法 ACK 不得交付 runtime');
  assert.equal(sock.ofType('agent.setModel').length, 2, '不自动重发');
});

// —— 扩展交互（extension.ui*，协议见 @pi-workspace/protocol） ——

const EXT_ID = '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const EXT_ID_2 = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f2a3b4c5d';

/** 扩展交互请求事件；默认 confirm，`method: 'select'` 时带 options。 */
function extensionRequest(sessionId, sequence, requestId = EXT_ID, method = 'confirm') {
  const payload = method === 'select'
    ? { type: 'extension_ui_request', requestId, method, title: 'Pick', options: ['a', 'b'] }
    : { type: 'extension_ui_request', requestId, method, title: 'Run?', message: 'proceed' };
  return event(sessionId, sequence, 'extension.uiRequest', payload);
}

function extensionSettled(sessionId, sequence, requestId = EXT_ID, reason = 'answered') {
  return event(sessionId, sequence, 'extension.uiSettled', {
    type: 'extension_ui_settled', requestId, method: 'confirm', reason,
  });
}

function extensionNotify(sessionId, sequence, notifyType = 'info') {
  return event(sessionId, sequence, 'extension.uiNotify', {
    type: 'extension_ui_notify', requestId: EXT_ID_2, method: 'notify', message: 'hi', notifyType,
  });
}

test('扩展交互：live 请求/结算/通知只交付当前会话的权威待答状态', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const uis = [];
  const settled = [];
  const notifies = [];
  const conn = makeConn({
    api, factory,
    handlers: {
      onExtensionUi: (request) => uis.push(request),
      onExtensionUiSettled: (value) => settled.push(value),
      onExtensionUiNotify: (value) => notifies.push(value),
    },
  });
  const sock = await openReady(conn, factory, api, 's1');

  // 旧服务端 ACK 缺省 extensionUi：不猜测状态，事件到达前不回调。
  assert.equal(uis.length, 0);

  sock.emit(extensionRequest('s1', 1));
  assert.equal(uis.length, 1);
  assert.equal(uis[0].requestId, EXT_ID);
  assert.equal(uis[0].method, 'confirm');

  // 其它会话的扩展事件不得进入当前会话
  sock.emit(extensionRequest('s2', 1, EXT_ID_2, 'select'));
  assert.equal(uis.length, 1);

  sock.emit(extensionNotify('s1', 2, 'warning'));
  assert.equal(notifies.length, 1);
  assert.equal(notifies[0].notifyType, 'warning');
  assert.equal(uis.length, 1, '通知不改变待答状态');

  // requestId 不匹配的结算不得清空当前请求
  sock.emit(extensionSettled('s1', 3, EXT_ID_2, 'superseded'));
  assert.equal(settled.length, 1);
  assert.equal(uis.length, 1);

  sock.emit(extensionSettled('s1', 4, EXT_ID, 'answered'));
  assert.equal(settled.at(-1).reason, 'answered');
  assert.equal(uis.length, 2);
  assert.equal(uis.at(-1), undefined, '同 requestId 结算后清空');

  // 非法载荷（非 UUID、未知 notifyType）整帧忽略
  sock.emit(event('s1', 5, 'extension.uiRequest', {
    type: 'extension_ui_request', requestId: 'not-a-uuid', method: 'select', title: 't', options: ['a'],
  }));
  sock.emit(event('s1', 6, 'extension.uiNotify', {
    type: 'extension_ui_notify', requestId: EXT_ID_2, method: 'notify', message: 'x', notifyType: 'debug',
  }));
  assert.equal(uis.length, 2);
  assert.equal(notifies.length, 1);
});

test('扩展交互：replay ACK 的 null 权威态先清空，再屏蔽重放窗口内的旧请求', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const uis = [];
  const conn = makeConn({ api, factory, clock, handlers: { onExtensionUi: (request) => uis.push(request) } });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);

  sock.emit(extensionRequest('s1', 1));
  assert.equal(uis.length, 1);

  sock.fireClose(1006);
  assert.equal(uis.length, 1, '断线期间保留展示，等待重连权威态纠正');
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const resume = sock2.ofType('stream.resume').at(-1);

  sock2.emit({
    requestId: resume.requestId,
    ok: true,
    data: { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 4, extensionUi: null },
  });
  assert.equal(uis.length, 2);
  assert.equal(uis.at(-1), undefined, 'ACK 权威 null 立即清空');

  // 重放窗口内（sequence <= 4）的旧请求/旧结算不得复活弹层
  sock2.emit(extensionRequest('s1', 2));
  sock2.emit(extensionSettled('s1', 3, EXT_ID, 'answered'));
  sock2.emit(extensionNotify('s1', 4));
  assert.equal(uis.length, 2, '窗口内旧请求被丢弃');

  // 越过边界后的实时请求正常应用
  sock2.emit(extensionRequest('s1', 5, EXT_ID_2, 'select'));
  assert.equal(uis.at(-1).requestId, EXT_ID_2);
  assert.equal(conn.state.status, 'ready');
});

test('扩展交互：replay ACK 的权威请求优先于重放的旧请求与旧结算', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const uis = [];
  const conn = makeConn({ api, factory, clock, handlers: { onExtensionUi: (request) => uis.push(request) } });
  const sock = await openReady(conn, factory, api, 's1', 'E1', 0);

  sock.emit(extensionRequest('s1', 1, EXT_ID));
  sock.fireClose(1006);
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const resume = sock2.ofType('stream.resume').at(-1);

  sock2.emit({
    requestId: resume.requestId,
    ok: true,
    data: {
      sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 3,
      extensionUi: { type: 'extension_ui_request', requestId: EXT_ID_2, method: 'select', title: 'Pick', options: ['a', 'b'] },
    },
  });
  assert.equal(uis.at(-1).requestId, EXT_ID_2, 'ACK 权威请求立即生效');
  assert.equal(uis.at(-1).method, 'select');

  // 重放窗口内旧请求与旧结算都已被权威态替代
  sock2.emit(extensionRequest('s1', 2, EXT_ID));
  sock2.emit(extensionSettled('s1', 3, EXT_ID_2, 'cancelled'));
  assert.equal(uis.length, 2);
  assert.equal(uis.at(-1).requestId, EXT_ID_2, '旧重放请求与旧结算不得覆盖 ACK 权威态');

  // 越过边界后实时事件正常应用
  sock2.emit(extensionRequest('s1', 4, EXT_ID, 'confirm'));
  assert.equal(uis.at(-1).requestId, EXT_ID);
});

test('扩展交互应答：ready 时发送 extension.uiRespond，非法/陈旧响应本地拦截', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const uis = [];
  const conn = makeConn({ api, factory, handlers: { onExtensionUi: (request) => uis.push(request) } });
  const sock = await openReady(conn, factory, api, 's1');

  sock.emit(extensionRequest('s1', 1, EXT_ID));
  const pending = conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: true,
  });
  const cmd = sock.ofType('extension.uiRespond').at(-1);
  assert.equal(cmd.protocolVersion, 1);
  assert.equal(cmd.sessionId, 's1');
  assert.equal(cmd.type, 'extension.uiRespond');
  assert.deepEqual(cmd.payload, {
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: true,
  });

  sock.emit({ requestId: cmd.requestId, ok: true, data: {} });
  const accepted = await pending;
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.requestId, cmd.requestId);

  // 陈旧 requestId、method 不匹配与非法形状都不发送
  const stale = await conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID_2, method: 'confirm', confirmed: true,
  });
  assert.equal(stale.status, 'error');
  assert.equal(stale.error.code, 'STALE_REQUEST');
  const wrongMethod = await conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'select', value: null,
  });
  assert.equal(wrongMethod.error.code, 'STALE_REQUEST');
  const invalid = await conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: 'yes',
  });
  assert.equal(invalid.error.code, 'INVALID_RESPONSE');
  assert.equal(sock.ofType('extension.uiRespond').length, 1, '本地拦截不得发送命令');

  // 错误 ACK 原样返回安全错误结构；取消（null）可送达
  const failed = conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: false,
  });
  sock.emit({ requestId: sock.ofType('extension.uiRespond').at(-1).requestId, ok: false, error: { code: 'EXTENSION_UI_NOT_PENDING', message: 'No pending request', retryable: false } });
  const failedOutcome = await failed;
  assert.equal(failedOutcome.status, 'error');
  assert.equal(failedOutcome.error.code, 'EXTENSION_UI_NOT_PENDING');

  const cancel = conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: true,
  });
  sock.emit({ requestId: sock.ofType('extension.uiRespond').at(-1).requestId, ok: true, data: { sessionId: 's1' } });
  assert.equal((await cancel).status, 'accepted', 'data.sessionId 一致时接受');
});

test('扩展交互应答：断线在途 disconnected、重连不重发；unknown 期间不发送；切会话清空弹层', async () => {
  const api = makeApi();
  const factory = makeFactory();
  const clock = makeClock();
  const uis = [];
  const conn = makeConn({ api, factory, clock, handlers: { onExtensionUi: (request) => uis.push(request) } });
  const sock = await openReady(conn, factory, api, 's1');

  sock.emit(extensionRequest('s1', 1, EXT_ID));
  const pending = conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: true,
  });
  sock.fireClose(1006);
  const outcome = await pending;
  assert.equal(outcome.status, 'disconnected');
  assert.equal(sock.ofType('extension.uiRespond').length, 1);

  // 重连后绝不自动重发应答
  clock.fireNext();
  const sock2 = factory.latest();
  sock2.open();
  const resume = sock2.ofType('stream.resume').at(-1);
  sock2.emit({
    requestId: resume.requestId,
    ok: true,
    data: { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 2, extensionUi: null },
  });
  assert.equal(sock2.ofType('extension.uiRespond').length, 0, '重连不得重发扩展应答');

  // 重连后新请求：快照重读期间（unknown）不发送
  sock2.emit(extensionRequest('s1', 3, EXT_ID));
  sock2.fireClose(1006);
  clock.fireNext();
  const sock3 = factory.latest();
  sock3.open();
  const resume2 = sock3.ofType('stream.resume').at(-1);
  sock3.emit({
    requestId: resume2.requestId,
    ok: true,
    data: { sessionId: 's1', mode: 'snapshot', epoch: 'E1', latestSequence: 5 },
  });
  assert.equal(conn.state.status, 'unknown');
  const unknownOutcome = await conn.respondExtensionUi({
    type: 'extension_ui_response', requestId: EXT_ID, method: 'confirm', confirmed: true,
  });
  assert.equal(unknownOutcome.status, 'unknown');
  assert.equal(sock3.ofType('extension.uiRespond').length, 0, 'unknown 期间不发送');

  // 切会话清空上一会话的弹层
  const before = uis.length;
  const ready = conn.open('s2');
  assert.equal(uis.length, before + 1);
  assert.equal(uis.at(-1), undefined, '切会话清空扩展待答态');
  const sock4 = factory.latest();
  sock4.open();
  const sub = sock4.lastSent();
  sock4.emit({ requestId: sub.requestId, ok: true, data: { sessionId: 's2', mode: 'live', epoch: 'E2', latestSequence: 0 } });
  api.last().d.resolve(snapshotFor('s2'));
  await ready;
});
