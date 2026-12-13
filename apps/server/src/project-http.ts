import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ProjectCreateBodySchema,
  ProjectParamsSchema,
  ProjectRenameBodySchema,
  type Project,
  type Workspace,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { ProjectPathConflictError, registerProject } from './project-registration.ts';
import { machines, projects, workspaces, parseProjectRow, parseWorkspaceRow, type StorageDatabase } from './storage.ts';

/** 对外暴露的 Project 白名单字段，刻意不含 rootPath 等本机绝对路径。 */
export type ProjectDto = Readonly<Project>;

/** 对外暴露的 Workspace 白名单字段，刻意不含 path 等本机绝对路径。 */
export type WorkspaceDto = Readonly<Workspace>;

/** 数据库行 → 对外 DTO；投影前先按行 schema 校验，把不可信的库内值拦在这里。 */
function toProjectDto(row: typeof projects.$inferSelect): ProjectDto {
  const parsed = parseProjectRow(row);
  return { id: parsed.id, name: parsed.name, createdAt: parsed.createdAt, updatedAt: parsed.updatedAt };
}

function toWorkspaceDto(row: typeof workspaces.$inferSelect): WorkspaceDto {
  const parsed = parseWorkspaceRow(row);
  return {
    id: parsed.id,
    projectId: parsed.projectId,
    name: parsed.name,
    kind: parsed.kind,
    gitBranch: parsed.gitBranch,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
  };
}

export type EnsureLocalMachineOptions = { now?: () => number };

/**
 * 本机 Machine 的固定主键。使用固定值而非随机 UUID，保证并发初始化时
 * 只可能落一条记录（主键冲突幂等），且跨重启保持稳定。
 */
const LOCAL_MACHINE_ID = '00000000-0000-4000-8000-000000000001';

/**
 * 返回本机唯一的 Machine ID；不存在则建立后再返回。
 * 采用固定主键 + 冲突忽略 + 回读，使并发调用结果确定且只留一条记录。
 */
export async function ensureLocalMachine(
  db: StorageDatabase,
  options: EnsureLocalMachineOptions = {},
): Promise<string> {
  const existing = await findLocalMachineId(db);
  if (existing) return existing;

  const now = options.now?.() ?? Date.now();
  await db
    .insert(machines)
    .values({ id: LOCAL_MACHINE_ID, name: 'local', kind: 'local', createdAt: now, lastSeenAt: now })
    .onConflictDoNothing();

  const created = await findLocalMachineId(db);
  if (created) return created;
  throw new Error('本地 Machine 初始化失败');
}

async function findLocalMachineId(db: StorageDatabase): Promise<string | undefined> {
  const rows = await db
    .select({ id: machines.id })
    .from(machines)
    .where(eq(machines.kind, 'local'))
    .orderBy(asc(machines.createdAt))
    .limit(1);
  return rows[0]?.id;
}

type RegisterBody = { name: string; rootPath: string; workspaceName?: string };

/**
 * 用共享 schema 校验登记请求体，并按字段还原既有错误码。
 *
 * 额外键与非法结构统一回 400 INVALID_INPUT；authorize 缺失、为 false 或类型错误
 * 都表示没有明确授权，统一回 403 CONFIRMATION_REQUIRED，不提供任何默认许可。
 */
function parseRegisterBody(
  raw: unknown,
): { ok: true; body: RegisterBody } | { ok: false; status: number; code: string; message: string } {
  const parsed = ProjectCreateBodySchema.safeParse(raw);
  if (!parsed.success) {
    // 结构问题（含额外键）优先按整体非法处理，与既有判定顺序一致。
    if (parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys' || issue.code === 'invalid_type')
      && parsed.error.issues.every((issue) => issue.path.length === 0)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', message: 'Invalid request body' };
    }
    const field = parsed.error.issues[0]?.path[0];
    if (field === 'name') {
      return { ok: false, status: 400, code: 'INVALID_INPUT', message: 'Invalid project name' };
    }
    if (field === 'rootPath') {
      return { ok: false, status: 400, code: 'INVALID_INPUT', message: 'Invalid rootPath' };
    }
    if (field === 'workspaceName') {
      return { ok: false, status: 400, code: 'INVALID_INPUT', message: 'Invalid workspaceName' };
    }
    if (field === 'authorize') {
      return { ok: false, status: 403, code: 'CONFIRMATION_REQUIRED', message: 'Explicit authorization is required' };
    }
    return { ok: false, status: 400, code: 'INVALID_INPUT', message: 'Invalid request body' };
  }
  const { name, rootPath, workspaceName } = parsed.data;
  return {
    ok: true,
    body: { name, rootPath, workspaceName },
  };
}

