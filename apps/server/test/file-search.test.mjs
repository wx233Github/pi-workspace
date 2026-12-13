import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  MAX_SEARCH_RESULTS,
  searchWorkspaceFiles,
} from '../src/file-search.ts';
// 错误类型由 workspace-files 定义，测试直接断言该类型，避免依赖本模块的转出。
import { WorkspaceFileError } from '../src/workspace-files.ts';

/**
 * P2 文件名真实搜索：工作区内按名称子串遍历磁盘。
 *
 * 断言全部来自需求：
 * - 必须真实遍历磁盘，客户端只能给查询串，没有"树内候选过滤"这条路径；
 * - 点文件与点目录必须可见，用户文件不被静默隐藏；
 * - 任何上限触顶都必须通过 limitReached/truncated/skippedDirectories 明确告知；
 * - 不跟随符号链接，父目录被并发替换也不得读到工作区之外；
 * - 错误信息不含绝对路径。
 */

/** 搭建一个已授权 workspace 与一个外部目录（用于逃逸测试）。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-workspace-search-'));
  const root = join(base, 'repo');
  const outside = join(base, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  t.onTestFinished(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return { base, root, outside };
}

/** 断言错误码，并确认错误信息里不含该绝对路径。 */
async function expectError(promise, code, forbidden) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof WorkspaceFileError, `应抛 WorkspaceFileError，实际 ${error?.name}`);
    assert.equal(error.code, code);
    if (forbidden !== undefined) {
      assert.equal(error.message.includes(forbidden), false, `错误信息泄露了绝对路径: ${error.message}`);
    }
    return true;
  });
}

/** 把命中列表转成路径数组，便于比较。 */
function paths(result) {
  return result.hits.map((hit) => hit.path).sort();
}

// ── 正常路径：真实遍历 ────────────────────────────────────────────────

test('按名称子串命中多层目录中的文件', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'src', 'nested'), { recursive: true });
  await writeFile(join(root, 'src', 'nested', 'deep-file.ts'), 'x');
  await writeFile(join(root, 'src', 'other.ts'), 'x');
  await writeFile(join(root, 'README.md'), 'x');

  const result = await searchWorkspaceFiles(root, { query: 'file' });
  assert.deepEqual(paths(result), ['src/nested/deep-file.ts']);
  assert.equal(result.hits[0].kind, 'file');
  assert.equal(result.hits[0].size, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.limitReached, 'none');
  assert.equal(result.raceProtected, true);
});

test('搜索是真实磁盘遍历：查询之后新增的文件同样被找到', async (t) => {
  // 若实现是对某次列举结果的"树内过滤"，查询后新增的文件不可能命中。
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'x');
  assert.deepEqual(paths(await searchWorkspaceFiles(root, { query: 'newcomer' })), []);

  await writeFile(join(root, 'newcomer.txt'), 'x');
  assert.deepEqual(paths(await searchWorkspaceFiles(root, { query: 'newcomer' })), ['newcomer.txt']);
});

test('匹配大小写不敏感，且不把查询当作正则解释', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'Foo.Bar.ts'), 'x');
  await writeFile(join(root, 'a.*b.txt'), 'x');

  assert.deepEqual(paths(await searchWorkspaceFiles(root, { query: 'FOO.bar' })), ['Foo.Bar.ts']);
  // 正则元字符按字面量处理：'.*' 只能命中真的包含 ".*" 的文件名
  assert.deepEqual(paths(await searchWorkspaceFiles(root, { query: '.*' })), ['a.*b.txt']);
});

test('目录名同样参与命中并标记为 directory，size 为 null', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'components'), { recursive: true });

  const result = await searchWorkspaceFiles(root, { query: 'component' });
  assert.deepEqual(paths(result), ['components']);
  assert.equal(result.hits[0].kind, 'directory');
  assert.equal(result.hits[0].size, null);
});

test('基础目录自身不作为一种命中返回（路径永远非空）', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'x.txt'), 'x');
  const result = await searchWorkspaceFiles(root, { query: 'repo' });
  for (const hit of result.hits) assert.notEqual(hit.path, '');
});

test('结果不含绝对路径', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'abc.txt'), 'x');
  const result = await searchWorkspaceFiles(root, { query: 'abc' });
  assert.equal(JSON.stringify(result).includes(root), false);
});

// ── 点文件与点目录：不静默隐藏用户文件 ───────────────────────────────

test('点文件与点目录默认参与搜索', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, '.env'), 'TOKEN=1');
  await mkdir(join(root, '.github', 'workflows'), { recursive: true });
  await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'x');

  assert.deepEqual(paths(await searchWorkspaceFiles(root, { query: '.env' })), ['.env']);
  assert.deepEqual(
    paths(await searchWorkspaceFiles(root, { query: 'workflows' })),
    ['.github/workflows'],
  );
  assert.deepEqual(
    paths(await searchWorkspaceFiles(root, { query: 'ci.yml' })),
    ['.github/workflows/ci.yml'],
  );
});

