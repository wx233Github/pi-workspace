/**
 * Inspector 运行资源面板的渲染、格式化与读取生命周期测试。
 *
 * 只做静态渲染（无 DOM）与纯逻辑：验证进程/会话字段的文案与单位、
 * 默认折叠、可访问标签、纯文本转义，以及读取器的「展开才读 / 手动刷新 /
 * 卸载中止 / 旧响应不覆盖」。真实的展开点击与切会话重挂载由浏览器 E2E 验收。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  EMPTY_RUNTIME_STATS_STATE,
  RuntimeStatsLoader,
  RuntimeStatsPanel,
  RuntimeStatsView,
  formatBytes,
  formatCostUsd,
  formatCpuSeconds,
  formatTokens,
  formatUptime,
  runtimeUsageTokensText,
  runtimeUsageTotalText,
} from '../src/runtime-stats-panel.tsx';

/** 一份合法统计帧：1 天 1 小时运行、250 MiB RSS、1.23 秒 CPU。 */
const STATS = {
  sampledAt: 1_700_000_000_000,
  process: {
    uptimeSeconds: 90061,
    rssBytes: 262144000,
    heapUsedBytes: 104857600,
    cpuUserMicros: 1234567,
    cpuSystemMicros: 234567,
  },
  sessions: [
    {
      sessionId: 's1',
      usage: { input: 10, output: 20, cacheRead: 5, cacheWrite: 2, total: 37, costUsd: 0.0012 },
    },
    { sessionId: 's2' },
  ],
};

/** 以默认 props 渲染面板主体，只覆盖关心的字段。 */
function renderView(overrides = {}) {
  return renderToStaticMarkup(createElement(RuntimeStatsView, {
    stats: STATS,
    loading: false,
    error: null,
    onRefresh: () => {},
    ...overrides,
  }));
}

test('默认折叠，展开前不读取，并提供中文可访问标签', () => {
  let calls = 0;
  const markup = renderToStaticMarkup(createElement(RuntimeStatsPanel, {
    api: {
      getRuntimeStats: async () => {
        calls += 1;
        return STATS;
      },
    },
  }));

  const detailsTag = markup.match(/<details[^>]*>/)?.[0];
  assert.ok(detailsTag, '应渲染 details');
  assert.equal(detailsTag.includes('open'), false, '默认不展开');
  assert.match(markup, /aria-label="运行资源"/);
  assert.match(markup, />运行资源</);
  assert.match(markup, /aria-label="刷新运行资源统计"/);
  assert.match(markup, /尚未读取运行资源/);
  assert.equal(calls, 0, '初始渲染不得发请求');
});

test('进程指标用人类可读单位，不暴露原始字节与微秒', () => {
  const markup = renderView();

  assert.match(markup, />运行时长</);
  assert.match(markup, /1 天 1 小时/);
  assert.match(markup, />内存 RSS</);
  assert.match(markup, /250 MiB/);
  assert.match(markup, />堆内存</);
  assert.match(markup, /100 MiB/);
  assert.match(markup, /用户 1\.23 秒/);
  assert.match(markup, /系统 0\.23 秒/);
  assert.match(markup, /采样时间/);
  assert.match(markup, /2023/);

  for (const raw of ['262144000', '104857600', '1234567', '234567', '90061']) {
    assert.equal(markup.includes(raw), false, `不应输出原始数值 ${raw}`);
  }
});

test('逐会话展示 tokens 与费用，并说明累计口径不做合计', () => {
  const markup = renderView();

  assert.match(markup, />s1</);
  assert.match(markup, /输入 10 · 输出 20 · 缓存读 5 · 缓存写 2/);
  assert.match(markup, /总计 37 tokens · 估算费用 USD 0\.0012/);
  assert.match(markup, />s2</);
  assert.match(markup, /尚未提供用量/);
  assert.match(markup, /跨会话不做合计/);
  assert.match(markup, /含 fork 继承的历史/);
});

test('没有已加载会话时给出空态文案', () => {
  const markup = renderView({ stats: { ...STATS, sessions: [] } });

  assert.match(markup, /当前没有已加载的会话/);
  assert.equal(markup.includes('尚未提供用量'), false);
});

test('读取中禁用刷新按钮，错误以 alert 纯文本呈现', () => {
  const loadingMarkup = renderView({ loading: true });
  assert.match(loadingMarkup, /<button[^>]*disabled[^>]*>刷新<\/button>/);
  assert.match(loadingMarkup, /读取中…/);

  const errorMarkup = renderView({ error: '读取失败 <script>alert(1)</script>' });
  assert.match(errorMarkup, /role="alert"/);
  assert.match(errorMarkup, /&lt;script&gt;/);
  assert.equal(errorMarkup.includes('<script>'), false);
});

