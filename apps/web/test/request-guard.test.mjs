import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createKeyedSequence } from '../src/request-guard.ts';

test('后发的读取让先前在途读取失效，只保留最新结果', () => {
  const sequence = createKeyedSequence();
  const first = sequence.begin('ss:w1');
  const second = sequence.begin('ss:w1');
  assert.equal(sequence.isCurrent('ss:w1', first), false);
  assert.equal(sequence.isCurrent('ss:w1', second), true);
});

test('新建会话在写入前取号：先发出的列表响应不再覆盖新建结果', async () => {
  const sequence = createKeyedSequence();
  // 先发出的列表请求。
  const listToken = sequence.begin('ss:w1');
  // 会话创建完成，写入前取号（模拟 await 之后写 state 的那一刻）。
  const writeToken = sequence.begin('ss:w1');
  // 列表响应随后到达：已过期，必须丢弃。
  assert.equal(sequence.isCurrent('ss:w1', listToken), false);
  assert.equal(sequence.isCurrent('ss:w1', writeToken), true);

  // 再发起的列表读取是新的一次操作，可以正常覆盖。
  const nextListToken = sequence.begin('ss:w1');
  assert.equal(sequence.isCurrent('ss:w1', nextListToken), true);
  assert.equal(sequence.isCurrent('ss:w1', writeToken), false);
});

test('快照到来时作废在途刷新/分页，不同 key 互不影响', () => {
  const sequence = createKeyedSequence();
  const refresh = sequence.begin('history:s1');
  const older = sequence.begin('history:s1');
  const otherSession = sequence.begin('history:s2');

  // onHistory(reason=snapshot) 立刻作废本会话在途历史请求。
  sequence.begin('history:s1');

  assert.equal(sequence.isCurrent('history:s1', refresh), false);
  assert.equal(sequence.isCurrent('history:s1', older), false);
  assert.equal(sequence.isCurrent('history:s2', otherSession), true, '其他会话不受影响');
});

test('编号单调递增，跨 key 也不重复', () => {
  const sequence = createKeyedSequence();
  const a = sequence.begin('a');
  const b = sequence.begin('b');
  assert.notEqual(a, b);
  assert.equal(sequence.isCurrent('a', b), false, '别的 key 的编号不能冒充本 key');
});

test('只读取当前编号不会使已有请求失效，之后的写入会使该快照失效', () => {
  const sequence = createKeyedSequence();
  const existing = sequence.begin('sessions');
  const snapshot = sequence.current('sessions');
  assert.equal(sequence.isCurrent('sessions', existing), true);
  assert.equal(sequence.isCurrent('sessions', snapshot), true);
  sequence.begin('sessions');
  assert.equal(sequence.isCurrent('sessions', snapshot), false);
  assert.equal(sequence.current('missing'), 0);
});
