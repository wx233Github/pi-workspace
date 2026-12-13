/**
 * Git 变更面板的纯数据层（无 DOM、无 React）。
 *
 * 分成两部分：
 * - {@link toChangeRows} 把 `git/status` 的条目整理成展示行，并保证**没有条目被丢掉**：
 *   折叠的未跟踪目录（`dir/`）按父路径分组，其余条目逐条展示。
 * - {@link toDiffLines} 把统一 diff 补丁切成带类型的行，供渲染层着色。
 *
 * 这里只做展示需要的换算，不判断权限，也不访问网络。
 */

/** 一条变更在列表里的展示形态。 */
export type ChangeRow = {
  /** 稳定键：文件为仓库相对路径，折叠目录为 `dir/`。 */
  key: string;
  /** 展示用路径；折叠目录以 `/` 结尾。 */
  path: string;
  /** 该行代表的文件路径；折叠目录为它下面的未跟踪文件。 */
  paths: string[];
  /** 仓库相对的原路径（重命名/复制时有值）。 */
  originalPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  /** 徽标字母：M / A / D / R / U / ? 。 */
  badge: string;
  /** 徽标色调，沿用既有 `.status` 的四档。 */
  tone: 'ok' | 'warn' | 'bad' | 'muted';
  /** 是否可打开单文件 diff：折叠目录与未跟踪目录不可。 */
  reviewable: boolean;
};

/** 状态条目与展示行共用的最小形状（只需读取这几个字段）。 */
export type ChangeSource = {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  kind: string;
  originalPath?: string;
};

/** 单字母徽标与时序色调：字母先于颜色传达状态，颜色只做辅助。 */
function badgeOf(entry: ChangeSource): { badge: string; tone: ChangeRow['tone'] } {
  if (entry.kind === 'untracked') return { badge: '?', tone: 'muted' };
  if (entry.kind === 'unmerged') return { badge: 'U', tone: 'bad' };
  // 两列里任一为 R 就是重命名/复制；porcelain v2 把它单列为一类。
  if (entry.indexStatus === 'R' || entry.worktreeStatus === 'R') return { badge: 'R', tone: 'warn' };
  if (entry.indexStatus === 'A' || entry.worktreeStatus === 'A') return { badge: 'A', tone: 'ok' };
  if (entry.indexStatus === 'D' || entry.worktreeStatus === 'D') return { badge: 'D', tone: 'warn' };
  return { badge: 'M', tone: 'ok' };
}

/**
 * 把状态条目整理成展示行。
 *
 * 服务端对未跟踪目录使用 git 默认的折叠输出（路径以 `/` 结尾），此时该条目代表的是一批
 * 文件而不是一个文件。这里把它独立成一行并标记为不可单文件审查，同时在行尾给出文件数，
 * 避免「点进去没有 diff」的静默失败。`allPaths` 为展开后的逐文件清单时，用它补足文件数。
 *
 * @param entries 服务端返回的状态条目，顺序保持服务端输出的顺序。
 * @param allPaths 可选的逐文件清单（如 `git status --untracked-files=all`），只用于计数。
 * @returns 与条目一一对应的展示行，不丢弃任何条目。
 */
export function toChangeRows(entries: readonly ChangeSource[], allPaths?: readonly string[]): ChangeRow[] {
  return entries.map((entry) => {
    const { badge, tone } = badgeOf(entry);
    const collapsed = entry.path.endsWith('/');
    const paths = collapsed && allPaths ? allPaths.filter((path) => path.startsWith(entry.path)) : [entry.path];
    const row: ChangeRow = {
      key: entry.path,
      path: entry.path,
      paths: paths.length > 0 ? paths : [entry.path],
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
      badge,
      tone,
      // 未跟踪文件没有可对比的基线（`git diff` 对它返回空补丁），折叠目录同理。
      reviewable: !collapsed && entry.kind !== 'untracked',
    };
    if (entry.originalPath !== undefined) row.originalPath = entry.originalPath;
    return row;
  });
}

/** diff 行的类型：元信息、增、删、上下文、缺失（文件不存在时的占位）。 */
export type DiffLineKind = 'file' | 'hunk' | 'add' | 'del' | 'context' | 'nonewline';

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  oldNumber: number | null;
  newNumber: number | null;
};

/** 解析 `@@ -a,b +c,d @@` 头，取两侧起始行号；不匹配时返回 null。 */
function parseHunkHeader(line: string): { old: number; next: number } | null {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (!match) return null;
  return { old: Number(match[1]), next: Number(match[2]) };
}

