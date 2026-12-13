import assert from 'node:assert/strict';
import { test } from 'vitest';
import { WorkspaceConnection } from '../src/workspace-connection.ts';

// —— 测试替身 ——

const WS_URL = 'ws://127.0.0.1:8787/api/v1/ws';

function makeSocket() {
  const socket = {
    readyState: 0,
    sent: [],
    closeCalls: [],
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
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
  factory.latest = () => sockets.at(-1);
  return factory;
}

function makeClock() {
  const timers = new Map();
  let seq = 0;
  return {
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
}

function makeConn(overrides = {}) {
  const factory = overrides.factory ?? makeFactory();
  const clock = overrides.clock ?? makeClock();
  let requestCounter = 0;
  const connection = new WorkspaceConnection({
    url: overrides.url ?? WS_URL,
    socketFactory: factory,
    clock,
    generateRequestId: overrides.generateRequestId ?? (() => `req-${++requestCounter}`),
    ...(overrides.reconnect === undefined ? {} : { reconnect: overrides.reconnect }),
  });
  return { connection, factory, clock };
}

function recorder() {
  const invalidations = [];
  const statuses = [];
  return {
    invalidations,
    statuses,
    handlers: {
      onInvalidate: (event) => invalidations.push(event),
      onStatus: (status, detail) => statuses.push({ status, detail }),
    },
    statusNames() { return statuses.map((entry) => entry.status); },
    lastStatus() { return statuses.at(-1); },
  };
}

function changedEvent(workspaceId, sequence, revision, reason = 'changed') {
  return {
    protocolVersion: 1,
    eventId: `e-${workspaceId}-${sequence}`,
    type: 'workspace.changed',
    timestamp: 0,
    machineId: 'm1',
    workspaceId,
    sequence,
    payload: { revision, reason },
  };
}

function snapshotEvent(workspaceId, epoch, latestSequence, sequence = latestSequence) {
  return {
    protocolVersion: 1,
    eventId: `snap-${workspaceId}-${latestSequence}`,
    type: 'workspace.snapshot',
    timestamp: 0,
    machineId: 'm1',
    workspaceId,
    sequence,
    payload: { epoch, latestSequence },
  };
}

function ack(socket, workspaceId, { mode = 'live', epoch = 'E1', latestSequence = 0 } = {}) {
  const command = socket.lastSent();
  socket.emit({
    requestId: command.requestId,
    ok: true,
    data: { workspaceId, mode, epoch, latestSequence },
  });
}

/** 订阅并完成 live ACK。 */
function startLive(connection, factory, rec, workspaceId = 'w1', epoch = 'E1', baseline = 0) {
  connection.subscribe(workspaceId, rec.handlers);
  const socket = factory.latest();
  socket.open();
  ack(socket, workspaceId, { mode: 'live', epoch, latestSequence: baseline });
  return socket;
}

// —— 行为用例 ——

test('subscribe 在 open 后发送 workspace.subscribe 信封，live ACK 后进入 live', () => {
  const { connection, factory } = makeConn();
  const rec = recorder();

  assert.throws(() => connection.subscribe(''), RangeError);
  connection.subscribe('w1', rec.handlers);
  assert.deepEqual(rec.statusNames(), ['subscribing']);

  const socket = factory.latest();
  assert.equal(socket.url, WS_URL);
  socket.open();
  const command = socket.lastSent();
  assert.equal(command.protocolVersion, 1);
  assert.equal(command.type, 'workspace.subscribe');
  assert.equal(command.workspaceId, 'w1');
  assert.equal(typeof command.requestId, 'string');
  assert.ok(command.requestId.length > 0);
  assert.ok(!('sessionId' in command));

  ack(socket, 'w1', { mode: 'live', epoch: 'E1', latestSequence: 5 });
  assert.deepEqual(rec.statusNames(), ['subscribing', 'live']);
  connection.dispose();
});

test('workspace.changed 触发失效通知，重复 revision 不重复通知', () => {
  const { connection, factory } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec);

  socket.emit(changedEvent('w1', 1, 1, 'changed'));
  assert.deepEqual(rec.invalidations, [{ reason: 'changed', revision: 1, source: 'event' }]);

  socket.emit(changedEvent('w1', 2, 1, 'changed'));
  assert.equal(rec.invalidations.length, 1);
  connection.dispose();
});

for (const reason of ['root-changed', 'watch-error']) {
  test(`${reason} 失效后重连 resume 新 epoch 快照并继续接收事件`, () => {
    const { connection, factory, clock } = makeConn();
    const rec = recorder();
    const original = startLive(connection, factory, rec, 'w1', 'E1', 1);

    original.emit(changedEvent('w1', 2, 1, reason));
    assert.deepEqual(rec.invalidations, [{ reason, revision: 1, source: 'event' }]);
    assert.equal(original.closeCalls.length, 1);
    assert.equal(rec.lastStatus().status, 'recovering');
    assert.equal(clock.pending().length, 1);

    clock.fireNext();
    const resumed = factory.latest();
    resumed.open();
    assert.equal(resumed.lastSent().type, 'workspace.resume');
    assert.deepEqual(resumed.lastSent().payload, { lastSequence: 2, epoch: 'E1' });

    ack(resumed, 'w1', { mode: 'snapshot', epoch: 'E2', latestSequence: 0 });
    resumed.emit(snapshotEvent('w1', 'E2', 0));
    assert.equal(rec.lastStatus().status, 'live');

    // 新 epoch 的 revision 从 1 重新开始，不能被旧 epoch 的 revision 吞掉。
    resumed.emit(changedEvent('w1', 1, 1));
    assert.deepEqual(rec.invalidations, [
      { reason, revision: 1, source: 'event' },
      { reason: 'changed', source: 'snapshot' },
      { reason: 'changed', revision: 1, source: 'event' },
    ]);
    connection.dispose();
  });
}

test('workspace.snapshot 控制帧同样触发刷新，且不因 revision 去重漏掉后续事件', () => {
  const { connection, factory } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec);

  socket.emit(snapshotEvent('w1', 'E1', 3));
  assert.deepEqual(rec.invalidations, [{ reason: 'changed', source: 'snapshot' }]);
  assert.equal(rec.lastStatus().status, 'live');

  // 快照后服务端 revision 可能从任意值继续；不能因为快照前的去重记录而漏掉。
  socket.emit(changedEvent('w1', 4, 1, 'changed'));
  assert.deepEqual(rec.invalidations.at(-1), { reason: 'changed', revision: 1, source: 'event' });
  assert.equal(rec.invalidations.length, 2);
  connection.dispose();
});

