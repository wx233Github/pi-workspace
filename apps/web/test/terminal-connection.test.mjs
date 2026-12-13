import assert from 'node:assert/strict';
import { test } from 'vitest';
import { TerminalConnection } from '../src/terminal-connection.ts';

// —— 测试替身 ——

const WS_URL = 'ws://127.0.0.1:8787/api/v1/ws';

/** 让串行链与异步握手推进一个宏任务。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
    types() { return socket.sent.map((frame) => JSON.parse(frame).type); },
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
  factory.all = () => sockets;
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
  const statuses = [];
  let requestCounter = 0;
  const connection = new TerminalConnection({
    url: overrides.url ?? WS_URL,
    workspaceId: overrides.workspaceId ?? 'w1',
    socketFactory: factory,
    clock,
    generateRequestId: overrides.generateRequestId ?? (() => `req-${++requestCounter}`),
    reconnect: overrides.reconnect,
    onStatus: (status, detail) => statuses.push({ status, detail }),
  });
  return {
    connection,
    factory,
    clock,
    statuses,
    statusNames() { return statuses.map((entry) => entry.status); },
    lastStatus() { return statuses.at(-1); },
  };
}

function descriptor(terminalId, overrides = {}) {
  return {
    terminalId,
    workspaceId: 'w1',
    createdAt: 0,
    cols: 80,
    rows: 24,
    status: 'running',
    exitCode: null,
    signal: null,
    ...overrides,
  };
}

function ack(socket, data) {
  const command = socket.lastSent();
  socket.emit({ requestId: command.requestId, ok: true, data });
}

function failAck(socket, error) {
  const command = socket.lastSent();
  socket.emit({ requestId: command.requestId, ok: false, error });
}

function outputEvent(terminalId, sequence, data, workspaceId = 'w1') {
  return {
    protocolVersion: 1,
    eventId: `e-${terminalId}-${sequence}`,
    type: 'terminal.output',
    timestamp: 0,
    sequence,
    machineId: 'm1',
    workspaceId,
    terminalId,
    payload: { data },
  };
}

function exitEvent(terminalId, sequence, exitCode, signal = null) {
  return {
    protocolVersion: 1,
    eventId: `x-${terminalId}-${sequence}`,
    type: 'terminal.exit',
    timestamp: 0,
    sequence,
    machineId: 'm1',
    workspaceId: 'w1',
    terminalId,
    payload: { exitCode, signal },
  };
}

function gapEvent(terminalId, sequence, firstAvailableSequence) {
  return {
    protocolVersion: 1,
    eventId: `g-${terminalId}-${sequence}`,
    type: 'terminal.gap',
    timestamp: 0,
    sequence,
    machineId: 'm1',
    workspaceId: 'w1',
    terminalId,
    payload: { firstAvailableSequence },
  };
}

/** 连接并完成 terminal.list 握手。 */
async function openLive(context, terminals = []) {
  const promise = context.connection.connect();
  const socket = context.factory.latest();
  socket.open();
  ack(socket, { terminals });
  await promise;
  return socket;
}

/** 记录单个终端的回调。 */
function recorder() {
  const data = [];
  const exits = [];
  const gaps = [];
  return {
    data,
    exits,
    gaps,
    handlers: {
      onData: (chunk) => data.push(chunk),
      onExit: (info) => exits.push(info),
      onGap: (info) => gaps.push(info),
    },
    texts() { return data.map((chunk) => chunk.data); },
  };
}

// —— 行为用例 ——

test('connect 在 open 后发送 terminal.list 信封并返回 descriptor 列表', async () => {
  const context = makeConn();
  const promise = context.connection.connect();
  assert.deepEqual(context.statusNames(), ['connecting']);

  const socket = context.factory.latest();
  assert.equal(socket.url, WS_URL);
  socket.open();
  const command = socket.lastSent();
  assert.equal(command.protocolVersion, 1);
  assert.equal(command.type, 'terminal.list');
  assert.equal(command.workspaceId, 'w1');
  assert.equal(typeof command.requestId, 'string');
  assert.ok(!('terminalId' in command));
  assert.ok(!('sessionId' in command));
  assert.deepEqual(command.payload, {});

  ack(socket, { terminals: [descriptor('t1'), descriptor('t2', { status: 'exited', exitCode: 0 })] });
  const terminals = await promise;
  assert.deepEqual(terminals.map((entry) => entry.terminalId), ['t1', 't2']);
  assert.equal(context.lastStatus().status, 'live');
  assert.deepEqual(context.connection.terminals.map((entry) => entry.terminalId), ['t1', 't2']);
  context.connection.dispose();
});