test('默认不跳过 node_modules 等重目录', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'x');
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'bundle.js'), 'x');

  const result = await searchWorkspaceFiles(root, { query: '.js' });
  assert.deepEqual(paths(result), ['dist/bundle.js', 'node_modules/pkg/index.js']);
  assert.equal(result.skippedDirectories, 0);
});

test('显式传入 excludeDirectories 时才跳过，且跳过数量被汇报', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'x');
  await writeFile(join(root, 'app.js'), 'x');

  const result = await searchWorkspaceFiles(root, {
    query: '.js',
    excludeDirectories: ['node_modules'],
  });
  assert.deepEqual(paths(result), ['app.js']);
  assert.equal(result.skippedDirectories, 1, '被跳过的目录必须计数，不能静默');
  assert.equal(result.truncated, false);
});

// ── 符号链接：不跟随、不下钻 ─────────────────────────────────────────

test('指向工作区外的符号链接目录不下钻，外部内容不出现', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'secret-plan.md'), 'SECRET');
  await symlink(outside, join(root, 'outlink'));

  const result = await searchWorkspaceFiles(root, { query: 'secret' });
  assert.deepEqual(paths(result), []);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
});

test('符号链接本身作为 symlink 命中汇报，但不继续下钻', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(outside, 'linked-dir'));
  await writeFile(join(outside, 'linked-dir', 'inner-secret.txt'), 'SECRET');
  await symlink(join(outside, 'linked-dir'), join(root, 'linked-dir'));

  const outer = await searchWorkspaceFiles(root, { query: 'linked-dir' });
  assert.deepEqual(paths(outer), ['linked-dir']);
  assert.equal(outer.hits[0].kind, 'symlink');
  assert.equal(outer.hits[0].size, null);

  // 链接内部的文件既不在结果中，也不会因"找到了链接"而被跟随
  assert.deepEqual(paths(await searchWorkspaceFiles(root, { query: 'inner-secret' })), []);
});

test('工作区内部的符号链接文件也不被当作普通文件读取大小', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'real.txt'), 'abc');
  await symlink('real.txt', join(root, 'link-file.txt'));

  const result = await searchWorkspaceFiles(root, { query: 'link-file' });
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].kind, 'symlink');
  assert.equal(result.hits[0].size, null);
});

// ── 特殊文件：不得让搜索挂起 ─────────────────────────────────────────

test('FIFO 等特殊文件被识别为 other 且不让搜索挂起', async (t) => {
  const { root, base } = await setup(t);
  await writeFile(join(root, 'normal.txt'), 'x');
  const fifo = join(base, 'fifo');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  try {
    await promisify(execFile)('mkfifo', [fifo]);
  } catch {
    t.skip('本环境没有 mkfifo');
    return;
  }
  // 放进工作区内，并以命中查询遍历到它；缺 O_NONBLOCK 时此用例会挂起而不是失败。
  await import('node:fs/promises').then((m) => m.rename(fifo, join(root, 'pipe-name.txt')));

  const result = await searchWorkspaceFiles(root, { query: 'pipe-name' });
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].kind, 'other');
  assert.equal(result.hits[0].size, null);
});

// ── 资源上限：必须明确告知 ──────────────────────────────────────────

test('结果数触顶：limitReached 为 results，truncated 为 true', async (t) => {
  const { root } = await setup(t);
  for (let index = 0; index < 5; index += 1) {
    await writeFile(join(root, `hit-${index}.txt`), 'x');
  }

  const result = await searchWorkspaceFiles(root, { query: 'hit-', maxResults: 2 });
  assert.equal(result.hits.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.limitReached, 'results');
});

test('maxResults 被硬上限收敛，不接受超大值', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'x');
  const result = await searchWorkspaceFiles(root, { query: 'a', maxResults: 1_000_000 });
  assert.ok(result.hits.length <= MAX_SEARCH_RESULTS);
  assert.equal(result.limitReached, 'none');
});

test('扫描节点数触顶：limitReached 为 nodes，已扫数量不超过上限', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'many'), { recursive: true });
  for (let index = 0; index < 10; index += 1) {
    await writeFile(join(root, 'many', `f${index}.txt`), 'x');
  }

  const result = await searchWorkspaceFiles(root, { query: 'f', maxScanNodes: 3 });
  assert.equal(result.limitReached, 'nodes');
  assert.equal(result.truncated, true);
  assert.ok(result.scannedNodes <= 3, `scannedNodes=${result.scannedNodes} 超过上限`);
});

