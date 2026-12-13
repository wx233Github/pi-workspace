import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  initialView,
  pageOffset,
  parseSnapshotMessages,
  promptNotice,
  viewReducer,
} from '../src/chat-model.ts';

// —— 测试替身 ——

function snapshot({ sessionId = 's1', messages = [], total = messages.length, before = null } = {}) {
  return {
    session: {
      id: sessionId, workspaceId: 'w1', piSessionId: 'pi', title: 't', status: 'idle',
      modelProvider: null, modelId: null, createdAt: 0, updatedAt: 0, lastActiveAt: 0,
    },
    messages,
    page: { limit: 50, total, before, nextBefore: null },
  };
}

function event(type, requestId, extra = {}) {
  return {
    protocolVersion: 1,
    eventId: `e-${type}-${requestId}`,
    type,
    timestamp: 0,
    sequence: 1,
    sessionId: 's1',
    payload: { requestId, ...extra },
  };
}

function openState(sessionId = 's1') {
  return viewReducer(initialView(), { type: 'open', sessionId });
}

function applyEvents(state, events) {
  return events.reduce((acc, item) => viewReducer(acc, { type: 'event', sessionId: 's1', event: item }), state);
}

// —— 快照消息边界 ——

test('快照消息只接受 role+content 文本，非法结构计数丢弃且不保留原文', () => {
  const { messages, rejected } = parseSnapshotMessages([
    { role: 'user', content: '你好', timestamp: 5 },
    { role: 'assistant', content: [{ type: 'text', text: '块结构' }] },
    { role: 'system', content: 'x' },
    { role: 'user', content: 42 },
    null,
    'raw',
  ]);
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [['user', '你好']]);
  assert.equal(rejected, 5);
  assert.equal(messages[0].timestamp, 5);
});

test('分页绝对下标让「加载更早」不会与已有消息撞 ID', () => {
  const latest = snapshot({
    messages: [{ role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }],
    total: 4,
    before: 4,
  });
  const older = snapshot({
    messages: [{ role: 'user', content: 'a0' }, { role: 'user', content: 'a1' }],
    total: 4,
    before: 2,
  });
  assert.equal(pageOffset(latest), 2);
  assert.equal(pageOffset(older), 0);
  assert.deepEqual(
    parseSnapshotMessages(older.messages, pageOffset(older)).messages.map((m) => m.id),
    ['m0', 'm1'],
  );
});

// —— 实时事件归组 ——

test('实时事件按 requestId 归组：started→delta→idle 形成单个输出块', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'req-a'),
    event('message.delta', 'req-a', { delta: '你' }),
    event('message.delta', 'req-a', { delta: '好' }),
    event('agent.idle', 'req-a'),
  ]);
  assert.equal(state.timeline.length, 1);
  const block = state.timeline[0];
  assert.equal(block.kind, 'live');
  assert.equal(block.requestId, 'req-a');
  assert.equal(block.text, '你好');
  assert.equal(block.status, 'idle');
  assert.equal(state.runtime, 'idle');
});

test('不同 requestId 的实时输出互不覆盖，未知事件类型被忽略', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'req-a'),
    event('message.delta', 'req-a', { delta: 'A' }),
    event('agent.started', 'req-b'),
    event('message.delta', 'req-b', { delta: 'B' }),
    event('tool.started', 'req-b'),
    { ...event('message.delta', 'req-a', { delta: '!' }), type: 'unknown.event' },
  ]);
  const blocks = state.timeline.filter((entry) => entry.kind === 'live');
  assert.deepEqual(blocks.map((block) => [block.requestId, block.text]), [['req-a', 'A'], ['req-b', 'B']]);
  assert.equal(state.runtime, 'running');
});

test('错误与中止事件给出对应块状态，且不回退为完成', () => {
  let state = openState();
  state = applyEvents(state, [event('agent.started', 'req-a'), event('agent.error', 'req-a', { message: 'Text execution failed' })]);
  const failed = state.timeline[0];
  assert.equal(failed.status, 'error');
  assert.equal(failed.errorMessage, 'Text execution failed');
  assert.equal(state.runtime, 'error');

  state = applyEvents(state, [event('agent.started', 'req-b'), event('agent.aborted', 'req-b')]);
  assert.equal(state.timeline[1].status, 'aborted');
  assert.equal(state.runtime, 'aborted');
});

