/**
 * 会话模型选择的行为测试。
 *
 * 只覆盖靠肉眼看不见的逻辑：选项取值的编码/还原（provider 或 id 里出现分隔符时
 * 不能串位）、非法取值一律不猜测、以及失败文案只认固定错误码、不透传服务端原文。
 * 界面真实交互（下拉、应用按钮、反馈）由浏览器 E2E 验收。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { decodeModelValue, encodeModelValue, modelSelectionErrorMessage } from '../src/app.tsx';

test('选项取值能原样还原含分隔符的 provider 与 id', () => {
  for (const [provider, id] of [
    ['anthropic', 'claude-sonnet-4'],
    ['open/router', 'model/with/slash'],
    ['a:b', 'c:d'],
    ['provider', 'id]'],
    ['带中文', '模型'],
  ]) {
    const encoded = encodeModelValue(provider, id);
    assert.deepEqual(decodeModelValue(encoded), { provider, id });
  }
});

test('未选择时占位值为空，解析返回 null', () => {
  assert.equal(decodeModelValue(''), null);
});

test('非法取值不猜测', () => {
  for (const value of [
    'not-json',
    '{}',
    '[]',
    '["only-provider"]',
    '["provider","id","extra"]',
    '[1,2]',
    '["","id"]',
    '["provider",""]',
    'null',
  ]) {
    assert.equal(decodeModelValue(value), null, `应拒绝 ${value}`);
  }
});

test('失败文案只认固定错误码，不透传服务端原文', () => {
  assert.equal(
    modelSelectionErrorMessage({ code: 'UNSUPPORTED_COMMAND' }),
    '服务端未启用会话运行，暂不能切换模型。',
  );
  assert.equal(
    modelSelectionErrorMessage({ code: 'AGENT_UNAVAILABLE' }),
    '服务端未启用会话运行，暂不能切换模型。',
  );
  assert.equal(modelSelectionErrorMessage({ code: 'MODEL_UNAVAILABLE' }), '该模型当前不可用，请换一个。');
  assert.equal(modelSelectionErrorMessage({ code: 'INVALID_MODEL' }), '模型选择无效，请重新选择。');
  assert.equal(modelSelectionErrorMessage({ code: 'SERVICE_CLOSED' }), '服务端正在关闭，模型未切换。');
  assert.equal(
    modelSelectionErrorMessage({ code: 'RESOURCE_NOT_FOUND' }),
    '会话或其工作区已变化，请重新打开会话。',
  );
  assert.equal(modelSelectionErrorMessage({ code: 'SOMETHING_ELSE' }), '模型切换失败，请稍后重试。');
  assert.equal(modelSelectionErrorMessage(undefined), '模型切换失败，请稍后重试。');
});
