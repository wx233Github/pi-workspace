import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { runGit, type GitRunResult } from './git-cli.ts';
import { projects, workspaces, type StorageDatabase } from './storage.ts';

/**
 * 已授权仓库解析：只读路由与写路由共用的唯一入口。
 *
 * 授权判定只依赖两类可信输入——git 自己解析出的绝对路径，以及应用数据库里的
 * Workspace 授权记录。仓库内容（`.git` 里的任何文件）一律不作为授权依据。
 */

/** 可映射为明确 HTTP 响应的 Git 访问错误；message 不含本机绝对路径。 */
export class GitRouteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'GitRouteError';
    this.status = status;
    this.code = code;
  }
}

/**
 * 一次 Git 调用的终态。
 *
 * 超时与输出截断都会杀掉子进程，此时 `code` 为 null；必须先按 `timedOut`/`truncated`
 * 判定，再退回退出码，否则既定语义会被误判成失败。截断是**正常结果**：调用方拿到
 * 已读到的部分数据并附 `truncated` 标记，不是错误。
 */
export type GitOutcome = 'ok' | 'truncated' | 'timeout' | 'failed';

export function gitOutcome(result: Pick<GitRunResult, 'code' | 'truncated' | 'timedOut'>): GitOutcome {
  if (result.timedOut) return 'timeout';
  if (result.truncated) return 'truncated';
  return result.code === 0 ? 'ok' : 'failed';
}

/** 单行路径类 rev-parse 结果的判定；截断与失败都按不可用处理。 */
export type ParsedPathResult =
  | { ok: true; path: string }
  | { ok: false; reason: 'timeout' | 'unavailable' };

/**
 * 从单行 rev-parse 输出取出路径。
 *
 * 只去掉行尾换行而不 trim：仓库路径可以以空格结尾，trim 会把它改成另一个
 * （不存在的）路径，把合法工作区误判成非仓库。输出被截断时路径可能是半截，
 * 因此按不可用处理，不交给 realpath 去兜底。
 */
export function parsePathOutput(
  result: Pick<GitRunResult, 'code' | 'stdout' | 'truncated' | 'timedOut'>,
): ParsedPathResult {
  const outcome = gitOutcome(result);
  if (outcome === 'timeout') return { ok: false, reason: 'timeout' };
  if (outcome !== 'ok') return { ok: false, reason: 'unavailable' };
  const path = result.stdout.replace(/\r?\n$/, '');
  return path.length === 0 ? { ok: false, reason: 'unavailable' } : { ok: true, path };
}

/** child 是否严格位于 parent 之下（不含相等）。 */
export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * 工作区路径仍必须是登记时的规范绝对路径：目录存在，且 realpath 与库内值完全一致。
 * 事后被替换为符号链接或整体搬走时一律视为不再授权。
 */
export async function isCanonicalDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return false;
    return (await realpath(path)) === path;
  } catch {
    return false;
  }
}

/** 运行一条输出单行路径的 rev-parse，并把相对结果按 cwd 解析成绝对路径。 */
async function readRepoPath(cwd: string, args: readonly string[]): Promise<ParsedPathResult> {
  const parsed = parsePathOutput(await runGit({ cwd, args }));
  if (!parsed.ok) return parsed;
  // git 的默认路径格式是「相对 cwd」；相对值时按 cwd 归一，绝对值原样返回。
  return { ok: true, path: isAbsolute(parsed.path) ? parsed.path : `${cwd}/${parsed.path}` };
}

/** 本机已授权的全部 Workspace 路径。 */
async function authorizedWorkspacePaths(db: StorageDatabase, machineId: string): Promise<string[]> {
  const rows = await db
    .select({ path: workspaces.path })
    .from(workspaces)
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(eq(projects.machineId, machineId));
  return rows.map((row) => row.path);
}

/** alternates 文件的读取上限；超过即判定为无法校验，而不是静默放行。 */
const MAX_ALTERNATES_BYTES = 64 * 1024;
/** 递归展开 alternates 的条目总数上限，防止被构造出的超长链拖垮。 */
const MAX_ALTERNATES_ENTRIES = 64;

/**
 * 一行 alternates 的全部可能写法。
 *
 * git 同时接受裸路径与 C 风格引号包裹的路径，解析口径与 git 不一致就会漏检，
 * 因此两种写法都参与校验，任一命中授权范围外即拒绝。
 */
