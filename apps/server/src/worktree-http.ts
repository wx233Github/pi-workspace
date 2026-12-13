import type { FileHandle } from 'node:fs/promises';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  MAX_WORKTREE_NAME_LENGTH,
  ProjectParamsSchema,
  WorktreeCreateBodySchema,
  WorktreeParamsSchema,
  WorkspaceParamsSchema,
  type Worktree,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { GitUnavailableError, runGit } from './git-cli.ts';
import { GitRouteError, resolveAuthorizedRepo, within } from './git-repo.ts';
import { createDirectoryStrict, probeFdRelativeSupport, WorkspaceFileError } from './workspace-files.ts';
import { isValidBranchName } from './git-write.ts';
import { RepoWriteQueueBusyError, type RepoWriteQueue } from './repo-write-queue.ts';
import { projects, sessions, workspaces, type StorageDatabase } from './storage.ts';

/**
 * Worktree 服务端管理。
 *
 * 落点固定在已授权主工作区内：`<主仓库>/.worktrees/<name>`。linked worktree 的 git
 * 元数据位于 `<主仓库>/.git/worktrees/<name>`，必须落在某个已授权 Workspace 之内，
 * 否则 Git 面板的元数据授权检查会拒绝读取该工作区。
 *
 * 信任只来自两处：git 自己解析出的绝对路径，以及应用数据库里的 Workspace 记录。
 * 工作树目录里的 `.git` 是回指文件，属仓库内容、随时可能被改写，因此不读它的内容，
 * 而是用 `git worktree list --porcelain -z` 重新取 git 实际记录的工作树再做核对。
 */

/** 单次 Git 调用超时；worktree add 需要检出文件，给足余量。 */
const WORKTREE_TIMEOUT_MS = 30_000;
/** 输出上限：worktree list 很小，stderr 已丢弃。 */
const WORKTREE_MAX_BYTES = 256 * 1024;
/** 工作树目录名；固定前缀避免与用户目录混淆。 */
const WORKTREE_DIR = '.worktrees';
/** name 只允许单段目录名，避免 `..` 与分隔符构造出越界路径。 */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 目录名上限从 shared 统一导出，避免与前端契约漂移。 */
export { MAX_WORKTREE_NAME_LENGTH };

/** branch 是否可安全交给 git；复用写路由的同一套 ref 规则，避免两处规则漂移。 */
function isValidRefName(name: string): boolean {
  return isValidBranchName(name);
}

/** name 是否可安全作为单段目录名。 */
function isValidWorktreeName(name: string): boolean {
  return name.length <= MAX_WORKTREE_NAME_LENGTH && NAME_PATTERN.test(name) && !name.endsWith('.lock');
}

/**
 * 由分支名派生目录名：`feat/one` → `feat-one`。
 *
 * 派生结果仍要重新通过 name 校验；不合法时要求调用方显式给出 name，
 * 而不是静默改写成别的目录。
 */
export function deriveWorktreeName(branch: string): string {
  return branch.replace(/\//g, '-');
}

/**
 * 路径是否落在 `<repoRoot>/.worktrees/<单段名>` 之内。
 *
 * 用 `relative` 分段判定而不是字符串前缀：前缀比较会把 `<repoRoot>/.worktrees-evil/x`
 * 或 `<repoRoot>/.worktreesX` 误判为受管路径，两者都在授权目录之外。
 */
export function isManagedWorktreePath(repoRoot: string, candidate: string): boolean {
  const rel = relative(repoRoot, candidate);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return parts.length === 2 && parts[0] === WORKTREE_DIR && parts[1].length > 0
    && parts[1] !== '.' && parts[1] !== '..';
}

/** 与其余路由一致的安全错误响应。 */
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

/** 路由错误与 Git 不可用映射为明确状态码，其余收敛为安全的 500。 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (error) {
      if (error instanceof GitRouteError) {
        return sendError(reply, request, error.status, error.code, error.message);
      }
      if (error instanceof GitUnavailableError) {
        return sendError(reply, request, 503, 'GIT_UNAVAILABLE', 'Git is not available on this machine');
      }
      if (error instanceof RepoWriteQueueBusyError) {
        return sendError(reply, request, 429, 'WORKTREE_BUSY', 'Too many concurrent Git operations');
      }
      request.log.error('Worktree request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/** 路径是否存在（含符号链接本身）。 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** 一条 `git worktree list --porcelain -z` 记录。 */
export type WorktreeEntry = { path: string; head: string | null; branch: string | null };

/**
 * 解析 `worktree list --porcelain -z`。
 *
 * 记录以空字段分隔，字段值为 `worktree <path>`、`HEAD <oid>`、`branch refs/heads/<x>`、
 * `detached`、`bare`、`locked`。缺少 worktree 行的残段一律丢弃，不产出半个条目。
 */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  const flush = (): void => {
    if (current) entries.push(current);
    current = undefined;
  };
  for (const token of output.split('\u0000')) {
    if (token === '') {
      flush();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flush();
      current = { path: token.slice('worktree '.length), head: null, branch: null };
      continue;
    }
    if (!current) continue;
    if (token.startsWith('HEAD ')) current.head = token.slice('HEAD '.length);
    else if (token.startsWith('branch ')) current.branch = token.slice('branch '.length);
  }
  flush();
  return entries;
}

