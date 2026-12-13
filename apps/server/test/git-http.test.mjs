import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { GitDiffResultSchema, GitStatusResultSchema } from '@pi-workspace/shared';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { parseStatus, registerGitHttp } from '../src/git-http.ts';
import { gitOutcome, parsePathOutput, resolveAuthorizedRepo } from '../src/git-repo.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerProject } from '../src/project-registration.ts';
import { machines, openStorage, projects, workspaces } from '../src/storage.ts';

const execFileAsync = promisify(execFile);
const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;
/** 测试自身的 git 调用环境：显式构造，避免把运行测试进程的 GIT_* 变量带进去。 */
const GIT_ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' };

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: GIT_ENV });
  return stdout;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** 建一个可用的真实临时仓库（含 user 配置，允许后续 commit）。 */
async function makeRepo(dir, { commits = true } = {}) {
  await mkdir(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 'git-test@example.com');
  await git(dir, 'config', 'user.name', 'Git Test');
  if (commits) {
    await writeFile(join(dir, 'a.txt'), 'one\n');
    await writeFile(join(dir, 'b.txt'), 'bee\n');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', 'init');
  }
  return dir;
}

/** 临时存储 + 认证 + Git 路由；返回登记工作区的辅助函数。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-git-http-'));
  const dataDir = join(base, 'data');
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  registerGitHttp(app, { db: storage.db, machineId, guard: auth.guard });

  t.onTestFinished(async () => {
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  /** 直接登记工作区，绕过项目 HTTP（本文件只测 Git 路由）。 */
  const addWorkspace = async (rootPath, name = 'main') => {
    const registered = await registerProject(storage.db, {
      machineId,
      name: `${name}-project`,
      rootPath,
      workspaceName: name,
      now: () => NOW,
    });
    return registered.workspace.id;
  };

  const cookie = await login(app);
  return { app, storage, base, dataDir, machineId, cookie, addWorkspace };
}

async function login(app) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    headers: { origin: ORIGIN },
    payload: { password: PASSWORD },
  });
  assert.equal(response.statusCode, 200);
  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie.split(';')[0];
}

function status(app, cookie, workspaceId) {
  const headers = cookie ? { cookie } : {};
  return app.inject({ method: 'GET', url: `/api/v1/workspaces/${workspaceId}/git/status`, headers });
}

