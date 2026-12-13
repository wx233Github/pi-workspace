/**
 * Inspector 变更面板的渲染测试。
 *
 * 只做静态渲染（无浏览器）：验证「全部条目都在」「徽标字母可见」「diff 行有增删底纹类」
 * 这些靠逻辑看不见、只能从输出标记里读到的行为。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FileBrowserPanel, GitChangesPanel, WorktreePanel, worktreeErrorMessage } from '../src/app.tsx';
import { countChanges, toChangeRows } from '../src/git-changes.ts';
import { WorkspaceApiError } from '../src/workspace-api.ts';

/** 最小 Git 状态帧。 */
function status(entries, overrides = {}) {
  return {
    repository: { branch: 'main', headOid: 'a'.repeat(40), detached: false },
    entries,
    truncated: false,
    ...overrides,
  };
}

/** 构造 Git 状态帧（与 render 用的默认值同构）。 */
function statusOf(entries, overrides = {}) {
  return {
    repository: { branch: 'main', headOid: 'a'.repeat(40), detached: false },
    entries,
    truncated: false,
    ...overrides,
  };
}

/** 以默认 props 渲染面板，只覆盖关心的字段。 */
function render(overrides = {}) {
  const gitStatus = overrides.status === undefined ? status([]) : overrides.status;
  const rows = gitStatus === null ? [] : toChangeRows(gitStatus.entries);
  return renderToStaticMarkup(createElement(GitChangesPanel, {
    hasWorkspace: true,
    status: gitStatus,
    rows,
    stats: countChanges(rows),
    loading: false,
    error: null,
    target: null,
    diff: null,
    diffLoading: false,
    diffError: null,
    onOpenDiff: () => {},
    onCloseDiff: () => {},
    onReload: () => {},
    recordedBranch: null,
    watchNote: null,
    commitMessage: '',
    commitPaths: new Set(),
    commitBusy: false,
    commitError: null,
    commitDone: null,
    branchName: '',
    branchBusy: false,
    branchError: null,
    branchDone: null,
    onCommitMessageChange: () => {},
    onTogglePath: () => {},
    onSelectAll: () => {},
    onClearPaths: () => {},
    onSubmitCommit: () => {},
    onBranchNameChange: () => {},
    onCreateBranch: () => {},
    onCheckoutBranch: () => {},
    ...overrides,
  }));
}

test('没有选中工作区时不渲染变更面板', () => {
  assert.equal(render({ hasWorkspace: false }), '');
});

test('Worktree 已存在与队列忙错误码映射到对应文案', () => {
  assert.equal(
    worktreeErrorMessage(new WorkspaceApiError(409, 'WORKTREE_PATH_EXISTS', 'Conflict')),
    '该目录已有工作树。',
  );
  assert.equal(
    worktreeErrorMessage(new WorkspaceApiError(429, 'WORKTREE_BUSY', 'Busy')),
    '这个仓库正在执行另一个写操作，稍后重试。',
  );
});

