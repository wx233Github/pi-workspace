import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  ExtensionUiNotifySchema,
  ExtensionUiRequestSchema,
  ExtensionUiSettledSchema,
} from '@pi-workspace/protocol';
import {
  DEFAULT_EXTENSION_UI_TIMEOUT_MS,
  createExtensionUiBridge,
} from '../src/adapters/pi/extension-ui.ts';

/**
 * P4 Extension UI 宿主机适配：把 SDK 的交互式 UI 映射为应用侧显式文本消息。
 *
 * 断言全部来自需求：请求/响应往返、错误 id 与错误方法拒绝、同一桥只允许一个
 * 交互请求、超时/中止/关闭/被新请求取代时的清理与结算消息、通知净化与长度边界、
 * 以及非 Web（TUI）方法的安全降级。
 */

/** 创建一个桥并收集它发布的所有消息。 */
function createBridge(options) {
  const messages = [];
  const bridge = createExtensionUiBridge((message) => {
    messages.push(message);
  }, options);
  return { bridge, messages };
}

/** 已发布的交互请求（通知与结算消息不属于交互请求）。 */
function requests(messages) {
  return messages.filter((message) => message.type === 'extension_ui_request');
}

/** 最新一条结算消息。 */
function lastSettled(messages) {
  return messages
    .filter((message) => message.type === 'extension_ui_settled')
    .at(-1);
}

/** 断言消息只含约定字段，且可安全 JSON 序列化（不含 SDK 实例或 Error）。 */
function assertExplicit(message, keys) {
  assert.deepEqual(Object.keys(message).sort(), [...keys].sort());
  const roundTrip = JSON.parse(JSON.stringify(message));
  assert.deepEqual(roundTrip, message);
}

/** 断言消息可通过 protocol 的线上 schema（边界与协议侧同一来源）。 */
function assertWire(message, schema) {
  const parsed = schema.safeParse(message);
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
}

/** 构造某方法的合法响应。 */
function response(requestId, method, field, value) {
  return { type: 'extension_ui_response', requestId, method, [field]: value };
}

test('select 发布显式请求，接受选项并结算 answered', async () => {
  const { bridge, messages } = createBridge();
  const pending = bridge.uiContext.select('Pick one', ['alpha', 'beta']);
  const [request] = requests(messages);

  assertExplicit(request, ['type', 'requestId', 'method', 'title', 'options']);
  assert.equal(request.type, 'extension_ui_request');
  assert.equal(request.method, 'select');
  assert.equal(request.title, 'Pick one');
  assert.deepEqual(request.options, ['alpha', 'beta']);
  assert.match(request.requestId, /^[0-9a-f-]{36}$/);
  assertWire(request, ExtensionUiRequestSchema);
  assert.deepEqual(bridge.snapshot(), request);

  // 快照只读：修改返回值不会影响桥内待答请求。
  bridge.snapshot().options.push('gamma');
  assert.deepEqual(bridge.snapshot().options, ['alpha', 'beta']);

  assert.equal(
    bridge.respond(response(request.requestId, 'select', 'value', 'beta')),
    true,
  );
  assert.equal(await pending, 'beta');
  assert.deepEqual(lastSettled(messages), {
    type: 'extension_ui_settled',
    requestId: request.requestId,
    method: 'select',
    reason: 'answered',
  });
  assertWire(lastSettled(messages), ExtensionUiSettledSchema);
  assert.equal(messages.length, 2);

  // 已结算的请求不再接受响应，也不再发布消息。
  assert.equal(
    bridge.respond(response(request.requestId, 'select', 'value', 'alpha')),
    false,
  );
  assert.equal(bridge.snapshot(), undefined);
  assert.equal(messages.length, 2);
});

test('错误 id、错误方法、错误类型与非法值一律拒绝且不改变待处理请求', async () => {
  const { bridge, messages } = createBridge();
  const pending = bridge.uiContext.select('Pick', ['alpha', 'beta']);
  const [request] = requests(messages);

  assert.equal(
    bridge.respond(
      response(
        '00000000-0000-4000-8000-000000000000',
        'select',
        'value',
        'alpha',
      ),
    ),
    false,
  );
  assert.equal(
    bridge.respond(response(request.requestId, 'confirm', 'confirmed', true)),
    false,
  );
  assert.equal(
    bridge.respond({
      requestId: request.requestId,
      method: 'select',
      value: 'alpha',
    }),
    false,
  );
  assert.equal(
    bridge.respond({
      type: 'extension_ui_response',
      requestId: request.requestId,
      method: 'select',
      value: 'gamma',
    }),
    false,
  );
  assert.equal(
    bridge.respond(response(request.requestId, 'select', 'value', 42)),
    false,
  );
  assert.equal(bridge.respond(null), false);
  assert.equal(bridge.respond('select'), false);

  // 上述拒绝不产生结算消息；合法响应仍然可用。
  assert.equal(messages.length, 1);
  assert.equal(
    bridge.respond(response(request.requestId, 'select', 'value', 'alpha')),
    true,
  );
  assert.equal(await pending, 'alpha');
});