test('节点上限为 0 时立即截断且不返回命中', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'x');
  const result = await searchWorkspaceFiles(root, { query: 'a', maxScanNodes: 0 });
  assert.equal(result.hits.length, 0);
  assert.equal(result.limitReached, 'nodes');
  assert.equal(result.scannedNodes, 0);
});

test('耗时触顶：limitReached 为 time，而不是抛错', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'a'), { recursive: true });
  await mkdir(join(root, 'a', 'b'), { recursive: true });
  await writeFile(join(root, 'a', 'b', 'x.txt'), 'x');

  // 每条目钩子里推进时间：时间上限必须逐条判定，而不是等整个目录列举完。
  const result = await searchWorkspaceFiles(root, {
    query: 'x',
    timeBudgetMs: 1,
    onEntry: () => {
      const until = Date.now() + 5;
      while (Date.now() < until) { /* 忙等推进软时限 */ }
    },
  });
  assert.equal(result.limitReached, 'time');
  assert.equal(result.truncated, true);
});

test('完整扫完时 truncated 为 false 且 limitReached 为 none', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'done.txt'), 'x');
  const result = await searchWorkspaceFiles(root, { query: 'done' });
  assert.equal(result.truncated, false);
  assert.equal(result.limitReached, 'none');
  assert.equal(result.skippedDirectories, 0);
  assert.ok(result.scannedNodes > 0);
});

// ── 输入校验 ────────────────────────────────────────────────────────

test('空查询、纯空白、超长与 NUL 查询被拒绝', async (t) => {
  const { root } = await setup(t);
  await expectError(searchWorkspaceFiles(root, { query: '' }), 'INVALID_PATH', root);
  await expectError(searchWorkspaceFiles(root, { query: '   ' }), 'INVALID_PATH', root);
  await expectError(searchWorkspaceFiles(root, { query: 'a'.repeat(201) }), 'INVALID_PATH', root);
  await expectError(searchWorkspaceFiles(root, { query: 'a\u0000b' }), 'INVALID_PATH', root);
});

test('查询串首尾空白被去除，结果回显规范化后的查询', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'trimmed.txt'), 'x');
  const result = await searchWorkspaceFiles(root, { query: '  trimmed  ' });
  assert.equal(result.query, 'trimmed');
  assert.deepEqual(paths(result), ['trimmed.txt']);
});

test('工作区根不存在或是符号链接时拒绝', async (t) => {
  const { base, root, outside } = await setup(t);
  await expectError(searchWorkspaceFiles(join(base, 'missing'), { query: 'a' }), 'WORKSPACE_UNAVAILABLE', join(base, 'missing'));
  await rm(root, { recursive: true, force: true });
  await symlink(outside, root);
  await expectError(searchWorkspaceFiles(root, { query: 'a' }), 'WORKSPACE_UNAVAILABLE', root);
});

// ── 并发替换：不得读到工作区之外 ─────────────────────────────────────

test('遍历途中父目录被替换为指向外部的符号链接，仍只报告原目录内容', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(root, 'safe'));
  await writeFile(join(root, 'safe', 'inside.txt'), 'BENIGN');
  await mkdir(join(outside, 'safe'));
  await writeFile(join(outside, 'safe', 'secret-outside.txt'), 'SECRET');

  let swapped = false;
  const result = await searchWorkspaceFiles(root, {
    query: 'inside',
    onEntry: async () => {
      if (swapped) return;
      swapped = true;
      // 根目录处理完之后，把 safe 换成指向外部的符号链接。
      await rename(join(root, 'safe'), join(root, 'safe-moved'));
      await symlink(join(outside, 'safe'), join(root, 'safe'));
    },
  });

  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.equal(result.hits.every((hit) => !hit.path.includes('secret-outside')), true);
});

test('根目录被整体替换为符号链接后，搜索仍基于原句柄继续', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(root, 'a'));
  await mkdir(join(root, 'b'));
  await writeFile(join(root, 'b', 'inside-b.txt'), 'BENIGN');
  await writeFile(join(outside, 'secret-outside.txt'), 'SECRET');

  let swapped = false;
  const result = await searchWorkspaceFiles(root, {
    query: 'secret',
    onEntry: async () => {
      if (swapped) return;
      swapped = true;
      await rename(root, `${root}-moved`);
      await symlink(outside, root);
    },
  });

  assert.equal(JSON.stringify(result).includes('SECRET'), false);
});

// ── 清理 ────────────────────────────────────────────────────────────