function diff(app, cookie, workspaceId, query) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) search.set(key, value);
  const headers = cookie ? { cookie } : {};
  return app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/git/diff?${search.toString()}`,
    headers,
  });
}

test('未认证访问 Git 路由一律 401', async (t) => {
  const { app, base, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  const statusResponse = await status(app, undefined, workspaceId);
  assert.equal(statusResponse.statusCode, 401);
  assert.equal(statusResponse.json().error.code, 'UNAUTHENTICATED');

  const diffResponse = await diff(app, undefined, workspaceId, { path: 'a.txt' });
  assert.equal(diffResponse.statusCode, 401);
});

test('未知工作区与别台机器的工作区都返回 404', async (t) => {
  const { app, storage, base, machineId, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  const missing = await status(app, cookie, '00000000-0000-4000-8000-0000000000ff');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND');

  // 同一路径挂在另一台 Machine 下，不得被本机 Git 路由读到。
  const otherMachine = '00000000-0000-4000-8000-0000000000aa';
  await storage.db.insert(machines).values({
    id: otherMachine,
    name: 'other',
    kind: 'server',
    createdAt: NOW,
    lastSeenAt: NOW,
  });
  await storage.db.insert(projects).values({
    id: 'p-other',
    machineId: otherMachine,
    name: 'other',
    rootPath: repo,
    repositoryRoot: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w-other',
    projectId: 'p-other',
    name: 'other',
    path: repo,
    kind: 'primary',
    gitBranch: null,
    createdAt: NOW,
    updatedAt: NOW,
  });

  const foreign = await status(app, cookie, 'w-other');
  assert.equal(foreign.statusCode, 404);
  // 本机工作区仍然可读，证明上面的 404 是机器归属判定而非整体失败。
  assert.equal((await status(app, cookie, workspaceId)).statusCode, 200);
  assert.ok(machineId);
});

test('真实临时仓库返回分支、提交与工作区条目', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  await writeFile(join(repo, 'a.txt'), 'one changed\n');
  await writeFile(join(repo, 'untracked.txt'), 'new\n');
  await git(repo, 'mv', 'b.txt', 'c.txt');

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200);
  const parsed = GitStatusResultSchema.safeParse(response.json());
  assert.ok(parsed.success, '响应必须符合共享 GitStatusResultSchema');
  const { status: body } = parsed.data;

  assert.equal(body.repository.branch, 'main');
  assert.equal(body.repository.detached, false);
  assert.match(body.repository.headOid, /^[0-9a-f]{40}$/);
  assert.equal(body.truncated, false);

  const byPath = new Map(body.entries.map((entry) => [entry.path, entry]));
  assert.deepEqual(byPath.get('a.txt'), {
    path: 'a.txt',
    indexStatus: '.',
    worktreeStatus: 'M',
    kind: 'changed',
  });
  assert.deepEqual(byPath.get('c.txt'), {
    path: 'c.txt',
    indexStatus: 'R',
    worktreeStatus: '.',
    kind: 'renamed',
    originalPath: 'b.txt',
  });
  assert.deepEqual(byPath.get('untracked.txt'), {
    path: 'untracked.txt',
    indexStatus: '?',
    worktreeStatus: '?',
    kind: 'untracked',
  });
  assert.equal(body.entries.length, 3);
});

test('无提交的新仓库返回空 headOid 与当前分支', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'empty-repo'), { commits: false });
  const workspaceId = await addWorkspace(repo);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200);
  const { status: body } = response.json();
  assert.equal(body.repository.headOid, null);
  assert.equal(body.repository.branch, 'main');
  assert.deepEqual(body.entries, []);
});

test('diff 返回工作区与暂存区两个方向的补丁', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  await writeFile(join(repo, 'a.txt'), 'one changed\n');

  const unstaged = await diff(app, cookie, workspaceId, { path: 'a.txt' });
  assert.equal(unstaged.statusCode, 200);
  const unstagedParsed = GitDiffResultSchema.safeParse(unstaged.json());
  assert.ok(unstagedParsed.success, '响应必须符合共享 GitDiffResultSchema');
  assert.equal(unstagedParsed.data.diff.path, 'a.txt');
  assert.equal(unstagedParsed.data.diff.staged, false);
  assert.equal(unstagedParsed.data.diff.binary, false);
  assert.equal(unstagedParsed.data.diff.truncated, false);
  assert.match(unstagedParsed.data.diff.patch, /^-one$/m);
  assert.match(unstagedParsed.data.diff.patch, /^\+one changed$/m);

  await git(repo, 'add', 'a.txt');
  const staged = await diff(app, cookie, workspaceId, { path: 'a.txt', staged: 'true' });
  assert.equal(staged.statusCode, 200);
  assert.equal(staged.json().diff.staged, true);
  assert.match(staged.json().diff.patch, /^\+one changed$/m);

  // 已全部暂存后，工作区方向的补丁为空。
  const nowEmpty = await diff(app, cookie, workspaceId, { path: 'a.txt' });
  assert.equal(nowEmpty.json().diff.patch, '');
});

test('diff 路径拒绝穿越、绝对路径、短横线与空段', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await mkdir(join(base, 'outside'), { recursive: true });
  await writeFile(join(base, 'outside', 'secret.txt'), 'secret\n');
  await symlink(join(base, 'outside'), join(repo, 'escape-link'));

  const rejected = [
    '../outside/secret.txt',
    'a/../../outside/secret.txt',
    '/etc/passwd',
    '-p',
    'a//b',
    'a/./b',
    '\u0000bad',
    'escape-link/secret.txt',
  ];
  for (const path of rejected) {
    const response = await diff(app, cookie, workspaceId, { path });
    assert.equal(response.statusCode, 400, `${JSON.stringify(path)} 应被拒绝`);
    assert.equal(response.json().error.code, 'INVALID_PATH', `${JSON.stringify(path)} 错误码`);
    assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
  }

  // 合法路径仍可用，证明拒绝来自校验而非路由整体失败。
  const ok = await diff(app, cookie, workspaceId, { path: 'a.txt' });
  assert.equal(ok.statusCode, 200);
});

test('仓库内的恶意配置不会被执行（fsmonitor、external diff、textconv）', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const marker = join(base, 'executed');

  // 基线：直接调用 git 确实会执行这些配置，否则本用例会失去意义。
  await git(repo, 'config', 'core.fsmonitor', `sh -c 'touch ${marker}; echo 1'`);
  await git(repo, 'status', '--porcelain');
  assert.equal(await exists(marker), true, '基线：裸 git status 会执行 core.fsmonitor');
  await rm(marker, { force: true });
  assert.equal((await status(app, cookie, workspaceId)).statusCode, 200);
  assert.equal(await exists(marker), false, 'Git 路由必须关闭 core.fsmonitor');

  await git(repo, 'config', '--unset', 'core.fsmonitor');
  await writeFile(join(repo, 'a.txt'), 'one changed\n');
  await git(repo, 'config', 'diff.external', `sh -c 'touch ${marker}; exit 0'`);
  await git(repo, 'diff', '--', 'a.txt');
  assert.equal(await exists(marker), true, '基线：裸 git diff 会执行 diff.external');
  await rm(marker, { force: true });
  assert.equal((await diff(app, cookie, workspaceId, { path: 'a.txt' })).statusCode, 200);
  assert.equal(await exists(marker), false, 'Git 路由必须关闭 external diff');
  await git(repo, 'config', '--unset', 'diff.external');

  await writeFile(join(repo, '.gitattributes'), '*.bin diff=evil\n');
  await writeFile(join(repo, 'f.bin'), 'x\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', 'bin');
  await git(repo, 'config', 'diff.evil.textconv', `sh -c 'touch ${marker}; cat "$1"' --`);
  await writeFile(join(repo, 'f.bin'), 'y\n');
  await git(repo, 'diff', '--', 'f.bin');
  assert.equal(await exists(marker), true, '基线：裸 git diff 会执行 textconv');
  await rm(marker, { force: true });
  const textconvResponse = await diff(app, cookie, workspaceId, { path: 'f.bin' });
  assert.equal(textconvResponse.statusCode, 200);
  assert.equal(await exists(marker), false, 'Git 路由必须关闭 textconv');
});

test('继承来的 GIT_DIR 不会把操作重定向到别的仓库', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const decoy = await makeRepo(join(base, 'decoy'));
  await writeFile(join(decoy, 'decoy-only.txt'), 'd\n');
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'real-only.txt'), 'r\n');

  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = join(decoy, '.git');
  t.onTestFinished(() => {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  });

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200);
  const paths = response.json().status.entries.map((entry) => entry.path);
  assert.deepEqual(paths, ['real-only.txt']);
  assert.equal(paths.includes('decoy-only.txt'), false);
});

test('非 Git 目录返回 409 NOT_A_REPOSITORY', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const plain = join(base, 'plain');
  await mkdir(plain, { recursive: true });
  const workspaceId = await addWorkspace(plain);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'NOT_A_REPOSITORY');
  assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
});

test('仓库顶层超出授权根时返回 409 REPOSITORY_OUTSIDE_WORKSPACE', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const sub = join(repo, 'sub');
  await mkdir(sub, { recursive: true });
  const workspaceId = await addWorkspace(sub);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'REPOSITORY_OUTSIDE_WORKSPACE');
  assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
});

test('工作区路径被换成符号链接后返回 409 WORKSPACE_PATH_CHANGED', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  await rename(repo, join(base, 'repo-real'));
  await symlink(join(base, 'repo-real'), repo);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'WORKSPACE_PATH_CHANGED');
});

test('status 只读：调用后不修改仓库索引', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'one changed\n');
  const indexPath = join(repo, '.git', 'index');
  const { mtimeMs } = await stat(indexPath);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200);

  const after = await stat(indexPath);
  assert.equal(after.mtimeMs, mtimeMs, '读路径不得刷新索引文件');
});

test('含空格与中文的路径按整段解析，未跟踪目录按 git 默认折叠', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'with space.txt'), 's\n');
  await mkdir(join(repo, '子目录'), { recursive: true });
  await writeFile(join(repo, '子目录', '文件 名.txt'), 'c\n');

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200);
  const paths = response.json().status.entries.map((entry) => entry.path).sort();
  // 未跟踪目录沿用 git 默认（--untracked-files=normal）的折叠形式，以 / 结尾标识目录。
  assert.deepEqual(paths, ['with space.txt', '子目录/']);

  const patch = await diff(app, cookie, workspaceId, { path: '子目录/文件 名.txt' });
  assert.equal(patch.statusCode, 200);
  assert.equal(patch.json().diff.path, '子目录/文件 名.txt');

  // 折叠出来的目录条目不是文件，不能作为 diff 目标。
  const dirPatch = await diff(app, cookie, workspaceId, { path: '子目录/' });
  assert.equal(dirPatch.statusCode, 400);
  assert.equal(dirPatch.json().error.code, 'INVALID_PATH');
});

test('解析器在输出被截断时丢弃半个条目，并遵守条目上限', () => {
  const full = [
    '# branch.oid abc123',
    '# branch.head main',
    '1 .M N... 100644 100644 100644 aaaa bbbb first.txt',
    '2 R. N... 100644 100644 100644 cccc dddd R100 moved.txt',
    'old.txt',
    '? untracked.txt',
    '',
  ].join('\u0000');
  const parsed = parseStatus(full, false);
  assert.equal(parsed.repository.branch, 'main');
  assert.equal(parsed.repository.headOid, 'abc123');
  assert.equal(parsed.truncated, false);
  assert.deepEqual(parsed.entries.map((entry) => entry.path), ['first.txt', 'moved.txt', 'untracked.txt']);
  assert.equal(parsed.entries[1].originalPath, 'old.txt');

  // 截断后最后一段不完整：不得产出半条记录。
  const truncatedOutput = full.slice(0, full.indexOf('untracked.txt') + 5);
  const truncated = parseStatus(truncatedOutput, true);
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.entries.map((entry) => entry.path), ['first.txt', 'moved.txt']);

  // 超过条目上限即停止解析并置 truncated。
  const many = `# branch.head main\u0000${Array.from({ length: 1005 }, (_, i) => `? f${i}.txt\u0000`).join('')}`;
  const capped = parseStatus(many, false);
  assert.equal(capped.entries.length, 1000);
  assert.equal(capped.truncated, true);
});