test('confirm 只接受布尔值，false 属于用户拒绝而非取消', async () => {
  const { bridge, messages } = createBridge();
  const pending = bridge.uiContext.confirm('Continue?', 'Run the command.');
  const [request] = requests(messages);

  assertExplicit(request, ['type', 'requestId', 'method', 'title', 'message']);
  assert.equal(request.message, 'Run the command.');
  assertWire(request, ExtensionUiRequestSchema);
  assert.equal(
    bridge.respond(response(request.requestId, 'confirm', 'confirmed', 'yes')),
    false,
  );
  assert.equal(
    bridge.respond(response(request.requestId, 'confirm', 'value', true)),
    false,
  );

  assert.equal(
    bridge.respond(response(request.requestId, 'confirm', 'confirmed', false)),
    true,
  );
  assert.equal(await pending, false);
  assert.equal(lastSettled(messages).reason, 'answered');
  // 结算消息只表达“谁、为什么结束”，不回显用户输入。
  assert.equal('value' in lastSettled(messages), false);
  assert.equal('confirmed' in lastSettled(messages), false);

  const second = bridge.uiContext.confirm('Again?', 'Second run.');
  const secondRequest = requests(messages)[1];
  assert.equal(
    bridge.respond(
      response(secondRequest.requestId, 'confirm', 'confirmed', true),
    ),
    true,
  );
  assert.equal(await second, true);
});

test('input 与 editor 拒绝控制字符与超限值，保留正常多行编辑器文本', async () => {
  const { bridge, messages } = createBridge();

  const inputPending = bridge.uiContext.input('Name', 'placeholder');
  const [inputRequest] = requests(messages);
  assertExplicit(inputRequest, [
    'type',
    'requestId',
    'method',
    'title',
    'placeholder',
  ]);
  assert.equal(inputRequest.placeholder, 'placeholder');
  // 响应里的非法控制字符不被接受，待答请求保持可用。
  assert.equal(
    bridge.respond(
      response(inputRequest.requestId, 'input', 'value', 'a\u0000b'),
    ),
    false,
  );
  // 输入框是单行控件：允许回传的换行会被折叠成空格。
  assert.equal(
    bridge.respond(response(inputRequest.requestId, 'input', 'value', 'a\nb')),
    true,
  );
  assert.equal(await inputPending, 'a b');

  const editorPending = bridge.uiContext.editor('Edit', 'line1\nline2');
  const editorRequest = requests(messages).at(-1);
  assertExplicit(editorRequest, [
    'type',
    'requestId',
    'method',
    'title',
    'prefill',
  ]);
  assert.equal(editorRequest.prefill, 'line1\nline2');
  assertWire(editorRequest, ExtensionUiRequestSchema);
  assert.equal(
    bridge.respond(
      response(
        editorRequest.requestId,
        'editor',
        'value',
        'one\n\ttwo\u0007three',
      ),
    ),
    false,
  );
  assert.equal(
    bridge.respond(
      response(editorRequest.requestId, 'editor', 'value', 'one\n\ttwo'),
    ),
    true,
  );
  assert.equal(await editorPending, 'one\n\ttwo');

  const longInput = bridge.uiContext.input('Long');
  const longRequest = requests(messages).at(-1);
  assert.equal(
    bridge.respond(
      response(longRequest.requestId, 'input', 'value', 'x'.repeat(20_000)),
    ),
    false,
  );
  assert.equal(
    bridge.respond(
      response(longRequest.requestId, 'input', 'value', 'x'.repeat(16_000)),
    ),
    true,
  );
  assert.equal((await longInput).length, 16_000);
});

test('取消响应以 null 表示，统一结算 cancelled', async () => {
  const { bridge, messages } = createBridge();
  const pending = bridge.uiContext.select('Pick', ['alpha']);
  const [request] = requests(messages);
  assert.equal(
    bridge.respond(response(request.requestId, 'select', 'value', null)),
    true,
  );
  assert.equal(await pending, undefined);
  assert.equal(lastSettled(messages).reason, 'cancelled');
});