// —— 本地 Prompt 与 ACK ——

test('本地消息立即出现，ACK 状态准确反馈且不猜测实时块归属', () => {
  let state = openState();
  state = viewReducer(state, { type: 'prompt-submitted', sessionId: 's1', localId: 'l1', text: '请解释' });
  assert.equal(state.timeline.length, 1);
  assert.deepEqual(state.timeline[0], { kind: 'user', localId: 'l1', text: '请解释', status: 'pending' });

  // 另一浏览器的实时输出不应被认作本次提交的结果。
  state = applyEvents(state, [event('agent.started', 'other'), event('message.delta', 'other', { delta: '别的输出' })]);
  assert.equal(state.timeline[0].status, 'pending');

  assert.equal(state.timeline[0].requestId, undefined, 'ACK 之前不得猜测 requestId');

  state = viewReducer(state, {
    type: 'prompt-settled',
    sessionId: 's1',
    localId: 'l1',
    outcome: { requestId: 'mine', sessionId: 's1', status: 'busy' },
  });
  assert.equal(state.timeline[0].status, 'busy');
  assert.equal(state.timeline[0].requestId, 'mine', 'ACK 返回后记录真实 requestId');
  assert.equal(state.notice, '上一轮仍在运行，本条未执行。');
});

test('duplicate / disconnected / error 的 ACK 反馈各不相同', () => {
  const duplicate = promptNotice({ requestId: 'r', sessionId: 's1', status: 'duplicate' });
  const disconnected = promptNotice({ requestId: 'r', sessionId: 's1', status: 'disconnected' });
  const error = promptNotice({ requestId: 'r', sessionId: 's1', status: 'error', error: { code: 'UNSUPPORTED_COMMAND', message: 'x' } });
  assert.match(duplicate, /未重复执行/);
  assert.match(disconnected, /未确认/);
  assert.match(error, /UNSUPPORTED_COMMAND/);
});

// —— 会话代际隔离 ——

test('其他会话的动作不会污染当前会话视图', () => {
  const state = openState('s1');
  const afterConnection = viewReducer(state, {
    type: 'connection', sessionId: 's2', state: { status: 'ready', sessionId: 's2' },
  });
  assert.equal(afterConnection, state);

  const afterHistory = viewReducer(state, {
    type: 'history', sessionId: 's2', reason: 'open', snapshot: snapshot({ sessionId: 's2', messages: [{ role: 'user', content: 'x' }] }),
  });
  assert.equal(afterHistory, state);

  const afterEvent = viewReducer(state, {
    type: 'event', sessionId: 's2', event: event('agent.started', 'req'),
  });
  assert.equal(afterEvent, state);
});

// —— 历史交付 ——

test('open 历史交付替换持久历史，来源合并状态恒为 unknown', () => {
  let state = openState();
  state = viewReducer(state, {
    type: 'history',
    sessionId: 's1',
    reason: 'open',
    snapshot: snapshot({ messages: [{ role: 'user', content: '早前' }] }),
  });
  assert.equal(state.historyStatus, 'ready');
  assert.equal(state.merge, 'unknown');
  assert.equal(state.historyReason, 'open');
  assert.equal(state.runtime, 'unknown', '仅凭 ready 不得显示空闲');
  assert.deepEqual(state.history.map((m) => m.content), ['早前']);
});

test('snapshot 恢复替换历史、清空实时输出并把运行状态置为待确认', () => {
  let state = openState();
  state = applyEvents(state, [event('agent.started', 'req-a'), event('message.delta', 'req-a', { delta: '旧输出' })]);
  assert.equal(state.runtime, 'running');

  state = viewReducer(state, {
    type: 'history',
    sessionId: 's1',
    reason: 'snapshot',
    snapshot: snapshot({ messages: [{ role: 'assistant', content: '已保存' }] }),
  });
  assert.deepEqual(state.history.map((m) => m.content), ['已保存']);
  assert.deepEqual(state.timeline, []);
  assert.equal(state.runtime, 'unknown');
  assert.equal(state.historyReason, 'snapshot');
});

