/**
 * P6 机器目录 HTTP 契约。
 *
 * 单独成文件后由 index 统一导出；本文件不从 index 引入任何符号，
 * 避免 index → machines → index 的模块初始化环（与 runtime-stats 同一约定）。
 *
 * 目录只描述「可以切换到的实例」：不含远端 origin、凭据环境变量名或在线状态。
 * 是否可达必须由调用方另行探测，不能从本 DTO 推断。
 */
import { z } from 'zod';

/** 机器 ID 长度上限；与 index 的 MAX_ID_LENGTH 一致，这里重复字面量以免依赖环。 */
const MAX_MACHINE_ID_LENGTH = 64;
/** 机器展示名长度上限；与 index 的 MAX_NAME_LENGTH 一致。 */
const MAX_MACHINE_NAME_LENGTH = 200;

/** 部署方可配置的远端机器条数上限。 */
export const MAX_REMOTE_MACHINES = 8;
/** 机器目录条目上限：本机一条 + 全部配置远端。 */
export const MAX_MACHINE_ENTRIES = MAX_REMOTE_MACHINES + 1;

/**
 * 本机条目的固定 ID。
 *
 * 它不是数据库中的 Machine 主键（本机主键是固定 UUID），只是浏览器切换 API base
 * 时用来表示「留在当前实例」的目录标记。
 */
export const LOCAL_MACHINE_CATALOG_ID = 'local';

/** 逐码点检查控制字符，避免在正则里写控制字符类（与资源清单模块同一做法）。 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const MachineIdSchema = z
  .string()
  .min(1)
  .max(MAX_MACHINE_ID_LENGTH)
  .refine((value) => !hasControlCharacter(value));

/** 机器类型：本机，或部署方配置的远端实例。 */
export const MachineKindSchema = z.enum(['local', 'remote']);

export type MachineKind = z.infer<typeof MachineKindSchema>;

/** 机器目录条目（只读白名单字段）。 */
export const MachineSummarySchema = z.strictObject({
  id: MachineIdSchema,
  name: z
    .string()
    .min(1)
    .max(MAX_MACHINE_NAME_LENGTH)
    .refine((value) => !hasControlCharacter(value)),
  kind: MachineKindSchema,
});

export type MachineSummary = z.infer<typeof MachineSummarySchema>;

/** 机器目录响应体；不代表任何远端已连通。 */
export const MachineListSchema = z.strictObject({
  machines: z.array(MachineSummarySchema).max(MAX_MACHINE_ENTRIES),
});

export type MachineList = z.infer<typeof MachineListSchema>;

/** 机器 ID 路由参数；与其余资源路由同一口径。 */
export const MachineParamsSchema = z.strictObject({
  machineId: MachineIdSchema,
});

export type MachineParams = z.infer<typeof MachineParamsSchema>;

/** 本机条目固定值：浏览器据此判断无需切换 API base。 */
export const LOCAL_MACHINE_SUMMARY: MachineSummary = Object.freeze({
  id: LOCAL_MACHINE_CATALOG_ID,
  name: '本机',
  kind: 'local',
});