test('变更列表覆盖全部条目，徽标字母始终可见', () => {
  const html = render({
    status: status([
      { path: 'src/a.ts', indexStatus: 'M', worktreeStatus: '.', kind: 'changed' },
      { path: 'gone.ts', indexStatus: '.', worktreeStatus: 'D', kind: 'changed' },
      { path: 'notes.md', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' },
      { path: 'renamed.ts', indexStatus: 'R', worktreeStatus: '.', kind: 'renamed', originalPath: 'old.ts' },
    ]),
  });
  // 四条条目一条不少。
  assert.equal(html.match(/data-testid="git-entry"/g).length, 4);
  for (const badge of ['M', 'D', '?', 'R']) {
    assert.ok(html.includes(`>${badge}</span>`), `缺少徽标 ${badge}`);
  }
  assert.ok(html.includes('← old.ts'), '重命名要给出原路径');
  // a.ts 已暂存、renamed.ts 已暂存、gone.ts 未暂存、notes.md 未跟踪。
  assert.ok(html.includes('暂存 2 · 未暂存 1 · 未跟踪 1'), '摘要行要与条目一致');
});

test('未跟踪条目不给出会空转的点击，但仍出现在列表里', () => {
  const html = render({
    status: status([{ path: 'notes.md', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' }]),
  });
  assert.ok(html.includes('git-entry static'), '未跟踪条目应是非按钮');
  assert.ok(html.includes('notes.md'));
  assert.equal(html.includes('<button class="git-entry"'), false, '未跟踪条目不得渲染成按钮');
});

test('空仓库与无变更给出各自的说明，不显示空列表', () => {
  const clean = render({ status: status([]) });
  assert.ok(clean.includes('没有未提交的变更。'));

  const unborn = render({
    status: { repository: { branch: null, headOid: null, detached: false }, entries: [], truncated: false },
  });
  assert.ok(unborn.includes('尚无提交'), '无提交的仓库要说明，而不是显示空分支名');

  const detached = render({
    status: { repository: { branch: null, headOid: 'b'.repeat(40), detached: true }, entries: [], truncated: false },
  });
  assert.ok(detached.includes('分离 HEAD（bbbbbbb）'));
});

test('错误与截断各自可见，错误不吞掉分支信息以外的内容', () => {
  const failed = render({ status: null, error: '这个工作区不是 Git 仓库。' });
  assert.ok(failed.includes('这个工作区不是 Git 仓库。'));

  const truncated = render({
    status: status([{ path: 'a.ts', indexStatus: 'M', worktreeStatus: '.', kind: 'changed' }], { truncated: true }),
  });
  assert.ok(truncated.includes('变更条目超过上限'));
});

test('单文件 diff：增删行有各自底纹类，且带新旧行号', () => {
  const html = render({
    status: status([{ path: 'src/a.ts', indexStatus: 'M', worktreeStatus: 'M', kind: 'changed' }]),
    target: { path: 'src/a.ts', staged: false },
    diff: {
      path: 'src/a.ts',
      staged: false,
      binary: false,
      truncated: false,
      patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n keep\n-gone\n+added\n',
    },
  });
  assert.ok(html.includes('data-testid="git-diff"'));
  assert.ok(html.includes('diff-line add'));
  assert.ok(html.includes('diff-line del'));
  assert.ok(html.includes('diff-line hunk'));
  // 列表在 diff 视图下让位，不再重复渲染条目。
  assert.equal(html.includes('data-testid="git-entry"'), false);
  // 两列都有改动时给出方向切换。
  assert.ok(html.includes('aria-pressed="false"') && html.includes('aria-pressed="true"'));
});

test('二进制、截断与空补丁各自有明确文案', () => {
  const base = {
    status: status([{ path: 'logo.png', indexStatus: 'M', worktreeStatus: '.', kind: 'changed' }]),
    target: { path: 'logo.png', staged: false },
  };
  const binary = render({
    ...base,
    diff: { path: 'logo.png', staged: false, binary: true, truncated: false, patch: '' },
  });
  assert.ok(binary.includes('二进制文件，没有文本差异。'));

  const truncated = render({
    ...base,
    diff: { path: 'logo.png', staged: false, binary: false, truncated: true, patch: '+a\n' },
  });
  assert.ok(truncated.includes('补丁过大，已截断。'));

  const empty = render({
    ...base,
    diff: { path: 'logo.png', staged: false, binary: false, truncated: false, patch: '' },
  });
  assert.ok(empty.includes('工作区没有这个文件的改动。'));
});

/** 目录列举的最小合法帧。 */
function listingOf(entries, truncated = false) {
  return { entries, truncated };
}

/** 渲染文件面板。 */
function renderFiles(overrides = {}) {
  return renderToStaticMarkup(createElement(FileBrowserPanel, {
    hasWorkspace: true,
    dirPath: '',
    listing: listingOf([]),
    listingError: null,
    listingLoading: false,
    file: null,
    fileError: null,
    fileLoading: false,
    searchQuery: '',
    searchResult: null,
    searchError: null,
    searchLoading: false,
    onOpenDirectory: () => {},
    onOpenFile: () => {},
    onCloseFile: () => {},
    onSearchChange: () => {},
    ...overrides,
  }));
}

test('文件面板：目录在前、文件在后，符号链接不可点击', () => {
  const html = renderFiles({
    listing: listingOf([
      { name: 'z.txt', kind: 'file', size: 12 },
      { name: 'src', kind: 'directory', size: null },
      { name: 'link', kind: 'symlink', size: null },
    ]),
  });
  const rowNames = [...html.matchAll(/<span class="file-name"[^>]*>([^<]*)<\/span>/g)].map((match) => match[1]);
  assert.deepEqual(rowNames, ['src', 'link', 'z.txt'], '目录与链接排在文件前，并按名称升序');
  assert.ok(html.includes('file-row static'), '符号链接不得渲染成按钮');
  assert.equal(html.match(/data-testid="file-entry"/g).length, 3, '三个条目都要出现');
});

test('文件面板：根目录没有「上级」，子目录有面包屑与上级', () => {
  const root = renderFiles();
  assert.equal(root.includes('>..<'), false, '根目录不应给出上级');
  assert.ok(root.includes('工作区'));
  assert.ok(root.includes('这个目录是空的。'));

  const nested = renderFiles({ dirPath: 'src/lib' });
  assert.ok(nested.includes('>..<'));
  assert.ok(nested.includes('>src<') && nested.includes('>lib<'));
});

test('文件面板：读取内容、错误与搜索命中各有对应文案', () => {
  const file = renderFiles({
    file: { path: 'src/a.ts', text: 'export {};\n', size: 11 },
  });
  assert.ok(file.includes('data-testid="file-view"'));
  assert.ok(file.includes('src/a.ts'));
  assert.ok(file.includes('11 B'));

  const tooLarge = renderFiles({ fileError: '文件超过查看上限，请用本地编辑器打开。' });
  assert.ok(tooLarge.includes('文件超过查看上限'));
  assert.ok(tooLarge.includes('返回目录'));

  const searched = renderFiles({
    searchQuery: 'a',
    searchResult: {
      query: 'a',
      hits: [{ path: 'src/a.ts', kind: 'file', size: 11 }],
      truncated: false,
      limitReached: 'none',
      scannedNodes: 1,
      skippedDirectories: 0,
      unreadableDirectories: 0,
    },
  });
  assert.ok(searched.includes('data-testid="file-hit"'));
  assert.equal(searched.includes('data-testid="file-entry"'), false, '搜索态不再渲染目录列举');

  const empty = renderFiles({
    searchQuery: 'zzz',
    searchResult: {
      query: 'zzz', hits: [], truncated: false, limitReached: 'none',
      scannedNodes: 1, skippedDirectories: 0, unreadableDirectories: 0,
    },
  });
  assert.ok(empty.includes('没有匹配的文件名。'));
});

test('写操作：没有勾选路径或没有说明时提交按钮禁用', () => {
  const status = statusOf([{ path: 'src/a.ts', indexStatus: 'M', worktreeStatus: '.', kind: 'changed' }]);
  const empty = render({ status });
  assert.ok(empty.includes('data-testid="git-write"'));
  assert.ok(/data-testid="commit-submit"[^>]*disabled/.test(empty), '没有路径与说明时不得可点');

  const picked = render({ status, commitPaths: new Set(['src/a.ts']) });
  assert.ok(/data-testid="commit-submit"[^>]*disabled/.test(picked), '只有路径、没有说明仍禁用');

  const ready = render({ status, commitPaths: new Set(['src/a.ts']), commitMessage: 'feat: x' });
  assert.ok(!/data-testid="commit-submit"[^>]*disabled/.test(ready), '路径与说明齐备后可提交');
  assert.ok(ready.includes('提交 1 个路径'));

  const blank = render({ status, commitPaths: new Set(['src/a.ts']), commitMessage: '   ' });
  assert.ok(/data-testid="commit-submit"[^>]*disabled/.test(blank), '纯空白说明不得放行');
});

test('写操作失败必须留在屏幕上，并展示服务端 detail', () => {
  const html = render({
    status: statusOf([{ path: 'src/a.ts', indexStatus: 'M', worktreeStatus: '.', kind: 'changed' }]),
    commitError: {
      message: 'Git 拒绝了这次操作：可能有冲突、pre-commit 钩子拒绝，或所选路径没有可提交的改动。',
      detail: '索引里仍留着这些路径的意图登记（intent-to-add）：src/a.ts。它们此刻是空占位，下一次 add 会覆盖，请确认后再提交。',
    },
  });
  const feedback = html.match(/data-testid="commit-feedback"[\s\S]*?<\/div>/);
  assert.ok(feedback, '失败反馈区必须存在');
  assert.ok(feedback[0].includes('pre-commit'), '必须显示失败原因');
  assert.ok(feedback[0].includes('intent-to-add'), '必须显示服务端 detail');
  assert.ok(feedback[0].includes('role="status"'), '反馈区要可被读屏播报');
});

test('写操作成功给出行内确认，且不与失败同时出现', () => {
  const done = render({ status: statusOf([]), commitDone: '已提交 abc1234：feat: x（2 个文件）' });
  const feedback = done.match(/data-testid="commit-feedback"[\s\S]*?<\/div>/);
  assert.ok(feedback[0].includes('已提交 abc1234'));
  assert.equal(feedback[0].includes('inline-error'), false);
});

test('分支：输入为空禁用新建；记录分支与当前分支不同时才给切换入口', () => {
  const status = statusOf([]);
  const emptyName = render({ status });
  assert.ok(/data-testid="branch-create"[^>]*disabled/.test(emptyName));

  const named = render({ status, branchName: 'feat/x', recordedBranch: 'feature' });
  assert.ok(!/data-testid="branch-create"[^>]*disabled/.test(named));
  assert.ok(named.includes('data-testid="branch-switch"'), '记录分支 feature 与当前 main 不同，应给切换入口');

  const sameBranch = render({
    status: { repository: { branch: 'feature', headOid: 'a'.repeat(40), detached: false }, entries: [], truncated: false },
    recordedBranch: 'feature',
  });
  assert.equal(sameBranch.includes('data-testid="branch-switch"'), false, '已在该分支时不重复给出切换');
});


/** 构造一条工作树记录。 */
function worktree(overrides = {}) {
  return {
    workspaceId: 'wt-1',
    projectId: 'p1',
    name: 'feat-one',
    branch: 'feat/one',
    kind: 'worktree',
    headOid: 'b'.repeat(40),
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/** 渲染工作树面板。 */
function renderWorktrees(overrides = {}) {
  return renderToStaticMarkup(createElement(WorktreePanel, {
    hasProject: true,
    items: [],
    loading: false,
    error: null,
    busy: false,
    done: null,
    branch: '',
    name: '',
    pending: null,
    onBranchChange: () => {},
    onNameChange: () => {},
    onCreate: () => {},
    onRequestRemove: () => {},
    onCancelRemove: () => {},
    onConfirmRemove: () => {},
    ...overrides,
  }));
}

test('工作树：列举展示名称、分支与短 oid；没有项目时不渲染', () => {
  assert.equal(renderWorktrees({ hasProject: false }), '');

  const html = renderWorktrees({ items: [worktree(), worktree({ workspaceId: 'wt-2', name: 'empty', headOid: null })] });
  assert.ok(html.includes('feat-one') && html.includes('feat/one'));
  assert.ok(html.includes('bbbbbbb'), '短 oid 便于辨认');
  assert.ok(html.includes('尚无提交'), '没有提交的工作树要说明');
  assert.ok(html.includes('2 个'));

  const empty = renderWorktrees({ items: [] });
  assert.ok(empty.includes('还没有经本应用登记的工作树。'));
});

test('工作树：删除必须经二次确认，未确认前不出现确认按钮', () => {
  const items = [worktree()];
  const idle = renderWorktrees({ items });
  assert.ok(idle.includes('data-testid="worktree-remove"'));
  assert.equal(idle.includes('data-testid="worktree-confirm-remove"'), false, '未点删除前不得出现确认按钮');

  const pending = renderWorktrees({ items, pending: items[0] });
  const confirm = pending.match(/data-testid="worktree-confirm"[\s\S]*?<\/div>/);
  assert.ok(confirm, '确认区必须出现');
  assert.ok(confirm[0].includes('feat-one') && confirm[0].includes('feat/one'), '确认区要摊开目录与分支');
  assert.ok(confirm[0].includes('不可撤销'));
  assert.ok(pending.includes('data-testid="worktree-confirm-remove"'));
});

test('工作树：删除错误必须留在屏幕上（脏树/占用各有说明）', () => {
  const dirty = renderWorktrees({
    items: [worktree()],
    error: { message: '这个工作树还有未提交的改动，已拒绝删除。先提交或清理改动再试。', detail: null },
  });
  assert.ok(dirty.includes('未提交的改动'));

  const inUse = renderWorktrees({
    items: [worktree()],
    error: { message: '这个工作树仍有关联会话，已拒绝删除。先关闭或移除那些会话。', detail: 'worktree:feat-one' },
  });
  assert.ok(inUse.includes('仍有关联会话'));
  assert.ok(inUse.includes('worktree:feat-one'), '无法解析的 detail 原样展示');
});

test('工作树：分支名为空禁用创建，忙碌时全部写控件禁用', () => {
  const empty = renderWorktrees({ items: [] });
  assert.ok(/data-testid="worktree-create"[^>]*disabled/.test(empty));

  const named = renderWorktrees({ items: [], branch: 'feat/two' });
  assert.ok(!/data-testid="worktree-create"[^>]*disabled/.test(named));

  const busy = renderWorktrees({ items: [worktree()], branch: 'feat/two', busy: true, pending: worktree() });
  assert.ok(/data-testid="worktree-create"[^>]*disabled/.test(busy));
  assert.ok(/data-testid="worktree-remove"[^>]*disabled/.test(busy));
  assert.ok(/data-testid="worktree-confirm-remove"[^>]*disabled/.test(busy));
});

test('监听降级提示只在非正常状态出现', () => {
  const live = render({ status: statusOf([]), watchNote: null });
  assert.equal(live.includes('data-testid="watch-note"'), false);

  const recovering = render({ status: statusOf([]), watchNote: '监听已中断，正在恢复（第 2 次）。' });
  assert.ok(recovering.includes('监听已中断，正在恢复（第 2 次）。'));
});

test('分支：输入与当前不同的名字时出现「切换到此分支」，相同或为空时不出现', () => {
  const status = statusOf([]);
  // 与当前分支同名：没有可切换的目标。
  assert.equal(render({ status, branchName: 'main' }).includes('data-testid="branch-switch-input"'), false);
  // 空输入。
  assert.equal(render({ status, branchName: '   ' }).includes('data-testid="branch-switch-input"'), false);
  // 不同名字：出现，且忙碌时禁用。
  const other = render({ status, branchName: 'feat/x' });
  assert.ok(other.includes('data-testid="branch-switch-input"'));
  assert.ok(!/data-testid="branch-switch-input"[^>]*disabled/.test(other));
  const busy = render({ status, branchName: 'feat/x', branchBusy: true });
  assert.ok(/data-testid="branch-switch-input"[^>]*disabled/.test(busy));
});