// —— 刷新与分页 ——

test('刷新历史替换持久历史，但保留刷新期间新到的事件块', () => {
  let state = openState();
  state = applyEvents(state, [event('agent.started', 'req-old'), event('agent.idle', 'req-old')]);
  state = viewReducer(state, { type: 'refresh-begin', sessionId: 's1' });
  assert.equal(state.refreshing, true);
  assert.equal(state.refreshCut, 2);

  // 刷新期间另一个客户端产生的新输出。
  state = applyEvents(state, [event('agent.started', 'req-new'), event('message.delta', 'req-new', { delta: '新输出' })]);

  state = viewReducer(state, {
    type: 'refresh-done',
    sessionId: 's1',
    snapshot: snapshot({ messages: [{ role: 'user', content: '已保存' }], total: 1, before: 1 }),
  });
  assert.equal(state.refreshing, false);
  assert.deepEqual(state.history.map((m) => m.content), ['已保存']);
  const live = state.timeline.filter((entry) => entry.kind === 'live');
  assert.deepEqual(live.map((entry) => entry.requestId), ['req-new']);
  assert.equal(state.notice, '已刷新已保存的对话。');
});

test('刷新未开始时的迟到结果被忽略；失败保留原历史并可重试', () => {
  const state = openState();
  const late = viewReducer(state, { type: 'refresh-done', sessionId: 's1', snapshot: snapshot() });
  assert.equal(late, state);

  const begun = viewReducer(state, { type: 'refresh-begin', sessionId: 's1' });
  const failed = viewReducer(begun, { type: 'refresh-failed', sessionId: 's1', message: '刷新失败。' });
  assert.equal(failed.refreshing, false);
  assert.equal(failed.notice, '刷新失败。');
});

test('加载更早消息前插并按 ID 去重，分页游标随快照更新', () => {
  let state = openState();
  state = viewReducer(state, {
    type: 'history',
    sessionId: 's1',
    reason: 'open',
    snapshot: snapshot({ messages: [{ role: 'user', content: 'b' }], total: 2, before: 2 }),
  });
  assert.equal(state.page.nextBefore, null);

  state = viewReducer(state, { type: 'older-begin', sessionId: 's1' });
  state = viewReducer(state, {
    type: 'older-done',
    sessionId: 's1',
    snapshot: { ...snapshot({ messages: [{ role: 'user', content: 'a' }], total: 2, before: 1 }), page: { limit: 50, total: 2, before: 1, nextBefore: null } },
  });
  assert.deepEqual(state.history.map((m) => m.content), ['a', 'b']);
  assert.equal(state.olderLoading, false);

  // 重复投递同一条更早消息不应重复出现。
  state = viewReducer(state, { type: 'older-begin', sessionId: 's1' });
  state = viewReducer(state, {
    type: 'older-done',
    sessionId: 's1',
    snapshot: { ...snapshot({ messages: [{ role: 'user', content: 'a' }], total: 2, before: 1 }), page: { limit: 50, total: 2, before: 1, nextBefore: null } },
  });
  assert.deepEqual(state.history.map((m) => m.content), ['a', 'b']);
});

// —— 终态优先级（服务端正常顺序：error/aborted → idle） ——

test('agent.error 之后到达的 agent.idle 不得把失败覆盖成正常结束', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('message.delta', 'r1', { delta: '部分输出' }),
    event('agent.error', 'r1', { message: 'Text execution failed' }),
    event('message.delta', 'r1', { delta: '迟到增量' }),
    event('agent.idle', 'r1'),
  ]);
  assert.equal(state.timeline.length, 1);
  assert.equal(state.timeline[0].status, 'error');
  assert.equal(state.timeline[0].text, '部分输出', '终态后的增量不得进入输出');
  assert.equal(state.runtime, 'error');
});

test('agent.aborted 之后到达的 agent.idle 同样保留中止终态', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('message.delta', 'r1', { delta: '输出' }),
    event('agent.aborted', 'r1'),
    event('agent.idle', 'r1'),
  ]);
  assert.equal(state.timeline[0].status, 'aborted');
  assert.equal(state.runtime, 'aborted');
});