test('create 发送尺寸载荷、不带 terminalId，并返回 descriptor', async () => {
  const context = makeConn();
  const socket = await openLive(context);

  const promise = context.connection.create(120, 40);
  const command = socket.lastSent();
  assert.equal(command.type, 'terminal.create');
  assert.equal(command.workspaceId, 'w1');
  assert.ok(!('terminalId' in command));
  assert.deepEqual(command.payload, { cols: 120, rows: 40 });

  ack(socket, { descriptor: descriptor('t1', { cols: 120, rows: 40 }), latestSequence: 0 });
  const created = await promise;
  assert.equal(created.terminalId, 't1');
  assert.equal(created.cols, 120);
  assert.equal(created.rows, 40);
  context.connection.dispose();
});

test('attach 首次不带 afterSequence，以 ACK 的 latestSequence 为游标，输出按序交付', async () => {
  const context = makeConn();
  const socket = await openLive(context);
  const rec = recorder();
  context.connection.subscribe('t1', rec.handlers);

  const promise = context.connection.attach('t1');
  const command = socket.lastSent();
  assert.equal(command.type, 'terminal.attach');
  assert.equal(command.terminalId, 't1');
  assert.deepEqual(command.payload, {});

  ack(socket, { descriptor: descriptor('t1'), latestSequence: 5 });
  await promise;

  // 附加前的旧输出（sequence <= 5）不交付。
  socket.emit(outputEvent('t1', 3, 'old'));
  assert.deepEqual(rec.texts(), []);

  socket.emit(outputEvent('t1', 6, 'a'));
  socket.emit(outputEvent('t1', 7, 'b'));
  // 重复与迟到帧不重复交付。
  socket.emit(outputEvent('t1', 7, 'b'));
  socket.emit(outputEvent('t1', 6, 'a'));
  assert.deepEqual(rec.texts(), ['a', 'b']);
  assert.deepEqual(rec.data.map((chunk) => chunk.sequence), [6, 7]);

  // 其它工作区的帧即使 terminalId 相同也忽略。
  socket.emit(outputEvent('t1', 8, 'other', 'w2'));
  assert.deepEqual(rec.texts(), ['a', 'b']);
  context.connection.dispose();
});

test('write 发送 input 并返回字节数，超过 16KiB 按 UTF-8 分片且不切断码点', async () => {
  const context = makeConn();
  const socket = await openLive(context);

  const first = context.connection.write('t1', 'ls\n');
  await tick();
  const command = socket.lastSent();
  assert.equal(command.type, 'terminal.input');
  assert.equal(command.terminalId, 't1');
  assert.deepEqual(command.payload, { data: 'ls\n' });
  ack(socket, { terminalId: 't1', bytes: 3 });
  assert.equal(await first, 3);

  // 6000 个三字节字符 = 18000 字节，必须在 16384 字节处切开且不出现半个码点。
  const data = '汉'.repeat(6000);
  const chunked = context.connection.write('t1', data);
  await tick();
  const chunkOne = socket.lastSent();
  assert.equal(chunkOne.payload.data, data.slice(0, 5461));
  ack(socket, { terminalId: 't1', bytes: 16383 });
  await tick();
  const chunkTwo = socket.lastSent();
  assert.equal(chunkTwo.payload.data, data.slice(5461));
  ack(socket, { terminalId: 't1', bytes: 539 * 3 });
  assert.equal(await chunked, 18000);
  context.connection.dispose();
});

test('resize 发送列数与行数并校验回执', async () => {
  const context = makeConn();
  const socket = await openLive(context);

  const promise = context.connection.resize('t1', 100, 30);
  const command = socket.lastSent();
  assert.equal(command.type, 'terminal.resize');
  assert.equal(command.terminalId, 't1');
  assert.deepEqual(command.payload, { cols: 100, rows: 30 });
  ack(socket, { terminalId: 't1', cols: 100, rows: 30 });
  await promise;

  // 回执 terminalId 不匹配视为协议错误并终止。
  const mismatch = context.connection.resize('t1', 80, 24);
  failAck(socket, { code: 'PROTOCOL_ERROR', message: 'Terminal acknowledgement mismatch', retryable: false });
  await assert.rejects(mismatch, (error) => error.code === 'PROTOCOL_ERROR');
  assert.equal(context.lastStatus().status, 'stopped');
});

