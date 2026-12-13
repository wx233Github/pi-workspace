import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ReplayCursor } from '../src/replay-cursor.ts';

/** 构造一条服务端应用事件（无 epoch，序号由流分配）。 */
function event(sessionId, sequence, type = 'message.delta', payload = null) {
  return {
    protocolVersion: 1,
    eventId: `e-${sessionId}-${sequence}`,
    type,
    timestamp: 0,
    machineId: 'm1',
    sessionId,
    sequence,
    payload,
  };
}

/** 构造一条 runtime.snapshot 事件（epoch 与 latestSequence 在 payload 内）。 */
function snapshot(sessionId, epoch, latestSequence) {
  return {
    protocolVersion: 1,
    eventId: `snap-${sessionId}-${latestSequence}`,
    type: 'runtime.snapshot',
    timestamp: 0,
    machineId: 'm1',
    sessionId,
    sequence: latestSequence,
    payload: { epoch, latestSequence },
  };
}

/** 构造成功 ACK。 */
function ack(requestId, data) {
  return { requestId, ok: true, data };
}

test('订阅 ACK 以最新序号为基线，按序应用事件并拒绝重复', () => {
  const cursor = new ReplayCursor();
  const command = cursor.subscribe('s1', 'r1');
  assert.equal(command.type, 'stream.subscribe');
  assert.deepEqual(command.payload, {});

  const ackResult = cursor.handleAck(ack('r1', { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 5 }));
  assert.equal(ackResult.kind, 'ack');
  assert.deepEqual(cursor.position('s1'), { sessionId: 's1', epoch: 'E1', sequence: 5 });

  // 基线之前的序号是重复，不推进
  assert.equal(cursor.handleEvent(event('s1', 5)).kind, 'duplicate');
  assert.equal(cursor.position('s1').sequence, 5);
  // 紧随其后的事件被应用
  assert.equal(cursor.handleEvent(event('s1', 6)).kind, 'applied');
  assert.equal(cursor.position('s1').sequence, 6);
});

test('replay 模式的 ACK 不消费事件，游标停在请求点后由重放事件逐条推进', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'sub');
  cursor.handleAck(ack('sub', { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 1 }));

  const resumeCommand = cursor.resume('s1', 'res');
  assert.equal(resumeCommand.type, 'stream.resume');
  assert.deepEqual(resumeCommand.payload, { lastSequence: 1, epoch: 'E1' });

  // 服务端还有 2、3，但 ACK 的 latestSequence=3 不能把游标直接吞到 3
  const replayAck = cursor.handleAck(ack('res', { sessionId: 's1', mode: 'replay', epoch: 'E1', latestSequence: 3 }));
  assert.equal(replayAck.kind, 'ack');
  assert.equal(replayAck.mode, 'replay');
  assert.equal(cursor.position('s1').sequence, 1);

  assert.equal(cursor.handleEvent(event('s1', 2)).kind, 'applied');
  assert.equal(cursor.handleEvent(event('s1', 3)).kind, 'applied');
  assert.equal(cursor.position('s1').sequence, 3);
  // 重放结束后转实时
  assert.equal(cursor.handleEvent(event('s1', 4)).kind, 'applied');
});

test('sequence 缺口被检测且不推进游标；恢复只发 stream.resume，绝不重发 Prompt', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'sub');
  cursor.handleAck(ack('sub', { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 1 }));
  assert.equal(cursor.handleEvent(event('s1', 2)).kind, 'applied');

  const gap = cursor.handleEvent(event('s1', 4));
  assert.equal(gap.kind, 'gap');
  assert.equal(gap.expected, 3);
  assert.equal(gap.received, 4);
  assert.equal(cursor.position('s1').sequence, 2, '缺口不推进游标');

  const recovery = cursor.resume('s1', 'res-2');
  assert.equal(recovery.type, 'stream.resume');
  assert.deepEqual(recovery.payload, { lastSequence: 2, epoch: 'E1' });
  assert.equal('prompt' in cursor, false, '游标不得提供自动重发 Prompt 的能力');
});

