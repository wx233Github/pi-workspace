/**
 * 扩展交互面板的渲染与纯逻辑测试。
 *
 * 只做静态渲染（无 DOM）：验证四种方法分别落到原生 select/input/textarea 与确认按钮，
 * 标题、消息只按纯文本输出，以及取消/肯定答案的线上形状与提交结果提示。
 * 交互提交、断线重试与切会话清理由浏览器 E2E 验收。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ExtensionUiPanel,
  extensionUiAnswerResponse,
  extensionUiCancelResponse,
  extensionUiMethodLabel,
  extensionUiOutcomeMessage,
} from '../src/extension-ui-panel.tsx';

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

/** 构造一条交互请求。 */
function request(overrides) {
  return { type: 'extension_ui_request', requestId: REQUEST_ID, ...overrides };
}

/** 以默认 props 渲染面板，只覆盖关心的字段。 */
function render(req, overrides = {}) {
  return renderToStaticMarkup(createElement(ExtensionUiPanel, {
    request: req,
    ready: true,
    onSubmit: async () => ({ status: 'accepted', requestId: req.requestId }),
    ...overrides,
  }));
}

test('select 使用原生下拉并为控件提供可访问标签', () => {
  const markup = render(request({
    method: 'select',
    title: '选择部署目标 <b>生产</b>',
    options: ['预发', '生产'],
  }));
  assert.match(markup, /<select/);
  assert.match(markup, new RegExp(`for="extension-ui-control-${REQUEST_ID}"`));
  assert.match(markup, new RegExp(`id="extension-ui-control-${REQUEST_ID}"`));
  assert.match(markup, /aria-describedby="extension-ui-title-/);
  assert.match(markup, />请选择…</);
  assert.match(markup, />预发</);
  assert.match(markup, />生产</);
  // 标题只做纯文本转义，不生成标记。
  assert.match(markup, /&lt;b&gt;生产&lt;\/b&gt;/);
  assert.equal(markup.includes('<b>生产</b>'), false);
  assert.match(markup, />提交</);
  assert.match(markup, />取消</);
});

test('confirm 显示纯文本消息与确认/取消按钮，不渲染输入控件', () => {
  const markup = render(request({
    method: 'confirm',
    title: '删除分支',
    message: '确定删除 <feature> 吗？\n此操作不可撤销。',
  }));
  assert.match(markup, /确定删除 &lt;feature&gt; 吗？/);
  assert.match(markup, /此操作不可撤销。/);
  assert.equal(markup.includes('<feature>'), false);
  assert.match(markup, />确认</);
  assert.match(markup, />取消</);
  assert.equal(markup.includes('<select'), false);
  assert.equal(markup.includes('<input'), false);
  assert.equal(markup.includes('<textarea'), false);
});

test('input 使用原生单行输入与占位符', () => {
  const markup = render(request({ method: 'input', title: '分支名', placeholder: 'feature/login' }));
  assert.match(markup, /<input/);
  assert.match(markup, /placeholder="feature\/login"/);
  assert.match(markup, /data-testid="extension-ui-input"/);
  assert.match(markup, /aria-describedby="extension-ui-title-/);
  assert.match(markup, /maxLength="16000"/);
});

test('editor 使用原生多行文本并预填 prefill', () => {
  const markup = render(request({ method: 'editor', title: '修改提交说明', prefill: '第一行\n第二行' }));
  assert.match(markup, /<textarea/);
  assert.match(markup, /rows="6"/);
  assert.match(markup, /第一行\n第二行/);
  assert.match(markup, /data-testid="extension-ui-editor"/);
});

test('连接未就绪时提交与取消都禁用', () => {
  const markup = render(request({ method: 'input', title: '回答', placeholder: '' }), { ready: false });
  const disabledCount = (markup.match(/disabled=""/g) ?? []).length;
  assert.equal(disabledCount, 3, '输入框与提交/取消按钮都应禁用');
  assert.match(markup, /连接未就绪，暂不能提交。/);
});

test('肯定答案按方法构造：select 用下标映射原标签，input/editor 保留文本', () => {
  const select = request({ method: 'select', title: '选择', options: ['A', 'B'] });
  assert.deepEqual(extensionUiAnswerResponse(select, { optionIndex: 1, text: '' }), {
    type: 'extension_ui_response',
    requestId: REQUEST_ID,
    method: 'select',
    value: 'B',
  });
  assert.equal(extensionUiAnswerResponse(select, { optionIndex: null, text: '' }).value, null);

  const input = request({ method: 'input', title: '名字', placeholder: '' });
  assert.deepEqual(extensionUiAnswerResponse(input, { optionIndex: null, text: ' 原样保留 ' }), {
    type: 'extension_ui_response',
    requestId: REQUEST_ID,
    method: 'input',
    value: ' 原样保留 ',
  });
  assert.equal(extensionUiAnswerResponse(input, { optionIndex: null, text: '' }).value, '');

  const editor = request({ method: 'editor', title: '编辑', prefill: '' });
  assert.equal(extensionUiAnswerResponse(editor, { optionIndex: null, text: 'a\nb' }).value, 'a\nb');
});

test('取消答案：select/input/editor 为 null，confirm 为 false', () => {
  const select = extensionUiCancelResponse(request({ method: 'select', title: '选择', options: ['A'] }));
  assert.equal(select.method, 'select');
  assert.equal(select.value, null);

  const confirm = extensionUiCancelResponse(request({ method: 'confirm', title: '确认', message: '' }));
  assert.equal(confirm.method, 'confirm');
  assert.equal(confirm.confirmed, false);

  const input = extensionUiCancelResponse(request({ method: 'input', title: '输入', placeholder: '' }));
  assert.equal(input.value, null);

  const editor = extensionUiCancelResponse(request({ method: 'editor', title: '编辑', prefill: '' }));
  assert.equal(editor.value, null);
});

test('提交结果提示不宣称成功，也不透传服务端错误原文', () => {
  assert.equal(extensionUiOutcomeMessage({ status: 'accepted', requestId: 'r' }), null);
  assert.match(extensionUiOutcomeMessage({ status: 'unknown', requestId: 'r' }), /未提交/);
  assert.match(extensionUiOutcomeMessage({ status: 'disconnected', requestId: 'r' }), /手动重新提交/);
  assert.match(
    extensionUiOutcomeMessage({ status: 'error', requestId: 'r', error: { code: 'STALE_REQUEST', message: 'x' } }),
    /已结束/,
  );
  const generic = extensionUiOutcomeMessage({
    status: 'error',
    requestId: 'r',
    error: { code: 'INVALID_RESPONSE', message: 'server says secret' },
  });
  assert.equal(generic.includes('secret'), false);
  assert.match(generic, /提交失败/);
});

test('方法标签覆盖四种交互', () => {
  assert.equal(extensionUiMethodLabel('select'), '选择');
  assert.equal(extensionUiMethodLabel('confirm'), '确认');
  assert.equal(extensionUiMethodLabel('input'), '输入');
  assert.equal(extensionUiMethodLabel('editor'), '编辑');
});