/** 读主仓库的全部工作树记录；失败按明确错误上抛，不吞异常。 */
async function listRepoWorktrees(repoRoot: string): Promise<WorktreeEntry[]> {
  const result = await runGit({
    cwd: repoRoot,
    args: ['worktree', 'list', '--porcelain', '-z'],
    timeoutMs: WORKTREE_TIMEOUT_MS,
    maxBytes: WORKTREE_MAX_BYTES,
  });
  if (result.timedOut) throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
  if (result.truncated) throw new GitRouteError(502, 'GIT_OUTPUT_TRUNCATED', 'Git output exceeded the limit');
  if (result.code !== 0) throw new GitRouteError(500, 'GIT_FAILED', 'Git could not list worktrees');
  return parseWorktreeList(result.stdout);
}

/** 分支是否已存在。 */
async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  const result = await runGit({
    cwd: repoRoot,
    args: ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    timeoutMs: WORKTREE_TIMEOUT_MS,
    maxBytes: WORKTREE_MAX_BYTES,
  });
  if (result.timedOut) throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
  return result.code === 0;
}

/** fd 相对前缀（`/proc/self/fd` 或 `/dev/fd`）；平台不支持时由其探测返回 undefined。 */
type PreparedTarget = {
  /** 目标目录的规范绝对路径，用于回写数据库与交叉校验。 */
  targetPath: string;
  /** 容器 `.worktrees` 的规范绝对路径。 */
  containerPath: string;
};

/**
 * 解析落点的规范路径；越界或不存在时返回空串（调用方据此判定异常）。
 *
 * 这是「操作完成后」的复核，不是防护：容器在 git 执行期间被 rename 出去时，
 * 写入会落在被移动的 inode 上，只有在事后才能看出落点已不在授权仓库内。
 */
async function resolveLanding(repoRoot: string, target: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    return '';
  }
  // 用 relative 分段判定边界：字符串前缀在 `..` 归一与同名前缀目录上不严谨。
  return real === repoRoot || within(repoRoot, real) ? real : '';
}

/** 把 files-design 的安全访问错误映射为本模块的明确错误码。 */
function mapWorkspaceFileError(error: unknown, code: string, message: string): GitRouteError {
  if (error instanceof GitRouteError) return error;
  if (error instanceof WorkspaceFileError) {
    // 平台缺少 O_NOFOLLOW/O_DIRECTORY 或 fd 相对打开能力时明确不可用，不降级。
    if (error.code === 'UNSUPPORTED_PLATFORM') {
      return new GitRouteError(501, 'UNSUPPORTED_PLATFORM', 'Platform does not support safe worktree creation');
    }
    return new GitRouteError(409, code, message);
  }
  return new GitRouteError(409, code, message);
}