test('会话 ID 只作纯文本输出，不生成标记', () => {
  const markup = renderView({
    stats: { ...STATS, sessions: [{ sessionId: '<b>x</b>' }] },
  });

  assert.match(markup, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.equal(markup.includes('<b>x</b>'), false);
});

test('格式化函数对非法输入统一回落到「未知」', () => {
  assert.equal(formatUptime(0), '0 秒');
  assert.equal(formatUptime(90), '1 分 30 秒');
  assert.equal(formatUptime(3700), '1 小时 1 分');
  assert.equal(formatUptime(90061), '1 天 1 小时');
  assert.equal(formatUptime(-1), '未知');
  assert.equal(formatUptime(Number.NaN), '未知');

  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(262144000), '250 MiB');
  assert.equal(formatBytes(1073741824), '1 GiB');
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), '未知');

  assert.equal(formatCpuSeconds(0), '0.00 秒');
  assert.equal(formatCpuSeconds(1234567), '1.23 秒');
  assert.equal(formatCpuSeconds(-1), '未知');

  assert.equal(formatTokens(12345), '12,345');
  assert.equal(formatTokens(1.5), '未知');

  assert.equal(formatCostUsd(0), 'USD 0');
  assert.equal(formatCostUsd(0.0012), 'USD 0.0012');
  assert.equal(formatCostUsd(0.0000001), '< USD 0.000001');
  assert.equal(formatCostUsd(-1), '未知');

  const usage = STATS.sessions[0].usage;
  assert.equal(runtimeUsageTokensText(usage), '输入 10 · 输出 20 · 缓存读 5 · 缓存写 2');
  assert.equal(runtimeUsageTotalText(usage), '总计 37 tokens · 估算费用 USD 0.0012');
});

test('读取器只在 refresh 时请求，并先后进入加载与完成态', async () => {
  const states = [];
  const signals = [];
  const loader = new RuntimeStatsLoader({
    load: async (options) => {
      signals.push(options.signal);
      return STATS;
    },
    onChange: (state) => states.push(state),
  });

  assert.deepEqual(loader.getState(), EMPTY_RUNTIME_STATS_STATE, '构造后不得自动读取');
  await loader.refresh();

  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  assert.deepEqual(states.map((state) => state.loading), [true, false]);
  assert.deepEqual(loader.getState().stats, STATS);
  assert.equal(loader.getState().error, null);
});

test('dispose 中止在途请求，迟到响应不再写入状态', async () => {
  const states = [];
  let resolveLoad;
  let signal;
  const loader = new RuntimeStatsLoader({
    load: (options) => {
      signal = options.signal;
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    },
    onChange: (state) => states.push(state),
  });

  const pending = loader.refresh();
  loader.dispose();
  assert.equal(signal.aborted, true, '卸载时应中止请求');
  const changesAfterDispose = states.length;

  resolveLoad(STATS);
  await pending;

  assert.equal(loader.getState().stats, null, '迟到的响应不得写入');
  assert.equal(states.length, changesAfterDispose, '释放后不再回调');
});

test('重复刷新中止前一次，旧响应不覆盖新结果', async () => {
  const signals = [];
  const resolvers = [];
  const loader = new RuntimeStatsLoader({
    load: (options) => {
      signals.push(options.signal);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    },
    onChange: () => {},
  });
  const newer = { ...STATS, sampledAt: STATS.sampledAt + 1000 };

  const first = loader.refresh();
  const second = loader.refresh();
  assert.equal(signals[0].aborted, true, '第二次刷新应中止第一次');
  assert.equal(signals[1].aborted, false);

  resolvers[1](newer);
  await second;
  resolvers[0](STATS);
  await first;

  assert.deepEqual(loader.getState().stats, newer, '旧响应不得覆盖新结果');
});

test('读取失败保留旧数据，默认文案不回显底层错误', async () => {
  let fail = false;
  const loader = new RuntimeStatsLoader({
    load: async () => {
      if (fail) throw new Error('底层错误 secret-marker');
      return STATS;
    },
    onChange: () => {},
  });
  await loader.refresh();

  fail = true;
  await loader.refresh();
  assert.deepEqual(loader.getState().stats, STATS, '失败时保留上一次成功结果');
  assert.equal(loader.getState().error, '读取运行资源失败，可稍后重试。');
  assert.equal(loader.getState().error.includes('secret-marker'), false);

  const custom = new RuntimeStatsLoader({
    load: async () => {
      throw new Error('boom');
    },
    onChange: () => {},
    errorMessage: (error) => `自定义：${error.message}`,
  });
  await custom.refresh();
  assert.equal(custom.getState().error, '自定义：boom');
});