test('断线重连：重新 list 并按已存游标 attach，续传期间输出', async () => {
  const context = makeConn();
  const socket = await openLive(context, [descriptor('t1')]);
  const rec = recorder();
  context.connection.subscribe('t1', rec.handlers);

  const attached = context.connection.attach('t1');
  ack(socket, { descriptor: descriptor('t1'), latestSequence: 5 });
  await attached;
  socket.emit(outputEvent('t1', 6, 'a'));
  assert.deepEqual(rec.texts(), ['a']);

  socket.fireClose(1006);
  assert.equal(context.lastStatus().status, 'reconnecting');
  assert.equal(context.clock.pending().length, 1);

  context.clock.fireNext();
  const resumed = context.factory.latest();
  assert.notEqual(resumed, socket);
  resumed.open();
  assert.equal(resumed.lastSent().type, 'terminal.list');
  ack(resumed, { terminals: [descriptor('t1')] });

  await tick();
  const reattach = resumed.lastSent();
  assert.equal(reattach.type, 'terminal.attach');
  assert.equal(reattach.terminalId, 't1');
  assert.deepEqual(reattach.payload, { afterSequence: 6 });

  // ACK 的 latestSequence 不能覆盖本地游标，否则重放事件会被误判为旧帧。
  ack(resumed, { descriptor: descriptor('t1'), latestSequence: 9 });
  await tick();
  resumed.emit(outputEvent('t1', 7, 'b'));
  resumed.emit(outputEvent('t1', 8, 'c'));
  resumed.emit(outputEvent('t1', 9, 'd'));
  assert.deepEqual(rec.texts(), ['a', 'b', 'c', 'd']);
  assert.equal(context.lastStatus().status, 'live');

  // 旧 socket 的迟到帧不再交付。
  socket.emit(outputEvent('t1', 10, 'late'));
  assert.deepEqual(rec.texts(), ['a', 'b', 'c', 'd']);
  context.connection.dispose();
});

test('重连后列表里已不存在的终端按退出通知，不无限等待', async () => {
  const context = makeConn();
  const socket = await openLive(context, [descriptor('t1')]);
  const rec = recorder();
  context.connection.subscribe('t1', rec.handlers);
  const attached = context.connection.attach('t1');
  ack(socket, { descriptor: descriptor('t1'), latestSequence: 0 });
  await attached;

  socket.fireClose(1006);
  context.clock.fireNext();
  const resumed = context.factory.latest();
  resumed.open();
  ack(resumed, { terminals: [] });
  await tick();

  assert.deepEqual(rec.exits, [{ terminalId: 't1', exitCode: null, signal: null }]);
  assert.equal(context.lastStatus().status, 'live');
  context.connection.dispose();
});

test('terminal.exit 交付退出码并从跟踪中移除；terminal.gap 交付回放起点', async () => {
  const context = makeConn();
  const socket = await openLive(context);
  const rec = recorder();
  context.connection.subscribe('t1', rec.handlers);
  const attached = context.connection.attach('t1');
  ack(socket, { descriptor: descriptor('t1'), latestSequence: 0 });
  await attached;

  socket.emit(gapEvent('t1', 1, 40));
  assert.deepEqual(rec.gaps, [{ terminalId: 't1', firstAvailableSequence: 40 }]);
  socket.emit(outputEvent('t1', 40, 'after-gap'));
  assert.deepEqual(rec.texts(), ['after-gap']);

  socket.emit(exitEvent('t1', 41, 0));
  assert.deepEqual(rec.exits, [{ terminalId: 't1', exitCode: 0, signal: null }]);
  // 退出后不再交付输出。
  socket.emit(outputEvent('t1', 42, 'ignored'));
  assert.deepEqual(rec.texts(), ['after-gap']);
  context.connection.dispose();
});

test('detach 解除输出订阅但绝不关闭 PTY', async () => {
  const context = makeConn();
  const socket = await openLive(context);
  const rec = recorder();
  context.connection.subscribe('t1', rec.handlers);
  const attached = context.connection.attach('t1');
  ack(socket, { descriptor: descriptor('t1'), latestSequence: 0 });
  await attached;

  const detaching = context.connection.detach('t1');
  const command = socket.lastSent();
  assert.equal(command.type, 'terminal.detach');
  assert.equal(command.terminalId, 't1');
  assert.deepEqual(command.payload, {});
  ack(socket, { terminalId: 't1', detached: true });
  await detaching;

  socket.emit(outputEvent('t1', 1, 'ignored'));
  assert.deepEqual(rec.texts(), []);
  assert.ok(!socket.types().includes('terminal.close'));
  context.connection.dispose();
});

