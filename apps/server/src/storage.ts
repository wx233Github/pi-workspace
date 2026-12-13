import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { drizzle, type LibSQLDatabase } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { SessionSchema, ProjectSchema, WorkspaceSchema } from '@pi-workspace/shared';

/**
 * 应用元数据最小表。
 * 保留 machine → project → workspace → session → task 的外键链；
 * Pi 会话文件只保存路径（`pi_session_file`），不纳入 SQLite 外键。
 */
export const machines = sqliteTable('machines', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
});

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  machineId: text('machine_id').notNull().references(() => machines.id),
  name: text('name').notNull(),
  rootPath: text('root_path').notNull(),
  repositoryRoot: text('repository_root'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [
  index('idx_projects_machine').on(table.machineId),
  index('idx_projects_updated').on(table.updatedAt),
  // 同一机器下的规范化根路径唯一，避免重复登记同一目录。
  uniqueIndex('uniq_projects_machine_root').on(table.machineId, table.rootPath),
]);

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id),
  name: text('name').notNull(),
  path: text('path').notNull(),
  kind: text('kind').notNull(),
  gitBranch: text('git_branch'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [
  index('idx_workspaces_project').on(table.projectId),
  index('idx_workspaces_updated').on(table.updatedAt),
]);

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id),
  piSessionId: text('pi_session_id').notNull(),
  piSessionFile: text('pi_session_file').notNull(),
  title: text('title').notNull(),
  status: text('status').notNull(),
  modelProvider: text('model_provider'),
  modelId: text('model_id'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  lastActiveAt: integer('last_active_at').notNull(),
}, (table) => [
  index('idx_sessions_workspace').on(table.workspaceId),
  index('idx_sessions_updated').on(table.updatedAt),
]);

export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  title: text('title').notNull(),
  status: text('status').notNull(),
  createdAt: integer('created_at').notNull(),
  startedAt: integer('started_at'),
  finishedAt: integer('finished_at'),
  summary: text('summary'),
  // 持久任务队列字段：旧记录为 NULL；request_id 全局唯一，供 enqueue 幂等去重。
  prompt: text('prompt'),
  requestId: text('request_id'),
  // 工作流聚合与步骤前置；仅用于调度门控，不构成 DAG 引擎。
  workflowId: text('workflow_id'),
  dependsOnTaskId: text('depends_on_task_id'),
}, (table) => [
  index('idx_tasks_session').on(table.sessionId),
  // 队列 head-of-session 相关子查询按 status + session_id 过滤并按 created_at 排序。
  index('idx_tasks_status_session_created').on(table.status, table.sessionId, table.createdAt),
  uniqueIndex('uniq_tasks_request_id').on(table.requestId),
  index('idx_tasks_workflow').on(table.workflowId),
]);

export const schema = { machines, projects, workspaces, sessions, tasks };
export type StorageSchema = typeof schema;
export type StorageDatabase = LibSQLDatabase<StorageSchema>;

/**
 * 内部 Project 行：在对外白名单 schema 基础上补回库内自有列。
 *
 * 字段定义复用 shared 的 `ProjectSchema`；`rootPath` 只在本机内部使用，不进入对外 DTO。
 */
export const ProjectRowSchema = ProjectSchema.extend({
  machineId: z.string(),
  rootPath: z.string(),
  repositoryRoot: z.string().nullable(),
});

export type ProjectRow = z.infer<typeof ProjectRowSchema>;

/**
 * 内部 Workspace 行：在对外白名单 schema 基础上补回本机绝对路径。
 *
 * 字段定义复用 shared 的 `WorkspaceSchema`，不重复描述白名单字段；
 * `kind` 维持字符串宽口径，历史数据里的其它取值仍可读。
 */
export const WorkspaceRowSchema = WorkspaceSchema.extend({
  path: z.string(),
});

export type WorkspaceRow = z.infer<typeof WorkspaceRowSchema>;

/**
 * 内部 Session 行：在对外白名单 schema 基础上补回 Pi 会话文件路径。
 *
 * `status` 由 shared schema 保持字符串宽口径，未知历史状态照样可读、可展示。
 */
export const SessionRowSchema = SessionSchema.extend({
  piSessionFile: z.string(),
});

export type SessionRow = z.infer<typeof SessionRowSchema>;

/**
 * 校验 Drizzle 返回的数据库行，供交给 HTTP/实时投影前的一次性边界检查。
 *
 * 数据库列本身没有 NOT NULL 之外的取值约束，历史数据也可能由旧版本写入，
 * 因此把 `select()` 的返回值当作不可信输入；校验失败即抛 ZodError，
 * 由调用方既有的安全兜底收敛为 500，不把内部列值回传客户端。
 */
export function parseProjectRow(row: unknown): ProjectRow {
  return ProjectRowSchema.parse(row);
}

export function parseWorkspaceRow(row: unknown): WorkspaceRow {
  return WorkspaceRowSchema.parse(row);
}

export function parseSessionRow(row: unknown): SessionRow {
  return SessionRowSchema.parse(row);
}

export type Storage = {
  db: StorageDatabase;
  client: Client;
  close(): void;
};

export type OpenStorageOptions = {
  /** 绝对 SQLite 文件路径；所在目录会自动创建。 */
  dbPath: string;
  /** 迁移目录，默认本包 `drizzle/`。 */
  migrationsFolder?: string;
};

const defaultMigrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

/**
 * 打开（必要时创建）SQLite 数据库，开启外键并执行迁移。
 * 任一步骤失败都会关闭连接后再抛出，避免留下半初始化的句柄。
 */
export async function openStorage(options: OpenStorageOptions): Promise<Storage> {
  const migrationsFolder = options.migrationsFolder ?? defaultMigrationsFolder;
  await mkdir(dirname(options.dbPath), { recursive: true, mode: 0o700 });
  // 在 SQLite 打开文件前收紧权限，避免数据库先按进程 umask 暴露为 0644。
  await setPrivateDatabaseMode(options.dbPath, true);
  await setPrivateDatabaseMode(`${options.dbPath}-wal`, false);
  await setPrivateDatabaseMode(`${options.dbPath}-shm`, false);

  const client = createClient({ url: `file:${options.dbPath}` });
  try {
    await enableForeignKeys(client);
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder });
    // libsql 的 migrate() 迁移期间会 PRAGMA foreign_keys=off，结束时再 on。
    // 不依赖其内部行为，迁移后重新显式开启并断言。
    await enableForeignKeys(client);
    return { db, client, close: () => client.close() };
  } catch (error) {
    client.close();
    throw error;
  }
}

/** 新建数据库并收紧已有数据库与 SQLite WAL sidecar 权限，拒绝符号链接。 */
async function setPrivateDatabaseMode(path: string, create: boolean): Promise<void> {
  let file;
  try {
    file = await open(
      path,
      (create ? constants.O_CREAT : 0) | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    await file.chmod(0o600);
  } finally {
    await file.close();
  }
}

/** 开启外键并读取实际值校验；读不到 1 视为失败。 */
async function enableForeignKeys(client: Client): Promise<void> {
  await client.execute('PRAGMA foreign_keys = ON');
  const result = await client.execute('PRAGMA foreign_keys');
  if (Number(result.rows[0]?.foreign_keys) !== 1) {
    throw new Error('SQLite 外键约束未能开启');
  }
}
