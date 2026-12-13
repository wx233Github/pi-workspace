import { randomUUID } from 'node:crypto';
import { projects, workspaces, type StorageDatabase } from './storage.ts';

export type RegisterProjectInput = {
  /** 已认证的机器 ID；由调用方给定。 */
  machineId: string;
  /** 已校验的项目名。 */
  name: string;
  /** 上层已校验并规范化的绝对根路径；原样存储，不再二次规范化。 */
  rootPath: string;
  /** primary workspace 名称，默认沿用项目名。 */
  workspaceName?: string;
};

export type RegisteredProject = {
  project: typeof projects.$inferSelect;
  workspace: typeof workspaces.$inferSelect;
};

export type RegisterProjectOptions = {
  /** 注入时钟，默认 Date.now，便于测试确定性。 */
  now?: () => number;
  /** 注入 ID 生成器，默认 randomUUID。 */
  newId?: () => string;
};

/** 同一机器下根路径重复登记时抛出，供调用方映射为冲突响应。 */
export class ProjectPathConflictError extends Error {
  readonly machineId: string;
  readonly rootPath: string;

  constructor(machineId: string, rootPath: string) {
    super(`机器 ${machineId} 下根路径 ${rootPath} 已登记项目`);
    this.name = 'ProjectPathConflictError';
    this.machineId = machineId;
    this.rootPath = rootPath;
  }
}

/**
 * 在单个事务内原子创建 Project 及其 primary Workspace。
 * 相同机器 + 规范化根路径由数据库唯一约束保证不重复；任一插入失败整笔回滚。
 */
export async function registerProject(
  db: StorageDatabase,
  input: RegisterProjectInput,
  options: RegisterProjectOptions = {},
): Promise<RegisteredProject> {
  const now = options.now?.() ?? Date.now();
  const newId = options.newId ?? randomUUID;

  try {
    return await db.transaction(async (tx) => {
      const project = {
        id: newId(),
        machineId: input.machineId,
        name: input.name,
        rootPath: input.rootPath,
        repositoryRoot: null,
        createdAt: now,
        updatedAt: now,
      };
      const workspace = {
        id: newId(),
        projectId: project.id,
        name: input.workspaceName ?? input.name,
        path: input.rootPath,
        kind: 'primary',
        gitBranch: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(projects).values(project);
      await tx.insert(workspaces).values(workspace);
      return { project, workspace };
    });
  } catch (error) {
    if (isProjectPathConflict(error)) {
      throw new ProjectPathConflictError(input.machineId, input.rootPath);
    }
    throw error;
  }
}

/** 沿错误链判断是否为 projects(machine_id, root_path) 唯一约束冲突。 */
function isProjectPathConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && /UNIQUE constraint failed: projects\.(machine_id|root_path)/i.test(message)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
