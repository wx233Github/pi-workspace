import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  listDirectory,
  readFileContent,
  openDirectoryStrict,
  openRootDirectory,
  createDirectoryStrict,
  probeFdRelativeSupport,
  resetFdRelativeProbeForTests,
  WorkspaceFileError,
} from '../src/workspace-files.ts';

/**
 * P2 文件只读切片：目录列举与文件内容读取。
 *
 * 断言全部来自需求：路径穿越与越权必须拒绝、符号链接与并发替换不得逃逸、
 * 特殊文件拒绝、响应大小受限、错误信息不含绝对路径。
 */

/** 搭建一个已授权 workspace 与一个外部目录（用于逃逸测试）。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-workspace-files-'));
  const root = join(base, 'repo');
  const outside = join(base, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  t.onTestFinished(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return { base, root, outside };
}

/** 断言错误码，并确认错误信息里不含该绝对路径（不泄露本机路径）。 */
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

// ── 目录列举：正常路径 ────────────────────────────────────────────────

test('列举工作区根目录，返回条目名称与类型', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'hello');
  await mkdir(join(root, 'sub'));

  const { entries } = await listDirectory(root, '');
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('a.txt').kind, 'file');
  assert.equal(byName.get('a.txt').size, 5);
  assert.equal(byName.get('sub').kind, 'directory');
  // 不返回绝对路径
  assert.equal(JSON.stringify(entries).includes(root), false);
});

test('列举子目录', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', 'inner.txt'), 'x');

  const { entries } = await listDirectory(root, 'sub');
  assert.deepEqual(entries.map((entry) => entry.name), ['inner.txt']);
});

test('不静默隐藏 node_modules 或其它用户数据', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'node_modules'));
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.env'), 'TOKEN=1');

  const names = (await listDirectory(root, '')).entries.map((entry) => entry.name).sort();
  assert.deepEqual(names, ['.env', '.git', 'node_modules']);
});

test('目录列举按名称排序，结果稳定', async (t) => {
  const { root } = await setup(t);
  for (const name of ['c.txt', 'a.txt', 'b.txt']) await writeFile(join(root, name), '');
  assert.deepEqual((await listDirectory(root, '')).entries.map((e) => e.name), ['a.txt', 'b.txt', 'c.txt']);
});

// ── 目录列举：边界与拒绝 ─────────────────────────────────────────────

test('列举不存在的目录返回 RESOURCE_NOT_FOUND', async (t) => {
  const { root } = await setup(t);
  await expectError(listDirectory(root, 'missing'), 'RESOURCE_NOT_FOUND', root);
});

test('列举普通文件而不是目录时拒绝', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'x');
  await expectError(listDirectory(root, 'a.txt'), 'NOT_A_DIRECTORY', root);
});

// ── 路径穿越 ─────────────────────────────────────────────────────────

test('拒绝 .. 路径穿越', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  await expectError(readFileContent(root, '../outside/secret.txt'), 'INVALID_PATH', root);
  await expectError(readFileContent(root, 'sub/../../outside/secret.txt'), 'INVALID_PATH', root);
  await expectError(listDirectory(root, '..'), 'INVALID_PATH', root);
});

test('拒绝绝对路径与 NUL 字节', async (t) => {
  const { root, outside } = await setup(t);
  await expectError(readFileContent(root, join(outside, 'secret.txt')), 'INVALID_PATH', root);
  await expectError(readFileContent(root, '/etc/passwd'), 'INVALID_PATH');
  await expectError(readFileContent(root, 'a\u0000b'), 'INVALID_PATH', root);
});

// ── 符号链接：中间分量与最后分量都必须拦住 ───────────────────────────

test('拒绝指向工作区外的符号链接目录（中间分量）', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  await symlink(outside, join(root, 'escape'));

  // 直接读文件：父目录是符号链接
  await expectError(readFileContent(root, 'escape/secret.txt'), 'PATH_ESCAPE', root);
  // 列举：目录本身是符号链接
  await expectError(listDirectory(root, 'escape'), 'PATH_ESCAPE', root);
});

test('拒绝指向工作区外的符号链接文件（最后分量）', async (t) => {
  const { root, outside } = await setup(t);
  const secret = join(outside, 'secret.txt');
  await writeFile(secret, 'SECRET');
  await symlink(secret, join(root, 'link.txt'));

  await expectError(readFileContent(root, 'link.txt'), 'PATH_ESCAPE', root);
});