test('断线重连发送 workspace.resume（带 epoch 与真实 lastSequence），replay 消费到终点后回到 live', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec, 'w1', 'E1', 5);

  socket.emit(changedEvent('w1', 6, 1));
  assert.equal(rec.invalidations.length, 1);

  socket.fireClose(1006);
  assert.equal(rec.lastStatus().status, 'recovering');
  assert.equal(clock.pending().length, 1);

  clock.fireNext();
  const resumed = factory.latest();
  assert.notEqual(resumed, socket);
  resumed.open();
  const command = resumed.lastSent();
  assert.equal(command.type, 'workspace.resume');
  assert.equal(command.workspaceId, 'w1');
  assert.deepEqual(command.payload, { lastSequence: 6, epoch: 'E1' });
  assert.ok(!('sessionId' in command));

  ack(resumed, 'w1', { mode: 'replay', epoch: 'E1', latestSequence: 8 });
  assert.equal(rec.lastStatus().status, 'replaying');

  resumed.emit(changedEvent('w1', 7, 2));
  resumed.emit(changedEvent('w1', 8, 3));
  assert.equal(rec.lastStatus().status, 'live');
  assert.deepEqual(rec.invalidations.map((event) => event.revision), [1, 2, 3]);
  connection.dispose();
});

test('认证拒绝（4401）终止连接并通知，不安排重连', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec);

  socket.fireClose(4401);
  const last = rec.lastStatus();
  assert.equal(last.status, 'stopped');
  assert.equal(last.detail?.code, 'UNAUTHORIZED');
  assert.equal(clock.pending().length, 0);
  connection.dispose();
});

test('不可重试命令错误终止并给出错误码', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  connection.subscribe('w1', rec.handlers);
  const socket = factory.latest();
  socket.open();
  const command = socket.lastSent();

  socket.emit({
    requestId: command.requestId,
    ok: false,
    error: { code: 'WORKSPACE_UNAVAILABLE', message: 'Workspace is not accessible', retryable: false },
  });
  const last = rec.lastStatus();
  assert.equal(last.status, 'stopped');
  assert.equal(last.detail?.code, 'WORKSPACE_UNAVAILABLE');
  assert.equal(clock.pending().length, 0);
  connection.dispose();
});

test('可重试命令错误进入 recovering 并按退避重连', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  connection.subscribe('w1', rec.handlers);
  const socket = factory.latest();
  socket.open();
  const command = socket.lastSent();

  socket.emit({
    requestId: command.requestId,
    ok: false,
    error: { code: 'TOO_MANY_WATCHES', message: 'Too many watched workspaces', retryable: true },
  });
  const last = rec.lastStatus();
  assert.equal(last.status, 'recovering');
  assert.equal(last.detail?.code, 'TOO_MANY_WATCHES');
  assert.equal(clock.pending().length, 1);

  clock.fireNext();
  const retried = factory.latest();
  assert.notEqual(retried, socket);
  retried.open();
  assert.equal(retried.lastSent().type, 'workspace.subscribe');
  connection.dispose();
});

test('UNSUPPORTED_PLATFORM 标记 unsupported 并终止，不重试', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  connection.subscribe('w1', rec.handlers);
  const socket = factory.latest();
  socket.open();
  const command = socket.lastSent();

  socket.emit({
    requestId: command.requestId,
    ok: false,
    error: { code: 'UNSUPPORTED_PLATFORM', message: 'Platform does not support file watching', retryable: false },
  });
  assert.equal(rec.lastStatus().status, 'unsupported');
  assert.equal(clock.pending().length, 0);
  connection.dispose();
});