function alternateCandidates(entry: string): string[] {
  const candidates = [entry];
  if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
    candidates.push(entry.slice(1, -1).replace(/\\(["\\])/g, '$1'));
  }
  return candidates.filter((value, index) => value.length > 0 && candidates.indexOf(value) === index);
}

/**
 * 校验对象库的 alternates 链全部落在授权范围内。
 *
 * `objects/info/alternates` 能让 git 从授权根之外的对象库读取 blob，效果与
 * commondir 相同：能读就等同于读到了仓库外的内容。因此逐个条目检查，并递归
 * 跟进被引用对象库自己的 alternates（git 也是递归展开的）。
 *
 * 与 git 实测对齐的语义：相对路径以**当前对象库目录**为基准；空行与 `#` 开头的
 * 注释行跳过；`\r` 按行尾处理，其余空白属于路径本身；不存在的条目 git 同样读不到，
 * 跳过。循环引用用已访问集合去重，不会因自引用或互指而挂起。
 */
async function checkAlternateObjectDirs(
  startObjectsDir: string,
  isAllowed: (dir: string) => boolean,
): Promise<{ ok: true } | { ok: false; reason: 'outside' | 'unverifiable' }> {
  const visited = new Set<string>();
  const queue: string[] = [startObjectsDir];
  let entryCount = 0;

  while (queue.length > 0) {
    const objectsDir = queue.shift() as string;
    if (visited.has(objectsDir)) continue;
    visited.add(objectsDir);

    let text: string;
    try {
      const alternatesFile = join(objectsDir, 'info', 'alternates');
      const info = await stat(alternatesFile);
      if (!info.isFile()) continue;
      if (info.size > MAX_ALTERNATES_BYTES) return { ok: false, reason: 'unverifiable' };
      text = await readFile(alternatesFile, 'utf8');
    } catch {
      // 没有 alternates 文件（或读不到）时 git 没有额外对象来源，与拒绝无关。
      continue;
    }

    for (const rawLine of text.split('\n')) {
      const entry = rawLine.replace(/\r$/, '');
      if (entry.length === 0 || entry.startsWith('#')) continue;
      entryCount += 1;
      if (entryCount > MAX_ALTERNATES_ENTRIES) return { ok: false, reason: 'unverifiable' };
      for (const candidate of alternateCandidates(entry)) {
        const absolute = isAbsolute(candidate) ? candidate : resolve(objectsDir, candidate);
        let realDir: string;
        try {
          realDir = await realpath(absolute);
        } catch {
          // 条目指向不存在的目录：git 只会警告并忽略，没有可读取的内容。
          continue;
        }
        if (!isAllowed(realDir)) return { ok: false, reason: 'outside' };
        // 递归：被引用对象库自己的 alternates 同样会被 git 展开。
        queue.push(realDir);
      }
    }
  }
  return { ok: true };
}

/** 解析失败时统一映射成与只读路由一致的错误码。 */
function pathError(parsed: { reason: 'timeout' | 'unavailable' }): GitRouteError {
  return parsed.reason === 'timeout'
    ? new GitRouteError(504, 'GIT_TIMEOUT', 'Git operation timed out')
    : new GitRouteError(409, 'NOT_A_REPOSITORY', 'Workspace is not a Git repository');
}

/**
 * 确认 git 的元数据目录没有逃出授权范围。
 *
 * 需要同时校验两个目录，只看其中一个会留下绕过路径：
 * - git 目录（`--absolute-git-dir`）：index、HEAD、refs 的入口；
 * - 公共目录（`--git-common-dir`）：objects、refs、config 的真正存放处，来自
 *   `<gitdir>/commondir`。这个文件是仓库内容，可以伪造成任意路径；实测把普通仓库的
 *   `.git/commondir` 指向另一个仓库后，`git status` 会报出对方的索引条目，
 *   `git cat-file` 能读出对方的 blob——而 `--absolute-git-dir` 仍然停在工作区内，
 *   只校验它等于没校验。
 *
 * 判定只用 git 解析出的绝对路径与应用数据库里的 Workspace 授权记录，不读
 * `commondir`/`gitdir` 等回指文件本身：被检查方不能自证清白。
 *
 * 允许两种情形：目录位于本工作区之内（普通仓库的 `<ws>/.git`），或位于本机任一
 * 已授权 Workspace 之内（linked worktree 的 `<主仓库>/.git/worktrees/<name>` 与
 * `<主仓库>/.git`）。第二种会放行「已授权工作区 A 指向已授权工作区 B 的元数据」，
 * 但 A、B 同属一个管理员授权的集合；真正要拦的是指向未授权仓库的元数据。
 *
 * 返回校验通过的公共目录（已 realpath）：linked worktree 与主仓库的 repoRoot 不同，
 * 但 refs 与 worktree 元数据都在公共目录下，写操作需以它为互斥键。
 */
async function assertGitMetadataAuthorized(
  db: StorageDatabase,
  machineId: string,
  workspacePath: string,
  repoRoot: string,
): Promise<string> {
  const gitDirParsed = await readRepoPath(repoRoot, ['rev-parse', '--absolute-git-dir']);
  if (!gitDirParsed.ok) throw pathError(gitDirParsed);
  const commonDirParsed = await readRepoPath(repoRoot, ['rev-parse', '--git-common-dir']);
  if (!commonDirParsed.ok) throw pathError(commonDirParsed);

  let gitDir: string;
  let commonDir: string;
  try {
    gitDir = await realpath(gitDirParsed.path);
    commonDir = await realpath(commonDirParsed.path);
  } catch {
    throw new GitRouteError(409, 'NOT_A_REPOSITORY', 'Workspace is not a Git repository');
  }

  const authorized = await authorizedWorkspacePaths(db, machineId);
  const isAllowed = (dir: string): boolean =>
    authorized.some((path) => dir === path || within(path, dir));
  if (!isAllowed(gitDir) || !isAllowed(commonDir)) {
    throw new GitRouteError(
      409,
      'REPOSITORY_METADATA_OUTSIDE_WORKSPACE',
      'Git metadata is outside the authorized workspaces',
    );
  }

  const alternates = await checkAlternateObjectDirs(join(commonDir, 'objects'), isAllowed);
  if (!alternates.ok) {
    throw alternates.reason === 'outside'
      ? new GitRouteError(
        409,
        'REPOSITORY_METADATA_OUTSIDE_WORKSPACE',
        'Git alternate object store is outside the authorized workspaces',
      )
      : new GitRouteError(
        409,
        'REPOSITORY_METADATA_UNVERIFIABLE',
        'Git alternate object metadata could not be verified',
      );
  }
  return commonDir;
}

/** 已授权仓库：repoRoot 为工作区所在的顶层，commonDir 为共享 refs/objects 的公共目录。 */
export type ResolvedRepo = {
  /** 当前工作区的仓库顶层（linked worktree 为其自身目录）。 */
  repoRoot: string;
  /** 已 realpath 的公共目录；同一仓库的主仓库与 linked worktree 取到同一值。 */
  commonDir: string;
};

/**
 * 解析工作区并确认它是一个不越界的 Git 仓库。
 *
 * 依次校验：工作区属于本机 → 路径仍规范化 → 目录内能解析出仓库顶层 →
 * 仓库顶层必须等于或位于授权工作区之内 → git 目录与公共目录也必须落在已授权的
 * Workspace 之内。工作区是某个更大仓库的子目录时拒绝，避免通过一次登记读到
 * 授权范围之外的仓库内容。
 *
 * 顺带返回公共目录供写路径做同仓互斥：主仓库与 linked worktree 的 repoRoot 不同，
 * 但共享同一公共目录，仅用 repoRoot 作锁键无法互斥。
 */
export async function resolveAuthorizedRepo(
  db: StorageDatabase,
  machineId: string,
  workspaceId: string,
): Promise<ResolvedRepo> {
  const rows = await db
    .select({ id: workspaces.id, path: workspaces.path })
    .from(workspaces)
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(and(eq(workspaces.id, workspaceId), eq(projects.machineId, machineId)))
    .limit(1);
  const workspace = rows[0];
  if (!workspace) throw new GitRouteError(404, 'RESOURCE_NOT_FOUND', 'Workspace not found');
  if (!(await isCanonicalDirectory(workspace.path))) {
    throw new GitRouteError(409, 'WORKSPACE_PATH_CHANGED', 'Workspace path is no longer authorized');
  }

  const parsed = await readRepoPath(workspace.path, ['rev-parse', '--show-toplevel']);
  if (!parsed.ok) throw pathError(parsed);

  let repoRoot: string;
  try {
    repoRoot = await realpath(parsed.path);
  } catch {
    throw new GitRouteError(409, 'NOT_A_REPOSITORY', 'Workspace is not a Git repository');
  }
  if (repoRoot !== workspace.path && !within(workspace.path, repoRoot)) {
    throw new GitRouteError(
      409,
      'REPOSITORY_OUTSIDE_WORKSPACE',
      'Git repository is outside the authorized workspace',
    );
  }
  const commonDir = await assertGitMetadataAuthorized(db, machineId, workspace.path, repoRoot);
  return { repoRoot, commonDir };
}
