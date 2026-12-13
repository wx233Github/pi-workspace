import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  countChanges,
  defaultStaged,
  hasStaged,
  hasUnstaged,
  sameDiffTarget,
  toChangeRows,
  toDiffLines,
} from '../src/git-changes.ts';

/** 构造一条状态条目。 */
function entry(overrides) {
  return {
    path: 'src/a.ts',
    indexStatus: '.',
    worktreeStatus: 'M',
    kind: 'changed',
    ...overrides,
  };
}

test('变更列表覆盖全部条目，不合并、不丢弃', () => {
  const rows = toChangeRows([
    entry({ path: 'a.ts', indexStatus: 'M', worktreeStatus: '.' }),
    entry({ path: 'b.ts', indexStatus: '.', worktreeStatus: 'D' }),
    entry({ path: 'notes.md', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' }),
    entry({ path: 'new/', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' }),
    entry({ path: 'c.ts', indexStatus: 'R', worktreeStatus: '.', kind: 'renamed', originalPath: 'old-c.ts' }),
    entry({ path: 'conflict.ts', indexStatus: 'U', worktreeStatus: 'U', kind: 'unmerged' }),
  ]);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map((row) => row.badge), ['M', 'D', '?', '?', 'R', 'U']);
  assert.deepEqual(rows.map((row) => row.path), [
    'a.ts', 'b.ts', 'notes.md', 'new/', 'c.ts', 'conflict.ts',
  ]);
  assert.equal(rows[4].originalPath, 'old-c.ts');
});

test('折叠的未跟踪目录不可单文件审查，其余条目可审查', () => {
  const rows = toChangeRows([
    entry({ path: 'dist/', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' }),
    entry({ path: 'src/a.ts' }),
  ]);
  assert.equal(rows[0].reviewable, false, '折叠目录没有单文件 diff');
  assert.equal(rows[1].reviewable, true);
});

test('提供逐文件清单时，折叠目录带上它下面的真实文件', () => {
  const rows = toChangeRows(
    [entry({ path: 'dist/', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' })],
    ['dist/a.js', 'dist/b.js', 'other.txt'],
  );
  assert.deepEqual(rows[0].paths, ['dist/a.js', 'dist/b.js']);
  assert.equal(rows[0].reviewable, false);
});

test('徽标字母先于颜色，未知组合回落为 M', () => {
  const rows = toChangeRows([
    entry({ indexStatus: 'A', worktreeStatus: '.' }),
    entry({ indexStatus: '.', worktreeStatus: 'A' }),
    entry({ indexStatus: 'M', worktreeStatus: ' ' }),
    entry({ indexStatus: 'X', worktreeStatus: 'Y' }),
  ]);
  assert.deepEqual(rows.map((row) => row.badge), ['A', 'A', 'M', 'M']);
  // 悬空引用回归：徽标与色调必须都是已定义的字符串。
  for (const row of rows) {
    assert.equal(typeof row.badge, 'string');
    assert.ok(['ok', 'warn', 'bad', 'muted'].includes(row.tone));
  }
});

test('暂存/未暂存/未跟踪计数互不覆盖，两侧都有时同时计入', () => {
  const stats = countChanges(toChangeRows([
    entry({ indexStatus: 'M', worktreeStatus: 'M' }),
    entry({ indexStatus: 'M', worktreeStatus: '.' }),
    entry({ indexStatus: '.', worktreeStatus: 'M' }),
    entry({ indexStatus: '?', worktreeStatus: '?', kind: 'untracked' }),
  ]));
  assert.deepEqual(stats, { staged: 2, unstaged: 2, untracked: 1 });
});

test('diff 行带行列号，元信息行不带', () => {
  const lines = toDiffLines([
    'diff --git a/a.ts b/a.ts',
    'index 111..222 100644',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,2 +1,3 @@',
    ' keep',
    '-gone',
    '+added',
    '+more',
    ' tail',
    '',
  ].join('\n'));

  assert.deepEqual(lines.map((line) => line.kind), [
    'file', 'file', 'file', 'file', 'hunk', 'context', 'del', 'add', 'add', 'context',
  ]);
  const context = lines[5];
  assert.deepEqual([context.oldNumber, context.newNumber], [1, 1]);
  const removed = lines[6];
  assert.deepEqual([removed.oldNumber, removed.newNumber], [2, null]);
  const added = lines[7];
  assert.deepEqual([added.oldNumber, added.newNumber], [null, 2]);
  const last = lines[9];
  // 删除行推进旧行号但不推进新行号：删掉第 2 行后，` tail` 是旧 3 / 新 4。
  assert.deepEqual([last.oldNumber, last.newNumber], [3, 4]);
});

test('空补丁不产出任何行；No newline 标记单独成行', () => {
  assert.deepEqual(toDiffLines(''), []);
  const lines = toDiffLines('@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+a');
  assert.deepEqual(lines.map((line) => line.kind), ['hunk', 'del', 'nonewline', 'add']);
});

test('diff 目标相等性：路径与方向都相同才算同一份补丁', () => {
  assert.equal(sameDiffTarget({ path: 'a.ts', staged: false }, { path: 'a.ts', staged: false }), true);
  assert.equal(sameDiffTarget({ path: 'a.ts', staged: false }, { path: 'a.ts', staged: true }), false);
  assert.equal(sameDiffTarget({ path: 'a.ts', staged: false }, { path: 'b.ts', staged: false }), false);
  assert.equal(sameDiffTarget(null, { path: 'a.ts', staged: false }), false);
});

test('未跟踪文件不可单文件审查，已跟踪文件按方向可审查', () => {
  const rows = toChangeRows([
    entry({ path: 'notes.md', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' }),
    entry({ path: 'src/a.ts', indexStatus: 'M', worktreeStatus: 'M' }),
  ]);
  assert.equal(rows[0].reviewable, false, '未跟踪文件没有基线可比');
  assert.equal(rows[1].reviewable, true);
});

test('默认方向：工作区有改动先看工作区，只有暂存改动才看暂存区', () => {
  const [both, stagedOnly, worktreeOnly] = toChangeRows([
    entry({ indexStatus: 'M', worktreeStatus: 'M' }),
    entry({ indexStatus: 'M', worktreeStatus: '.' }),
    entry({ indexStatus: '.', worktreeStatus: 'M' }),
  ]);
  assert.equal(defaultStaged(both), false);
  assert.equal(defaultStaged(stagedOnly), true);
  assert.equal(defaultStaged(worktreeOnly), false);
  assert.deepEqual(
    [hasStaged(both), hasUnstaged(both), hasStaged(stagedOnly), hasUnstaged(stagedOnly)],
    [true, true, true, false],
  );
});