test('旧 request 终态不影响新 request，新 started 可开始新运行', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'old'),
    event('agent.error', 'old', { message: 'Text execution failed' }),
    event('agent.idle', 'old'),
  ]);
  assert.equal(state.runtime, 'error');

  state = applyEvents(state, [event('agent.started', 'new'), event('message.delta', 'new', { delta: '第二轮' })]);
  const [oldBlock, newBlock] = state.timeline.filter((entry) => entry.kind === 'live');
  assert.equal(oldBlock.status, 'error');
  assert.equal(newBlock.text, '第二轮');
  assert.equal(newBlock.status, 'running');
  assert.equal(state.runtime, 'running');
});

test('正常 started/delta/idle 序列仍是空闲结束', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('message.delta', 'r1', { delta: '完成' }),
    event('agent.idle', 'r1'),
  ]);
  assert.equal(state.timeline[0].status, 'idle');
  assert.equal(state.runtime, 'idle');
});

// —— 快照恢复要作废在途刷新/分页 ——

test('snapshot 恢复清空刷新与更早消息的在途标记', () => {
  let state = openState();
  state = viewReducer(state, { type: 'refresh-begin', sessionId: 's1' });
  state = viewReducer(state, {
    type: 'history',
    sessionId: 's1',
    reason: 'snapshot',
    snapshot: snapshot({ messages: [{ role: 'assistant', content: '新快照' }] }),
  });
  assert.equal(state.refreshing, false);
  assert.equal(state.olderLoading, false);
  assert.equal(state.refreshCut, 0);

  const withOlder = viewReducer(openState(), { type: 'older-begin', sessionId: 's1' });
  const afterSnapshot = viewReducer(withOlder, {
    type: 'history',
    sessionId: 's1',
    reason: 'snapshot',
    snapshot: snapshot({ messages: [] }),
  });
  assert.equal(afterSnapshot.olderLoading, false);
});

test('快照之后迟到的刷新/分页结果与失败提示都被忽略', () => {
  const state = viewReducer(openState(), {
    type: 'history',
    sessionId: 's1',
    reason: 'snapshot',
    snapshot: snapshot({ messages: [{ role: 'assistant', content: '新快照' }] }),
  });

  assert.equal(viewReducer(state, { type: 'refresh-done', sessionId: 's1', snapshot: snapshot() }), state);
  assert.equal(viewReducer(state, { type: 'refresh-failed', sessionId: 's1', message: '旧刷新失败' }), state);
  assert.equal(viewReducer(state, { type: 'older-done', sessionId: 's1', snapshot: snapshot() }), state);
  assert.equal(viewReducer(state, { type: 'older-failed', sessionId: 's1', message: '旧分页失败' }), state);
});

test('刷新与加载更早按调用顺序互斥：后发起的清掉前一个在途标记', () => {
  const olderFirst = viewReducer(openState(), { type: 'older-begin', sessionId: 's1' });
  assert.equal(olderFirst.olderLoading, true);
  const refreshed = viewReducer(olderFirst, { type: 'refresh-begin', sessionId: 's1' });
  assert.equal(refreshed.olderLoading, false);
  assert.equal(refreshed.refreshing, true);

  const refreshThenOlder = viewReducer(refreshed, { type: 'older-begin', sessionId: 's1' });
  assert.equal(refreshThenOlder.refreshing, false);
  assert.equal(refreshThenOlder.olderLoading, true);
});

// —— 双向终态顺序：idle 可升级为 error/aborted，反向不可回退 ——

test('合法顺序 agent.idle → agent.error：空闲必须允许升级为失败', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('message.delta', 'r1', { delta: '部分输出' }),
    event('agent.idle', 'r1'),
    event('agent.error', 'r1', { message: 'Text execution failed' }),
  ]);
  assert.equal(state.timeline.length, 1);
  assert.equal(state.timeline[0].status, 'error', 'idle 之后抛错必须升级为失败');
  assert.equal(state.timeline[0].text, '部分输出');
  assert.equal(state.runtime, 'error');
});

