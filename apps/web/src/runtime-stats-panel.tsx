/**
 * Inspector 运行资源概览（P6）：进程采样与已加载会话的累计用量。
 *
 * 边界：
 * - 只读 `GET /api/v1/runtime/stats`，不参与实时事件、不改会话状态；
 * - 默认折叠，首次展开才读取，之后由刷新按钮手动更新；
 * - 一个实例只服务一份快照：外层按 sessionId 作为 `key` 重建（与 TaskPanel 一致），
 *   卸载即中止在途请求，迟到的响应不会写进新会话；
 * - 标题与数值只按纯文本输出，不解析 Markdown 或 HTML。
 *
 * 与 P4 会话累计用量（app.tsx 的 runtimeUsageLabel 等）的区别：
 * 这里是整机运行概览——进程指标加全部已加载会话，不替代选中会话的实时投影。
 *
 * 服务端契约见 `apps/server/src/runtime-stats-http.ts` 与
 * `packages/shared/src/runtime-stats.ts`。
 */
import { useEffect, useRef, useState } from 'react';
import type { RuntimeStats, RuntimeStatsUsage } from '@pi-workspace/shared';

/** 面板只依赖这一个查询；页面与测试都不必构造完整 WorkspaceApi。 */
export type RuntimeStatsApi = {
  getRuntimeStats(options?: { signal?: AbortSignal }): Promise<RuntimeStats>;
};

/** 固定按 zh-CN 本地化数字，展示不随运行环境区域设置摇摆。 */
const TOKEN_NUMBER = new Intl.NumberFormat('zh-CN');
const DECIMAL_NUMBER = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const COST_NUMBER = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });

/** 面板快照：`stats` 为 `null` 表示尚未成功读取。 */
export type RuntimeStatsState = {
  stats: RuntimeStats | null;
  loading: boolean;
  error: string | null;
};

/** 初始快照；读取前不展示任何数字。 */
export const EMPTY_RUNTIME_STATS_STATE: RuntimeStatsState = {
  stats: null,
  loading: false,
  error: null,
};

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

/** 非法数值统一显示「未知」，不把 NaN 或负数当成 0。 */
function isNonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** 字节数转人类可读单位（1 位小数）；负数与非有限值返回「未知」。 */
export function formatBytes(bytes: number): string {
  if (!isNonNegativeFinite(bytes)) return '未知';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${TOKEN_NUMBER.format(value)} B` : `${DECIMAL_NUMBER.format(value)} ${BYTE_UNITS[unit]}`;
}

/** 运行秒数转「天/小时/分/秒」摘要；负数与非有限值返回「未知」。 */
export function formatUptime(seconds: number): string {
  if (!isNonNegativeFinite(seconds)) return '未知';
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${total % 60} 秒`;
  return `${total} 秒`;
}

/** 累计 CPU 微秒转秒；负数与非有限值返回「未知」。 */
export function formatCpuSeconds(micros: number): string {
  if (!isNonNegativeFinite(micros)) return '未知';
  return `${(micros / 1_000_000).toFixed(2)} 秒`;
}

/** token 计数；非整数或负数返回「未知」，0 是真实值。 */
export function formatTokens(tokens: number): string {
  if (!isNonNegativeFinite(tokens) || !Number.isInteger(tokens)) return '未知';
  return TOKEN_NUMBER.format(tokens);
}

/**
 * 费用文案。
 *
 * costUsd 是 SDK 汇总的会话累计估算（USD），不等同精确账单；
 * 小额保留最多 6 位小数，低于精度但仍为正时显示 `< USD 0.000001`。
 */
export function formatCostUsd(costUsd: number): string {
  if (!isNonNegativeFinite(costUsd)) return '未知';
  if (costUsd === 0) return 'USD 0';
  if (costUsd < 0.000001) return '< USD 0.000001';
  return `USD ${COST_NUMBER.format(costUsd)}`;
}

/** 采样时刻；本地时区、24 小时制，非法时间戳返回「未知」。 */
export function formatSampledAt(sampledAt: number): string {
  if (!Number.isFinite(sampledAt) || sampledAt <= 0) return '未知';
  return new Date(sampledAt).toLocaleString('zh-CN', { hour12: false });
}

/** 会话累计用量的四项 token；0 是真实值。 */
export function runtimeUsageTokensText(usage: RuntimeStatsUsage): string {
  return `输入 ${formatTokens(usage.input)} · 输出 ${formatTokens(usage.output)} · 缓存读 ${formatTokens(usage.cacheRead)} · 缓存写 ${formatTokens(usage.cacheWrite)}`;
}

/** 会话累计总量与费用；费用口径在面板底部统一说明。 */
export function runtimeUsageTotalText(usage: RuntimeStatsUsage): string {
  return `总计 ${formatTokens(usage.total)} tokens · 估算费用 ${formatCostUsd(usage.costUsd)}`;
}

export type RuntimeStatsLoaderOptions = {
  /** 实际发起查询；必须把 signal 传给 HTTP 层才能中止。 */
  load: (options: { signal: AbortSignal }) => Promise<RuntimeStats>;
  onChange: (state: RuntimeStatsState) => void;
  /** 错误文案收敛；缺省用固定文案，避免把底层错误写进界面。 */
  errorMessage?: (error: unknown) => string;
};

/**
 * 运行资源读取器。
 *
 * 每次 `refresh()` 中止上一次请求并递增序号：旧响应即使晚到也不会写入状态，
 * 因此不需要在调用方再加代际戳。`dispose()` 之后不再回调。
 */
export class RuntimeStatsLoader {
  private readonly load: RuntimeStatsLoaderOptions['load'];
  private readonly onChange: (state: RuntimeStatsState) => void;
  private readonly errorMessage: (error: unknown) => string;