test('允许指向工作区内部的符号链接文件', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'real.txt'), 'inside');
  await symlink(join(root, 'real.txt'), join(root, 'link.txt'));

  const content = await readFileContent(root, 'link.txt');
  assert.equal(content.text, 'inside');
});

test('列举结果把符号链接标记出来，不跟随', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(outside, 'dir'));
  await symlink(join(outside, 'dir'), join(root, 'dirlink'));
  await symlink(join(outside, 'nofile'), join(root, 'broken'));

  const byName = new Map((await listDirectory(root, '')).entries.map((e) => [e.name, e]));
  assert.equal(byName.get('dirlink').kind, 'symlink');
  assert.equal(byName.get('broken').kind, 'symlink');
});

// ── 并发替换：读的是打开那一刻的内容，不会二次按路径读取 ─────────────

test('校验后路径被替换为指向外部的符号链接，不泄露外部内容', async (t) => {
  const { root, outside } = await setup(t);
  const secret = join(outside, 'secret.txt');
  await writeFile(secret, 'SECRET');
  await writeFile(join(root, 'f.txt'), 'benign');

  // 以注入钩子模拟"校验通过后、打开前"发生的替换。
  let outcome;
  try {
    outcome = await readFileContent(root, 'f.txt', {
      beforeOpen: async () => {
        await rm(join(root, 'f.txt'), { force: true });
        await symlink(secret, join(root, 'f.txt'));
      },
    });
  } catch (error) {
    // 拒绝是首位结果：O_NOFOLLOW 在打开时命中替换后的符号链接。
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'PATH_ESCAPE');
    assert.equal(error.message.includes('SECRET'), false);
    return;
  }
  // 若未拒绝，只能是替换前的内容；绝不能读到工作区外的 SECRET。
  assert.equal(outcome.text, 'benign');
});

// ── 特殊文件 ─────────────────────────────────────────────────────────

test('拒绝 FIFO 等特殊文件', async (t) => {
  const { root, base } = await setup(t);
  const fifo = join(base, 'fifo');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  try {
    await promisify(execFile)('mkfifo', [fifo]);
  } catch {
    t.skip('本环境没有 mkfifo');
    return;
  }
  await symlink(fifo, join(root, 'pipe'));
  await expectError(readFileContent(root, 'pipe'), 'PATH_ESCAPE', root);
});

test('拒绝目录当文件读取', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'sub'));
  await expectError(readFileContent(root, 'sub'), 'NOT_A_FILE', root);
});

// ── 响应大小限制 ─────────────────────────────────────────────────────

test('超过大小上限的文件拒绝读取', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'big.txt'), Buffer.alloc(64, 0x61));
  await expectError(readFileContent(root, 'big.txt', { maxBytes: 16 }), 'FILE_TOO_LARGE', root);
});

test('恰好等于上限的文件可以读取', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'exact.txt'), 'x'.repeat(16));
  const content = await readFileContent(root, 'exact.txt', { maxBytes: 16 });
  assert.equal(content.text, 'x'.repeat(16));
  });

test('二进制文件被识别并拒绝按文本返回', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  await expectError(readFileContent(root, 'bin.dat'), 'BINARY_FILE', root);
});

// ── 工作区根自身失效 ─────────────────────────────────────────────────

test('工作区根不存在时拒绝', async (t) => {
  const { base } = await setup(t);
  const gone = join(base, 'gone');
  await mkdir(gone);
  const handle = await open(gone, constants.O_RDONLY | constants.O_DIRECTORY);
  await handle.close();
  await rm(gone, { recursive: true, force: true });
  await expectError(listDirectory(gone, ''), 'WORKSPACE_UNAVAILABLE', gone);
});

test('工作区根被替换为符号链接时拒绝', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  await rm(root, { recursive: true, force: true });
  await symlink(outside, root);
  await expectError(readFileContent(root, 'secret.txt'), 'WORKSPACE_UNAVAILABLE', root);
});

// ── 父目录替换竞态（真实回归）────────────────────────────────────────

test('运行时探测 fd 相对打开能力（Linux 应支持）', async () => {
  resetFdRelativeProbeForTests();
  const prefix = await probeFdRelativeSupport();
  if (process.platform === 'linux') {
    assert.ok(prefix, 'Linux 上应探测到 /proc/self/fd 能力');
  }
});

