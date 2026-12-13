import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { projects, sessions, tasks, workspaces, type StorageDatabase } from './storage.ts';

/**
 * 会话可持久化的运行状态；取值对齐 docs/DATA_MODEL。
 *
 * 只约束**写入**：数据库里历史遗留的其它字符串在读取侧仍按宽口径展示。
 */
export const SessionStateSchema = z.enum(['running', 'idle', 'error', 'interrupted']);

export type SessionState = z.infer<typeof SessionStateSchema>;

export type PersistSessionStateOptions = {
  /** 本次使用的模型 provider；仅在 running 时写入。 */
  modelProvider?: string | null;
  /** 本次使用的模型 ID；仅在 running 时写入。 */
  modelId?: string | null;
  /** 注入时钟，默认 Date.now。 */
  now?: () => number;
};

/**
 * 更新单个会话的运行状态。
 *
 * running 时同时写入模型 provider/id 与活动时间；其余状态只更新状态与时间。
 * @returns 是否命中并更新了会话行。
 * @throws 状态取值不合法时抛 ZodError，不产生任何写入；底层数据库错误原样上抛。
 */
export async function setSessionState(
  db: StorageDatabase,
  sessionId: string,
  state: SessionState,
  options: PersistSessionStateOptions = {},
): Promise<boolean> {
  // 写侧只接受枚举内的四个状态；读侧仍按宽口径兼容历史字符串。
  const status = SessionStateSchema.parse(state);
  const at = options.now?.() ?? Date.now();
  const updated = await db
    .update(sessions)
    .set({
      status,
      ...(status === 'running'
        ? { modelProvider: options.modelProvider ?? null, modelId: options.modelId ?? null }
        : {}),
      lastActiveAt: at,
      updatedAt: at,
    })
    .where(eq(sessions.id, sessionId))
    .returning({ id: sessions.id });
  return updated.length > 0;
}

/**
 * 生产用运行状态写入：记录不存在（无行被更新）视为致命错误，避免在会话已丢失时继续发起模型执行。
 * @throws 固定文案错误或底层数据库错误。
 */
export async function persistSessionState(
  db: StorageDatabase,
  sessionId: string,
  state: SessionState,
  options: PersistSessionStateOptions = {},
): Promise<void> {
  const updated = await setSessionState(db, sessionId, state, options);
  if (!updated) throw new Error('Session record not found');
}

export type RecoverInterruptedResult = { sessions: number; tasks: number };

/**
 * 启动恢复：把本机归属的残留 running 会话与任务标记为 interrupted。
 *
 * 只更新仍为 running 的记录（幂等），已结束状态与其它机器不受影响；
 * 不触碰消息内容或 Pi 会话文件，也不重发任何 Prompt。
 */
export async function recoverInterruptedRuns(
  db: StorageDatabase,
  machineId: string,
  now: () => number = Date.now,
): Promise<RecoverInterruptedResult> {
  const at = now();
  // 会话与任务的状态收敛必须原子：任一失败整体回滚，避免只改一半。
  return db.transaction(async (tx) => {
    // 本机归属子查询：session → workspace → project.machine_id，直接下推 SQL，避免大数组撞变量上限。
    const ownedSessionIds = () => tx
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .innerJoin(projects, eq(workspaces.projectId, projects.id))
      .where(eq(projects.machineId, machineId));
    const updatedSessions = await tx
      .update(sessions)
      .set({ status: 'interrupted', updatedAt: at })
      .where(and(eq(sessions.status, 'running'), inArray(sessions.id, ownedSessionIds())))
      .returning({ id: sessions.id });
    // 任务按本机归属统一收敛：只动仍为 running 的任务，已结束/排队状态不受影响。
    // 注意：tasks 表按 docs/DATA_MODEL 没有 updated_at 字段，这里只更新 status 与 finished_at。
    const updatedTasks = await tx
      .update(tasks)
      .set({ status: 'interrupted', finishedAt: at })
      .where(and(eq(tasks.status, 'running'), inArray(tasks.sessionId, ownedSessionIds())))
      .returning({ id: tasks.id });
    return { sessions: updatedSessions.length, tasks: updatedTasks.length };
  });
}
