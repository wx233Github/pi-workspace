import { realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  GitDiffQuerySchema,
  MAX_GIT_STATUS_ENTRIES,
  WorkspaceParamsSchema,
  type GitDiff,
  type GitStatus,
  type GitStatusEntry,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { GitUnavailableError, runGit } from './git-cli.ts';
import { GitRouteError, gitOutcome, resolveAuthorizedRepo, within } from './git-repo.ts';
import type { StorageDatabase } from './storage.ts';

/** status 超时；大仓库也不允许无限等待。 */
const STATUS_TIMEOUT_MS = 10_000;
/** diff 超时。 */
const DIFF_TIMEOUT_MS = 15_000;
/** 单次 diff 补丁上限；超出截断并置 truncated，由前端提示。 */
const MAX_DIFF_BYTES = 256 * 1024;

/** 二进制差异在统一 diff 中的两种标记。 */
const BINARY_PATCH = /^Binary files .* differ$|^GIT binary patch$/m;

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

/** 把 Git 路由错误映射为明确状态码，其余未预期异常收敛为安全的 500。 */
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
      request.log.error('Git request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/**
 * 解析 porcelain v2 的单条记录。
 *
 * 字段布局按 git-status 文档：`1` 有 8 个前缀字段、`2`（重命名/复制）有 9 个、
 * `u`（未合并）有 10 个，路径可能含空格，因此从固定下标拼回剩余部分。
 */
function parseStatusEntry(token: string, next?: string): GitStatusEntry | undefined {
  const fields = token.split(' ');
  const type = fields[0];
  if (type === '?') {
    const path = fields.slice(1).join(' ');
    return path.length > 0 ? { path, indexStatus: '?', worktreeStatus: '?', kind: 'untracked' } : undefined;
  }
  const xy = fields[1] ?? '';
  if (xy.length !== 2) return undefined;
  const indexStatus = xy[0] as string;
  const worktreeStatus = xy[1] as string;
  if (type === '1') {
    const path = fields.slice(8).join(' ');
    return path.length > 0 ? { path, indexStatus, worktreeStatus, kind: 'changed' } : undefined;
  }
  if (type === '2') {
    const path = fields.slice(9).join(' ');
    if (path.length === 0) return undefined;
    return next && next.length > 0
      ? { path, indexStatus, worktreeStatus, kind: 'renamed', originalPath: next }
      : { path, indexStatus, worktreeStatus, kind: 'renamed' };
  }
  if (type === 'u') {
    const path = fields.slice(10).join(' ');
    return path.length > 0 ? { path, indexStatus, worktreeStatus, kind: 'unmerged' } : undefined;
  }
  return undefined;
}

/**
 * 解析 `status --porcelain=v2 -z --branch` 输出。
 *
 * 输出被上限截断时最后一段可能不完整，直接丢弃该段，不产出半个条目。
 * 条目数达到上限后停止解析并置 truncated，保证响应有界。
 *
 * 导出以便用构造输出覆盖截断与上限分支，不必造一个上万文件的仓库。
 */
export function parseStatus(output: string, outputTruncated: boolean): GitStatus {
  let branch: string | null = null;
  let headOid: string | null = null;
  let detached = false;
  let truncated = outputTruncated;
  const entries: GitStatusEntry[] = [];

  const tokens = output.split('\u0000');
  const usable = outputTruncated ? tokens.slice(0, -1) : tokens;

  for (let index = 0; index < usable.length; index += 1) {
    const token = usable[index];
    if (token === '') continue;
    if (token.startsWith('# ')) {
      if (token.startsWith('# branch.oid ')) {
        const value = token.slice('# branch.oid '.length);
        headOid = value === '(initial)' ? null : value;
      } else if (token.startsWith('# branch.head ')) {
        const value = token.slice('# branch.head '.length);
        detached = value === '(detached)';
        branch = detached ? null : value;
      }
      continue;
    }
    const type = token[0];
    if (type !== '1' && type !== '2' && type !== 'u' && type !== '?') continue;
    if (entries.length >= MAX_GIT_STATUS_ENTRIES) {
      truncated = true;
      break;
    }
    const next = type === '2' ? usable[index + 1] : undefined;
    const entry = parseStatusEntry(token, next);
    if (entry) {
      entries.push(entry);
      if (type === '2') index += 1;
    }
  }

  return { repository: { branch, headOid, detached }, entries, truncated };
}

/**
 * 校验并规范化 diff 目标路径。
 *
 * 客户端只给仓库相对路径：先做词法校验（共享 schema 已完成），再确认其父目录
 * realpath 后仍位于仓库内，最后按规范化结果生成 pathspec，避免符号链接把读取
 * 引到仓库之外。
 *
 * 整目录被删除时父目录已不存在，realpath 会失败；此时向上找到第一个仍存在的
 * 祖先再做 realpath 与根内校验，其余分量按字面量拼接。这样既不放过指向仓库
 * 之外的符号链接（存在的祖先仍被检查），也能查看已删除路径的补丁——git 对
 * 已删除路径只读 index/HEAD，不会因此读盘。
 */
async function resolveDiffPath(repoRoot: string, relativePath: string): Promise<string> {
  const absolute = join(repoRoot, ...relativePath.split('/'));
  if (!within(repoRoot, absolute)) {
    throw new GitRouteError(400, 'INVALID_PATH', 'Path is outside the repository');
  }

  let current = dirname(absolute);
  const trailing: string[] = [basename(absolute)];
  let realCurrent: string | undefined;
  while (realCurrent === undefined) {
    try {
      realCurrent = await realpath(current);
    } catch {
      if (current === repoRoot || !within(repoRoot, current)) {
        throw new GitRouteError(400, 'INVALID_PATH', 'Path does not exist');
      }
      trailing.unshift(basename(current));
      current = dirname(current);
    }
  }

  if (realCurrent !== repoRoot && !within(repoRoot, realCurrent)) {
    throw new GitRouteError(400, 'INVALID_PATH', 'Path escapes the repository');
  }
  return relative(repoRoot, join(realCurrent, ...trailing)).split(sep).join('/');
}

export type GitHttpOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID；工作区归属按它判定。 */
  machineId: string;
  /** 管理员认证守卫，与其余路由复用。 */
  guard: AdminAuthGuard['guard'];
};

/**
 * 注册只读 Git HTTP 路由：
 * - GET /api/v1/workspaces/:workspaceId/git/status  分支、提交与变更条目
 * - GET /api/v1/workspaces/:workspaceId/git/diff    单文件补丁（工作区或暂存区方向）
 *
 * 两条路由都不写仓库：环境里固定 `GIT_OPTIONAL_LOCKS=0` 使 status 不刷新索引。
 *
 * 已关闭的仓库配置执行入口：`core.fsmonitor`（status）、external diff 与 textconv
 * （diff）。**未关闭、也不打算关闭的是 clean/smudge filter**：`.gitattributes` 里的
 * `filter=<driver>` 会让 status 与 diff 在宿主机执行该驱动命令，git 没有关闭它的
 * 开关，而它正是 git-lfs 等正常用法的实现方式。因此只读 Git 不是隔离手段：
 * 打开不可信仓库仍等同于以服务进程用户执行仓库内命令，需要低权限用户或容器
 * 隔离（P6）。此处保留 filter 的正常行为，不静默改变用户看到的内容。
 */
export function registerGitHttp(app: FastifyInstance, options: GitHttpOptions): void {
  const { db, machineId, guard } = options;

  const getStatus = handle(async (request, reply) => {
    const params = WorkspaceParamsSchema.safeParse(request.params);
    if (!params.success) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid request');
    const repo = await resolveAuthorizedRepo(db, machineId, params.data.workspaceId);

    const result = await runGit({
      cwd: repo.repoRoot,
      args: ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal'],
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    const outcome = gitOutcome(result);
    if (outcome === 'timeout') throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
    if (outcome === 'failed') throw new GitRouteError(500, 'GIT_FAILED', 'Git status failed');
    // 截断与成功走同一条路径：解析已读到的部分，并把 truncated 标记透给调用方。
    return reply.code(200).send({ status: parseStatus(result.stdout, result.truncated) });
  });

  const getDiff = handle(async (request, reply) => {
    const params = WorkspaceParamsSchema.safeParse(request.params);
    if (!params.success) throw new GitRouteError(400, 'INVALID_INPUT', 'Invalid request');
    const query = GitDiffQuerySchema.safeParse(request.query ?? {});
    if (!query.success) throw new GitRouteError(400, 'INVALID_PATH', 'Invalid path');
    const repo = await resolveAuthorizedRepo(db, machineId, params.data.workspaceId);
    const path = await resolveDiffPath(repo.repoRoot, query.data.path);

    // --literal-pathspecs 让 `--` 之后的路径按字面量匹配：文件名里的 *、[1]、:(glob)
    // 都不得被当成通配符或 pathspec magic，否则会读到用户没点的文件。
    const args = [
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
    ];
    if (query.data.staged) args.push('--cached');
    args.push('--', path);

    const result = await runGit({
      cwd: repo.repoRoot,
      args,
      timeoutMs: DIFF_TIMEOUT_MS,
      maxBytes: MAX_DIFF_BYTES,
    });
    const outcome = gitOutcome(result);
    if (outcome === 'timeout') throw new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
    if (outcome === 'failed') throw new GitRouteError(500, 'GIT_FAILED', 'Git diff failed');

    const diff: GitDiff = {
      // 回显规范化后的仓库相对路径，与实际生成补丁的目标一致。
      path,
      staged: query.data.staged,
      binary: BINARY_PATCH.test(result.stdout),
      truncated: result.truncated,
      patch: result.stdout,
    };
    return reply.code(200).send({ diff });
  });

  app.get('/api/v1/workspaces/:workspaceId/git/status', { preHandler: guard }, getStatus);
  app.get('/api/v1/workspaces/:workspaceId/git/diff', { preHandler: guard }, getDiff);
}