test('遍历途中父目录被替换为指向外部的符号链接，仍读到原目录内容', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'f.txt'), 'SECRET');
  await mkdir(join(root, 'safe'));
  await writeFile(join(root, 'safe', 'f.txt'), 'BENIGN');

  let leaked = false;
  let result;
  try {
    result = await readFileContent(root, 'safe/f.txt', {
      beforeOpen: async () => {
        // 把 safe 整个挪走，用指向 outside 的符号链接占位。
        await import('node:fs/promises').then((m) => m.rename(join(root, 'safe'), join(root, 'safe-moved')));
        await symlink(outside, join(root, 'safe'));
      },
    });
  } catch (error) {
    // 拒绝也可接受，只要不泄露。
    if (error instanceof WorkspaceFileError) {
      assert.equal(error.message.includes('SECRET'), false);
      return;
    }
    throw error;
  }
  leaked = result.text.includes('SECRET');
  assert.equal(leaked, false, '不得读到工作区外内容');
  assert.equal(result.text, 'BENIGN');
});

test('根目录被整体替换为符号链接后，仍读到原根内容', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(root, 'f.txt'), 'BENIGN');
  await writeFile(join(outside, 'f.txt'), 'SECRET');

  let result;
  try {
    result = await readFileContent(root, 'f.txt', {
      beforeOpen: async () => {
        const m = await import('node:fs/promises');
        await m.rename(root, `${root}-moved`);
        await symlink(outside, root);
      },
    });
  } catch (error) {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.message.includes('SECRET'), false);
    return;
  }
  assert.equal(result.text.includes('SECRET'), false, '不得读到替换后的根内容');
});

test('中间目录被替换为符号链接时列举也不逃逸', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(root, 'a', 'b'), { recursive: true });
  await writeFile(join(root, 'a', 'b', 'x.txt'), 'BENIGN');
  await mkdir(join(outside, 'b'), { recursive: true });
  await writeFile(join(outside, 'b', 'x.txt'), 'SECRET');

  // 直接把 a 换成指向 outside 的链接（模拟并发替换后的状态）。
  const m = await import('node:fs/promises');
  await m.rename(join(root, 'a'), join(root, 'a-moved'));
  await symlink(outside, join(root, 'a'));

  await expectError(listDirectory(root, 'a/b'), 'PATH_ESCAPE', root);
});

test('符号链接链超过上限被拒绝', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'x');
  // 构造自引用环：self -> self
  await symlink('self', join(root, 'self'));
  let sawSymlinkError = false;
  try {
    await readFileContent(root, 'self');
  } catch (error) {
    if (error instanceof WorkspaceFileError) {
      sawSymlinkError = ['TOO_MANY_SYMLINKS', 'RESOURCE_NOT_FOUND', 'PATH_ESCAPE'].includes(error.code);
    }
  }
  assert.ok(sawSymlinkError, '自引用符号链接必须被拒绝');
});

test('相对符号链接基于其所在目录解析', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', 'real.txt'), 'INNER');
  await symlink('sub/real.txt', join(root, 'link.txt'));

  const content = await readFileContent(root, 'link.txt');
  assert.equal(content.text, 'INNER');
});

test('末级以 O_NOFOLLOW 打开：路径在 lstat 与 open 之间被换成符号链接时拒绝', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 's.txt'), 'SECRET');
  await writeFile(join(root, 'f.txt'), 'BENIGN');

  // 替换发生在最终 open 之前（lstat 已通过），此时期望 O_NOFOLLOW 生效。
  let outcome;
  try {
    outcome = await readFileContent(root, 'f.txt', {
      beforeOpen: async () => {
        const m = await import('node:fs/promises');
        await m.rm(join(root, 'f.txt'), { force: true });
        await symlink(join(outside, 's.txt'), join(root, 'f.txt'));
      },
    });
  } catch (error) {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.message.includes('SECRET'), false);
    // 必须明确是拒绝，而不是含混的错误。
    assert.ok(['PATH_ESCAPE', 'RESOURCE_NOT_FOUND', 'NOT_A_FILE'].includes(error.code), `unexpected code ${error.code}`);
    return;
  }
  // 若实现选择钉住 fd，则读到替换前的内容也安全。
  assert.equal(outcome.text, 'BENIGN');
});

// ── 目录列举：必须经持有的目录 fd，不能在替换后泄露外部目录 ──────────

