import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import Fastify from 'fastify';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerProject } from '../src/project-registration.ts';
import { openStorage, sessions, workspaces } from '../src/storage.ts';
import { WorktreeListSchema } from '@pi-workspace/shared';
import { createRepoWriteQueue } from '../src/repo-write-queue.ts';
import { registerWorktreeHttp } from '../src/worktree-http.ts';

const execFileAsync = promisify(execFile);
const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;
/** 测试自身的 git 调用环境：显式构造，不把运行测试进程的 GIT_* 变量带进去。 */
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

/** 建一个可用的真实临时仓库：一个已提交文件，user 身份写入本地配置。 */
async function makeRepo(dir) {
  await mkdir(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 'git-test@example.com');
  await git(dir, 'config', 'user.name', 'Git Test');
  await writeFile(join(dir, 'a.txt'), 'one\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', 'init');
  return dir;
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

/**
 * 临时存储 + 认证 + Worktree 路由；返回登记仓库工作区的辅助函数。
 *
 * `options.beforeGitAdd` 用于在容器句柄已持有、git 执行之前注入竞争时序。
 */
async function setup(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-worktree-http-'));
  const dataDir = join(base, 'data');
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  registerWorktreeHttp(app, {
    db: storage.db,
    machineId,
    guard: auth.guard,
    allowedOrigin: ORIGIN,
    queue: createRepoWriteQueue(),
    ...(options.beforeGitAdd ? { beforeGitAdd: options.beforeGitAdd } : {}),
  });

  t.onTestFinished(async () => {
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  /** 登记一个 primary workspace，返回其 id 与路径。 */
  const addWorkspace = async (rootPath, name = 'main') => {
    const registered = await registerProject(storage.db, {
      machineId,
      name: `${name}-project`,
      rootPath,
      workspaceName: name,
      now: () => NOW,
    });
    return { id: registered.workspace.id, projectId: registered.project.id, path: rootPath };
  };

  const cookie = await login(app);
  return { app, storage, base, machineId, cookie, addWorkspace };
}

function headers(cookie, origin = ORIGIN) {
  const result = {};
  if (cookie) result.cookie = cookie;
  if (origin) result.origin = origin;
  return result;
}

const listWorktrees = (app, cookie, projectId) =>
  app.inject({
    method: 'GET',
    url: `/api/v1/projects/${projectId}/worktrees`,
    headers: cookie ? { cookie } : {},
  });

const createWorktree = (app, cookie, workspaceId, payload, origin = ORIGIN) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${workspaceId}/worktrees`,
    headers: headers(cookie, origin),
    payload,
  });

const deleteWorktree = (app, cookie, workspaceId, worktreeId, origin = ORIGIN) =>
  app.inject({
    method: 'DELETE',
    url: `/api/v1/workspaces/${workspaceId}/worktrees/${worktreeId}`,
    headers: headers(cookie, origin),
  });

test('未认证访问 Worktree 路由一律 401，且不创建工作树', async (t) => {
  const { app, base, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  const created = await createWorktree(app, undefined, workspace.id, { branch: 'feat' });
  assert.equal(created.statusCode, 401);
  assert.equal(created.json().error.code, 'UNAUTHENTICATED');
  assert.equal((await listWorktrees(app, undefined, workspace.projectId)).statusCode, 401);
  assert.equal(
    (await deleteWorktree(app, undefined, workspace.id, 'missing')).statusCode,
    401,
  );
  assert.equal(await exists(join(repo, '.worktrees')), false, '未认证请求不得创建目录');
});

test('Origin 不匹配的写请求返回 403，且不创建工作树', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  for (const origin of ['https://evil.example', 'null']) {
    const response = await createWorktree(app, cookie, workspace.id, { branch: 'feat' }, origin);
    assert.equal(response.statusCode, 403, `origin=${origin} 应被拒绝`);
    assert.equal(response.json().error.code, 'ORIGIN_FORBIDDEN');
    assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
  }
  assert.equal(await exists(join(repo, '.worktrees/feat')), false);
});

test('未知工作区与非 Git 目录分别返回 404 与 409', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const plain = join(base, 'plain');
  await mkdir(plain, { recursive: true });
  const workspace = await addWorkspace(plain);

  const unknown = await createWorktree(app, cookie, 'no-such-workspace', { branch: 'feat' });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().error.code, 'RESOURCE_NOT_FOUND');

  const notRepo = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  assert.equal(notRepo.statusCode, 409);
  assert.equal(notRepo.json().error.code, 'NOT_A_REPOSITORY');
});

test('工作区路径被换成符号链接后拒绝，且不写入仓库', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const moved = join(base, 'moved');
  await rm(repo, { recursive: true, force: true });
  await mkdir(moved, { recursive: true });
  await execFileAsync('ln', ['-s', moved, repo], { env: GIT_ENV });

  const response = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'WORKSPACE_PATH_CHANGED');
  assert.equal(await exists(join(moved, '.worktrees')), false);
});

test('创建分支工作树落在 <主仓库>/.worktrees/<name>，并登记为 kind=worktree 的 Workspace', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  const response = await createWorktree(app, cookie, workspace.id, { branch: 'feat/one' });
  assert.equal(response.statusCode, 201, response.body);
  const { worktree } = response.json();
  assert.equal(worktree.branch, 'feat/one');
  assert.equal(worktree.name, 'feat-one');
  assert.equal(response.body.includes(base), false, '响应不得包含本机绝对路径');

  // git 侧真实落地：目录存在、.git 为回指文件、分支已创建。
  const target = join(repo, '.worktrees', 'feat-one');
  assert.ok(await exists(join(target, 'a.txt')), '工作树应检出内容');
  assert.match(await readFile(join(target, '.git'), 'utf8'), /^gitdir: .*\/\.git\/worktrees\//);
  assert.equal((await git(target, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'feat/one');

  // 数据库侧：Workspace 行已登记，路径为真实目录。
  const rows = await storage.db.select().from(workspaces);
  const row = rows.find((item) => item.id === worktree.workspaceId);
  assert.ok(row, '必须登记 Workspace 行');
  assert.equal(row.kind, 'worktree');
  assert.equal(row.path, target);
  assert.equal(row.gitBranch, 'feat/one');

  // 主工作区状态受 .worktrees/ 影响，但本模块不改用户 ignore 文件。
  assert.equal(
    await exists(join(repo, '.git/info/exclude')),
    true,
    'git 初始化的仓库自带 info/exclude',
  );
  const exclude = await readFile(join(repo, '.git/info/exclude'), 'utf8');
  assert.equal(exclude.includes('.worktrees'), false, '不得自动改写用户的 info/exclude');
});

test('创建检出已有分支的工作树，并拒绝被其它工作树占用的分支', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await git(repo, 'branch', 'feature-x');
  const workspace = await addWorkspace(repo);

  const response = await createWorktree(app, cookie, workspace.id, { name: 'cx', branch: 'feature-x' });
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(response.json().worktree.branch, 'feature-x');
  assert.equal((await git(join(repo, '.worktrees/cx'), 'rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'feature-x');

  // 同一分支再建一次：git 拒绝把已检出分支挂到第二个工作树。
  const again = await createWorktree(app, cookie, workspace.id, { name: 'cy', branch: 'feature-x' });
  assert.equal(again.statusCode, 409, again.body);
  assert.ok(['BRANCH_IN_USE', 'BRANCH_EXISTS'].includes(again.json().error.code));
  assert.equal(await exists(join(repo, '.worktrees/cy')), false, '失败不得留下目录');
});

test('创建请求的非法输入一律 400，且不落地', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  const cases = [
    ['缺少 name 与 branch', {}],
    ['null body', null],
    ['name 为空', { name: '   ', branch: 'x' }],
    ['name 含路径分隔符', { name: '../evil', branch: 'x' }],
    ['name 含控制字符', { name: 'a\u0000b', branch: 'x' }],
    ['name 以点开头', { name: '.hidden', branch: 'x' }],
    ['未知字段', { name: 'ok', branch: 'x', force: true }],
    ['branch 为非法 ref', { branch: 'a..b' }],
    ['branch 以短横线开头', { branch: '-evil' }],
    ['branch 含空格', { branch: 'a b' }],
    ['name 过长', { name: 'a'.repeat(65), branch: 'x' }],
  ];
  for (const [label, payload] of cases) {
    const response = await createWorktree(app, cookie, workspace.id, payload);
    assert.equal(response.statusCode, 400, `${label} 应被拒绝：${response.body}`);
    assert.equal(response.json().error.code, 'INVALID_INPUT', `${label} 错误码`);
    assert.equal(response.body.includes(base), false);
  }
  assert.equal(await exists(join(repo, '.worktrees')), false, '非法请求不得创建目录');
});

test('列举工作树：只返回已登记字段，不返回本机绝对路径', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const created = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  assert.equal(created.statusCode, 201, created.body);

  const response = await listWorktrees(app, cookie, workspace.projectId);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.body.includes(base), false, '列举结果不得泄露绝对路径');
  const { worktrees } = response.json();
  assert.equal(Array.isArray(worktrees), true);
  assert.equal(worktrees.length, 1);
  const [item] = worktrees;
  assert.equal(item.branch, 'feat');
  assert.equal(item.kind, 'worktree');
  assert.equal(item.workspaceId, created.json().worktree.workspaceId);
  assert.equal('path' in item, false, 'DTO 不含路径字段');
  assert.match(item.headOid ?? '', /^[0-9a-f]{40}$/);
});

test('列举：工作树被 prune 后 headOid 严格为 null，且整条仍可通过 shared schema', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const { worktree } = (await createWorktree(app, cookie, workspace.id, { branch: 'gone' })).json();

  // 目录与 git 记录一起消失，只留数据库行（模拟被手工删除或 prune 过的历史记录）。
  await git(repo, 'worktree', 'remove', join(repo, '.worktrees/gone'));
  await rm(join(repo, '.git/worktrees/gone'), { recursive: true, force: true });
  await git(repo, 'worktree', 'prune');

  const response = await listWorktrees(app, cookie, workspace.projectId);
  assert.equal(response.statusCode, 200, response.body);
  const item = response.json().worktrees.find((entry) => entry.workspaceId === worktree.workspaceId);
  assert.ok(item, '已登记的行仍应列出');
  // 严格等于 null：不允许退化成空串或省略字段，否则前端无法区分「无 HEAD」与「接口缺字段」。
  assert.strictEqual(item.headOid, null);
  assert.strictEqual(typeof item.headOid, 'object');
  assert.equal(WorktreeListSchema.safeParse(response.json()).success, true, '响应必须通过 shared 契约');
});

test('列举时不会把文件系统上存在但未登记的工作树当成授权工作树', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  // 直接绕开 API 建一个工作树，模拟他人手工创建 / 伪造。
  await git(repo, 'worktree', 'add', '-q', '-b', 'rogue', join(repo, '.worktrees', 'rogue'));

  const response = await listWorktrees(app, cookie, workspace.projectId);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().worktrees, [], '未经 API 登记的工作树不出现在授权列表');
});

test('删除工作树：清掉目录并删除其 Workspace 行', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const created = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  assert.equal(created.statusCode, 201, created.body);
  const { worktree } = created.json();

  const response = await deleteWorktree(app, cookie, workspace.id, worktree.workspaceId);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().removed, true);
  assert.equal(await exists(join(repo, '.worktrees/feat')), false, '工作树目录应被删除');

  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), false, 'Workspace 行应删除');
  // 主工作区不受影响；分支属于用户命名的 ref，删除工作树时不代为删除。
  assert.ok(await exists(join(repo, 'a.txt')));
  assert.equal((await git(repo, 'branch', '--list', 'feat')).trim().length > 0, true, '分支保留');
});

test('删除工作树：有未提交改动时拒绝，且目录与记录都保留', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const created = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  const { worktree } = created.json();
  const target = join(repo, '.worktrees/feat');
  await writeFile(join(target, 'a.txt'), 'dirty\n');
  await writeFile(join(target, 'untracked.txt'), 'new\n');

  const response = await deleteWorktree(app, cookie, workspace.id, worktree.workspaceId);
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'WORKTREE_DIRTY');
  assert.ok(await exists(join(target, 'untracked.txt')), '用户数据必须保留');
  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), true, '记录应保留');
});

test('删除工作树：仍有关联会话时拒绝，且工作树保持可用', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const created = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  const { worktree } = created.json();
  await storage.db.insert(sessions).values({
    id: '11111111-1111-4111-8111-111111111111',
    workspaceId: worktree.workspaceId,
    piSessionId: 'pi-test',
    piSessionFile: join(base, 'pi.jsonl'),
    title: 'session',
    status: 'idle',
    modelProvider: null,
    modelId: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastActiveAt: NOW,
  });

  const response = await deleteWorktree(app, cookie, workspace.id, worktree.workspaceId);
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'WORKSPACE_IN_USE');
  assert.ok(await exists(join(repo, '.worktrees/feat/a.txt')));
  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), true);
});

test('删除工作树：登记的工作树目录已消失时收敛记录，不报错', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const { worktree } = (await createWorktree(app, cookie, workspace.id, { branch: 'feat' })).json();
  await rm(join(repo, '.worktrees/feat'), { recursive: true, force: true });

  const response = await deleteWorktree(app, cookie, workspace.id, worktree.workspaceId);
  assert.equal(response.statusCode, 200, response.body);
  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), false);
  const listed = (await git(repo, 'worktree', 'list', '--porcelain')).toString();
  assert.equal(listed.includes('.worktrees/feat'), false, 'git 侧残留应被 prune');
});

test('并发创建同名工作树：只有一个成功，另一个得到明确冲突', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  const [first, second] = await Promise.all([
    createWorktree(app, cookie, workspace.id, { name: 'same', branch: 'same' }),
    createWorktree(app, cookie, workspace.id, { name: 'same', branch: 'same' }),
  ]);
  const codes = [first.statusCode, second.statusCode].sort();
  assert.deepEqual(codes, [201, 409], `${first.statusCode}/${second.statusCode}`);

  const rows = await listWorktrees(app, cookie, workspace.projectId);
  assert.equal(rows.json().worktrees.length, 1, '只应留下一个工作树');
});

test('创建失败不删除已有分支，也不强制删除已存在的目录', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  // 目标目录已被用户占用且有内容：不得 force 覆盖或删除。
  const occupied = join(repo, '.worktrees', 'busy');
  await mkdir(occupied, { recursive: true });
  await writeFile(join(occupied, 'precious.txt'), 'user data\n');
  const response = await createWorktree(app, cookie, workspace.id, { name: 'busy', branch: 'busy' });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(await readFile(join(occupied, 'precious.txt'), 'utf8'), 'user data\n', '用户数据必须保留');

  // 分支已存在：检出该分支而不是拒绝，且不得重写或删除它。
  await git(repo, 'branch', 'kept');
  const before = (await git(repo, 'rev-parse', 'refs/heads/kept')).trim();
  const conflict = await createWorktree(app, cookie, workspace.id, { name: 'k1', branch: 'kept' });
  assert.equal(conflict.statusCode, 201, conflict.body);
  assert.equal((await git(repo, 'rev-parse', 'refs/heads/kept')).trim(), before, '既有分支不得被改写');
});

test('仓库没有提交时创建失败并给出可恢复的明确错误', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = join(base, 'empty');
  await mkdir(repo, { recursive: true });
  await git(repo, 'init', '-q', '-b', 'main');
  const workspace = await addWorkspace(repo);

  const response = await createWorktree(app, cookie, workspace.id, { branch: 'feat' });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.body.includes(base), false);
  assert.equal(await exists(join(repo, '.worktrees/feat')), false, '失败不得留下目录');
});

test('.worktrees 是指向仓库外的符号链接时拒绝创建，且外部目录不被写入', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const outside = join(base, 'outside-sentinel');
  await mkdir(outside, { recursive: true });
  // 外部 sentinel：内容必须原封不动。
  await writeFile(join(outside, 'sentinel.txt'), 'do not touch\n');
  await execFileAsync('ln', ['-s', outside, join(repo, '.worktrees')], { env: GIT_ENV });
  const workspace = await addWorkspace(repo);

  const response = await createWorktree(app, cookie, workspace.id, { branch: 'escape' });
  assert.ok([409].includes(response.statusCode), response.body);
  assert.equal(response.json().error.code, 'WORKTREE_ROOT_UNSAFE');
  assert.equal(response.body.includes(base), false);

  const remaining = (await readdir(outside)).sort();
  assert.deepEqual(remaining, ['sentinel.txt'], '外部目录不得被写入任何内容');
  assert.equal(await readFile(join(outside, 'sentinel.txt'), 'utf8'), 'do not touch\n');
});

test('.worktrees/<name> 目标本身是指向仓库外的符号链接时拒绝', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const outside = join(base, 'outside-target');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'keep.txt'), 'keep\n');
  await mkdir(join(repo, '.worktrees'), { recursive: true });
  await execFileAsync('ln', ['-s', outside, join(repo, '.worktrees', 'evil')], { env: GIT_ENV });
  const workspace = await addWorkspace(repo);

  const response = await createWorktree(app, cookie, workspace.id, { name: 'evil', branch: 'evil' });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'WORKTREE_PATH_EXISTS');
  assert.deepEqual((await readdir(outside)).sort(), ['keep.txt'], '外部目录不得被写入');
});

test('删除：git 已不再记录的目录不会被递归删除，返回 UNMANAGED', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const { worktree } = (await createWorktree(app, cookie, workspace.id, { branch: 'f1' })).json();
  const target = join(repo, '.worktrees/f1');
  // 模拟 git 元数据被手工清掉、目录仍存在，且目录里有并发写入的内容。
  await rm(join(repo, '.git/worktrees/f1'), { recursive: true, force: true });
  await writeFile(join(target, 'concurrent.txt'), 'late write\n');

  const response = await deleteWorktree(app, cookie, workspace.id, worktree.workspaceId);
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'WORKTREE_UNMANAGED');
  assert.equal(await readFile(join(target, 'concurrent.txt'), 'utf8'), 'late write\n', '不得删除用户数据');
  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), true, '记录保留');
});

test('删除：跨项目的工作树记录返回 404，不误删', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repoA = await makeRepo(join(base, 'repo-a'));
  const repoB = await makeRepo(join(base, 'repo-b'));
  const wsA = await addWorkspace(repoA, 'a');
  const wsB = await addWorkspace(repoB, 'b');
  const { worktree } = (await createWorktree(app, cookie, wsB.id, { branch: 'b-feat' })).json();

  // 用 A 的主工作区去删 B 的工作树。
  const response = await deleteWorktree(app, cookie, wsA.id, worktree.workspaceId);
  assert.equal(response.statusCode, 404, response.body);
  assert.equal(response.json().error.code, 'RESOURCE_NOT_FOUND');
  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), true);
});

test('列举沿用已授权主工作区解析，仓库元数据被替换时整体失败而不是静默返回空', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const outside = join(base, 'outside-meta');
  await mkdir(outside, { recursive: true });
  await git(outside, 'init', '-q', '-b', 'main');
  // 把主仓库 .git 换成指向外部仓库的 .git 文件：元数据授权检查必须拒绝。
  await rm(join(repo, '.git'), { recursive: true, force: true });
  await writeFile(join(repo, '.git'), `gitdir: ${join(outside, '.git')}\n`);

  const response = await listWorktrees(app, cookie, workspace.projectId);
  assert.ok(response.statusCode >= 400, `应失败而不是返回空列表：${response.body}`);
  assert.equal(response.body.includes(base), false, '错误响应不得泄露绝对路径');
});
test('落库失败时清理工作树目录、保留分支并返回错误', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  // 让插入必然失败：把 workspaces 表换成带触发器的视图，任何插入都抛错。
  await storage.client.execute('ALTER TABLE workspaces RENAME TO workspaces_real');
  await storage.client.execute(
    'CREATE VIEW workspaces AS SELECT * FROM workspaces_real',
  );
  await storage.client.execute(
    `CREATE TRIGGER workspaces_insert_block BEFORE INSERT ON workspaces_real
     BEGIN SELECT RAISE(ABORT, 'blocked by test'); END`,
  );
  t.onTestFinished(async () => {
    try {
      await storage.client.execute('DROP TRIGGER IF EXISTS workspaces_insert_block');
      await storage.client.execute('DROP VIEW IF EXISTS workspaces');
      await storage.client.execute('ALTER TABLE workspaces_real RENAME TO workspaces');
    } catch {
      // 清理尽力而为，临时库随测试目录一起删除。
    }
  });

  const response = await createWorktree(app, cookie, workspace.id, { branch: 'survive' });
  assert.ok(response.statusCode >= 400, response.body);
  const worktreePath = join(repo, '.worktrees', 'survive');
  assert.equal(await exists(worktreePath), false, '清理成功时 Git 会删除工作树目录');
  assert.equal((await git(repo, 'worktree', 'list')).includes(worktreePath), false, 'Git 记录应清理');
  // 分支保留：hook 或外部进程可能在创建后追加提交，删分支会丢数据。
  const branch = (await git(repo, 'branch', '--list', 'survive')).trim();
  assert.equal(branch.length > 0, true, '落库失败不得删除已创建的分支');
});

test('三个并发同名请求都在有限时间内返回，不因排队超时挂死', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);

  const results = await Promise.all([
    createWorktree(app, cookie, workspace.id, { name: 'q', branch: 'q' }),
    createWorktree(app, cookie, workspace.id, { name: 'q', branch: 'q' }),
    createWorktree(app, cookie, workspace.id, { name: 'q', branch: 'q' }),
  ]);
  const codes = results.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [201, 409, 409], codes.join(','));
  const listed = await listWorktrees(app, cookie, workspace.projectId);
  assert.equal(listed.json().worktrees.length, 1);
});

test('队列：互斥峰值为 1，中间等待者超时后后续仍等首任务', async () => {
  const queue = createRepoWriteQueue({ queueTimeoutMs: 60 });
  let active = 0;
  let peak = 0;
  let firstDone = false;
  const order = [];

  const first = queue.run('repo', async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 120));
    active -= 1;
    firstDone = true;
    order.push('first');
  });

  // 第二个在首任务运行期间入队，必然排到 60ms 后超时。
  const second = queue.run('repo', async () => {
    order.push('second');
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, code: error.code }),
  );

  // 让首任务先跑起来，第三个再入队；它在 60ms 内同样会超时，
  // 因此这里只验证它绝不会「越过首任务提前执行」。
  const third = queue.run('repo', async () => {
    order.push('third');
    assert.equal(firstDone, true, '任何任务都不得越过仍在运行的首任务');
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, code: error.code }),
  );

  await first;
  assert.deepEqual(await second, { ok: false, code: 'REPO_WRITE_BUSY' });
  const thirdResult = await third;
  // 超时是可以接受的；关键是它没有在首任务结束前执行。
  if (thirdResult.ok) assert.deepEqual(order, ['first', 'third']);

  // 队列在首任务结束后恢复：新请求立刻能跑，且峰值为 1。
  await queue.run('repo', async () => {
    order.push('after');
  });
  assert.equal(order.at(-1), 'after', '首任务结束后队列必须恢复');
  assert.equal(peak, 1, '同一仓库的互斥峰值必须是 1');
  assert.equal(queue.isBusy('repo'), false);
});

test('队列：首任务抛错后后续仍能继续，不永久挂起', async () => {
  const queue = createRepoWriteQueue({ queueTimeoutMs: 500 });
  await assert.rejects(queue.run('repo', async () => {
    throw new Error('boom');
  }), /boom/);
  await queue.run('repo', async () => {});
  assert.equal(queue.isBusy('repo'), false);
});

test('共享队列：提交与 worktree 创建在同一仓库上互斥', async () => {
  const queue = createRepoWriteQueue({ queueTimeoutMs: 5000 });
  const order = [];
  let peak = 0;
  let active = 0;
  const work = (label) => queue.run('repo', async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 20));
    order.push(label);
    active -= 1;
  });
  await Promise.all([work('commit'), work('worktree-add'), work('worktree-remove')]);
  assert.equal(peak, 1, '提交与 worktree 写操作不得同仓库并发');
  assert.equal(order.length, 3);
});

test('删除：登记路径被换成外部仓库链接时拒绝读取 Git 状态，外部 clean filter 不被执行', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspace = await addWorkspace(repo);
  const { worktree } = (await createWorktree(app, cookie, workspace.id, { branch: 'feat' })).json();

  // 外部仓库：配置 clean filter，一旦被 git 执行就留下探针文件。
  const external = join(base, 'external');
  const probe = join(base, 'FILTER_EXECUTED');
  await mkdir(external, { recursive: true });
  await git(external, 'init', '-q', '-b', 'main');
  await git(external, 'config', 'user.email', 't@example.com');
  await git(external, 'config', 'user.name', 'T');
  const filterScript = join(base, 'filter.sh');
  await writeFile(filterScript, `#!/bin/sh\necho executed > "${probe}"\ncat\n`);
  await chmod(filterScript, 0o755);
  await git(external, 'config', 'filter.evil.clean', filterScript);
  await git(external, 'config', 'filter.evil.required', 'false');
  await writeFile(join(external, '.gitattributes'), '*.txt filter=evil\n');
  await writeFile(join(external, 'outside.txt'), 'v1\n');
  await git(external, 'add', '-A');
  await git(external, 'commit', '-qm', 'init');
  // 保持脏状态，让 status 必须真正读取工作树内容。
  await writeFile(join(external, 'outside.txt'), 'v2-dirty\n');
  await rm(probe, { force: true });

  // 把登记的 worktree 路径换成指向外部仓库的符号链接。
  const wtPath = join(repo, '.worktrees', 'feat');
  await rm(wtPath, { recursive: true, force: true });
  await execFileAsync('ln', ['-s', external, wtPath], { env: GIT_ENV });

  const response = await deleteWorktree(app, cookie, workspace.id, worktree.workspaceId);
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'WORKTREE_STATE_UNKNOWN');
  assert.equal(response.body.includes(base), false, '错误响应不得泄露绝对路径');

  // 关键断言：外部仓库的 clean filter 绝不能被本模块执行。
  assert.equal(await exists(probe), false, '不得对外部仓库执行 clean filter');
  assert.equal(await readFile(join(external, 'outside.txt'), 'utf8'), 'v2-dirty\n');
  const rows = await storage.db.select().from(workspaces);
  assert.equal(rows.some((row) => row.id === worktree.workspaceId), true, '记录保留');
});