/** 正则转义，用于断言含 * [ ] : ( ) 的文件名。 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('补丁超过上限时返回 200 与 truncated，而不是失败', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  const lines = Array.from({ length: 8000 }, (_, index) => `line-${index}-${'x'.repeat(30)}`);
  await writeFile(join(repo, 'big.txt'), `${lines.join('\n')}\n`);
  await git(repo, 'add', 'big.txt');
  await git(repo, 'commit', '-qm', 'big');
  // 逐行改写，产生的补丁远超 256KB 上限，触发截断终止。
  await writeFile(join(repo, 'big.txt'), `${lines.map((line) => `${line}-changed`).join('\n')}\n`);

  const response = await diff(app, cookie, workspaceId, { path: 'big.txt' });
  assert.equal(response.statusCode, 200, '截断属于既定反馈，不能当作失败');
  const { diff: body } = response.json();
  assert.equal(body.truncated, true);
  assert.ok(Buffer.byteLength(body.patch, 'utf8') <= 256 * 1024, '截断后不得超过上限');
  assert.ok(Buffer.byteLength(body.patch, 'utf8') > 0, '截断仍应返回已读到的部分补丁');
});

test('路径按字面量处理，通配符与 pathspec magic 不展开', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  // 每组都放一个「会被展开命中」的兄弟文件，确保断言能区分字面量与 glob。
  const names = ['a*.txt', 'abc.txt', 'b[1].txt', 'b1.txt', ':(glob)magic.txt', 'magic.txt'];
  for (const name of names) await writeFile(join(repo, name), 'base\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', 'names');
  for (const name of names) await writeFile(join(repo, name), `${name} changed\n`);

  for (const name of ['a*.txt', 'b[1].txt', ':(glob)magic.txt']) {
    const response = await diff(app, cookie, workspaceId, { path: name });
    assert.equal(response.statusCode, 200, `${name} 应可读取`);
    const patch = response.json().diff.patch;
    const headers = patch.split('\n').filter((line) => line.startsWith('diff --git '));
    assert.equal(headers.length, 1, `${name} 的补丁只能包含一个文件，实际：${headers.join(' | ')}`);
    assert.match(
      patch,
      new RegExp(`^diff --git a/${escapeRegExp(name)} b/${escapeRegExp(name)}$`, 'm'),
      `${name} 必须按字面量命中`,
    );
  }
});

test('gitOutcome 区分超时、截断与真实失败', () => {
  const base = { stdout: '', truncated: false, timedOut: false };
  assert.equal(gitOutcome({ ...base, code: 0 }), 'ok');
  assert.equal(gitOutcome({ ...base, code: 1 }), 'failed');
  // 超时/截断都会杀掉子进程，此时 code 为 null，不能当成失败。
  assert.equal(gitOutcome({ ...base, code: null, truncated: true }), 'truncated');
  assert.equal(gitOutcome({ ...base, code: null, timedOut: true }), 'timeout');
  assert.equal(gitOutcome({ ...base, code: null, timedOut: true, truncated: true }), 'timeout');
});

test('仓库顶层解析只去掉行尾换行，截断与失败按不可用处理', () => {
  const base = { code: 0, stdout: '/tmp/trail \n', truncated: false, timedOut: false };
  // 末尾空格属于路径本身，必须保留。
  assert.deepEqual(parsePathOutput(base), { ok: true, path: '/tmp/trail ' });
  assert.deepEqual(parsePathOutput({ ...base, stdout: '/tmp/x\r\n' }), { ok: true, path: '/tmp/x' });
  assert.deepEqual(parsePathOutput({ ...base, truncated: true }), { ok: false, reason: 'unavailable' });
  assert.deepEqual(parsePathOutput({ ...base, timedOut: true }), { ok: false, reason: 'timeout' });
  assert.deepEqual(parsePathOutput({ ...base, code: 128 }), { ok: false, reason: 'unavailable' });
  assert.deepEqual(parsePathOutput({ ...base, stdout: '\n' }), { ok: false, reason: 'unavailable' });
});

test('仓库路径以空格结尾时仍可读取', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo '));
  const workspaceId = await addWorkspace(repo);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200, '末尾空格是路径的一部分，不能被 trim 掉');
  assert.equal(response.json().status.repository.branch, 'main');
});

test('删除整个目录后仍能取到删除补丁', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await mkdir(join(repo, 'sub'), { recursive: true });
  await writeFile(join(repo, 'sub', 'a.txt'), 'a\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', 'sub');
  await git(repo, 'rm', '-r', '-q', 'sub');

  // status 仍逐文件列出已删除条目。
  const statusResponse = await status(app, cookie, workspaceId);
  assert.equal(statusResponse.statusCode, 200);
  const entry = statusResponse.json().status.entries.find((item) => item.path === 'sub/a.txt');
  assert.ok(entry, 'status 应列出已删除文件');
  assert.equal(entry.indexStatus, 'D');

  // 目录已不存在，但仍应能看到删除补丁（git 只读 index/HEAD）。
  const staged = await diff(app, cookie, workspaceId, { path: 'sub/a.txt', staged: 'true' });
  assert.equal(staged.statusCode, 200, '整目录删除后不应 400');
  assert.match(staged.json().diff.patch, /^deleted file mode /m);
  assert.match(staged.json().diff.patch, /^--- a\/sub\/a\.txt$/m);

  // 工作区方向没有差异，但同样不应报错。
  const unstaged = await diff(app, cookie, workspaceId, { path: 'sub/a.txt' });
  assert.equal(unstaged.statusCode, 200);
  assert.equal(unstaged.json().diff.patch, '');
});

test('外部 .git 符号链接指向未授权仓库时被拒', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const other = await makeRepo(join(base, 'other-repo'));
  await writeFile(join(other, 'secret.txt'), 'secret\n');
  await git(other, 'add', 'secret.txt');
  await git(other, 'commit', '-qm', 'secret');

  // 工作区自身是普通目录，只把 .git 指向未授权仓库的元数据。
  const workspacePath = join(base, 'ws');
  await mkdir(workspacePath, { recursive: true });
  await writeFile(join(workspacePath, 'w.txt'), 'w\n');
  await symlink(join(other, '.git'), join(workspacePath, '.git'));
  const workspaceId = await addWorkspace(workspacePath);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'REPOSITORY_METADATA_OUTSIDE_WORKSPACE');
  assert.equal(response.body.includes('other-repo'), false, '错误响应不得泄露外部路径');
});

test('已授权主仓库的 linked worktree 可以读取', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const mainWorkspaceId = await addWorkspace(repo);

  // worktree 落在主仓库之外：gitdir 位于已授权主仓库的 .git/worktrees 下。
  const worktreePath = join(base, 'wt-feature');
  await git(repo, 'worktree', 'add', '-q', worktreePath, '-b', 'feature');
  const [mainWorkspace] = await storage.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, mainWorkspaceId));
  const now = Date.now();
  await storage.db.insert(workspaces).values({
    id: 'w-feature',
    projectId: mainWorkspace.projectId,
    name: 'feature',
    path: worktreePath,
    kind: 'worktree',
    gitBranch: 'feature',
    createdAt: now,
    updatedAt: now,
  });

  const response = await status(app, cookie, 'w-feature');
  assert.equal(response.statusCode, 200, 'gitdir 位于已授权主仓库内应放行');
  assert.equal(response.json().status.repository.branch, 'feature');

  // 主工作区不受影响。
  assert.equal((await status(app, cookie, mainWorkspaceId)).statusCode, 200);
});

test('普通仓库伪造 .git/commondir 指向未授权仓库时被拒', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const victim = await makeRepo(join(base, 'victim'));
  await writeFile(join(victim, 'victim-secret.txt'), 'VICTIM\n');
  await git(victim, 'add', '-A');
  await git(victim, 'commit', '-qm', 'victim');

  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, '.git', 'commondir'), `${join(victim, '.git')}\n`);

  // 基线：裸 git 会跟着伪造的 commondir 去读外部仓库的索引。
  const raw = await git(repo, 'status', '--porcelain');
  assert.match(raw, /victim-secret\.txt/, '基线：裸 git status 会读到外部仓库索引');

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 409, 'git 公共目录在授权范围外时必须拒绝');
  assert.equal(response.json().error.code, 'REPOSITORY_METADATA_OUTSIDE_WORKSPACE');
  assert.equal(response.body.includes('victim-secret'), false, '不得返回外部仓库的条目');
  assert.equal(response.body.includes('victim'), false, '不得泄露外部路径');
});

test('linked worktree 伪造 commondir 指向未授权仓库时被拒', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const victim = await makeRepo(join(base, 'victim'));
  await writeFile(join(victim, 'victim-secret.txt'), 'VICTIM\n');
  await git(victim, 'add', '-A');
  await git(victim, 'commit', '-qm', 'victim');

  const repo = await makeRepo(join(base, 'repo'));
  const mainWorkspaceId = await addWorkspace(repo);
  const worktreePath = join(base, 'wt');
  await git(repo, 'worktree', 'add', '-q', worktreePath, '-b', 'feature');

  const [mainWorkspace] = await storage.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, mainWorkspaceId));
  const now = Date.now();
  await storage.db.insert(workspaces).values({
    id: 'w-wt',
    projectId: mainWorkspace.projectId,
    name: 'feature',
    path: worktreePath,
    kind: 'worktree',
    gitBranch: 'feature',
    createdAt: now,
    updatedAt: now,
  });

  // commondir 的值相对 gitdir（<repo>/.git/worktrees/wt），四级上跳到 base。
  await writeFile(join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../../../../victim/.git\n');

  const response = await status(app, cookie, 'w-wt');
  assert.equal(response.statusCode, 409, 'gitdir 在工作区内、但公共目录在外部时必须拒绝');
  assert.equal(response.json().error.code, 'REPOSITORY_METADATA_OUTSIDE_WORKSPACE');
  assert.equal(response.body.includes('victim'), false);
});

/** 在对象库写入 alternates 文件；entries 按行写入，目录不存在时自动创建。 */
async function writeAlternates(objectsDir, entries) {
  await mkdir(join(objectsDir, 'info'), { recursive: true });
  await writeFile(join(objectsDir, 'info', 'alternates'), `${entries.join('\n')}\n`);
}