test('目标目录被替换为指向外部的符号链接后，列举不泄露外部目录名', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'secret-from-outside.txt'), 'SECRET');
  await mkdir(join(root, 'target'));
  await writeFile(join(root, 'target', 'inside.txt'), 'BENIGN');

  // 替换只发生在目录 fd 已持有、开始列举之前：必须只看到原目录内容。
  const listing = await listDirectory(root, 'target', {
    beforeEnumerate: async () => {
      const m = await import('node:fs/promises');
      await m.rename(join(root, 'target'), join(root, 'target-moved'));
      await m.symlink(outside, join(root, 'target'));
    },
  });
  const names = listing.entries.map((e) => e.name);
  assert.equal(names.includes('secret-from-outside.txt'), false, '不得泄露外部目录名');
  assert.deepEqual(names, ['inside.txt'], '持有 fd 列举必须只看到原目录');
});

test('真实列举替换竞态：列举与替换交错时只看到原目录内容', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'secret-from-outside.txt'), 'SECRET');
  await mkdir(join(root, 'target'));
  await writeFile(join(root, 'target', 'inside.txt'), 'BENIGN');

  const prefix = await probeFdRelativeSupport();
  if (!prefix) {
    t.skip('平台不支持 fd 相对打开');
    return;
  }

  // 持有目录 fd 后做替换，再用该 fd 列举：必须只看到原目录内容。
  const { handle } = await openDirectoryStrict(root, 'target');
  try {
    const { opendir } = await import('node:fs/promises');
    const m = await import('node:fs/promises');
    await m.rename(join(root, 'target'), join(root, 'target-moved'));
    await symlink(outside, join(root, 'target'));

    const dir = await opendir(`${prefix}/${handle.fd}`);
    const names = [];
    for await (const entry of dir) names.push(entry.name);
    assert.deepEqual(names, ['inside.txt'], '持有 fd 列举必须只看到原目录');
  } finally {
    await handle.close();
  }
});

test('openDirectoryStrict 返回已打开的目录句柄', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'sub'));
  const { handle, realPath } = await openDirectoryStrict(root, 'sub');
  try {
    assert.ok(handle);
    assert.equal((await handle.stat()).isDirectory(), true);
    assert.equal(realPath.endsWith('sub'), true);
  } finally {
    await handle.close();
  }
});

test('openDirectoryStrict 遇到非目录时抛出 NOT_A_DIRECTORY', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'f.txt'), 'x');
  await assert.rejects(openDirectoryStrict(root, 'f.txt'), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'NOT_A_DIRECTORY');
    return true;
  });
});

test('openDirectoryStrict 拒绝越界符号链接', async (t) => {
  const { root, outside } = await setup(t);
  await symlink(outside, join(root, 'outlink'));
  await assert.rejects(openDirectoryStrict(root, 'outlink'), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'PATH_ESCAPE');
    return true;
  });
});

// ── FIFO：打开必须带 O_NONBLOCK，不得在读之前卡住 ────────────────────

test('打开 FIFO 不会卡住（O_NONBLOCK）', async (t) => {
  const { root } = await setup(t);
  // FIFO 直接放在工作区内，确保能走到打开步骤（经符号链接会被先判为越界）。
  const fifo = join(root, 'pipe');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  try {
    await promisify(execFile)('mkfifo', [fifo]);
  } catch {
    t.skip('本环境没有 mkfifo');
    return;
  }
  // 若未使用 O_NONBLOCK，此处会永久挂起；用超时把挂起变成失败。
  const outcome = await Promise.race([
    readFileContent(root, 'pipe').then(() => 'resolved', (error) => {
      assert.ok(error instanceof WorkspaceFileError);
      return error.code;
    }),
    new Promise((resolve) => setTimeout(() => resolve('HUNG'), 3000)),
  ]);
  assert.notEqual(outcome, 'HUNG', '打开 FIFO 不得卡住');
  assert.ok(['NOT_A_FILE', 'PATH_ESCAPE', 'RESOURCE_NOT_FOUND'].includes(outcome), `unexpected ${outcome}`);
});

test('普通文件读取不受 O_NONBLOCK 影响', async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, 'a.txt'), 'hello');
  const content = await readFileContent(root, 'a.txt');
  assert.equal(content.text, 'hello');
});

// ── 描述符不得泄漏：异常退出路径必须显式关闭 ─────────────────────────

/** 统计当前进程打开的描述符数量（Linux），用于检测泄漏。 */
async function openFdCount() {
  const { readdir } = await import('node:fs/promises');
  try {
    return (await readdir('/proc/self/fd')).length;
  } catch {
    return undefined;
  }
}