/**
 * 在授权工作区内安全地准备 `.worktrees` 容器，并返回容器与目标路径。
 *
 * 路径访问全部经 files-design 的 `createDirectoryStrict`：它从文件系统根逐级
 * `O_NOFOLLOW` 打开，任何一级（含祖先）被换成符号链接都会直接失败，而不是按路径
 * 重开。容器与目标各走一次单名调用——该 API 刻意不接受多级路径，因为多级 fd
 * 相对拼接仍会被中间分量穿透。
 *
 * **目标目录已存在即拒绝**：不列举、不判断是否为空、不静默复用。用户或其它进程
 * 已经建了同名目录时，那个目录的内容归属不明，交给调用方换个名字或人工处理。
 *
 * 返回的容器路径会在随后以 `directoryFd` 交给 git，由 git 通过持有句柄在容器内
 * 创建目标，因此「校验后容器被换成符号链接」无法把写入引到仓库之外。
 *
 * @throws {GitRouteError} 容器不是安全目录、目标已存在、平台不支持。
 */
async function prepareWorktreeTarget(repoRoot: string, name: string): Promise<PreparedTarget> {
  let container: { created: boolean; handle: FileHandle; realPath: string };
  try {
    // 已存在时 created=false 且句柄照常返回；不是真实目录（含符号链接）会被拒。
    container = await createDirectoryStrict(repoRoot, WORKTREE_DIR);
  } catch (error) {
    throw mapWorkspaceFileError(error, 'WORKTREE_ROOT_UNSAFE', 'Worktree container is not a safe directory');
  }
  await container.handle.close().catch(() => {});

  const targetPath = join(container.realPath, name);
  // 用 lstat 判存在性：不看内容、不读目录，符号链接同样视为已被占用。
  try {
    await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new GitRouteError(409, 'WORKTREE_STATE_UNKNOWN', 'Could not inspect worktree path');
    }
    return { targetPath, containerPath: container.realPath };
  }
  throw new GitRouteError(409, 'WORKTREE_PATH_EXISTS', 'Worktree path already exists');
}

/** 工作树是否含未提交改动（含未跟踪文件）；查询失败按「状态不明」拒绝。 */
/**
 * 确认路径仍是「授权父目录下的真实目录」，而不是被替换成符号链接的路径。
 *
 * 读取工作树 Git 状态会把该路径当作 git 的 cwd：一旦它被换成指向仓库外某个
 * Git 仓库的符号链接，git 就会对外部仓库执行 status 并读取其内容（外部仓库的
 * clean filter / .gitattributes 因此有机会执行）。因此在读取任何 Git 状态之前，
 * 先用 lstat 判定末级不是符号链接，并确认 realpath 仍落在授权父目录之内。
 *
 * @param parentDir 授权父目录（主仓库根）。
 * @param candidate 待检查的目录路径。
 * @returns 通过校验时返回其真实路径。
 * @throws {GitRouteError} 路径是链接、越界或无法解析。
 */
async function assertSafeGitCwd(parentDir: string, candidate: string): Promise<string> {
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    throw new GitRouteError(409, 'WORKTREE_STATE_UNKNOWN', 'Could not determine worktree state');
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new GitRouteError(
      409,
      'WORKTREE_STATE_UNKNOWN',
      'Worktree path is not a real directory; refusing to read Git state',
    );
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new GitRouteError(409, 'WORKTREE_STATE_UNKNOWN', 'Could not determine worktree state');
  }
  // 同 resolveLanding：用 relative 分段判定，而不是字符串前缀。
  if (real !== parentDir && !within(parentDir, real)) {
    throw new GitRouteError(
      409,
      'WORKTREE_STATE_UNKNOWN',
      'Worktree path resolves outside the repository; refusing to read Git state',
    );
  }
  return real;
}

