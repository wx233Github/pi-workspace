/**
 * Inspector 部署资源清单的渲染测试。
 *
 * 只做静态渲染（无浏览器）：验证加载/失败/空清单三种状态、按类型分组、
 * 标题优先展示，以及「不等于已连接」的边界说明始终可见。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourceInventory, groupResources } from '../src/app.tsx';

/** 以默认 props 渲染清单，只覆盖关心的字段。 */
function render(overrides = {}) {
  return renderToStaticMarkup(createElement(ResourceInventory, {
    catalog: null,
    loading: false,
    error: null,
    onRetry: () => {},
    ...overrides,
  }));
}

test('加载中：提示读取进度，不渲染条目', () => {
  const html = render({ loading: true });
  assert.match(html, /正在读取部署资源/);
  assert.doesNotMatch(html, /resource-group/);
});

test('读取失败：显示固定文案与重试按钮，不回显服务端原文', () => {
  const html = render({ error: '读取部署资源失败，请重试。' });
  assert.match(html, /role="alert"/);
  assert.match(html, /读取部署资源失败，请重试。/);
  assert.match(html, /重试/);
  assert.match(html, /data-testid="resource-inventory"/);
});

test('空清单：明确「尚未配置」，计数为 0', () => {
  const html = render({ catalog: { resources: [] } });
  assert.match(html, /部署方尚未配置技能、扩展或 MCP。/);
  assert.match(html, /0 个/);
  assert.doesNotMatch(html, /resource-group/);
});

test('有配置：按技能、扩展、MCP 分组，标题优先并保留 id', () => {
  const html = render({
    catalog: {
      resources: [
        { id: 'deploy.mcp', kind: 'mcp' },
        { id: 'deploy.echo', kind: 'skill', title: '回声' },
        { id: 'deploy.git', kind: 'extension', title: 'Git 扩展' },
      ],
    },
  });
  assert.match(html, /3 个/);
  // 固定分组顺序，且条目按类型归属，不因服务端顺序串组。
  assert.ok(html.indexOf('技能（1）') < html.indexOf('扩展（1）'));
  assert.ok(html.indexOf('扩展（1）') < html.indexOf('MCP（1）'));
  assert.match(html, /回声/);
  assert.match(html, /deploy\.echo/);
  assert.match(html, /Git 扩展/);
  assert.match(html, /deploy\.git/);
  // 无标题时直接展示 id，不伪造名称。
  assert.match(html, />deploy\.mcp</);
  // 清单边界：不能暗示已加载或已连接。
  assert.match(html, /不代表已加载或已连接/);
  assert.equal((html.match(/已连接/g) ?? []).length, 1, '「已连接」只能出现在否定说明里');
  assert.doesNotMatch(html, /连接正常|在线/);
});

test('groupResources 按固定顺序分组并丢弃空组', () => {
  const groups = groupResources([
    { id: 'b', kind: 'mcp' },
    { id: 'a', kind: 'skill' },
  ]);
  assert.deepEqual(groups.map((group) => [group.kind, group.label, group.items.length]), [
    ['skill', '技能', 1],
    ['mcp', 'MCP', 1],
  ]);
  assert.deepEqual(groupResources([]), []);
});