test('超时以 SDK 默认值结算并清理待处理项，调用方给定的超时不会放大默认期限', async () => {
  assert.equal(DEFAULT_EXTENSION_UI_TIMEOUT_MS > 0, true);
  assert.equal(DEFAULT_EXTENSION_UI_TIMEOUT_MS <= 60_000, true);

  const { bridge, messages } = createBridge({ timeoutMs: 30 });
  const pending = bridge.uiContext.confirm('Still there?', 'Waiting.');
  const [request] = requests(messages);
  assert.equal(await pending, false);
  assert.equal(lastSettled(messages).reason, 'timeout');
  assert.equal(
    bridge.respond(response(request.requestId, 'confirm', 'confirmed', true)),
    false,
  );

  // 单次调用给定的较短超时优先；桥的上限把过长的超时收回来。
  const clamped = createBridge({ timeoutMs: 30 });
  assert.equal(
    await clamped.bridge.uiContext.select('Pick', ['alpha'], {
      timeout: 5_000,
    }),
    undefined,
  );
  assert.equal(lastSettled(clamped.messages).reason, 'timeout');
});

test('中止信号以默认值结算 cancelled，预先中止不发布请求', async () => {
  const { bridge, messages } = createBridge();
  const controller = new AbortController();
  const pending = bridge.uiContext.input('Edit', 'text', {
    signal: controller.signal,
  });
  const [request] = requests(messages);
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(lastSettled(messages).reason, 'cancelled');
  assert.equal(
    bridge.respond(response(request.requestId, 'input', 'value', 'late')),
    false,
  );

  const { bridge: preAborted, messages: preAbortedMessages } = createBridge();
  const skipped = preAborted.uiContext.select('Pick', ['alpha'], {
    signal: AbortSignal.abort(),
  });
  assert.equal(await skipped, undefined);
  assert.equal(preAbortedMessages.length, 0);
});

test('取消当前待答请求后，桥仍可处理下一次交互', async () => {
  const { bridge, messages } = createBridge();
  const pending = bridge.uiContext.confirm('First', 'Continue?');
  bridge.cancel();
  assert.equal(await pending, false);
  assert.equal(lastSettled(messages).reason, 'cancelled');
  assert.equal(bridge.snapshot(), undefined);

  const next = bridge.uiContext.confirm('Second', 'Continue?');
  assert.equal(bridge.respond(response(bridge.snapshot().requestId, 'confirm', 'confirmed', true)), true);
  assert.equal(await next, true);
});

test('关闭桥结算挂起请求、拒绝后续响应且不再发布新请求', async () => {
  const { bridge, messages } = createBridge();
  const pending = bridge.uiContext.input('Ask');
  const [request] = requests(messages);
  bridge.close();
  assert.equal(await pending, undefined);
  assert.equal(lastSettled(messages).reason, 'closed');
  assert.equal(
    bridge.respond(response(request.requestId, 'input', 'value', 'late')),
    false,
  );

  bridge.close();
  assert.equal(messages.length, 2);

  assert.equal(await bridge.uiContext.confirm('Again?', 'No.'), false);
  assert.equal(messages.length, 2);
});

test('同一桥只保留一个交互请求，新请求以 superseded 结算旧请求', async () => {
  const { bridge, messages } = createBridge();
  const first = bridge.uiContext.select('First', ['alpha']);
  const [firstRequest] = requests(messages);
  const second = bridge.uiContext.input('Second');
  const secondRequest = requests(messages)[1];

  assert.equal(await first, undefined);
  assert.deepEqual(lastSettled(messages), {
    type: 'extension_ui_settled',
    requestId: firstRequest.requestId,
    method: 'select',
    reason: 'superseded',
  });
  assert.equal(
    bridge.respond(
      response(firstRequest.requestId, 'select', 'value', 'alpha'),
    ),
    false,
  );

  assert.equal(
    bridge.respond(response(secondRequest.requestId, 'input', 'value', 'done')),
    true,
  );
  assert.equal(await second, 'done');

  const types = messages.map(
    (message) => `${message.type}:${message.method ?? ''}`,
  );
  assert.deepEqual(types, [
    'extension_ui_request:select',
    'extension_ui_settled:select',
    'extension_ui_request:input',
    'extension_ui_settled:input',
  ]);
});

test('通知只发布净化后的文本消息，不占用交互通道', async () => {
  const { bridge, messages } = createBridge();
  assert.equal(bridge.snapshot(), undefined);
  bridge.uiContext.notify('saved\u0000\nnext\tline', 'warning');
  const notifyMessage = messages.at(-1);
  assertExplicit(notifyMessage, [
    'type',
    'requestId',
    'method',
    'message',
    'notifyType',
  ]);
  assert.equal(notifyMessage.type, 'extension_ui_notify');
  assert.equal(notifyMessage.method, 'notify');
  assert.equal(notifyMessage.message, 'saved \nnext\tline');
  assert.equal(notifyMessage.notifyType, 'warning');
  assertWire(notifyMessage, ExtensionUiNotifySchema);
  assert.match(notifyMessage.requestId, /^[0-9a-f-]{36}$/);

  const pending = bridge.uiContext.input('Ask');
  const [request] = requests(messages);
  assert.equal(requests(messages).length, 1);
  bridge.uiContext.notify('still here', 'bogus');
  assert.equal(messages.at(-1).notifyType, 'info');
  assert.equal(
    bridge.respond(response(request.requestId, 'input', 'value', 'ok')),
    true,
  );
  assert.equal(await pending, 'ok');
});

