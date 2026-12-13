import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  GitBranchNameBodySchema,
  GitCommitBodySchema,
  MAX_NAME_LENGTH,
  WorkspaceParamsSchema,
  type GitCommit,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { GitUnavailableError, runGit, type GitRunResult } from './git-cli.ts';
import { GitRouteError, resolveAuthorizedRepo } from './git-repo.ts';
import { createRepoWriteQueue, RepoWriteQueueBusyError, type RepoWriteQueue } from './repo-write-queue.ts';
import type { StorageDatabase } from './storage.ts';

/**
 * Git 写操作（提交与分支）的 HTTP 切片。
 *
 * 与只读切片分开的原因：写路径必须按仓库串行化，且要保留仓库自身的 hooks 语义。
 * 提交失败后**不回滚索引**：回滚会与外部 git 进程争抢索引，且无法可靠区分
 * 「我们加的空占位」与「用户暂存的空文件」，因此改为保留 intent-to-add 登记并如实报告。
 *
 * 直接复用 `git-cli.ts` 的 `runGit`：它的环境白名单固定 `GIT_OPTIONAL_LOCKS=0`，
 * 该变量只关闭「可选」锁（status 等读操作顺带刷新索引），不影响 `git add`/`commit`
 * 这类必须获取的索引锁，写操作照常生效（见 git-write.test.mjs 的索引写入断言）。
 * 不在此处改写 `process.env`：`buildGitEnv` 不读取该变量，改写在并发下只是全局状态污染。
 */

/** 写操作超时：不得无限阻塞同仓库队列。 */
const WRITE_TIMEOUT_MS = 30_000;
/** 暂存/提交的输出很小，上限收到 256KB。 */
const WRITE_MAX_BYTES = 256 * 1024;

/**
 * ref 名称规则，对齐 `git check-ref-format` 的可读子集：
 * - 不允许空格、`~ ^ : ? * [ \` 与任何控制字符；
 * - 不允许以 `/` 或 `.` 开头、以 `/`、`.`、`.lock` 结尾、出现 `..`、`//`、`@{`、单独的 `@`；
 * - 分段不得以 `.` 开头或以 `.lock` 结尾。
 *
 * 校验在这里一次做全：`check-ref-format` 传给 `git branch` 时，非法名称的退出码
 * 与「分支已存在」相同（都是 128），无法区分成明确错误。
 */
const REF_NAME_PATTERN = /^[A-Za-z0-9_\-/.]+$/;
/**
 * 是否含控制字符（C0 与 DEL）。
 *
 * 用码点逐个判断而不是正则：正则字面量里的控制字符范围会触发 eslint 的
 * no-control-regex，且这里的语义本就是「逐字符检查」，不需要正则引擎。
 */
function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 名称是否可安全作为本地分支名；不接受远端前缀与任何 ref 表达式语法。 */
export function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return false;
  if (hasControlChar(name)) return false;
  if (!REF_NAME_PATTERN.test(name)) return false;
  if (name.startsWith('/') || name.startsWith('.') || name.startsWith('-')) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name === '@' || name.includes('@{') || name.includes('..') || name.includes('//')) return false;
  return name.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** 创建分支结果。 */
export type GitBranchCreated = { name: string; headOid: string; created: true };

/** 切换后的仓库身份，与只读 status 的 repository 字段同构（字段内联，不新增共享 schema）。 */
type GitRepositoryView = { branch: string | null; headOid: string | null; detached: boolean };

/** 可映射为明确 HTTP 响应的写路由错误；message 与 detail 都不含本机绝对路径。 */
class GitWriteError extends Error {
  readonly status: number;
  readonly code: string;
  /** 可选的稳定补充信息（如触发的 hook 名、git 退出码），不透出 stderr。 */
  readonly detail: string | undefined;