test('无效 ACK 结构明确反馈 PROTOCOL_ERROR 并终止', () => {
  const { connection, factory } = makeConn();
  const rec = recorder();
  connection.subscribe('w1', rec.handlers);
  const socket = factory.latest();
  socket.open();
  const command = socket.lastSent();

  socket.emit({
    requestId: command.requestId,
    ok: true,
    data: { workspaceId: 'w1', mode: 'live', epoch: '', latestSequence: 0 },
  });
  const last = rec.lastStatus();
  assert.equal(last.status, 'stopped');
  assert.equal(last.detail?.code, 'PROTOCOL_ERROR');
  connection.dispose();
});

test('dispose 关闭 socket、停止重连并忽略迟到事件', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec);

  connection.dispose();
  assert.equal(rec.lastStatus().status, 'stopped');
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(clock.pending().length, 0);

  const before = rec.invalidations.length;
  socket.emit(changedEvent('w1', 1, 1));
  assert.equal(rec.invalidations.length, before);
  assert.equal(rec.lastStatus().status, 'stopped');
});

test('切换 workspace 先释放旧订阅，旧 socket 的迟到事件不再通知', () => {
  const { connection, factory } = makeConn();
  const rec = recorder();
  const oldSocket = startLive(connection, factory, rec, 'w1');

  connection.subscribe('w2', rec.handlers);
  assert.equal(oldSocket.closeCalls.length, 1);

  const socket = factory.latest();
  assert.notEqual(socket, oldSocket);
  socket.open();
  const command = socket.lastSent();
  assert.equal(command.type, 'workspace.subscribe');
  assert.equal(command.workspaceId, 'w2');
  ack(socket, 'w2', { mode: 'live', epoch: 'E2', latestSequence: 0 });

  const before = rec.invalidations.length;
  oldSocket.emit(changedEvent('w1', 1, 1));
  assert.equal(rec.invalidations.length, before);

  // 其它工作区的事件即使到达新 socket 也必须忽略。
  socket.emit(changedEvent('w1', 1, 1));
  assert.equal(rec.invalidations.length, before);

  socket.emit(changedEvent('w2', 1, 1));
  assert.equal(rec.invalidations.length, before + 1);
  connection.dispose();
});

test('序号缺口触发 resume 补齐，不交付缺口事件', () => {
  const { connection, factory } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec, 'w1', 'E1', 0);

  socket.emit(changedEvent('w1', 2, 2));
  assert.equal(rec.invalidations.length, 0);
  assert.equal(rec.lastStatus().status, 'recovering');
  const resume = socket.lastSent();
  assert.equal(resume.type, 'workspace.resume');
  assert.deepEqual(resume.payload, { lastSequence: 0, epoch: 'E1' });

  ack(socket, 'w1', { mode: 'replay', epoch: 'E1', latestSequence: 2 });
  socket.emit(changedEvent('w1', 1, 1));
  socket.emit(changedEvent('w1', 2, 2));
  assert.deepEqual(rec.invalidations.map((event) => event.revision), [1, 2]);
  assert.equal(rec.lastStatus().status, 'live');
  connection.dispose();
});

test('首次订阅尚未确认时断线，重连重新 subscribe 而不是 resume', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  connection.subscribe('w1', rec.handlers);
  const socket = factory.latest();
  socket.open();

  socket.fireClose(1006);
  clock.fireNext();
  const retried = factory.latest();
  retried.open();
  assert.equal(retried.lastSent().type, 'workspace.subscribe');
  connection.dispose();
});

test('resume 返回 snapshot 时等待 workspace.snapshot 控制帧并触发整体刷新', () => {
  const { connection, factory, clock } = makeConn();
  const rec = recorder();
  const socket = startLive(connection, factory, rec, 'w1', 'E1', 3);

  socket.fireClose(1006);
  clock.fireNext();
  const resumed = factory.latest();
  resumed.open();
  assert.equal(resumed.lastSent().type, 'workspace.resume');

  ack(resumed, 'w1', { mode: 'snapshot', epoch: 'E2', latestSequence: 1 });
  assert.equal(rec.lastStatus().status, 'snapshot');

  resumed.emit(snapshotEvent('w1', 'E2', 1));
  assert.deepEqual(rec.invalidations, [{ reason: 'changed', source: 'snapshot' }]);
  assert.equal(rec.lastStatus().status, 'live');

  // 新纪元从 sequence 1 继续：下一条 2 不应被误判为重复或缺口。
  resumed.emit(changedEvent('w1', 2, 1));
  assert.deepEqual(rec.invalidations.at(-1), { reason: 'changed', revision: 1, source: 'event' });
  assert.equal(rec.invalidations.length, 2);
  connection.dispose();
});