test('合法顺序 agent.idle → agent.aborted：空闲同样允许升级为中坅', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('agent.idle', 'r1'),
    event('agent.aborted', 'r1'),
  ]);
  assert.equal(state.timeline[0].status, 'aborted');
  assert.equal(state.runtime, 'aborted');
});

test('失败/中止终态不可被 idle 或 delta 回退，且迟到的 idle 不影响新 request', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('agent.error', 'r1', { message: 'boom' }),
    event('agent.idle', 'r1'),
    event('message.delta', 'r1', { delta: '迟到' }),
    event('agent.started', 'r2'),
    event('message.delta', 'r2', { delta: '新一轮' }),
  ]);
  const [first, second] = state.timeline.filter((entry) => entry.kind === 'live');
  assert.equal(first.status, 'error');
  assert.equal(first.text, '');
  assert.equal(second.text, '新一轮');
  assert.equal(state.runtime, 'running');
});

// —— idle 之后的迟到增量必须忽略 ——

test('agent.idle 之后迟到的 message.delta 不得把已结束的块重开为输出中', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('message.delta', 'r1', { delta: '已完成' }),
    event('agent.idle', 'r1'),
    event('message.delta', 'r1', { delta: '迟到增量' }),
  ]);
  assert.equal(state.timeline.length, 1);
  assert.equal(state.timeline[0].status, 'idle', 'idle 是终态，迟到 delta 不得改回运行中');
  assert.equal(state.timeline[0].text, '已完成');
  assert.equal(state.runtime, 'idle', '整体运行状态不得因迟到 delta 变成运行中');
});

test('agent.idle 之后新的 request.started 仍可开始新运行', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('agent.idle', 'r1'),
    event('agent.started', 'r2'),
    event('message.delta', 'r2', { delta: '新一轮' }),
  ]);
  const [first, second] = state.timeline.filter((entry) => entry.kind === 'live');
  assert.equal(first.status, 'idle');
  assert.equal(second.status, 'running');
  assert.equal(second.text, '新一轮');
  assert.equal(state.runtime, 'running');
});

test('error 之后重复 error 不再改写输出，也不能重复升级', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('agent.error', 'r1', { message: '第一次' }),
    event('agent.error', 'r1', { message: '第二次' }),
  ]);
  assert.equal(state.timeline[0].errorMessage, '第一次');
});

// —— 队列命令结果与工具状态 ——

test('队列 ACK：queued/handled 只表示已排队，不改运行状态、不新增时间线条目', () => {
  let state = openState();
  state = applyEvents(state, [event('agent.started', 'r1'), event('message.delta', 'r1', { delta: '输出' })]);
  const timelineBefore = state.timeline;
  state = viewReducer(state, {
    type: 'queue-settled',
    sessionId: 's1',
    mode: 'steer',
    outcome: { requestId: 'q1', sessionId: 's1', status: 'queued' },
  });
  assert.equal(state.timeline, timelineBefore, '队列结果不得改写时间线');
  assert.equal(state.runtime, 'running', '排队不等同执行完成');
  assert.match(state.notice, /排队/);
  assert.match(state.notice, /不等同/);

  state = viewReducer(state, {
    type: 'queue-settled',
    sessionId: 's1',
    mode: 'followUp',
    outcome: { requestId: 'q2', sessionId: 's1', status: 'handled' },
  });
  assert.match(state.notice, /已消费|交给当前运行/);
});

test('队列 ACK：not_running/duplicate/failed 只反馈本条未入队，不假装模型开始', () => {
  let state = openState();
  state = applyEvents(state, [event('agent.started', 'r1'), event('agent.idle', 'r1')]);
  const timeline = state.timeline;
  for (const [status, pattern] of [
    ['not_running', /没有正在运行的执行/],
    ['duplicate', /未重复/],
    ['failed', /失败/],
    ['disconnected', /断开/],
    ['unknown', /待确认/],
    ['error', /失败/],
  ]) {
    const next = viewReducer(state, {
      type: 'queue-settled',
      sessionId: 's1',
      mode: 'steer',
      outcome: { requestId: `q-${status}`, sessionId: 's1', status },
    });
    assert.match(next.notice, pattern);
    assert.equal(next.timeline, timeline, '任何队列结果都不得新增或改写时间线');
    assert.equal(next.runtime, 'idle', '不得把运行状态改成运行中');
  }
});