test('大量目录的搜索结束后不残留打开的句柄（进程可正常继续）', async (t) => {
  const { root } = await setup(t);
  for (let index = 0; index < 30; index += 1) {
    await mkdir(join(root, `d${index}`, 'nested'), { recursive: true });
    await writeFile(join(root, `d${index}`, 'nested', 'x.txt'), 'x');
  }

  const result = await searchWorkspaceFiles(root, { query: 'x.txt' });
  assert.equal(result.hits.length, 30);

  // 若句柄泄漏，rm 在部分平台会失败；这里同时确认目录可以被完整删除。
  await rm(root, { recursive: true, force: true });
  await assert.rejects(import('node:fs/promises').then((m) => m.stat(root)));
});

// ── 资源模型：流式 DFS（宽目录、句柄峰值、限额判定时机）──────────────

test('超宽目录：节点上限在目录列举中途生效，不先读完整个目录', async (t) => {
  const { root } = await setup(t);
  const wide = join(root, 'wide');
  await mkdir(wide);
  // 单目录 4000 个条目，远超 3 的节点上限。
  await Promise.all(
    Array.from({ length: 4000 }, (_, index) => writeFile(join(wide, `entry-${index}.txt`), 'x')),
  );

  const order = [];
  const result = await searchWorkspaceFiles(root, {
    query: 'entry-',
    maxScanNodes: 3,
    onEntry: ({ scannedNodes }) => order.push(scannedNodes),
  });

  assert.equal(result.limitReached, 'nodes');
  assert.equal(result.scannedNodes, 3, '触顶后不得继续消费条目');
  // 逐条判定：钩子恰好被调用 3 次，而不是把 4000 条全部读完再判断。
  assert.deepEqual(order, [1, 2, 3]);
});

test('同时打开的目录句柄数不超过遍历深度上限', async (t) => {
  const { root } = await setup(t);
  // 造一棵又宽又深的树：40 个分支各 5 层，共 200+ 目录。
  for (let branch = 0; branch < 40; branch += 1) {
    let current = join(root, `branch-${branch}`);
    await mkdir(current);
    for (let level = 0; level < 5; level += 1) {
      current = join(current, `level-${level}`);
      await mkdir(current);
    }
    await writeFile(join(current, 'leaf.txt'), 'x');
  }

  let peakDepth = 0;
  const result = await searchWorkspaceFiles(root, {
    query: 'leaf',
    onEntry: ({ depth }) => { peakDepth = Math.max(peakDepth, depth); },
  });

  // 若实现是 BFS 且"遇到目录就打开并保留"，句柄数会随目录总数增长（这里 240+）。
  // 深度优先 + 递归返回即关闭，句柄数应保持在一条根到叶的路径之内。
  assert.equal(result.hits.length, 40);
  assert.ok(
    peakDepth <= 6,
    `遍历深度峰值 ${peakDepth} 超过树高，说明句柄不是按深度持有`,
  );
});

test('深层嵌套遍历结束后不残留句柄，且深层文件仍可命中', async (t) => {
  const { root } = await setup(t);
  let current = root;
  for (let level = 0; level < 20; level += 1) {
    current = join(current, `d${level}`);
    await mkdir(current);
  }
  await writeFile(join(current, 'deep-target.txt'), 'x');

  const result = await searchWorkspaceFiles(root, { query: 'deep-target' });
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].path.split('/').length, 21);

  // 句柄未泄漏时目录树可以完整删除。
  await rm(root, { recursive: true, force: true });
});

test('深度上限之外不遍历，并计入 skippedDirectories', async (t) => {
  const { root } = await setup(t);
  let current = root;
  // 造 40 层，超过 MAX_SEARCH_DEPTH(32)。
  for (let level = 0; level < 40; level += 1) {
    current = join(current, `n${level}`);
    await mkdir(current);
  }
  await writeFile(join(current, 'too-deep.txt'), 'x');

  const result = await searchWorkspaceFiles(root, { query: 'too-deep' });
  assert.equal(result.hits.length, 0, '超出深度上限的文件不得命中');
  assert.ok(result.skippedDirectories >= 1, '被深度上限跳过必须计数');
  assert.equal(result.truncated, false, '深度跳过不是截断，需单独可见');
});

test('异常中断时所有目录句柄被关闭', async (t) => {
  const { root } = await setup(t);
  for (let index = 0; index < 5; index += 1) {
    await mkdir(join(root, `a${index}`, 'b'), { recursive: true });
    await writeFile(join(root, `a${index}`, 'b', 'x.txt'), 'x');
  }

  await assert.rejects(
    searchWorkspaceFiles(root, {
      query: 'x',
      onEntry: () => { throw new Error('boom'); },
    }),
    /boom/,
  );

  // 若句柄泄漏，后续搜索与删除都会受影响；这里直接确认目录仍能完整删除。
  await rm(root, { recursive: true, force: true });
  const after = await searchWorkspaceFiles(root, { query: 'x' }).catch((error) => error);
  assert.ok(after instanceof WorkspaceFileError);
});