test('快照纪元切换接受相同或更低的序号（服务重启后序号归零）', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'sub');
  cursor.handleAck(ack('sub', { sessionId: 's1', mode: 'live', epoch: 'E-old', latestSequence: 50 }));

  const rollover = cursor.handleEvent(snapshot('s1', 'E-new', 2));
  assert.equal(rollover.kind, 'snapshot');
  assert.equal(rollover.rolledOver, true);
  assert.equal(rollover.sequence, 2);
  assert.deepEqual(cursor.position('s1'), { sessionId: 's1', epoch: 'E-new', sequence: 2 });

  assert.equal(cursor.handleEvent(event('s1', 3)).kind, 'applied');

  // 纪元切换时相同序号也接受
  const equalCursor = new ReplayCursor();
  equalCursor.subscribe('s1', 's');
  equalCursor.handleAck(ack('s', { sessionId: 's1', mode: 'live', epoch: 'E-old', latestSequence: 7 }));
  const equalRollover = equalCursor.handleEvent(snapshot('s1', 'E-new', 7));
  assert.equal(equalRollover.kind, 'snapshot');
  assert.equal(equalRollover.rolledOver, true);
  assert.equal(equalRollover.sequence, 7);
});

test('resume 得到 snapshot 模式时，由随后的快照事件提交纪元切换', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'sub');
  cursor.handleAck(ack('sub', { sessionId: 's1', mode: 'live', epoch: 'E-old', latestSequence: 50 }));

  cursor.resume('s1', 'res');
  const snapshotAck = cursor.handleAck(ack('res', { sessionId: 's1', mode: 'snapshot', epoch: 'E-new', latestSequence: 0 }));
  assert.equal(snapshotAck.mode, 'snapshot');
  // ACK 本身不改游标
  assert.deepEqual(cursor.position('s1'), { sessionId: 's1', epoch: 'E-old', sequence: 50 });

  const applied = cursor.handleEvent(snapshot('s1', 'E-new', 0));
  assert.equal(applied.kind, 'snapshot');
  assert.equal(applied.rolledOver, true);
  assert.deepEqual(cursor.position('s1'), { sessionId: 's1', epoch: 'E-new', sequence: 0 });
});

test('同一纪元内快照只能前进，更低序号视为重复', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'sub');
  cursor.handleAck(ack('sub', { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 10 }));

  const forward = cursor.handleEvent(snapshot('s1', 'E1', 12));
  assert.equal(forward.kind, 'snapshot');
  assert.equal(forward.rolledOver, false);
  assert.equal(cursor.position('s1').sequence, 12);

  assert.equal(cursor.handleEvent(snapshot('s1', 'E1', 11)).kind, 'duplicate');
  assert.equal(cursor.position('s1').sequence, 12);
});

test('游标按会话隔离，互不干扰', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'a');
  cursor.handleAck(ack('a', { sessionId: 's1', mode: 'live', epoch: 'E', latestSequence: 0 }));
  cursor.subscribe('s2', 'b');
  cursor.handleAck(ack('b', { sessionId: 's2', mode: 'live', epoch: 'E', latestSequence: 10 }));

  assert.equal(cursor.handleEvent(event('s1', 1)).kind, 'applied');
  assert.equal(cursor.handleEvent(event('s2', 11)).kind, 'applied');
  assert.equal(cursor.position('s1').sequence, 1);
  assert.equal(cursor.position('s2').sequence, 11);

  // s1 出现缺口不影响 s2
  assert.equal(cursor.handleEvent(event('s1', 3)).kind, 'gap');
  assert.equal(cursor.position('s2').sequence, 11);
  assert.equal(cursor.positions().length, 2);
});

test('无游标时 resume 从 0 开始且省略 epoch', () => {
  const cursor = new ReplayCursor();
  const command = cursor.resume('s1', 'r0');
  assert.equal(command.type, 'stream.resume');
  assert.equal(command.payload.lastSequence, 0);
  assert.equal('epoch' in command.payload, false);
});