test('队列提示在切会话后不写入新会话', () => {
  let state = openState('s2');
  state = viewReducer(state, {
    type: 'queue-settled',
    sessionId: 's1',
    mode: 'steer',
    outcome: { requestId: 'q1', sessionId: 's1', status: 'queued' },
  });
  assert.equal(state.notice, null);
});

test('工具事件按原 activeRequestId 归组到已有实时块，且不改变文本终态', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('message.delta', 'r1', { delta: '前段' }),
    event('tool.started', 'r1', { toolCallId: 't1', toolName: 'read' }),
  ]);
  assert.equal(state.timeline.length, 1, '工具事件不新建块');
  const [block] = state.timeline;
  assert.deepEqual(block.tools.map((tool) => [tool.toolCallId, tool.toolName, tool.status]), [['t1', 'read', 'running']]);

  state = applyEvents(state, [
    event('tool.completed', 'r1', { toolCallId: 't1', toolName: 'read', durationMs: 1234, result: { secret: 'x' } }),
  ]);
  const [completed] = state.timeline[0].tools;
  assert.equal(completed.status, 'completed');
  assert.equal(completed.durationMs, 1234);
  assert.deepEqual(Object.keys(completed).sort(), ['durationMs', 'status', 'toolCallId', 'toolName']);
  assert.equal(state.timeline[0].text, '前段');
});

test('tool.failed 只标记该工具失败，Agent 仍是运行中，随后 delta/idle 正常', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('tool.started', 'r1', { toolCallId: 't1', toolName: 'bash' }),
    event('tool.failed', 'r1', { toolCallId: 't1', toolName: 'bash', error: { code: 'E' } }),
  ]);
  assert.equal(state.timeline[0].tools[0].status, 'failed');
  assert.deepEqual(Object.keys(state.timeline[0].tools[0]).sort(), ['status', 'toolCallId', 'toolName']);
  assert.equal(state.timeline[0].status, 'running', '工具失败不得终止 Agent');
  assert.equal(state.runtime, 'running');

  state = applyEvents(state, [
    event('message.delta', 'r1', { delta: '继续' }),
    event('agent.idle', 'r1'),
  ]);
  assert.equal(state.timeline[0].text, '继续');
  assert.equal(state.timeline[0].status, 'idle');
});

test('终止事件之后迟到的工具事件不得改写终态，也不得新增工具行', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('tool.started', 'r1', { toolCallId: 't1', toolName: 'read' }),
    event('agent.error', 'r1', { message: 'Text execution failed' }),
    event('tool.completed', 'r1', { toolCallId: 't1', toolName: 'read', durationMs: 1 }),
    event('tool.started', 'r1', { toolCallId: 't2', toolName: 'write' }),
  ]);
  assert.equal(state.timeline[0].status, 'error', '块终态不得被工具事件改写');
  assert.equal(state.timeline[0].tools.length, 1, '终止后不得新增工具行');
  // 同一工具的迟到收尾仍反映真实结果，但不影响块的终止状态。
  assert.equal(state.timeline[0].tools[0].status, 'completed');
});

test('工具事件缺少安全字段时被忽略，非法 durationMs 不透出', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('tool.started', 'r1', { toolName: 'read' }),
    event('tool.started', 'r1', { toolCallId: 't1' }),
  ]);
  assert.equal(state.timeline[0].tools.length, 0);
  state = applyEvents(state, [
    event('tool.started', 'r1', { toolCallId: 't1', toolName: 'read' }),
    event('tool.completed', 'r1', { toolCallId: 't1', toolName: 'read', durationMs: -5 }),
  ]);
  assert.equal(state.timeline[0].tools[0].durationMs, undefined);
});