export async function isWorktreeDirty(path: string): Promise<boolean> {
  const result = await runGit({
    cwd: path,
    args: ['--literal-pathspecs', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z'],
    timeoutMs: WORKTREE_TIMEOUT_MS,
    maxBytes: WORKTREE_MAX_BYTES,
  });
  if (result.timedOut || result.code !== 0) {
    throw new GitRouteError(409, 'WORKTREE_STATE_UNKNOWN', 'Could not determine worktree state');
  }
  return result.stdout.length > 0;
}

export type WorktreeHttpOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID；工作区归属按它判定。 */
  machineId: string;
  /** 管理员认证守卫，与其余路由复用。 */
  guard: AdminAuthGuard['guard'];
  /** 已规范化的外部 Origin；写请求需严格相等（CSRF 防线）。 */
  allowedOrigin: string;
  /** 与 Git 写路由共享的同一队列实例（main.ts 创建一份注入两边）。 */
  queue: RepoWriteQueue;
  /**
   * 测试钩子：容器句柄已持有、git 执行之前调用，用于确定性复现目录替换竞争。
   * 生产调用方不要使用。
   */
  beforeGitAdd?: (targetPath: string) => Promise<void>;
};

/**
 * 注册 Worktree HTTP 路由：
 * - GET    /api/v1/projects/:projectId/worktrees                     列出已登记工作树
 * - POST   /api/v1/workspaces/:workspaceId/worktrees                 主工作区内创建工作树
 * - DELETE /api/v1/workspaces/:workspaceId/worktrees/:worktreeId     删除工作树
 *
 * 客户端只提交已登记的 workspaceId/projectId、单段目录名与分支名；目录落点、
 * 链接目标与分支起点全部由服务端决定。
 */