test('跨线输入被严格校验，非法信封与 ACK 全部拒绝', () => {
  const cursor = new ReplayCursor();
  for (const bad of [null, undefined, [], 'x', 42, true]) {
    assert.equal(cursor.handleEvent(bad).kind, 'invalid');
    assert.equal(cursor.handleAck(bad).kind, 'invalid');
    assert.equal(cursor.handle(bad).kind, 'invalid');
  }

  // 事件字段校验
  assert.equal(cursor.handleEvent({ ...event('s1', 1), protocolVersion: 2 }).kind, 'invalid');
  assert.equal(cursor.handleEvent({ ...event('s1', 1), sequence: -1 }).kind, 'invalid');
  assert.equal(cursor.handleEvent({ ...event('s1', 1), sequence: 1.5 }).kind, 'invalid');
  assert.equal(cursor.handleEvent({ ...event('s1', 1), sequence: '1' }).kind, 'invalid');
  assert.equal(cursor.handleEvent({ ...event('s1', 1), sessionId: undefined }).kind, 'invalid');
  assert.equal(cursor.handleEvent({ ...event('s1', 1), type: '' }).kind, 'invalid');

  // 未知 requestId
  assert.equal(cursor.handleAck(ack('missing', { sessionId: 's1', mode: 'live', epoch: 'E', latestSequence: 0 })).kind, 'invalid');

  // sessionId 与请求不一致
  const c2 = new ReplayCursor();
  c2.subscribe('s1', 'r1');
  assert.equal(c2.handleAck(ack('r1', { sessionId: 's2', mode: 'live', epoch: 'E', latestSequence: 0 })).kind, 'invalid');

  // 非法 mode
  const c3 = new ReplayCursor();
  c3.subscribe('s1', 'r1');
  assert.equal(c3.handleAck(ack('r1', { sessionId: 's1', mode: 'bogus', epoch: 'E', latestSequence: 0 })).kind, 'invalid');

  // 错误 ACK
  const c4 = new ReplayCursor();
  c4.subscribe('s1', 'r1');
  const errorOutcome = c4.handleAck({
    requestId: 'r1', ok: false, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found', retryable: false },
  });
  assert.equal(errorOutcome.kind, 'error');
  assert.equal(errorOutcome.code, 'RESOURCE_NOT_FOUND');
  assert.equal(errorOutcome.retryable, false);
});

test('handle() 按 eventId 区分事件与 ACK', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'r1');
  assert.equal(cursor.handle(ack('r1', { sessionId: 's1', mode: 'live', epoch: 'E', latestSequence: 0 })).kind, 'ack');
  assert.equal(cursor.handle(event('s1', 1)).kind, 'applied');
});

test('构造命令时拒绝非法 sessionId 与 requestId', () => {
  const cursor = new ReplayCursor();
  assert.throws(() => cursor.subscribe('', 'r1'), RangeError);
  assert.throws(() => cursor.subscribe('s1', ''), RangeError);
  assert.throws(() => cursor.resume('s1', 'bad\u0000id'), RangeError);
  assert.throws(() => cursor.subscribe('s'.repeat(65), 'r1'), RangeError);
});

test('discardPending 丢掉在途请求但保留游标，reset 彻底清除会话状态', () => {
  const cursor = new ReplayCursor();
  cursor.subscribe('s1', 'sub');
  cursor.handleAck(ack('sub', { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 4 }));

  // 发出一个尚未 ACK 的 resume
  cursor.resume('s1', 'res-pending');
  cursor.discardPending('s1');
  assert.deepEqual(cursor.position('s1'), { sessionId: 's1', epoch: 'E1', sequence: 4 }, '丢弃在途请求不改变游标');
  // 原在途请求已被丢弃，其迟到 ACK 视作未知请求
  assert.equal(cursor.handleAck(ack('res-pending', { sessionId: 's1', mode: 'live', epoch: 'E1', latestSequence: 4 })).kind, 'invalid');

  cursor.reset('s1');
  assert.equal(cursor.position('s1'), undefined);

  // 全部重置
  cursor.subscribe('s2', 'a');
  cursor.handleAck(ack('a', { sessionId: 's2', mode: 'live', epoch: 'E2', latestSequence: 1 }));
  cursor.reset();
  assert.deepEqual(cursor.positions(), []);
});