test('runtime 投影：快照交付已加载的真实 model/thinking，缺省为 unknown，切会话回落', () => {
  let state = openState();
  assert.deepEqual(state.runtimeState, { status: 'unknown' });

  state = viewReducer(state, {
    type: 'runtime',
    sessionId: 's1',
    value: { model: { provider: 'p', id: 'm' }, thinkingLevel: 'medium' },
  });
  assert.deepEqual(state.runtimeState, {
    status: 'loaded',
    model: { provider: 'p', id: 'm' },
    thinkingLevel: 'medium',
  });

  state = viewReducer(state, { type: 'runtime', sessionId: 's1', value: undefined });
  assert.deepEqual(state.runtimeState, { status: 'unknown' });

  state = viewReducer(state, {
    type: 'runtime',
    sessionId: 's1',
    value: { thinkingLevel: 'high' },
  });
  assert.deepEqual(state.runtimeState, { status: 'loaded', thinkingLevel: 'high' });

  // 其他会话的投影不得写入当前会话。
  state = viewReducer(state, {
    type: 'runtime',
    sessionId: 's9',
    value: { thinkingLevel: 'off' },
  });
  assert.deepEqual(state.runtimeState, { status: 'loaded', thinkingLevel: 'high' });

  // 切会话回到 unknown。
  state = viewReducer(state, { type: 'open', sessionId: 's2' });
  assert.deepEqual(state.runtimeState, { status: 'unknown' });
});

test('runtime 投影：context/usage 原样进入已加载状态，单独出现也可加载', () => {
  let state = openState();
  const context = { tokens: 1234, contextWindow: 128000, percent: 1.0 };
  const usage = { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, total: 1801, costUsd: 0.001234 };
  state = viewReducer(state, {
    type: 'runtime',
    sessionId: 's1',
    value: { model: { provider: 'p', id: 'm' }, context, usage },
  });
  assert.deepEqual(state.runtimeState, {
    status: 'loaded',
    model: { provider: 'p', id: 'm' },
    context,
    usage,
  });

  // 只有 context 时同样进入已加载，不能因为缺 model 丢弃已记录的数据。
  state = viewReducer(state, { type: 'runtime', sessionId: 's1', value: { context } });
  assert.deepEqual(state.runtimeState, { status: 'loaded', context });
});

test('runtime 投影：同会话后续帧省略 context/usage 时清除旧指标', () => {
  const context = { tokens: 1234, contextWindow: 128000, percent: 1.0 };
  const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, costUsd: 0 };
  let state = viewReducer(openState(), {
    type: 'runtime',
    sessionId: 's1',
    value: { model: { provider: 'p', id: 'm' }, context, usage },
  });
  // 新模型帧只带模型：旧模型的上下文与用量不得沿用。
  state = viewReducer(state, {
    type: 'runtime',
    sessionId: 's1',
    value: { model: { provider: 'q', id: 'n' } },
  });
  assert.deepEqual(state.runtimeState, { status: 'loaded', model: { provider: 'q', id: 'n' } });
  assert.equal('context' in state.runtimeState, false);
  assert.equal('usage' in state.runtimeState, false);
});

test('runtime 投影：unknown 回落时同样不保留旧指标，也不伪造 0', () => {
  let state = viewReducer(openState(), {
    type: 'runtime',
    sessionId: 's1',
    value: { usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, costUsd: 0 } },
  });
  state = viewReducer(state, { type: 'runtime', sessionId: 's1', value: undefined });
  assert.deepEqual(state.runtimeState, { status: 'unknown' });
  assert.equal('usage' in state.runtimeState, false);
});

test('runtime 投影：其它会话的 context/usage 不得写入当前会话', () => {
  const context = { tokens: 10, contextWindow: 100, percent: 10 };
  let state = viewReducer(openState(), { type: 'runtime', sessionId: 's1', value: { context } });
  state = viewReducer(state, {
    type: 'runtime',
    sessionId: 's9',
    value: { context: { tokens: 99, contextWindow: 100, percent: 99 } },
  });
  assert.deepEqual(state.runtimeState, { status: 'loaded', context });
});

// —— 工具事件与刷新切点的边界（审查修复） ——

test('没有对应实时块时工具事件被忽略，不得凭空造出运行块', () => {
  let state = openState();
  state = applyEvents(state, [event('tool.started', 'ghost', { toolCallId: 't1', toolName: 'read' })]);
  assert.equal(state.timeline.length, 0);
  assert.equal(state.runtime, 'unknown', '不得凭工具事件推断运行中');
});