  constructor(status: number, code: string, message: string, detail?: string) {
    super(message);
    this.name = 'GitWriteError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
  detail?: string,
): FastifyReply {
  return reply.code(status).send({
    error: { code, message, ...(detail === undefined ? {} : { detail }), requestId: request.id },
  });
}

type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/**
 * 提交失败的结果映射。
 *
 * 三种失败语义不同，不能合并成一个状态码：
 * - 超时（子进程被杀，code 为 null）→ 504 GIT_TIMEOUT；
 * - 输出超过上限被截断 → 502 GIT_OUTPUT_TRUNCATED，属于资源限制而非仓库冲突；
 * - 其余非零退出（hook 拒绝、无改动可提交）→ 409 GIT_CONFLICT。
 *
 * 每条路径都带上已经登记过的 intent-to-add 路径：登记阶段改过索引后，
 * 调用方必须知道索引里残留了哪些占位，否则 UI 无法如实提示。
 *
 * @param result 提交调用的终态。
 * @param partial 已登记路径的 detail 片段；没有登记时传入 undefined。
 * @returns 应抛出的错误对象。
 */
export function commitFailureError(
  result: Pick<GitRunResult, 'code' | 'timedOut' | 'truncated'>,
  partial: string | undefined,
): GitWriteError {
  if (result.timedOut) {
    return new GitWriteError(504, 'GIT_TIMEOUT', 'Git operation timed out', partial);
  }
  if (result.truncated) {
    return new GitWriteError(502, 'GIT_OUTPUT_TRUNCATED', 'Git output exceeded the limit', partial);
  }
  return new GitWriteError(
    409,
    'GIT_CONFLICT',
    'Git commit was rejected (pre-commit hook or no changes)',
    partial,
  );
}

/**
 * 把写路由错误映射为明确状态码，其余未预期异常收敛为安全的 500。
 *
 * `GitRouteError` 来自共享授权入口，与只读路由是同一个类：404/409/504 这套
 * 响应码因此两条路径完全一致，不会出现同一工作区「只读 409、写入 500」的分裂。
 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (error) {
      if (error instanceof GitWriteError) {
        return sendError(reply, request, error.status, error.code, error.message, error.detail);
      }
      if (error instanceof GitRouteError) {
        return sendError(reply, request, error.status, error.code, error.message);
      }
      if (error instanceof RepoWriteQueueBusyError) {
        return sendError(reply, request, 429, 'GIT_BUSY', 'Repository is busy with another write operation');
      }
      if (error instanceof GitUnavailableError) {
        return sendError(reply, request, 503, 'GIT_UNAVAILABLE', 'Git is not available on this machine');
      }
      request.log.error('Git write request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/** 一次写调用的终态；写操作不允许「截断成功」。 */
function assertWriteOutcome(result: GitRunResult, conflictMessage: string, code = 'GIT_CONFLICT'): void {
  if (result.timedOut) throw new GitWriteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
  if (result.truncated) throw new GitWriteError(502, 'GIT_OUTPUT_TRUNCATED', 'Git output exceeded the limit');
  if (result.code !== 0) throw new GitWriteError(409, code, conflictMessage);
}

/**
 * 写操作统一参数前缀。
 *
 * - `--literal-pathspecs`：`--` 之后的路径按字面量匹配，文件名里的 `*`、`:(glob)` 不会被展开；
 * - `-c core.fsmonitor=false`：仓库配置不能让一次写操作执行任意命令。
 *
 * 刻意不传 `--no-verify`，也不覆盖 `core.hooksPath`：hooks 必须按仓库自身配置解析。
 * 覆盖 hooksPath 会绕过用户的全局 hooks 配置，并让 linked worktree 去找
 * `<worktree>/.git/hooks`（那里根本不存在该目录），等于静默关掉所有 hooks。
 */
const WRITE_ARGS = ['--literal-pathspecs', '-c', 'core.fsmonitor=false'] as const;

/**
 * 执行一次写操作。
 *
 * 沿用 `runGit` 的固定环境（含 `GIT_OPTIONAL_LOCKS=0`）：该开关只禁用可选锁刷新，
 * `git add`/`commit` 需要的索引锁照常获取，写操作不受影响。这里不改写 `process.env`。
 */
function runWrite(cwd: string, args: readonly string[]): Promise<GitRunResult> {
  return runGit({ cwd, args, timeoutMs: WRITE_TIMEOUT_MS, maxBytes: WRITE_MAX_BYTES });
}

/** 读一次 HEAD 的简短分支名；分离 HEAD 返回 null，无提交返回 null。 */
async function readBranch(repoRoot: string): Promise<string | null> {
  const result = await runWrite(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (result.code !== 0) return null;
  const name = result.stdout.trim();
  return name.length > 0 ? name : null;
}

/** 读 HEAD oid；无提交返回 null。 */
async function readHeadOid(repoRoot: string): Promise<string | null> {
  const result = await runWrite(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (result.code !== 0) return null;
  const oid = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/.test(oid) ? oid : null;
}

/** 分支是否已存在（本地引用）；`show-ref --verify` 的退出码可直接区分存在与否。 */
async function branchExists(repoRoot: string, name: string): Promise<boolean> {
  const result = await runWrite(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
  return result.code === 0;
}

/**
 * 读取某个本地分支引用的 oid。
 *
 * 必须直接读 `refs/heads/<name>` 而不是 HEAD：创建分支时 HEAD 可能已被并发推进
 * （别人的提交、切换），读 HEAD 会返回一个与该分支无关的 oid。
 */
async function readBranchOid(repoRoot: string, name: string): Promise<string | null> {
  const result = await runWrite(repoRoot, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]);
  if (result.code !== 0) return null;
  const oid = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/.test(oid) ? oid : null;
}

/**
 * 从给定路径中挑出需要先登记意图（`--intent-to-add`）的那些。
 *
 * 只有「git 尚未跟踪、且文件此刻仍存在于工作区」的路径需要登记：这类文件没有
 * 索引条目，`commit --only` 会报 pathspec 不匹配。其余两种情形由 `--only` 原生处理：
 * - 已跟踪的修改/删除：git 直接从索引与工作区计算，无需预先写入；
 * - 已跟踪但已被删除的路径：本就不在工作区，对其做 intent-to-add 只会失败。
 *
 * `git ls-files --error-unmatch` 对未跟踪路径返回非零退出码，因此按路径逐个询问。
 * ls-files 是只读查询，不会改动索引。
 *
 * 同样带 `core.fsmonitor=false`：ls-files 也会触发 fsmonitor 钩子，仓库配置不能
 * 借一次只读查询在宿主机执行命令。
 */
async function listUntracked(repoRoot: string, paths: readonly string[]): Promise<string[]> {
  const untracked: string[] = [];
  for (const path of paths) {
    const result = await runWrite(repoRoot, [...WRITE_ARGS, 'ls-files', '--error-unmatch', '--', path]);
    if (result.timedOut) throw new GitWriteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
    if (result.code !== 0) {
      // 未跟踪：仅当文件确实还在工作区时才登记；已删除的路径交给 `--only` 自行判定。
      const info = await stat(join(repoRoot, ...path.split('/'))).catch(() => null);
      if (info !== null) untracked.push(path);
    }
  }
  return untracked;
}

export type GitWriteOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID；工作区归属按它判定。 */
  machineId: string;
  /** 管理员认证守卫，与其余路由复用。 */
  guard: AdminAuthGuard['guard'];
  /** 已规范化的外部 Origin，写请求需严格相等（CSRF 防线）。 */
  allowedOrigin: string;
  /**
   * 仓库写队列；与 worktree 写路由共享同一实例，保证同一仓库上的
   * 提交与 worktree 创建/删除互斥。未提供时本模块自建一份（仅适用于单一路由）。
   */
  queue?: RepoWriteQueue;
};

/**
 * 注册 Git 写路由：
 * - POST /api/v1/workspaces/:workspaceId/git/commits   提交指定路径的工作区内容
 *   （`commit --only` 直接取工作区版本，不预先改写用户暂存区）
 * - POST /api/v1/workspaces/:workspaceId/git/branches  从 HEAD 创建分支（不切换）
 * - POST /api/v1/workspaces/:workspaceId/git/checkout  切换到已存在的本地分支
 *
 * 三条路由都只接受 `workspaceId` 加仓库相对路径或 ref 名称：cwd 由存储解析，
 * 客户端无法指定本机路径、git 参数、提交作者或 force。
 */
export function registerGitWrite(app: FastifyInstance, options: GitWriteOptions): void {
  const { db, machineId, guard, allowedOrigin } = options;
  const queue = options.queue ?? createRepoWriteQueue();

  /** 写请求统一前置：会话已由 guard 校验，这里补 Origin 校验。 */
  const requireOrigin = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (request.headers.origin !== allowedOrigin) {
      sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
      return false;
    }
    return true;
  };

  const createCommit = handle(async (request, reply) => {
    if (!requireOrigin(request, reply)) return reply;
    const params = WorkspaceParamsSchema.safeParse(request.params);
    const body = GitCommitBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      throw new GitWriteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    const { repoRoot, commonDir } = await resolveAuthorizedRepo(db, machineId, params.data.workspaceId);

    // 互斥键用 commonDir 而不是 repoRoot：linked worktree 的 repoRoot 与主仓库不同，
    // 但两者共享同一个 common-dir（refs、objects、worktree 元数据都在那里）。
    const result = await queue.run(commonDir, async (): Promise<GitCommit> => {
      const paths = body.data.paths;

      // 1) 只给「尚未被 git 跟踪」的路径登记意图（--intent-to-add）。
      //    它只在索引里放一个空 blob 占位，不写入工作区内容，因此不会覆盖用户
      //    「已暂存又在工作区改过」的文件——那正是 `git add` 有损、而这里不需要的步骤。
      //    已跟踪文件由后面的 `commit --only` 直接取工作区版本，无需预暂存。
      const untracked = await listUntracked(repoRoot, paths);
      const marked: string[] = [];
      /** 已登记路径的提示；成功登记过一部分后中断，也必须把这件事告诉调用方。 */
      const partial = (): string | undefined =>
        marked.length > 0 ? `index.intent-to-add:${marked.join(',')}` : undefined;
      try {
        for (const path of untracked) {
          const markedResult = await runWrite(repoRoot, [...WRITE_ARGS, 'add', '--intent-to-add', '--', path]);
          if (markedResult.timedOut) {
            throw new GitWriteError(504, 'GIT_TIMEOUT', 'Git operation timed out', partial());
          }
          // 索引被其他 git 进程占用（index.lock）时 git 本就拒绝写入，这里如实转成忙碌/冲突。
          if (markedResult.code !== 0) {
            throw new GitWriteError(409, 'GIT_CONFLICT', 'Git index is busy or locked', partial());
          }
          marked.push(path);
        }
      } catch (error) {
        // 登记阶段可能已经改过索引：即便抛出，也让调用方看到已登记的那些路径。
        if (error instanceof GitWriteError && error.detail === undefined && marked.length > 0) {
          throw new GitWriteError(error.status, error.code, error.message, partial());
        }
        throw error;
      }

      // 2) `--only` 让提交范围与 paths 严格一致：git 直接取这些路径的工作区内容生成
      //    提交树，无关的暂存内容原样留在索引里，不会被带进本次提交。
      const commitResult = await runWrite(repoRoot, [
        ...WRITE_ARGS,
        'commit',
        '--quiet',
        '--only',
        '-m',
        body.data.message,
        '--',
        ...paths,
      ]);

      if (commitResult.code !== 0 || commitResult.timedOut || commitResult.truncated) {
        // 提交失败后**不做任何回滚**。
        //
        // 回滚（`reset -- <paths>`）会与外部 git 进程竞争：commit 一结束就释放 index.lock，
        // 外部 `git add` 能在「提交失败」与「我们回滚」之间写入索引，reset 会把它清掉。
        // 靠「先查是否为空 blob 再 reset」也不行：空文件的正常暂存同样是空 blob，
        // 既无法证明占位是我们的，查询与 reset 之间也仍有 TOCTOU 窗口。
        //
        // 因此选择保留 intent-to-add 登记，并把这一事实通过 detail 明确告知调用方：
        // 这些路径在索引里仍是「待提交的空占位」，下一次 `add` 会覆盖该占位，提交时不会带上错误内容。
        // 三条失败路径（超时 / 截断 / hook 拒绝）都带上 partial()：
        // 登记阶段已经改过索引时，调用方必须知道残留了哪些路径。
        throw commitFailureError(commitResult, partial());
      }

      const oid = await readHeadOid(repoRoot);
      if (oid === null) throw new GitWriteError(500, 'GIT_FAILED', 'Git commit produced no HEAD');
      const branch = await readBranch(repoRoot);
      return { oid, branch, summary: body.data.message, paths };
    });

    return reply.code(200).send({ commit: result });
  });

  const createBranch = handle(async (request, reply) => {
    if (!requireOrigin(request, reply)) return reply;
    const params = WorkspaceParamsSchema.safeParse(request.params);
    const body = GitBranchNameBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      throw new GitWriteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    const name = body.data.name;
    if (!isValidBranchName(name)) {
      throw new GitWriteError(400, 'INVALID_REF_NAME', 'Invalid branch name');
    }
    const { repoRoot, commonDir } = await resolveAuthorizedRepo(db, machineId, params.data.workspaceId);

    const created = await queue.run(commonDir, async (): Promise<GitBranchCreated> => {
      if (await branchExists(repoRoot, name)) {
        throw new GitWriteError(409, 'GIT_REF_EXISTS', 'Branch already exists');
      }
      const headOid = await readHeadOid(repoRoot);
      if (headOid === null) {
        throw new GitWriteError(409, 'GIT_CONFLICT', 'Repository has no commit to branch from');
      }
      // 起点固定为 HEAD：客户端只能给名字，无法从别的 ref 或远端分支拉出引用。
      const result = await runWrite(repoRoot, [...WRITE_ARGS, 'branch', name, 'HEAD']);
      assertWriteOutcome(result, 'Git could not create the branch');
      // 回读新分支自身的引用：并发下 HEAD 可能已被推进，读 HEAD 会返回无关的 oid。
      const branchOid = await readBranchOid(repoRoot, name);
      if (branchOid === null) throw new GitWriteError(500, 'GIT_FAILED', 'Git created no branch reference');
      return { name, headOid: branchOid ?? headOid, created: true };
    });

    return reply.code(201).send({ branch: created });
  });

  const checkout = handle(async (request, reply) => {
    if (!requireOrigin(request, reply)) return reply;
    const params = WorkspaceParamsSchema.safeParse(request.params);
    const body = GitBranchNameBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      throw new GitWriteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    const name = body.data.name;
    if (!isValidBranchName(name)) {
      throw new GitWriteError(400, 'INVALID_REF_NAME', 'Invalid branch name');
    }
    const { repoRoot, commonDir } = await resolveAuthorizedRepo(db, machineId, params.data.workspaceId);

    const repository = await queue.run(commonDir, async (): Promise<GitRepositoryView> => {
      if (!(await branchExists(repoRoot, name))) {
        throw new GitWriteError(404, 'REF_NOT_FOUND', 'Branch not found');
      }
      // `--` 之后的 `--` 分隔符与不带 `-b`/`-B`/`--force` 的写法，保证只做「切到已存在的本地分支」。
      const result = await runWrite(repoRoot, [...WRITE_ARGS, 'switch', '--no-guess', '--', name]);
      if (result.timedOut) throw new GitWriteError(504, 'GIT_TIMEOUT', 'Git operation timed out');
      if (result.code !== 0) {
        // 本地改动与目标分支冲突、或存在未完成操作时 git 会拒绝切换且不动工作区。
        throw new GitWriteError(409, 'GIT_CONFLICT', 'Git could not switch branches (local changes conflict)');
      }
      const branch = await readBranch(repoRoot);
      const headOid = await readHeadOid(repoRoot);
      return { branch, headOid, detached: branch === null };
    });

    return reply.code(200).send({ repository });
  });

  app.post('/api/v1/workspaces/:workspaceId/git/commits', { preHandler: guard }, createCommit);
  app.post('/api/v1/workspaces/:workspaceId/git/branches', { preHandler: guard }, createBranch);
  app.post('/api/v1/workspaces/:workspaceId/git/checkout', { preHandler: guard }, checkout);
}