/** 与其余路由一致的安全错误响应，不含密钥、内部路径或环境变量。 */
function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** 统一兜底，任何未预期异常都收敛为安全的 500，不把内部细节回传。 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch {
      request.log.error('Project request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/** child 是否严格位于 parent 之下（不含相等）。 */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * 受保护目录重叠判定：
 * - 宽泛根（`/`、用户 home）只允许严格位于其下，等于或作为其祖先都拒绝；
 * - 敏感目录（`.ssh`、`.aws`、`.gnupg`、`.pi`、系统目录、本应用数据目录）
 *   任何重叠都拒绝，避免把凭证/系统目录本身、其父目录或其中子目录登记为项目。
 */
function findProtectedViolation(
  candidate: string,
  broad: readonly string[],
  sensitive: readonly string[],
): boolean {
  for (const root of broad) {
    if (candidate === root || within(candidate, root)) return true;
  }
  for (const root of sensitive) {
    if (candidate === root || within(candidate, root) || within(root, candidate)) return true;
  }
  return false;
}

/** 系统级敏感目录：登记为项目会直接暴露系统与凭证数据，统一拒绝。 */
const SYSTEM_SENSITIVE_PATHS = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/run',
];

/** 解析敏感目录的真实路径；不存在则退回词法绝对路径，仍参与重叠判定。 */
async function buildSensitiveRoots(dataDir: string): Promise<string[]> {
  const home = homedir();
  const candidates = [
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.pi'),
    ...SYSTEM_SENSITIVE_PATHS,
    dataDir,
  ];
  const roots: string[] = [];
  for (const candidate of candidates) {
    try {
      roots.push(await realpath(candidate));
    } catch {
      roots.push(resolve(candidate));
    }
  }
  return roots;
}

type ResolvedRoot = { ok: true; path: string } | { ok: false; code: string; message: string };

/** 校验并规范化项目根路径：必须是已存在的绝对目录，且不落在受保护区域。 */
async function resolveProjectRoot(
  raw: string,
  broad: readonly string[],
  sensitive: readonly string[],
): Promise<ResolvedRoot> {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed)) {
    return { ok: false, code: 'INVALID_PATH', message: 'rootPath must be an absolute path' };
  }
  // 含 NUL 或 ".." 组件的输入一律拒绝，不依赖 realpath 的事后归一化。
  if (trimmed.includes('\u0000') || trimmed.split(/[\\/]+/).includes('..')) {
    return { ok: false, code: 'INVALID_PATH', message: 'rootPath must not contain traversal components' };
  }
  let canonical: string;
  try {
    canonical = await realpath(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_PATH', message: 'Directory does not exist or is not accessible' };
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(canonical);
  } catch {
    return { ok: false, code: 'INVALID_PATH', message: 'Directory does not exist or is not accessible' };
  }
  if (!info.isDirectory()) {
    return { ok: false, code: 'INVALID_PATH', message: 'rootPath must be a directory' };
  }
  if (findProtectedViolation(canonical, broad, sensitive)) {
    return { ok: false, code: 'PROTECTED_PATH', message: 'Directory is a protected or sensitive location' };
  }
  // 除 stat 外再确认目录可读且可检索（可进入），避免登记无法使用的目录。
  try {
    await access(canonical, constants.R_OK | constants.X_OK);
  } catch {
    return { ok: false, code: 'INVALID_PATH', message: 'Directory is not readable or searchable' };
  }
  return { ok: true, path: canonical };
}

export type ProjectHttpOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID，由 ensureLocalMachine 在注册路由前取得。 */
  machineId: string;
  /** 管理员认证守卫，所有项目路由复用。 */
  guard: AdminAuthGuard['guard'];
  /** 已规范化的外部 Origin，POST 请求需严格相等。 */
  allowedOrigin: string;
  /** 本应用数据目录，自身及重叠路径禁止登记为项目。 */
  dataDir: string;
};