test('walkIntoSegments 中途失败不泄漏目录描述符', async (t) => {
  const { root } = await setup(t);
  const before = await openFdCount();
  if (before === undefined) {
    t.skip('非 Linux 环境，无法统计描述符');
    return;
  }

  // 构造：符号链接目标为 A/B/f，其中 A 是目录、B 是普通文件。
  // 打开 A 成功后，用 A 的 fd 打开 B 会失败，必须关闭 A 不能泄漏。
  await mkdir(join(root, 'A'));
  await writeFile(join(root, 'A', 'B'), 'iamfile');
  await symlink('A/B/f', join(root, 'linkdeep'));

  for (let index = 0; index < 20; index += 1) {
    await expectError(readFileContent(root, 'linkdeep'), 'NOT_A_DIRECTORY', root);
  }

  const after = await openFdCount();
  assert.equal(after, before, `描述符泄漏：调用前 ${before} 个，调用后 ${after} 个`);
});

test('符号链接反复解析不累积描述符', async (t) => {
  const { root } = await setup(t);
  const before = await openFdCount();
  if (before === undefined) {
    t.skip('非 Linux 环境，无法统计描述符');
    return;
  }

  await mkdir(join(root, 'real', 'deeper'), { recursive: true });
  await writeFile(join(root, 'real', 'deeper', 'f.txt'), 'z');
  await symlink('real', join(root, 'l_dir'));
  await symlink(join(root, 'real', 'deeper', 'f.txt'), join(root, 'l_file'));

  for (let index = 0; index < 20; index += 1) {
    await listDirectory(root, 'l_dir/deeper');
    await readFileContent(root, 'l_file');
    await readFileContent(root, 'l_dir/deeper/f.txt');
  }

  const after = await openFdCount();
  assert.equal(after, before, `描述符泄漏：调用前 ${before} 个，调用后 ${after} 个`);
});

test('列举与读取的失败路径不泄露描述符', async (t) => {
  const { root, outside } = await setup(t);
  const before = await openFdCount();
  if (before === undefined) {
    t.skip('非 Linux 环境，无法统计描述符');
    return;
  }

  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'a.txt'), 'x');
  await symlink(outside, join(root, 'escape'));

  for (let index = 0; index < 20; index += 1) {
    await listDirectory(root, 'sub').catch(() => {});
    await listDirectory(root, 'missing').catch(() => {});
    await listDirectory(root, 'a.txt').catch(() => {});
    await listDirectory(root, 'escape').catch(() => {});
    await readFileContent(root, 'missing').catch(() => {});
    await readFileContent(root, 'sub').catch(() => {});
    await readFileContent(root, 'escape/x').catch(() => {});
    await openDirectoryStrict(root, 'sub').then((r) => r.handle.close()).catch(() => {});
    await openDirectoryStrict(root, 'a.txt').catch(() => {});
  }

  const after = await openFdCount();
  assert.equal(after, before, `描述符泄漏：调用前 ${before} 个，调用后 ${after} 个`);
});

// ── 根祖先替换：必须从文件系统根逐级打开，不能只保护最后一级 ────────

test('根目录的祖先被替换为符号链接时拒绝访问', async (t) => {
  const { base, root, outside } = await setup(t);
  await writeFile(join(root, 'f.txt'), 'BENIGN');
  // 构造一个"外部"目录，其中也有同名 root/ 与 f.txt，
  // 使 lstat(root) 仍返回 isDirectory=true、isSymbolicLink=false。
  await mkdir(join(outside, 'root'), { recursive: true });
  await writeFile(join(outside, 'root', 'f.txt'), 'SECRET');

  // 把根的祖先目录替换成指向外部的符号链接。
  const parent = join(base, '.') === base ? base : base;
  const rootParent = join(root, '..');
  const m = await import('node:fs/promises');
  const movedParent = `${rootParent}-moved`;
  await m.rename(rootParent, movedParent);
  await m.symlink(outside, rootParent);

  // 此时旧实现会经祖先链接打开到 outside/root 并读到 SECRET。
  await expectError(readFileContent(root, 'f.txt'), 'WORKSPACE_UNAVAILABLE', root);
  await expectError(listDirectory(root, ''), 'WORKSPACE_UNAVAILABLE', root);
  await assert.rejects(openDirectoryStrict(root, ''), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'WORKSPACE_UNAVAILABLE');
    return true;
  });
});

test('根目录自身为符号链接时拒绝访问', async (t) => {
  const { root, outside } = await setup(t);
  await writeFile(join(outside, 'f.txt'), 'SECRET');
  const m = await import('node:fs/promises');
  await m.rm(root, { recursive: true, force: true });
  await symlink(outside, root);
  await expectError(readFileContent(root, 'f.txt'), 'WORKSPACE_UNAVAILABLE', root);
});