test('idle 终态后迟到的 tool.started 不得新增工具行，但已有工具的收尾仍更新', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('tool.started', 'r1', { toolCallId: 't1', toolName: 'read' }),
    event('agent.idle', 'r1'),
    event('tool.started', 'r1', { toolCallId: 't2', toolName: 'write' }),
  ]);
  assert.equal(state.timeline[0].tools.length, 1, 'idle 后不得新增工具行');
  assert.equal(state.timeline[0].status, 'idle', '块终态不被工具事件改写');

  state = applyEvents(state, [
    event('tool.completed', 'r1', { toolCallId: 't1', toolName: 'read', durationMs: 20 }),
  ]);
  assert.equal(state.timeline[0].tools[0].status, 'completed');
  assert.equal(state.timeline[0].status, 'idle');
});

test('aborted 终态后 tool.started 同样被拦，且运行状态不回退为运行中', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('agent.aborted', 'r1'),
    event('tool.started', 'r1', { toolCallId: 't9', toolName: 'bash' }),
  ]);
  assert.equal(state.timeline[0].tools.length, 0);
  assert.equal(state.runtime, 'aborted');
});

test('达到工具行上限后，新增行因淘汰长度不变也必须被终态守卫拦下', () => {
  let state = openState();
  state = applyEvents(state, [event('agent.started', 'r1')]);
  for (let i = 0; i < 50; i += 1) {
    state = applyEvents(state, [event('tool.started', 'r1', { toolCallId: `t${i}`, toolName: 'read' })]);
  }
  assert.equal(state.timeline[0].tools.length, 50);
  state = applyEvents(state, [event('agent.error', 'r1', { message: 'Text execution failed' })]);
  const before = state.timeline[0].tools.map((tool) => tool.toolCallId);
  state = applyEvents(state, [event('tool.started', 'r1', { toolCallId: 'late', toolName: 'write' })]);
  assert.deepEqual(state.timeline[0].tools.map((tool) => tool.toolCallId), before, '长度一致也不得挤掉旧行');
});

test('刷新期间到达的工具更新不被切点刷掉，且推进本地序号', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('tool.started', 'r1', { toolCallId: 't1', toolName: 'read' }),
  ]);
  const seqBefore = state.liveSeq;
  state = viewReducer(state, { type: 'refresh-begin', sessionId: 's1' });
  state = applyEvents(state, [event('tool.completed', 'r1', { toolCallId: 't1', toolName: 'read', durationMs: 7 })]);
  assert.ok(state.liveSeq > seqBefore, '工具更新必须推进本地序号');

  state = viewReducer(state, {
    type: 'refresh-done',
    sessionId: 's1',
    snapshot: snapshot({ messages: [{ role: 'user', content: 'a' }] }),
  });
  const live = state.timeline.filter((entry) => entry.kind === 'live');
  assert.equal(live.length, 1, '刷新期间的工具更新必须保留');
  assert.equal(live[0].tools[0].status, 'completed');
  assert.equal(live[0].tools[0].durationMs, 7);
  assert.equal(live[0].status, 'running', '工具更新不改写块状态');
});

test('工具标识超长或为空时被丢弃，不透出无界字段', () => {
  let state = openState();
  state = applyEvents(state, [
    event('agent.started', 'r1'),
    event('tool.started', 'r1', { toolCallId: 'x'.repeat(129), toolName: 'read' }),
    event('tool.started', 'r1', { toolCallId: 't1', toolName: '' }),
  ]);
  assert.equal(state.timeline[0].tools.length, 0);
});

test('ACK 丢失时文案表述为「接收结果待确认」，不假定未入队', () => {
  let state = openState();
  for (const status of ['disconnected', 'unknown']) {
    const next = viewReducer(state, {
      type: 'queue-settled',
      sessionId: 's1',
      mode: 'steer',
      outcome: { requestId: 'q', sessionId: 's1', status },
    });
    assert.match(next.notice, /待确认/);
    assert.equal(/未入队|未发送/.test(next.notice), false, '已发出但 ACK 丢失时不得断言未入队');
  }
});