export function registerWorktreeHttp(app: FastifyInstance, options: WorktreeHttpOptions): void {
  const { db, machineId, guard, allowedOrigin, queue, beforeGitAdd } = options;

  /** 写请求统一前置：guard 已校验会话，这里补 Origin。 */
  const requireOrigin = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (request.headers.origin !== allowedOrigin) {
      sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
      return false;
    }
    return true;
  };

  /** 取本机项目；不存在返回 404。 */
  const requireProject = async (projectId: string): Promise<void> => {
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.machineId, machineId)))
      .limit(1);
    if (rows.length === 0) throw new GitRouteError(404, 'RESOURCE_NOT_FOUND', 'Project not found');
  };

  /**
   * 取本机的一条主工作区记录。
   *
   * 工作区不存在或不属于本机时一律 404（与其它路由一致，不泄露他机资源是否存在）；
   * 存在但不是 primary 时按调用方给定的业务错误码返回。
   */
  const requirePrimaryWorkspace = async (
    workspaceId: string,
    nonPrimaryStatus: number,
  ): Promise<{ id: string; projectId: string; path: string }> => {
    const rows = await db
      .select({ id: workspaces.id, projectId: workspaces.projectId, path: workspaces.path, kind: workspaces.kind })
      .from(workspaces)
      .innerJoin(projects, eq(workspaces.projectId, projects.id))
      .where(and(eq(workspaces.id, workspaceId), eq(projects.machineId, machineId)))
      .limit(1);
    const found = rows[0];
    if (!found) throw new GitRouteError(404, 'RESOURCE_NOT_FOUND', 'Workspace not found');
    if (found.kind !== 'primary') {
      throw new GitRouteError(nonPrimaryStatus, 'WORKSPACE_NOT_PRIMARY', 'Worktree source must be a primary workspace');
    }
    return { id: found.id, projectId: found.projectId, path: found.path };
  };

  /** 解析项目内的主工作区（授权锚点）；工作树的归属一律以它为准。 */
  const findPrimaryWorkspace = async (projectId: string) => {
    const rows = await db
      .select({ id: workspaces.id, path: workspaces.path })
      .from(workspaces)
      .where(and(eq(workspaces.projectId, projectId), eq(workspaces.kind, 'primary')))
      .limit(1);
    return rows[0];
  };

  const listWorktrees = handle(async (request, reply) => {
    const params = ProjectParamsSchema.safeParse(request.params);
    if (!params.success) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid request');
    const { projectId } = params.data;
    await requireProject(projectId);

    // 仓库根只从已授权的主工作区解析，不从工作树行里回推路径。
    const primary = await findPrimaryWorkspace(projectId);
    const rows = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.projectId, projectId), eq(workspaces.kind, 'worktree')));
    if (!primary) return reply.code(200).send({ worktrees: [] });

    const repo = await resolveAuthorizedRepo(db, machineId, primary.id);
    const entries = await listRepoWorktrees(repo.repoRoot);
    const headByPath = new Map(entries.map((entry) => [entry.path, entry.head]));

    const worktrees: Worktree[] = rows.map((row) => ({
      workspaceId: row.id,
      projectId: row.projectId,
      name: row.name,
      branch: row.gitBranch ?? '',
      kind: 'worktree',
      headOid: headByPath.get(row.path) ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
    return reply.code(200).send({ worktrees });
  });

  const createWorktree = handle(async (request, reply) => {
    if (!requireOrigin(request, reply)) return reply;
    const params = WorkspaceParamsSchema.safeParse(request.params);
    const body = WorktreeCreateBodySchema.safeParse(request.body);
    if (!params.success || !body.success) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid request');
    const { branch } = body.data;
    if (!isValidRefName(branch)) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid branch name');
    const name = body.data.name ?? deriveWorktreeName(branch);
    if (!isValidWorktreeName(name)) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid worktree name');

    // 先确认工作区存在且归本机，再区分「不是主工作区」这一业务冲突。
    const primary = await requirePrimaryWorkspace(params.data.workspaceId, 409);
    const repo = await resolveAuthorizedRepo(db, machineId, params.data.workspaceId);
    const projectId = primary.projectId;

    const created = await queue.run(repo.commonDir, async () => {
      // 容器经 fd 安全准备；git 随后通过持有句柄在容器内建目标，不再使用路径。
      const prepared = await prepareWorktreeTarget(repo.repoRoot, name);
      return createIntoPreparedTarget(db, repo.repoRoot, prepared, name, branch, projectId, beforeGitAdd);
    });

    return reply.code(201).send({ worktree: toWorktreeDto(created) });
  });

/**
 * 打开 `.worktrees` 容器的目录句柄，供 git 子进程以固定 fd 3 使用。
 *
 * 重新走一次 `createDirectoryStrict`：它从 `/` 逐级 `O_NOFOLLOW` 打开，
 * 容器在这一刻若已被换成符号链接会直接失败，而不是打开到链接目标。
 *
 * @throws {GitRouteError} 容器不再安全或平台不支持。
 */
async function openContainerForGit(repoRoot: string): Promise<FileHandle> {
  try {
    const opened = await createDirectoryStrict(repoRoot, WORKTREE_DIR);
    return opened.handle;
  } catch (error) {
    throw mapWorkspaceFileError(error, 'WORKTREE_ROOT_UNSAFE', 'Worktree container is not a safe directory');
  }
}

/** 已授权仓库 → 该仓库的 fd 相对前缀；平台不支持时抛 501。 */
async function fdPrefixOrReject(): Promise<string> {
  const prefix = await probeFdRelativeSupport();
  if (prefix === undefined) {
    throw new GitRouteError(501, 'UNSUPPORTED_PLATFORM', 'Platform does not support safe worktree creation');
  }
  return prefix;
}

/**
 * 在已核实的容器内创建 git 工作树并落库。
 *
 * git 通过**容器**的持有句柄（子进程固定 fd 3）建目标，目标参数是
 * `<fdPrefix>/3/<name>` 而不是绝对路径：容器在准备之后被换成符号链接，
 * git 也只会写在持有句柄指向的真实目录里；句柄失效时 git 直接失败，不会越界。
 * 因此这里不预先建目标目录——目标由 git 自己创建，路径上不存在「先建后开」的窗口。
 *
 * 失败保留现场：不 force 删除目录、不删除可能被并发写入或本就存在的分支。
 *
 * @param db 存储句柄，用于登记 Workspace 行。
 * @throws {GitRouteError} 无提交可建、git 拒绝、git 未登记或元数据异常。
 */
async function createIntoPreparedTarget(
  db: StorageDatabase,
  repoRoot: string,
  prepared: PreparedTarget,
  name: string,
  branch: string,
  projectId: string,
  beforeGitAdd?: (targetPath: string) => Promise<void>,
): Promise<typeof workspaces.$inferSelect> {
  const target = prepared.targetPath;

  // 无提交的仓库上新工作树只会得到 orphan 分支：git 会静默推断 --orphan 并成功，
  // 结果是一个没有任何历史的工作树。显式拒绝。
  const head = await runGit({
    cwd: repoRoot,
    args: ['rev-parse', '--verify', '-q', 'HEAD'],
    timeoutMs: WORKTREE_TIMEOUT_MS,
    maxBytes: WORKTREE_MAX_BYTES,
  });
  if (head.timedOut) throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
  if (head.code !== 0) {
    throw new GitRouteError(409, 'NO_COMMIT', 'Repository has no commit to create a worktree from');
  }

  const branchKnown = await branchExists(repoRoot, branch);
  const prefix = await fdPrefixOrReject();
  const container = await openContainerForGit(repoRoot);
  // 钩子只影响测试时序；句柄此刻已持有，替换它不会改变 git 的写入目标。
  await beforeGitAdd?.(target);
  let added;
  try {
    added = await runGit({
      cwd: repoRoot,
      args: branchKnown
        ? ['worktree', 'add', `${prefix}/3/${name}`, branch]
        : ['worktree', 'add', '-b', branch, `${prefix}/3/${name}`],
      timeoutMs: WORKTREE_TIMEOUT_MS,
      maxBytes: WORKTREE_MAX_BYTES,
      directoryFd: container.fd,
    });
  } finally {
    await container.close().catch(() => {});
  }
  if (added.timedOut) throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
  if (added.code !== 0) {
    throw new GitRouteError(
      409,
      branchKnown ? 'BRANCH_IN_USE' : 'BRANCH_EXISTS',
      'Git refused to create the worktree',
    );
  }

  // 落点复核：git 可能经 fd 写进了「已被移出仓库的容器 inode」（fd 固定对象，
  // 不固定其祖先关系）。此时字面路径仍指向原处，但 realpath 会得到仓库外的位置，
  // 这里必须检测并明确失败，绝不把越界结果登记为可用工作树。
  const landing = await resolveLanding(repoRoot, target);
  if (landing !== target) {
    throw new GitRouteError(
      409,
      'WORKTREE_PATH_REPLACED',
      'Worktree container was moved during creation; inspect it and clean up manually',
    );
  }

  // 交叉校验：git 必须真的记录了这个工作树，且元数据落在主仓库 .git/worktrees 内。
  const after = await listRepoWorktrees(repoRoot);
  if (!after.some((entry) => entry.path === target)) {
    throw new GitRouteError(500, 'WORKTREE_INCONSISTENT', 'Git did not register the worktree');
  }
  const expectedGitDir = join(repoRoot, '.git', 'worktrees', name);
  let gitDir: string;
  try {
    gitDir = await realpath(expectedGitDir);
  } catch {
    throw new GitRouteError(500, 'WORKTREE_INCONSISTENT', 'Worktree metadata is missing');
  }
  if (gitDir !== expectedGitDir) {
    throw new GitRouteError(500, 'WORKTREE_INCONSISTENT', 'Worktree metadata is outside the repository');
  }

  const now = Date.now();
  const row = {
    id: crypto.randomUUID(),
    projectId,
    name,
    path: target,
    kind: 'worktree',
    gitBranch: branch,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.insert(workspaces).values(row);
  } catch (error) {
    // 事务不对称，必须说清楚：git 侧的工作树已经建好，DB 登记失败只能尽量回滚。
    // - 这里执行 `git worktree remove`，它会**删除工作树目录**并清掉该条记录；
    // - 它**不删除分支**（分支是用户命名的 ref，可能已被 hook 或外部进程追加提交）；
    // - 清理命令本身可能失败（例如目录已被并发改动），失败时由下面的上抛把真实的
    //   DB 错误交回调用方，磁盘上是否残留目录需要人工核对。
    await runGit({
      cwd: repoRoot,
      args: ['worktree', 'remove', target],
      timeoutMs: WORKTREE_TIMEOUT_MS,
      maxBytes: WORKTREE_MAX_BYTES,
    });
    throw error;
  }
  return row;
}

/** 行 → 对外 DTO；不含任何本机绝对路径。 */
function toWorktreeDto(row: typeof workspaces.$inferSelect): Worktree {
  return {
    workspaceId: row.id,
    projectId: row.projectId,
    name: row.name,
    branch: row.gitBranch ?? '',
    kind: 'worktree',
    headOid: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

  const deleteWorktree = handle(async (request, reply) => {
    if (!requireOrigin(request, reply)) return reply;
    const params = WorktreeParamsSchema.safeParse(request.params);
    if (!params.success) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid request');
    const { workspaceId, worktreeId } = params.data;

    // 源工作区必须是主工作区，并由共享授权解析重新确认（.git 被替换时这里就会失败）。
    const primary = await requirePrimaryWorkspace(workspaceId, 409);
    const repo = await resolveAuthorizedRepo(db, machineId, workspaceId);

    const rowRows = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.id, worktreeId), eq(workspaces.kind, 'worktree')))
      .limit(1);
    const row = rowRows[0];
    if (!row) throw new GitRouteError(404, 'RESOURCE_NOT_FOUND', 'Worktree not found');
    // 归属核对：只能删同一 Project 下、且落点在本仓库 .worktrees 内的记录。
    if (row.projectId !== primary.projectId) {
      throw new GitRouteError(404, 'RESOURCE_NOT_FOUND', 'Worktree not found');
    }
    if (!isManagedWorktreePath(repo.repoRoot, row.path)) {
      throw new GitRouteError(409, 'WORKTREE_OUTSIDE_REPOSITORY', 'Worktree is not managed by this repository');
    }

    const removed = await queue.run(repo.commonDir, async (): Promise<boolean> => {
      const related = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(inArray(sessions.workspaceId, [row.id]))
        .limit(1);
      if (related.length > 0) {
        throw new GitRouteError(409, 'WORKSPACE_IN_USE', 'Worktree still has sessions');
      }

      const entries = await listRepoWorktrees(repo.repoRoot);
      const recorded = entries.some((entry) => entry.path === row.path);
      const present = await pathExists(row.path);
      if (!recorded && present) {
        // git 已不再记录该目录（例如被手工 prune）：不能断言它归本应用所有，
        // 因此既不读内容也不删除，保留现场交人工处理。
        throw new GitRouteError(
          409,
          'WORKTREE_UNMANAGED',
          'Directory is not recorded by Git; inspect it and remove it manually',
        );
      }
      if (recorded && present) {
        // 读 Git 状态前必须确认真实目录：路径被换成外部仓库链接时，
        // git status 会作用到仓库外那个仓库（并可能触发其 clean filter）。
        const safePath = await assertSafeGitCwd(repo.repoRoot, row.path);
        if (await isWorktreeDirty(safePath)) {
          throw new GitRouteError(409, 'WORKTREE_DIRTY', 'Worktree has uncommitted changes');
        }
      }

      if (recorded) {
        // 一次定向清理同时覆盖两种现场：目录仍在（present）与目录已被手工删除（missing）。
        // 实测 `git worktree remove <path>` 对后者同样返回 0 且只清理这一条记录。
        // 不用 `worktree prune`：它不接受路径参数（实测传参 exit 129），
        // 而整仓 prune 会顺带删掉其它工作树的元数据。失败时保留记录并报明确错误。
        const cleaned = await runGit({
          cwd: repo.repoRoot,
          args: ['worktree', 'remove', row.path],
          timeoutMs: WORKTREE_TIMEOUT_MS,
          maxBytes: WORKTREE_MAX_BYTES,
        });
        if (cleaned.timedOut) throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
        if (cleaned.code !== 0) {
          throw new GitRouteError(
            409,
            'WORKTREE_REMOVE_FAILED',
            'Git could not remove the worktree; inspect it manually',
          );
        }
      }

      await db.delete(workspaces).where(eq(workspaces.id, row.id));
      return true;
    });

    return reply.code(200).send({ removed });
  });

  app.get('/api/v1/projects/:projectId/worktrees', { preHandler: guard }, listWorktrees);
  app.post('/api/v1/workspaces/:workspaceId/worktrees', { preHandler: guard }, createWorktree);
  app.delete('/api/v1/workspaces/:workspaceId/worktrees/:worktreeId', { preHandler: guard }, deleteWorktree);
}