  private state: RuntimeStatsState = EMPTY_RUNTIME_STATS_STATE;
  private disposed = false;
  private abort: AbortController | null = null;
  private seq = 0;

  constructor(options: RuntimeStatsLoaderOptions) {
    this.load = options.load;
    this.onChange = options.onChange;
    this.errorMessage = options.errorMessage ?? (() => '读取运行资源失败，可稍后重试。');
  }

  /** 当前快照。 */
  getState(): RuntimeStatsState {
    return this.state;
  }

  /** 读取一次；失败时保留上一次成功的数据，只显示错误。 */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.seq;
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    this.patch({ loading: true, error: null });
    try {
      const stats = await this.load({ signal: controller.signal });
      if (!this.owns(seq)) return;
      this.patch({ stats, loading: false, error: null });
    } catch (error) {
      if (!this.owns(seq)) return;
      this.patch({ loading: false, error: this.errorMessage(error) });
    } finally {
      if (seq === this.seq) this.abort = null;
    }
  }

  /** 中止在途请求并停止回调；卸载时调用。 */
  dispose(): void {
    this.disposed = true;
    this.abort?.abort();
    this.abort = null;
  }

  private owns(seq: number): boolean {
    return !this.disposed && seq === this.seq;
  }

  private patch(partial: Partial<RuntimeStatsState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...partial };
    this.onChange(this.state);
  }
}

/**
 * 面板主体（纯展示）。
 *
 * 单独导出便于静态渲染测试；数据、加载态与错误都由调用方传入。
 */
export function RuntimeStatsView(props: {
  stats: RuntimeStats | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}): React.JSX.Element {
  const { stats, loading, error, onRefresh } = props;
  return (
    <div>
      <div className="row">
        <button
          className="btn small"
          type="button"
          onClick={onRefresh}
          disabled={loading}
          aria-label="刷新运行资源统计"
        >
          刷新
        </button>
        {loading && <span className="hint" role="status">读取中…</span>}
      </div>
      {error !== null && <p className="inline-error" role="alert">{error}</p>}
      {stats === null ? (
        <p className="hint">尚未读取运行资源。</p>
      ) : (
        <>
          <dl className="meta" data-testid="runtime-stats-process">
            <dt>运行时长</dt>
            <dd>{formatUptime(stats.process.uptimeSeconds)}</dd>
            <dt>内存 RSS</dt>
            <dd>{formatBytes(stats.process.rssBytes)}</dd>
            <dt>堆内存</dt>
            <dd>{formatBytes(stats.process.heapUsedBytes)}</dd>
            <dt>CPU 累计</dt>
            <dd>
              用户 {formatCpuSeconds(stats.process.cpuUserMicros)} · 系统{' '}
              {formatCpuSeconds(stats.process.cpuSystemMicros)}
            </dd>
          </dl>
          <p className="hint">采样时间 {formatSampledAt(stats.sampledAt)}</p>
          {stats.sessions.length === 0 ? (
            <p className="hint">当前没有已加载的会话。</p>
          ) : (
            <>
              <div className="section-title">已加载会话</div>
              <ul className="git-list" data-testid="runtime-stats-sessions">
                {stats.sessions.map((session) => (
                  <li key={session.sessionId}>
                    <p className="git-branch" title={session.sessionId}>{session.sessionId}</p>
                    {session.usage === undefined ? (
                      <p className="hint">尚未提供用量</p>
                    ) : (
                      <>
                        <p className="hint">{runtimeUsageTokensText(session.usage)}</p>
                        <p className="hint">{runtimeUsageTotalText(session.usage)}</p>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="hint">
            只统计当前已加载的会话；费用为各会话累计历史用量（含 fork 继承的历史），跨会话不做合计。
          </p>
        </>
      )}
    </div>
  );
}

/**
 * 运行资源面板：折叠时零请求，展开时读取一次。
 *
 * 统计是整机口径，与当前会话无关；外层按 sessionId 重建只用于在切会话时
 * 中止在途请求，不参与取数条件。
 */
export function RuntimeStatsPanel(props: {
  api: RuntimeStatsApi;
  /** 错误文案收敛；缺省已在读取器内处理，页面可注入 apiErrorMessage。 */
  errorMessage?: (error: unknown) => string;
}): React.JSX.Element {
  const { api, errorMessage } = props;
  const [state, setState] = useState<RuntimeStatsState>(EMPTY_RUNTIME_STATS_STATE);
  const loaderRef = useRef<RuntimeStatsLoader | null>(null);

  useEffect(() => {
    const loader = new RuntimeStatsLoader({
      load: (options) => api.getRuntimeStats(options),
      onChange: setState,
      ...(errorMessage === undefined ? {} : { errorMessage }),
    });
    loaderRef.current = loader;
    return () => {
      loader.dispose();
      if (loaderRef.current === loader) loaderRef.current = null;
    };
  }, [api, errorMessage]);

  return (
    <section aria-label="运行资源" data-testid="runtime-stats">
      <details
        data-testid="runtime-stats-details"
        onToggle={(event) => {
          // 首次展开才取数；已有数据后由刷新按钮手动更新，避免每次展开都打接口。
          if (event.currentTarget.open && state.stats === null && !state.loading) {
            void loaderRef.current?.refresh();
          }
        }}
      >
        <summary className="tool-summary">
          <span className="section-title">运行资源</span>
          <span className="hint">进程与会话累计用量</span>
        </summary>
        <RuntimeStatsView
          stats={state.stats}
          loading={state.loading}
          error={state.error}
          onRefresh={() => {
            void loaderRef.current?.refresh();
          }}
        />
      </details>
    </section>
  );
}