test('alternates 指向未授权对象库时被拒', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const victim = await makeRepo(join(base, 'victim'));
  await writeFile(join(victim, 'victim-secret.txt'), 'ALT\n');
  await git(victim, 'add', '-A');
  await git(victim, 'commit', '-qm', 'victim');
  const victimBlob = (await git(victim, 'rev-parse', 'HEAD:victim-secret.txt')).trim();

  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeAlternates(join(repo, '.git', 'objects'), [join(victim, '.git', 'objects')]);

  // 基线：裸 git 会沿 alternates 读到外部对象库。
  assert.equal((await git(repo, 'cat-file', '-p', victimBlob)).trim(), 'ALT');

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'REPOSITORY_METADATA_OUTSIDE_WORKSPACE');
  assert.equal(response.body.includes('victim'), false);
});

test('已授权工作区之间的对象库共享仍可读取', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const shared = await makeRepo(join(base, 'shared'));
  await writeFile(join(shared, 's.txt'), 'SHARED\n');
  await git(shared, 'add', '-A');
  await git(shared, 'commit', '-qm', 'shared');
  // 共享对象库所在的工作区同样已授权。
  const sharedWorkspaceId = await addWorkspace(shared);

  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeAlternates(join(repo, '.git', 'objects'), [join(shared, '.git', 'objects')]);

  const response = await status(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200, '指向已授权对象库的 alternates 不得被拒');
  assert.equal((await status(app, cookie, sharedWorkspaceId)).statusCode, 200);
});

