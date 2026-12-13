import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'vitest';
import { createResourceReadTool } from '../src/adapters/pi/resource-read.ts';
import { WorkspaceFileError } from '../src/workspace-files.ts';

/**
 * P4 受限 read 工具：只允许读取已授权 workspace 根与应用自有 skills 根。
 *
 * 断言全部来自需求：正常文本读取、技能与同目录参考文件可读、
 * 路径穿越/宿主绝对路径/跨根符号链接/目录/FIFO/超限/二进制拒绝、
 * 错误信息不含宿主绝对路径，且 SDK 的 offset/limit 经真实 execute 仍然生效。
 */

const PREFIX = 'pi-resource-read.';
const MAX_BYTES = 2 * 1024 * 1024;

/** 临时目录统一创建与清理：删除前核对本次目录的路径与名称前缀。 */
async function withFixtures(run) {
  const base = await mkdtemp(join(tmpdir(), PREFIX));
  try {
    return await run(base);
  } finally {
    assert.equal(basename(base).startsWith(PREFIX), true, `临时目录名前缀不符，拒绝删除: ${base}`);
    assert.equal(base.startsWith(`${tmpdir()}${sep}`), true, `临时目录不在系统临时目录内，拒绝删除: ${base}`);
    await rm(base, { recursive: true, force: true });
  }
}

/** 搭建 workspace、应用自有 skills 与一个外部目录（用于逃逸测试）。 */
async function makeRoots(base) {
  const workspace = join(base, 'repo');
  const skills = join(base, 'data', 'pi-agent', 'skills');
  const outside = join(base, 'outside');
  await mkdir(workspace, { recursive: true });
  await mkdir(skills, { recursive: true });
  await mkdir(outside, { recursive: true });
  return { workspace, skills, outside };
}

/** 调用工具并收集文本输出。 */
async function readText(tool, path, extra = {}) {
  const result = await tool.execute('call-1', { path, ...extra });
  return result.content.map((block) => block.text ?? '').join('');
}