/**
 * 注册项目登记与查询 HTTP 路由：
 * - GET  /api/v1/projects                        列出本机项目
 * - POST /api/v1/projects                        明确授权后登记项目（含 primary workspace）
 * - GET  /api/v1/projects/:projectId             项目详情
 * - GET  /api/v1/projects/:projectId/workspaces  列出项目工作区
 */
export function registerProjectHttp(app: FastifyInstance, options: ProjectHttpOptions): void {
  const { db, machineId, guard, allowedOrigin, dataDir } = options;
  const broadRoots: readonly string[] = ['/', resolve(homedir())];
  const sensitiveRoots = buildSensitiveRoots(dataDir);

  const listProjects = handle(async (request, reply) => {
    const rows = await db
      .select()
      .from(projects)
      .where(eq(projects.machineId, machineId))
      .orderBy(asc(projects.createdAt));
    return reply.code(200).send({ projects: rows.map(toProjectDto) });
  });

  const createProject = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const parsed = parseRegisterBody(request.body);
    if (!parsed.ok) {
      return sendError(reply, request, parsed.status, parsed.code, parsed.message);
    }
    const body = parsed.body;
    const name = body.name.trim();
    if (name.length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid project name');
    }
    const resolved = await resolveProjectRoot(body.rootPath, broadRoots, await sensitiveRoots);
    if (!resolved.ok) {
      return sendError(reply, request, 400, resolved.code, resolved.message);
    }
    const workspaceName = body.workspaceName?.trim();
    try {
      const result = await registerProject(db, {
        machineId,
        name,
        rootPath: resolved.path,
        workspaceName: workspaceName && workspaceName.length > 0 ? workspaceName : undefined,
      });
      return reply.code(201).send({
        project: toProjectDto(result.project),
        workspace: toWorkspaceDto(result.workspace),
      });
    } catch (error) {
      if (error instanceof ProjectPathConflictError) {
        return sendError(reply, request, 409, 'PROJECT_PATH_CONFLICT', 'Project path already registered');
      }
      throw error;
    }
  });

  const getProject = handle(async (request, reply) => {
    const params = ProjectParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { projectId } = params.data;
    const rows = await db
      .select()
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.machineId, machineId)))
      .limit(1);
    const project = rows[0];
    if (!project) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Project not found');
    }
    return reply.code(200).send({ project: toProjectDto(project) });
  });

  const renameProject = handle(async (request, reply) => {
    if (request.headers.origin !== allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const params = ProjectParamsSchema.safeParse(request.params);
    const body = ProjectRenameBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const where = and(eq(projects.id, params.data.projectId), eq(projects.machineId, machineId));
    const existing = await db.select().from(projects).where(where).limit(1);
    if (!existing[0]) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Project not found');
    }
    const rows = await db.update(projects)
      .set({ name: body.data.name, updatedAt: Math.max(Date.now(), existing[0].updatedAt + 1) })
      .where(where)
      .returning();
    return reply.code(200).send({ project: toProjectDto(rows[0]) });
  });

  const listWorkspaces = handle(async (request, reply) => {
    const params = ProjectParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request');
    }
    const { projectId } = params.data;
    const found = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.machineId, machineId)))
      .limit(1);
    if (found.length === 0) {
      return sendError(reply, request, 404, 'RESOURCE_NOT_FOUND', 'Project not found');
    }
    const rows = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.projectId, projectId))
      .orderBy(asc(workspaces.createdAt));
    return reply.code(200).send({ workspaces: rows.map(toWorkspaceDto) });
  });

  app.get('/api/v1/projects', { preHandler: guard }, listProjects);
  // 不挂 Fastify schema：body 与 params 一律由共享 Zod schema 校验，杜绝 Ajv 隐式类型转换。
  app.post('/api/v1/projects', { preHandler: guard }, createProject);
  app.get(
    '/api/v1/projects/:projectId',
    { preHandler: guard },
    getProject,
  );
  app.patch('/api/v1/projects/:projectId', { preHandler: guard }, renameProject);
  app.get(
    '/api/v1/projects/:projectId/workspaces',
    { preHandler: guard },
    listWorkspaces,
  );
}