/** 在容器句柄已持有、git 执行之前把容器换成指向外部的符号链接。 */
async function swapContainerToSymlink(repoRoot, outside) {
  const container = join(repoRoot, '.worktrees');
  await rm(container, { recursive: true, force: true });
  await execFileAsync('ln', ['-s', outside, container], { env: GIT_ENV });
}

/** 在容器句柄已持有、git 执行之前把真实容器 rename 到仓库外，原处留符号链接。 */
async function renameContainerOutside(repoRoot, outside) {
  const container = join(repoRoot, '.worktrees');
  const parked = join(outside, 'parked');
  await execFileAsync('mv', [container, parked], { env: GIT_ENV });
  await execFileAsync('ln', ['-s', parked, container], { env: GIT_ENV });
  return parked;
}

test('竞态：容器被换成外部符号链接，外部目录零写入', async (t) => {
  const outside = join(tmpdir(), `pi-wt-swap-${process.pid}-${Date.now()}`);
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'sentinel.txt'), 'do not touch\n');

  let repoRoot;
  const { app, base, cookie, addWorkspace } = await setup(t, {
    beforeGitAdd: async () => {
      if (repoRoot) await swapContainerToSymlink(repoRoot, outside);
    },
  });
  const repo = await makeRepo(join(base, 'repo'));
  repoRoot = repo;
  const workspace = await addWorkspace(repo);

  try {
    const response = await createWorktree(app, cookie, workspace.id, { branch: 'swap-race' });
    // 外部目录必须零写入。
    assert.deepEqual((await readdir(outside)).sort(), ['sentinel.txt'], '外部目录不得被写入');
    assert.equal(await readFile(join(outside, 'sentinel.txt'), 'utf8'), 'do not touch\n');
    // 失败时错误不得泄露绝对路径。
    if (response.statusCode !== 201) {
      assert.ok(response.statusCode >= 400, response.body);
      assert.equal(response.body.includes(base), false);
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test('竞态：真实容器被 rename 到仓库外，检测越界并明确失败不登记', async (t) => {
  const outside = join(tmpdir(), `pi-wt-park-${process.pid}-${Date.now()}`);
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'sentinel.txt'), 'do not touch\n');

  let repoRoot;
  let parked;
  const { app, base, cookie, addWorkspace } = await setup(t, {
    beforeGitAdd: async () => {
      if (repoRoot) parked = await renameContainerOutside(repoRoot, outside);
    },
  });
  const repo = await makeRepo(join(base, 'repo'));
  repoRoot = repo;
  const workspace = await addWorkspace(repo);

  try {
    const response = await createWorktree(app, cookie, workspace.id, { branch: 'park-race' });

    // 残余边界（同权限 rename）：fd 固定 inode 但不固定祖先，git 可能写进被移走的目录。
    // 本用例锁定的是「必须检测并明确失败，绝不登记为可用工作树」。
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error.code, 'WORKTREE_PATH_REPLACED');
    assert.equal(response.body.includes(base), false, '错误响应不得泄露绝对路径');

    // 未登记：列举里不能出现这条越界结果。
    const listed = await listWorktrees(app, cookie, workspace.projectId);
    assert.deepEqual(listed.json().worktrees, [], '越界结果不得登记为工作树');

    // 外部 sentinel 目录本身不得被写入（只能是被移走的旧 inode 收到写入）。
    assert.equal(await readFile(join(outside, 'sentinel.txt'), 'utf8'), 'do not touch\n');

    // 实测旧 inode 落点：报出写入实际发生在哪里，供文档与残余风险记录对齐。
    assert.ok(parked, '测试应完成 rename');
    const landedInParked = await exists(join(parked, 'park-race'));
    t.report?.({ message: `parked 落点存在 = ${landedInParked}（${join(parked, 'park-race')}）` });
    // 无论写入是否已发生，都必须满足：外部目录 zero-write + 未登记 + 明确 409。
    assert.equal(
      (await readdir(outside)).filter((name) => name !== 'sentinel.txt' && name !== 'parked').length,
      0,
      '外部目录不得出现额外条目',
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