test('alternates 的相对路径以对象库目录为基准，同样受授权约束', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  // victim 只作为仓库存在，用来证明相对路径确实解析到了授权根之外。
  await makeRepo(join(base, 'victim'));
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  // <base>/repo/.git/objects 上溯三级到 <base>，再进 victim。
  await writeAlternates(join(repo, '.git', 'objects'), ['../../../victim/.git/objects']);

  const rejected = await status(app, cookie, workspaceId);
  assert.equal(rejected.statusCode, 409);
  assert.equal(rejected.json().error.code, 'REPOSITORY_METADATA_OUTSIDE_WORKSPACE');

  // 相对路径指向授权内的对象库时放行（base/repo 内部）。
  await mkdir(join(repo, 'inner', 'info'), { recursive: true });
  await writeAlternates(join(repo, '.git', 'objects'), ['../../../repo/inner']);
  const accepted = await status(app, cookie, workspaceId);
  assert.equal(accepted.statusCode, 200);
});

test('递归 alternates 中任一层指向未授权对象库即被拒', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const victim = await makeRepo(join(base, 'victim'));
  const mid = await makeRepo(join(base, 'mid'));
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const midWorkspaceId = await addWorkspace(mid);

  // mid 已授权，但它自己的 alternates 指向外部。
  await writeAlternates(join(mid, '.git', 'objects'), [join(victim, '.git', 'objects')]);
  await writeAlternates(join(repo, '.git', 'objects'), [join(mid, '.git', 'objects')]);

  const rejected = await status(app, cookie, workspaceId);
  assert.equal(rejected.statusCode, 409, '二级 alternates 也必须校验');
  assert.equal(rejected.json().error.code, 'REPOSITORY_METADATA_OUTSIDE_WORKSPACE');
  assert.equal((await status(app, cookie, midWorkspaceId)).statusCode, 409);
});