/** 断言工具以固定安全错误拒绝，且错误信息不含给定绝对路径。 */
async function expectRejected(promise, code, forbidden) {
  await assert.rejects(promise, (error) => {
    assert.equal(error instanceof WorkspaceFileError, true, `应抛 WorkspaceFileError，实际 ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    for (const value of forbidden ?? []) {
      assert.equal(error.message.includes(value), false, `错误信息泄露了绝对路径: ${error.message}`);
    }
    return true;
  });
}

/** 取错误的可观测三元组；成功则视为用例失败。 */
async function errorOf(promise) {
  try {
    await promise;
  } catch (error) {
    return { name: error?.name, code: error?.code, message: error?.message };
  }
  assert.fail('期望被拒绝，实际成功');
}

// ── 正常读取 ────────────────────────────────────────────────────────

test('读取 workspace 内相对路径与绝对路径文件', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    await writeFile(join(workspace, 'notes.txt'), 'workspace text');
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    assert.equal(await readText(tool, 'notes.txt'), 'workspace text');
    assert.equal(await readText(tool, join(workspace, 'notes.txt')), 'workspace text');
  });
});

test('读取应用自有技能文件与同目录参考文件', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    const skillDir = join(skills, 'demo');
    await mkdir(skillDir);
    await writeFile(join(skillDir, 'SKILL.md'), '# Demo skill');
    await writeFile(join(skillDir, 'reference.md'), 'reference body');
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    assert.equal(await readText(tool, join(skillDir, 'SKILL.md')), '# Demo skill');
    assert.equal(await readText(tool, join(skillDir, 'reference.md')), 'reference body');
  });
});

test('SDK 的 offset/limit 经真实 execute 生效', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    await writeFile(join(workspace, 'lines.txt'), ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'].join('\n'));
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    const text = await readText(tool, 'lines.txt', { offset: 3, limit: 2 });
    assert.equal(text.includes('three'), true);
    assert.equal(text.includes('four'), true);
    assert.equal(text.includes('one\n'), false);
    assert.equal(text.includes('offset=5'), true, `应带 SDK 的续读提示，实际: ${text}`);
  });
});

test('Unicode 空格按 SDK 规则归一后命中同一允许根文件', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    await writeFile(join(workspace, 'a b.txt'), 'space text');
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    // SDK normalizePath 把 NBSP 与全角空格都改写成普通空格，入口预检必须一致。
    assert.equal(await readText(tool, 'a\u00A0b.txt'), 'space text');
    assert.equal(await readText(tool, 'a\u3000b.txt'), 'space text');
  });
});

// ── 越权路径 ────────────────────────────────────────────────────────

test('拒绝 .. 逃逸与宿主绝对路径，且不泄露宿主路径', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills, outside } = await makeRoots(base);
    await writeFile(join(outside, 'secret.txt'), 'outside secret');
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    await expectRejected(tool.execute('call-1', { path: '../outside/secret.txt' }), 'PATH_ESCAPE', [base]);
    await expectRejected(tool.execute('call-1', { path: join(outside, 'secret.txt') }), 'PATH_ESCAPE', [base]);
    await expectRejected(tool.execute('call-1', { path: '/etc/hostname' }), 'PATH_ESCAPE', ['/etc/hostname']);
    await expectRejected(tool.execute('call-1', { path: '/etc' }), 'PATH_ESCAPE', ['/etc']);
  });
});

test('外部路径存在与否在工具结果上不可区分', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    const existing = await errorOf(tool.execute('call-1', { path: '/etc/hostname' }));
    const missing = await errorOf(tool.execute('call-1', { path: '/etc/__pi_rr_missing__.txt' }));
    assert.deepEqual(existing, missing, '存在与不存在的授权外路径必须返回同一错误');
    assert.equal(existing.code, 'PATH_ESCAPE');
    assert.equal(existing.message.includes('/etc'), false);
  });
});

test('@ 与 ~ 前缀写法同样受允许根约束', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    await writeFile(join(workspace, 'notes.txt'), 'workspace text');
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    assert.equal(await readText(tool, '@notes.txt'), 'workspace text');
    await expectRejected(tool.execute('call-1', { path: '@/etc/hostname' }), 'PATH_ESCAPE', ['/etc/hostname']);
    await expectRejected(tool.execute('call-1', { path: '~/x' }), 'PATH_ESCAPE', [base, homedir()]);
  });
});

test('拒绝跨根与指向根外的符号链接', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills, outside } = await makeRoots(base);
    await writeFile(join(skills, 'SKILL.md'), '# skill');
    await writeFile(join(outside, 'secret.txt'), 'outside secret');
    await symlink(join(skills, 'SKILL.md'), join(workspace, 'cross-root.md'));
    await symlink(join(outside, 'secret.txt'), join(workspace, 'escape.md'));
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    await expectRejected(tool.execute('call-1', { path: 'cross-root.md' }), 'PATH_ESCAPE', [base]);
    await expectRejected(tool.execute('call-1', { path: 'escape.md' }), 'PATH_ESCAPE', [base]);
    // 同一文件经技能根仍是可读的：拒绝的是跨根链接，不是目标本身。
    assert.equal(await readText(tool, join(skills, 'SKILL.md')), '# skill');
  });
});

test('拒绝目录、FIFO、超限与二进制文件', async () => {
  await withFixtures(async (base) => {
    const { workspace, skills } = await makeRoots(base);
    await mkdir(join(workspace, 'sub'));
    execFileSync('mkfifo', [join(workspace, 'pipe')]);
    await writeFile(join(workspace, 'big.txt'), Buffer.alloc(MAX_BYTES + 1, 0x61));
    await writeFile(join(workspace, 'binary.bin'), Buffer.from([0x61, 0x00, 0x62]));
    const tool = createResourceReadTool({ cwd: workspace, skillsDir: skills });

    await expectRejected(tool.execute('call-1', { path: 'sub' }), 'NOT_A_FILE', [base]);
    await expectRejected(tool.execute('call-1', { path: 'pipe' }), 'NOT_A_FILE', [base]);
    await expectRejected(tool.execute('call-1', { path: 'big.txt' }), 'FILE_TOO_LARGE', [base]);
    await expectRejected(tool.execute('call-1', { path: 'binary.bin' }), 'BINARY_FILE', [base]);
  });
});

// ── 构造参数校验 ────────────────────────────────────────────────────

test('拒绝非绝对路径与文件系统根目录作为允许根', async () => {
  assert.throws(() => createResourceReadTool({ cwd: '/', skillsDir: '/tmp/skills' }), /文件系统根目录/);
  // `//` 与 `/` 解析后是同一个文件系统根：按 parse(resolved).root 判定，而不是比较分隔符。
  assert.throws(() => createResourceReadTool({ cwd: '//', skillsDir: '/tmp/skills' }), /文件系统根目录/);
  assert.throws(() => createResourceReadTool({ cwd: '/tmp/repo', skillsDir: '/' }), /文件系统根目录/);
  assert.throws(() => createResourceReadTool({ cwd: 'relative', skillsDir: '/tmp/skills' }), /绝对路径/);
  assert.throws(() => createResourceReadTool({ cwd: '/tmp/repo', skillsDir: '' }), /绝对路径/);
});
