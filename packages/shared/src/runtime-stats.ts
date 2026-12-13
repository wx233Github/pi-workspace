/**
 * 运行资源统计 HTTP 契约：进程累计采样与已加载会话的累计用量。
 *
 * 单独成文件后由 index 统一导出；本文件不从 index 引入任何符号，
 * 避免 index → runtime-stats → index 的模块初始化环，也不依赖 protocol
 * （依赖方向为 protocol → shared）。
 */
import { z } from 'zod';

/** 会话 ID 长度上限；与 index 的 MAX_ID_LENGTH 一致，这里重复字面量以免上述依赖环。 */
const MAX_SESSION_ID_LENGTH = 64;

/**
 * 进程级累计采样。
 *
 * CPU 为 Node `process.cpuUsage()` 的微秒累计值（user/system 分列），
 * 不是瞬时占用率，展示侧不得折算成百分比。
 */
export const RuntimeStatsProcessSchema = z.strictObject({
  uptimeSeconds: z.number().finite().nonnegative(),
  rssBytes: z.number().int().nonnegative(),
  heapUsedBytes: z.number().int().nonnegative(),
  cpuUserMicros: z.number().int().nonnegative(),
  cpuSystemMicros: z.number().int().nonnegative(),
});

export type RuntimeStatsProcess = z.infer<typeof RuntimeStatsProcessSchema>;

/**
 * 单会话累计用量；字段与 protocol 的 SessionUsage 对齐（token 为整数，costUsd 为 USD）。
 *
 * shared 不依赖 protocol，因此这里重复声明同一组字段；服务端出口
 * 另用 protocol 的 SessionUsageSchema 校验原始用量。
 */
export const RuntimeStatsUsageSchema = z.strictObject({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
});

export type RuntimeStatsUsage = z.infer<typeof RuntimeStatsUsageSchema>;

/**
 * 一条已加载会话的统计；缺省 usage 表示该会话尚未提供用量。
 *
 * usage 是该会话累计历史用量，跨会话不做合计：fork 出的分支共享历史用量，
 * 合计会重复记账。sessionId 只做长度边界，控制字符由服务端入口令牌拦截。
 */
export const RuntimeStatsSessionSchema = z.strictObject({
  sessionId: z.string().min(1).max(MAX_SESSION_ID_LENGTH),
  usage: RuntimeStatsUsageSchema.optional(),
});

export type RuntimeStatsSession = z.infer<typeof RuntimeStatsSessionSchema>;

/** 运行资源统计响应体；只含进程与会话聚合，不含路径、环境变量或机器标识。 */
export const RuntimeStatsSchema = z.strictObject({
  sampledAt: z.number().int().nonnegative(),
  process: RuntimeStatsProcessSchema,
  sessions: z.array(RuntimeStatsSessionSchema),
});

export type RuntimeStats = z.infer<typeof RuntimeStatsSchema>;
