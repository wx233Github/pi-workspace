/**
 * 会话上下文与累计用量的展示文案测试。
 *
 * 只覆盖不依赖 DOM 的纯格式化逻辑：数字本地化、null 与缺省不能被当作 0、
 * 占比可超过 100%、小额费用按精度截断而不是四舍五入成 0。
 * Inspector 的实际排版与窄屏表现由浏览器验收。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  runtimeContextLabel,
  runtimeCostLabel,
  runtimeTotalTokensLabel,
  runtimeUsageLabel,
} from '../src/app.tsx';

/** 构造已加载的运行状态；只给出本组用例关心的维度。 */
function loaded(extra) {
  return { status: 'loaded', ...extra };
}

test('上下文：tokens 本地化并在已知占比时显示百分比', () => {
  assert.equal(
    runtimeContextLabel(loaded({ context: { tokens: 1234, contextWindow: 128000, percent: 1.0 } })),
    '1,234 / 128,000 tokens（1.0%）',
  );
  assert.equal(
    runtimeContextLabel(loaded({ context: { tokens: 1234567, contextWindow: 128000, percent: 964.5 } })),
    '1,234,567 / 128,000 tokens（964.5%）',
  );
  assert.equal(
    runtimeContextLabel(loaded({ context: { tokens: 0, contextWindow: 128000, percent: 0 } })),
    '0 / 128,000 tokens（0.0%）',
  );
});

test('上下文：tokens 为 null 时显示待确认，不当作 0；占比缺失时省略百分比', () => {
  assert.equal(
    runtimeContextLabel(loaded({ context: { tokens: null, contextWindow: 128000, percent: null } })),
    '待确认 / 128,000 tokens',
  );
  assert.equal(
    runtimeContextLabel(loaded({ context: { tokens: 1234, contextWindow: 128000, percent: null } })),
    '1,234 / 128,000 tokens',
  );
});

test('上下文：占比可超过 100% 原样显示', () => {
  assert.equal(
    runtimeContextLabel(loaded({ context: { tokens: 130000, contextWindow: 128000, percent: 101.6 } })),
    '130,000 / 128,000 tokens（101.6%）',
  );
});

test('上下文：整个字段缺省或会话未加载时显示尚未记录', () => {
  assert.equal(runtimeContextLabel(loaded({})), '尚未记录');
  assert.equal(runtimeContextLabel({ status: 'unknown' }), '尚未记录');
});

test('累计用量：四项分别本地化显示，0 显示为 0 而非空', () => {
  assert.equal(
    runtimeUsageLabel(
      loaded({
        usage: { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, total: 1801, costUsd: 0.001234 },
      }),
    ),
    '输入 1,234 · 输出 567 · 缓存读取 0 · 缓存写入 0',
  );
  assert.equal(
    runtimeUsageLabel(
      loaded({
        usage: { input: 1234567, output: 89012, cacheRead: 3456789, cacheWrite: 123456, total: 5005024, costUsd: 12.5 },
      }),
    ),
    '输入 1,234,567 · 输出 89,012 · 缓存读取 3,456,789 · 缓存写入 123,456',
  );
});

test('累计用量：总计显示 tokens，缺省显示尚未记录', () => {
  assert.equal(
    runtimeTotalTokensLabel(
      loaded({
        usage: { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, total: 1801, costUsd: 0 },
      }),
    ),
    '1,801 tokens',
  );
  assert.equal(runtimeTotalTokensLabel(loaded({})), '尚未记录');
  assert.equal(runtimeUsageLabel({ status: 'unknown' }), '尚未记录');
  assert.equal(runtimeTotalTokensLabel({ status: 'unknown' }), '尚未记录');
});

test('估算费用：小额保留最多 6 位且去掉尾随 0', () => {
  assert.equal(
    runtimeCostLabel(
      loaded({
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0.001234 },
      }),
    ),
    'USD 0.001234',
  );
  assert.equal(
    runtimeCostLabel(
      loaded({
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 1.5 },
      }),
    ),
    'USD 1.5',
  );
});

test('估算费用：0 显示 0，低于精度仍为正时显示小于阈值', () => {
  const usage = (costUsd) => ({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd } });
  assert.equal(runtimeCostLabel(loaded(usage(0))), 'USD 0');
  assert.equal(runtimeCostLabel(loaded(usage(0.0000004))), '< USD 0.000001');
});

test('估算费用：非有限或负数不进入文案，缺省显示尚未记录', () => {
  const usage = (costUsd) => ({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd } });
  assert.equal(runtimeCostLabel(loaded(usage(Number.NaN))), '尚未记录');
  assert.equal(runtimeCostLabel(loaded(usage(-1))), '尚未记录');
  assert.equal(runtimeCostLabel(loaded({})), '尚未记录');
  assert.equal(runtimeCostLabel({ status: 'unknown' }), '尚未记录');
});

test('任何文案都不透传未知原始字段', () => {
  const state = loaded({
    context: { tokens: 12, contextWindow: 1000, percent: 1.2, raw: { secret: 'leak' } },
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, costUsd: 0.5, note: 'leak' },
  });
  for (const label of [
    runtimeContextLabel(state),
    runtimeUsageLabel(state),
    runtimeTotalTokensLabel(state),
    runtimeCostLabel(state),
  ]) {
    assert.equal(label.includes('leak'), false);
  }
});