test('openRootDirectory 返回已确认的根目录句柄', async (t) => {
  const { root } = await setup(t);
  const handle = await openRootDirectory(root);
  try {
    assert.equal((await handle.stat()).isDirectory(), true);
  } finally {
    await handle.close();
  }
});

test('openRootDirectory 在祖先被替换时拒绝', async (t) => {
  const { base, root, outside } = await setup(t);
  await mkdir(join(outside, 'root'), { recursive: true });
  const m = await import('node:fs/promises');
  const rootParent = join(root, '..');
  await m.rename(rootParent, `${rootParent}-moved`);
  await m.symlink(outside, rootParent);
  await assert.rejects(openRootDirectory(root), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'WORKSPACE_UNAVAILABLE');
    return true;
  });
  void base;
});

// ── 安全创建子目录：逐级 fd 相对 mkdir，禁止拼多级路径 ──────────────

test('createDirectoryStrict 创建一级目录并返回可用的目录句柄', async (t) => {
  const { root } = await setup(t);
  const result = await createDirectoryStrict(root, 'newdir');
  try {
    assert.equal(result.created, true);
    assert.equal((await result.handle.stat()).isDirectory(), true);
    assert.equal(result.realPath.endsWith('newdir'), true);
  } finally {
    await result.handle.close();
  }
  // 目录确实已创建
  const { entries } = await listDirectory(root, '');
  assert.equal(entries.some((e) => e.name === 'newdir' && e.kind === 'directory'), true);
});

test('createDirectoryStrict 对已存在目录返回 created:false 并正常打开', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'exists'));
  const result = await createDirectoryStrict(root, 'exists');
  try {
    assert.equal(result.created, false);
    assert.equal((await result.handle.stat()).isDirectory(), true);
  } finally {
    await result.handle.close();
  }
});

test('createDirectoryStrict 拒绝多级路径（必须逐级单名）', async (t) => {
  const { root } = await setup(t);
  await assert.rejects(createDirectoryStrict(root, 'a/b'), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'INVALID_PATH');
    return true;
  });
});

test('createDirectoryStrict 拒绝路径穿越与绝对路径', async (t) => {
  const { root, outside } = await setup(t);
  for (const bad of ['..', '../escape', join(outside, 'x'), 'a\u0000b']) {
    await assert.rejects(createDirectoryStrict(root, bad), (error) => {
      assert.ok(error instanceof WorkspaceFileError);
      assert.equal(error.code, 'INVALID_PATH');
      return true;
    });
  }
});

test('createDirectoryStrict 在末级已是符号链接时拒绝', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(outside, 'target'), { recursive: true });
  await symlink(join(outside, 'target'), join(root, 'linkdir'));
  await assert.rejects(createDirectoryStrict(root, 'linkdir'), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    // 已存在的符号链接：mkdir 报 EEXIST，随后安全打开被拒。
    assert.ok(['PATH_ESCAPE', 'NOT_A_DIRECTORY', 'RESOURCE_NOT_FOUND'].includes(error.code), `unexpected ${error.code}`);
    return true;
  });
});

test('createDirectoryStrict 在根祖先被替换时拒绝', async (t) => {
  const { root, outside } = await setup(t);
  await mkdir(join(outside, 'root'), { recursive: true });
  const m = await import('node:fs/promises');
  const rootParent = join(root, '..');
  await m.rename(rootParent, `${rootParent}-moved`);
  await m.symlink(outside, rootParent);
  await assert.rejects(createDirectoryStrict(root, 'newdir'), (error) => {
    assert.ok(error instanceof WorkspaceFileError);
    assert.equal(error.code, 'WORKSPACE_UNAVAILABLE');
    return true;
  });
});

test('createDirectoryStrict 不泄漏描述符', async (t) => {
  const { root } = await setup(t);
  const before = await openFdCount();
  if (before === undefined) {
    t.skip('非 Linux 环境，无法统计描述符');
    return;
  }
  for (let index = 0; index < 10; index += 1) {
    const result = await createDirectoryStrict(root, `dir${index}`);
    await result.handle.close();
    await createDirectoryStrict(root, `dir${index}`).then((r) => r.handle.close());
    await createDirectoryStrict(root, '..').catch(() => {});
  }
  const after = await openFdCount();
  assert.equal(after, before, `描述符泄漏：调用前 ${before} 个，调用后 ${after} 个`);
});