/**
 * 把统一 diff 切成带行列号的行。
 *
 * 只识别 `diff --git`、`index` / `mode` 等文件级元信息、`@@`、`+++`/`---`、`+`/`-`/空格 前缀
 * 与 `\ No newline` 这几类；其余归为 `file` 元信息行，保留原文。顺序很重要：
 * `+++`/`---` 也要先按元信息拦下，否则会被当成增删行。
 * 末行空串不产出空行，避免多出一行无意义的内容。
 *
 * @param patch 服务端返回的补丁文本，可能为空（例如未跟踪文件没有 diff）。
 * @returns 逐行结果，行列号仅对增删与上下文行有意义。
 */
export function toDiffLines(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldNumber = 0;
  let newNumber = 0;
  for (const text of patch.split('\n')) {
    if (text === '' && lines.length === 0) continue;
    if (
      text.startsWith('diff --git')
      || text.startsWith('index ')
      || text.startsWith('new file mode')
      || text.startsWith('deleted file mode')
      || text.startsWith('old mode')
      || text.startsWith('new mode')
      || text.startsWith('similarity index')
      || text.startsWith('rename from')
      || text.startsWith('rename to')
      || text.startsWith('copy from')
      || text.startsWith('copy to')
      || text.startsWith('+++ ')
      || text.startsWith('--- ')
    ) {
      lines.push({ kind: 'file', text, oldNumber: null, newNumber: null });
      continue;
    }
    const hunk = parseHunkHeader(text);
    if (hunk) {
      oldNumber = hunk.old;
      newNumber = hunk.next;
      lines.push({ kind: 'hunk', text, oldNumber: null, newNumber: null });
      continue;
    }
    if (text.startsWith('\\')) {
      lines.push({ kind: 'nonewline', text, oldNumber: null, newNumber: null });
      continue;
    }
    if (text.startsWith('+')) {
      lines.push({ kind: 'add', text, oldNumber: null, newNumber });
      newNumber += 1;
      continue;
    }
    if (text.startsWith('-')) {
      lines.push({ kind: 'del', text, oldNumber, newNumber: null });
      oldNumber += 1;
      continue;
    }
    lines.push({ kind: 'context', text, oldNumber, newNumber });
    oldNumber += 1;
    newNumber += 1;
  }
  // 补丁末尾换行会产生一个空串，去掉它；中间的真正空行（`" "`）已经带前缀，不受影响。
  if (lines.length > 0 && lines[lines.length - 1].text === '') lines.pop();
  return lines;
}

/** 增删行计数，用于变更列表的摘要行。 */
export function countChanges(rows: readonly ChangeRow[]): { staged: number; unstaged: number; untracked: number } {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const row of rows) {
    if (row.badge === '?') {
      untracked += 1;
      continue;
    }
    // 暂存列非空格即已暂存；工作区列非空格即未暂存。两列都有则同时计入。
    if (row.indexStatus !== ' ' && row.indexStatus !== '.') staged += 1;
    if (row.worktreeStatus !== ' ' && row.worktreeStatus !== '.') unstaged += 1;
  }
  return { staged, unstaged, untracked };
}

/** diff 的目标：文件路径与方向。 */
export type DiffTarget = { path: string; staged: boolean };

/** 该行是否有暂存区改动。 */
export function hasStaged(row: ChangeRow): boolean {
  return row.reviewable && row.indexStatus !== ' ' && row.indexStatus !== '.';
}

/** 该行是否有工作区改动。 */
export function hasUnstaged(row: ChangeRow): boolean {
  return row.reviewable && row.worktreeStatus !== ' ' && row.worktreeStatus !== '.';
}

/**
 * 打开该行时先看哪个方向。
 *
 * 工作区有改动就先看工作区（那是用户还没决定要不要提交的内容）；
 * 只有暂存改动时才直接看暂存区。两列都有时由界面的方向切换补齐。
 */
export function defaultStaged(row: ChangeRow): boolean {
  return !hasUnstaged(row) && hasStaged(row);
}

/**
 * 判断两个 diff 目标是否指向同一份补丁。
 * 用于切工作区或重复点击时避免发出等价请求。
 */
export function sameDiffTarget(left: DiffTarget | null, right: DiffTarget | null): boolean {
  return left !== null && right !== null && left.path === right.path && left.staged === right.staged;
}