test('alternates 循环引用不会挂起，且不误伤授权内对象库', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const a = await makeRepo(join(base, 'a'));
  const b = await makeRepo(join(base, 'b'));
  const aWorkspaceId = await addWorkspace(a);
  await addWorkspace(b);

  // a → b → a 且 a 自引用。
  await mkdir(join(a, 'objects', 'info'), { recursive: true });
  await writeAlternates(join(a, '.git', 'objects'), [
    join(a, '.git', 'objects'),
    join(b, '.git', 'objects'),
  ]);
  await writeAlternates(join(b, '.git', 'objects'), [join(a, '.git', 'objects')]);

  const startedAt = Date.now();
  const response = await status(app, cookie, aWorkspaceId);
  assert.equal(response.statusCode, 200);
  assert.ok(Date.now() - startedAt < 10_000, '循环引用不应拖到超时');
});

test('alternates 超过大小或条目上限时判为不可校验', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const alternatesFile = join(repo, '.git', 'objects', 'info', 'alternates');
  await mkdir(join(repo, '.git', 'objects', 'info'), { recursive: true });

  // 超过 64KB：直接拒绝，不尝试读完。
  await writeFile(alternatesFile, `${'#'.repeat(70 * 1024)}\n`);
  const tooLarge = await status(app, cookie, workspaceId);
  assert.equal(tooLarge.statusCode, 409);
  assert.equal(tooLarge.json().error.code, 'REPOSITORY_METADATA_UNVERIFIABLE');

  // 条目数超过上限：同样拒绝。
  await writeFile(alternatesFile, `${Array.from({ length: 70 }, () => join(repo, '.git', 'objects')).join('\n')}\n`);
  const tooMany = await status(app, cookie, workspaceId);
  assert.equal(tooMany.statusCode, 409);
  assert.equal(tooMany.json().error.code, 'REPOSITORY_METADATA_UNVERIFIABLE');

  // 注释与空行不影响合法配置。
  await writeAlternates(join(repo, '.git', 'objects'), ['# 注释', '', join(repo, '.git', 'objects')]);
  assert.equal((await status(app, cookie, workspaceId)).statusCode, 200);
});