test('标题、消息、选项与预填文本都有长度上限，且非字符串输入不会写进消息', async () => {
  const { bridge, messages } = createBridge();
  const options = Array.from({ length: 80 }, (_, index) =>
    `${index}`.padEnd(300, 'x'),
  );
  const pending = bridge.uiContext.select('t'.repeat(500), options);
  const [request] = requests(messages);
  assert.equal(request.title.length, 200);
  assert.equal(request.options.length, 50);
  assert.equal(request.options[0].length, 200);
  assert.deepEqual(bridge.snapshot(), request);
  bridge.close();
  assert.equal(await pending, undefined);

  const notifyOnly = createBridge();
  notifyOnly.bridge.uiContext.notify(42, 'error');
  assert.equal(notifyOnly.messages[0].message, '');
  assert.equal(notifyOnly.messages[0].notifyType, 'error');
});

test('select 净化/截断只作用于线上标签，SDK 拿回原始选项', async () => {
  const { bridge, messages } = createBridge();
  const longOption = 'y'.repeat(300);
  const pending = bridge.uiContext.select('Pick', [
    'alpha',
    'beta\u0000',
    longOption,
  ]);
  const [request] = requests(messages);
  assert.deepEqual(request.options, ['alpha', 'beta ', 'y'.repeat(200)]);

  assert.equal(
    bridge.respond(response(request.requestId, 'select', 'value', 'beta ')),
    true,
  );
  // 原始选项可能含控制字符或超过线上长度上限，但扩展必须拿回自己的字符串。
  assert.equal(await pending, 'beta\u0000');

  const second = bridge.uiContext.select('Pick', [longOption]);
  const secondRequest = requests(messages).at(-1);
  assert.deepEqual(secondRequest.options, ['y'.repeat(200)]);
  assert.equal(
    bridge.respond(
      response(secondRequest.requestId, 'select', 'value', 'y'.repeat(200)),
    ),
    true,
  );
  assert.equal(await second, longOption);
});

test('无法无歧义映射的 select 直接取消，不发布请求', async () => {
  const { bridge, messages } = createBridge();
  // 两个不同原始值净化后折叠成同一标签。
  assert.equal(
    await bridge.uiContext.select('Pick', ['a\u0000', 'a ']),
    undefined,
  );
  // 非字符串选项无法作为 SDK 返回值。
  assert.equal(await bridge.uiContext.select('Pick', ['ok', 42]), undefined);
  // 空选项同样没有可回答的交互。
  assert.equal(await bridge.uiContext.select('Nothing', []), undefined);
  assert.equal(messages.length, 0);
});

test('非 Web 的 TUI 方法以安全空实现降级', async () => {
  const { bridge, messages } = createBridge();
  const { uiContext } = bridge;

  assert.equal(uiContext.getEditorText(), '');
  assert.deepEqual(uiContext.getAllThemes(), []);
  assert.equal(uiContext.getTheme('dark'), undefined);
  assert.equal(uiContext.setTheme('dark').success, false);
  assert.equal(uiContext.getToolsExpanded(), false);
  assert.equal(uiContext.getEditorComponent(), undefined);
  assert.equal(typeof uiContext.onTerminalInput(() => {}), 'function');

  uiContext.onTerminalInput(() => {})();
  uiContext.setStatus('key', 'value');
  uiContext.setStatus('key', undefined);
  uiContext.setWorkingMessage('working');
  uiContext.setWorkingVisible(false);
  uiContext.setWorkingIndicator({ frames: [] });
  uiContext.setHiddenThinkingLabel(undefined);
  uiContext.setWidget('key', ['line']);
  uiContext.setWidget('key', undefined);
  uiContext.setFooter(undefined);
  uiContext.setHeader(undefined);
  uiContext.setTitle('title');
  uiContext.pasteToEditor('text');
  uiContext.setEditorText('text');
  uiContext.addAutocompleteProvider(() => undefined);
  uiContext.setEditorComponent(undefined);
  uiContext.setToolsExpanded(true);

  assert.equal(await uiContext.custom(() => undefined), undefined);
  assert.equal(typeof uiContext.theme.fg('accent', 'text'), 'string');
  assert.equal(
    typeof uiContext.theme.style('text', { color: 'accent' }),
    'string',
  );
  assert.equal(messages.length, 0);
});
