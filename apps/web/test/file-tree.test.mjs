import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  baseName,
  breadcrumbs,
  formatSize,
  joinPath,
  kindLabel,
  parentPath,
  searchNote,
  sortEntries,
} from '../src/file-tree.ts';

test('路径拼接与拆分：根目录用空串表示', () => {
  assert.equal(joinPath('', 'src'), 'src');
  assert.equal(joinPath('src', 'lib'), 'src/lib');
  assert.equal(parentPath('src/lib/a.ts'), 'src/lib');
  assert.equal(parentPath('a.ts'), '', '顶层文件的父目录是根');
  assert.equal(parentPath(''), '', '根的父目录仍是根');
  assert.equal(baseName(''), '');
  assert.equal(baseName('src/lib/a.ts'), 'a.ts');
});

test('面包屑从工作区根开始累积路径', () => {
  assert.deepEqual(breadcrumbs(''), [{ label: '工作区', path: '' }]);
  assert.deepEqual(breadcrumbs('src/lib'), [
    { label: '工作区', path: '' },
    { label: 'src', path: 'src' },
    { label: 'lib', path: 'src/lib' },
  ]);
});

test('目录在前、名称升序，且不改写入参', () => {
  const input = [
    { name: 'z.ts', kind: 'file' },
    { name: 'b', kind: 'directory' },
    { name: 'a.ts', kind: 'file' },
    { name: 'A', kind: 'directory' },
  ];
  const sorted = sortEntries(input);
  assert.deepEqual(sorted.map((entry) => entry.name), ['A', 'b', 'a.ts', 'z.ts']);
  assert.deepEqual(input.map((entry) => entry.name), ['z.ts', 'b', 'a.ts', 'A'], '不得原地排序');
});

test('文件大小文案：目录没有大小，单位到 MiB', () => {
  assert.equal(formatSize(null), '');
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(1023), '1023 B');
  assert.equal(formatSize(1024), '1.0 KiB');
  assert.equal(formatSize(2.5 * 1024 * 1024), '2.5 MiB');
});

test('搜索不完整时给出具体原因，完整时返回 null', () => {
  assert.equal(searchNote({ truncated: false, limitReached: 'none', skippedDirectories: 0, unreadableDirectories: 0 }), null);
  assert.equal(
    searchNote({ truncated: true, limitReached: 'results', skippedDirectories: 0, unreadableDirectories: 0 }),
    '结果不完整：命中数量达到上限。',
  );
  assert.equal(
    searchNote({ truncated: true, limitReached: 'time', skippedDirectories: 2, unreadableDirectories: 1 }),
    '结果不完整：搜索超时，跳过 2 个目录，1 个目录不可读。',
  );
  // 即使没有 truncated，被跳过的目录也要说明，否则用户会以为搜全了。
  assert.equal(
    searchNote({ truncated: false, limitReached: 'none', skippedDirectories: 1, unreadableDirectories: 0 }),
    '结果不完整：跳过 1 个目录。',
  );
});

test('条目类型说明覆盖全部 kind', () => {
  assert.deepEqual(
    ['file', 'directory', 'symlink', 'other'].map(kindLabel),
    ['文件', '目录', '链接', '特殊文件'],
  );
});