test('dispose 只 detach 已订阅终端并关闭 socket，不发送 terminal.close', async () => {
  const context = makeConn();
  const socket = await openLive(context);
  const rec = recorder();
  context.connection.subscribe('t1', rec.handlers);
  const attached = context.connection.attach('t1');
  ack(socket, { descriptor: descriptor('t1'), latestSequence: 0 });
  await attached;

  context.connection.dispose();
  assert.equal(context.lastStatus().status, 'stopped');
  assert.equal(context.lastStatus().detail?.code, 'DISPOSED');
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(context.clock.pending().length, 0);

  const types = socket.types();
  assert.ok(types.includes('terminal.detach'));
  assert.ok(!types.includes('terminal.close'));

  socket.emit(outputEvent('t1', 1, 'ignored'));
  assert.deepEqual(rec.texts(), []);
});

test('不可重试命令错误终止连接并拒绝 connect', async () => {
  const context = makeConn();
  const promise = context.connection.connect();
  const socket = context.factory.latest();
  socket.open();

  failAck(socket, { code: 'WORKSPACE_UNAVAILABLE', message: 'Workspace is not accessible', retryable: false });
  await assert.rejects(promise, (error) => error.code === 'WORKSPACE_UNAVAILABLE');
  assert.equal(context.lastStatus().status, 'stopped');
  assert.equal(context.clock.pending().length, 0);
});

test('认证拒绝（4401）终止且不重连，connect 被拒绝', async () => {
  const context = makeConn();
  const promise = context.connection.connect();
  const socket = context.factory.latest();
  socket.open();

  socket.fireClose(4401);
  await assert.rejects(promise, (error) => error.code === 'UNAUTHORIZED');
  assert.equal(context.lastStatus().status, 'stopped');
  assert.equal(context.clock.pending().length, 0);
});

test('可重试命令错误重建通道并退避重连，connect 最终成功', async () => {
  const context = makeConn();
  const promise = context.connection.connect();
  const socket = context.factory.latest();
  socket.open();

  failAck(socket, { code: 'BUSY', message: 'Terminal service is busy', retryable: true });
  assert.equal(context.lastStatus().status, 'reconnecting');
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(context.clock.pending().length, 1);

  context.clock.fireNext();
  const retried = context.factory.latest();
  assert.notEqual(retried, socket);
  retried.open();
  assert.equal(retried.lastSent().type, 'terminal.list');
  ack(retried, { terminals: [descriptor('t1')] });

  const terminals = await promise;
  assert.deepEqual(terminals.map((entry) => entry.terminalId), ['t1']);
  assert.equal(context.lastStatus().status, 'live');
  context.connection.dispose();
});

test('重连次数耗尽后终止并拒绝 connect', async () => {
  const context = makeConn({ reconnect: { maxAttempts: 1 } });
  const promise = context.connection.connect();
  const socket = context.factory.latest();
  socket.open();
  socket.fireClose(1006);

  context.clock.fireNext();
  const retried = context.factory.latest();
  retried.open();
  retried.fireClose(1006);

  await assert.rejects(promise, (error) => error.code === 'RECONNECT_EXHAUSTED');
  assert.equal(context.lastStatus().status, 'stopped');
  assert.equal(context.clock.pending().length, 0);
});

test('无效 ACK 数据明确反馈 PROTOCOL_ERROR 并终止', async () => {
  const context = makeConn();
  const promise = context.connection.connect();
  const socket = context.factory.latest();
  socket.open();

  // descriptor 缺 status 字段：不能当作合法列表。
  ack(socket, { terminals: [{ terminalId: 't1', workspaceId: 'w1', createdAt: 0, cols: 80, rows: 24 }] });
  await assert.rejects(promise, (error) => error.code === 'PROTOCOL_ERROR');
  assert.equal(context.lastStatus().status, 'stopped');
});

test('未连接时写入直接以 NOT_CONNECTED 拒绝，非法输入不发送', async () => {
  const context = makeConn();
  await assert.rejects(context.connection.write('t1', 'x'), (error) => error.code === 'NOT_CONNECTED');

  const socket = await openLive(context);
  await assert.rejects(context.connection.write('t1', ''), (error) => error.code === 'INVALID_INPUT');
  assert.equal(socket.types().filter((type) => type === 'terminal.input').length, 0);
  context.connection.dispose();
});