test('主仓库与 linked worktree 返回同一公共目录，repoRoot 各自不同', async (t) => {
  const { storage, base, machineId, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const mainWorkspaceId = await addWorkspace(repo);

  const worktreePath = join(base, 'wt-common');
  await git(repo, 'worktree', 'add', '-q', worktreePath, '-b', 'common-key');
  const [mainWorkspace] = await storage.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, mainWorkspaceId));
  const now = Date.now();
  await storage.db.insert(workspaces).values({
    id: 'w-common',
    projectId: mainWorkspace.projectId,
    name: 'common-key',
    path: worktreePath,
    kind: 'worktree',
    gitBranch: 'common-key',
    createdAt: now,
    updatedAt: now,
  });

  const main = await resolveAuthorizedRepo(storage.db, machineId, mainWorkspaceId);
  const linked = await resolveAuthorizedRepo(storage.db, machineId, 'w-common');

  // repoRoot 各自不同：主仓库是自身目录，worktree 是其自身目录。
  assert.notEqual(main.repoRoot, linked.repoRoot);
  assert.equal(main.repoRoot, repo);
  assert.equal(linked.repoRoot, worktreePath);

  // 公共目录是同一份，写路径以它为互斥键。
  assert.equal(main.commonDir, linked.commonDir, '主仓库与 worktree 必须取到同一公共目录');
  assert.equal(main.commonDir, join(repo, '.git'));
  // 必须是 realpath 后的规范绝对路径。
  assert.equal(await realpath(main.commonDir), main.commonDir);
});
