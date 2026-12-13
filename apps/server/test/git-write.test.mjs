import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import Fastify from 'fastify';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { registerGitWrite } from '../src/git-write.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerProject } from '../src/project-registration.ts';
import { openStorage } from '../src/storage.ts';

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

/** 建一个可用的真实临时仓库（含 user 配置，允许后续 commit）。 */
async function makeRepo(dir, { commits = true } = {}) {
  await mkdir(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 'git-test@example.com');
  await git(dir, 'config', 'user.name', 'Git Test');
  if (commits) {
    await writeFile(join(dir, 'a.txt'), 'one\n');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', 'init');
  }
  return dir;
}

/** 临时存储 + 认证 + Git 写路由；返回登记工作区的辅助函数。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-git-write-'));
  const dataDir = join(base, 'data');
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  registerGitWrite(app, { db: storage.db, machineId, guard: auth.guard, allowedOrigin: ORIGIN });

  t.onTestFinished(async () => {
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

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
  return { app, base, machineId, cookie, addWorkspace };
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
 * 提交 POST。
 *
 * cookie 为 undefined 模拟未认证请求；origin 为 null 模拟「完全没有 Origin 头」的
 * 跨站请求（不能用默认参数：显式传 undefined 会被默认值吞掉，请求又会带上合法 Origin，
 * 测不到缺失 Origin 这条防线）。
 */
function post(app, cookie, workspaceId, suffix, payload, origin = ORIGIN) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin !== null) headers.origin = origin;
  return app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${workspaceId}/git/${suffix}`,
    headers,
    payload,
  });
}

const commit = (app, cookie, workspaceId, payload, origin) =>
  post(app, cookie, workspaceId, 'commits', payload, origin);
const createBranch = (app, cookie, workspaceId, payload, origin) =>
  post(app, cookie, workspaceId, 'branches', payload, origin);
const checkout = (app, cookie, workspaceId, payload, origin) =>
  post(app, cookie, workspaceId, 'checkout', payload, origin);

/** 读取某次提交的完整信息，用于断言真实落库结果。 */
async function showCommit(repo, ref = 'HEAD') {
  const raw = await git(repo, 'show', '-s', '--format=%H%x00%s%x00%an <%ae>', ref);
  const [oid, subject, author] = raw.replace(/\n$/, '').split('\u0000');
  return { oid, subject, author };
}

async function currentBranch(repo) {
  return (await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
}

test('未认证访问 Git 写路由一律 401，且不产生提交', async (t) => {
  const { app, base, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const before = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'a.txt'), 'changed\n');
  await git(repo, 'add', 'a.txt');

  const response = await commit(app, undefined, workspaceId, { message: 'should not land' });
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, 'UNAUTHENTICATED');
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), before, '未认证请求不得改变 HEAD');
});

test('Origin 不匹配的写请求返回 403，且不改变仓库', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const before = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'a.txt'), 'changed\n');
  await git(repo, 'add', 'a.txt');

  // body 必须合法：否则先被 schema 挡成 400，测不到 Origin 这条防线。
  // null 表示「完全没有 Origin 头」，不能用 undefined（会被默认参数替换成合法 Origin）。
  for (const origin of ['https://evil.example', null]) {
    const response = await commit(app, cookie, workspaceId, { message: 'nope', paths: ['a.txt'] }, origin);
    assert.equal(response.statusCode, 403, `origin=${String(origin)} 应被拒绝`);
    assert.equal(response.json().error.code, 'ORIGIN_FORBIDDEN');
    assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
  }
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), before);
});

/** 提交请求的非法输入表；每项都必须 400 且不落地。 */
const INVALID_COMMIT_BODIES = [
  ['缺少 message', {}],
  ['null body', null],
  ['空白 message', { message: '   \n\t ' }],
  ['message 为数字', { message: 1 }],
  ['message 不是标量', { message: { a: 1 } }],
  ['未知字段', { message: 'ok', amend: true }],
  ['控制字符', { message: 'hello \u001b[31m' }],
  ['NUL 字符', { message: 'hello\u0000' }],
  ['缺少 paths', { message: 'ok', paths: [] }],
  ['paths 不是数组', { message: 'ok', paths: 'a.txt' }],
  ['paths 超过上限', { message: 'ok', paths: Array.from({ length: 101 }, (_, i) => `f${i}.txt`) }],
  ['短横线开头', { message: 'ok', paths: ['--force'] }],
  ['绝对路径', { message: 'ok', paths: ['/etc/passwd'] }],
  ['穿越路径', { message: 'ok', paths: ['../outside.txt'] }],
  ['含空段', { message: 'ok', paths: ['a//b'] }],
  ['含 . 段', { message: 'ok', paths: ['./a.txt'] }],
];

test('提交请求的越界与非法输入一律 400 INVALID_INPUT 且不落地', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const before = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'a.txt'), 'changed\n');

  for (const [label, payload] of INVALID_COMMIT_BODIES) {
    const response = await commit(app, cookie, workspaceId, payload);
    assert.equal(response.statusCode, 400, `${label} 应被拒绝`);
    assert.equal(response.json().error.code, 'INVALID_INPUT', `${label} 错误码`);
    assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
  }
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), before, '非法请求不得改变 HEAD');
});

test('提交 message 超过长度上限时拒绝', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  const response = await commit(app, cookie, workspaceId, {
    message: 'x'.repeat(4001),
    paths: ['a.txt'],
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, 'INVALID_INPUT');

  // 上限内必须真的能提交：先制造一处真实改动，否则「无改动」的 409 会掩盖长度校验结果。
  await writeFile(join(repo, 'a.txt'), 'changed\n');
  const boundary = await commit(app, cookie, workspaceId, {
    message: 'x'.repeat(4000),
    paths: ['a.txt'],
  });
  assert.equal(boundary.statusCode, 200, '上限内的 message 必须可用');
});

test('提交指定路径：只把列出的文件放进提交，保留其余暂存内容', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await writeFile(join(repo, 'b.txt'), 'bee\n');
  await writeFile(join(repo, 'kept.txt'), 'already\n');
  await git(repo, 'add', 'kept.txt');
  const workspaceId = await addWorkspace(repo);

  await writeFile(join(repo, 'a.txt'), 'one changed\n');
  await writeFile(join(repo, 'untracked.txt'), 'new\n');

  const response = await commit(app, cookie, workspaceId, {
    message: 'feat: 更新 a 与新增 untracked',
    paths: ['a.txt', 'untracked.txt'],
  });
  assert.equal(response.statusCode, 200, response.body);
  const { commit: body } = response.json();
  assert.match(body.oid, /^[0-9a-f]{40}$/);
  assert.equal(body.branch, 'main');
  assert.equal(body.summary, 'feat: 更新 a 与新增 untracked');
  assert.deepEqual([...body.paths].sort(), ['a.txt', 'untracked.txt']);
  assert.doesNotMatch(response.body, /@@|diff --git/, '提交响应不返回补丁正文');

  // 真实落库：HEAD 指向新提交，且新提交只含列出的两个文件。
  const head = await showCommit(repo);
  assert.equal(head.oid, body.oid);
  assert.equal(head.subject, 'feat: 更新 a 与新增 untracked');
  const committed = (await git(repo, 'show', '--name-only', '--format=', body.oid))
    .split('\n')
    .filter(Boolean)
    .sort();
  assert.deepEqual(committed, ['a.txt', 'untracked.txt']);
  // 之前已暂存但与本次无关的文件仍留在暂存区。
  const staged = (await git(repo, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean);
  assert.deepEqual(staged, ['kept.txt']);
});

test('提交包含重命名、删除与中文空格路径', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await writeFile(join(repo, '子 目录.txt'), 'zh\n');
  await writeFile(join(repo, 'doomed.txt'), 'bye\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', 'seed');
  const workspaceId = await addWorkspace(repo);

  await git(repo, 'mv', 'a.txt', 'renamed.txt');
  await rm(join(repo, 'doomed.txt'));
  await writeFile(join(repo, '子 目录.txt'), 'zh changed\n');

  const response = await commit(app, cookie, workspaceId, {
    message: 'chore: 重命名与删除',
    // 客户端把重命名的两端都交给提交：只给新路径时旧路径不会被登记为删除。
    paths: ['a.txt', 'renamed.txt', 'doomed.txt', '子 目录.txt'],
  });
  assert.equal(response.statusCode, 200, response.body);
  const { commit: body } = response.json();
  const committed = (await git(repo, 'show', '--name-status', '--format=', body.oid))
    .split('\n')
    .filter(Boolean);
  // 重命名状态的完整写法带相似度（如 R100），只比较首字母判定的变更类型。
  assert.deepEqual(committed.map((line) => line.charAt(0)).sort(), ['D', 'M', 'R']);
  assert.equal((await git(repo, 'status', '--porcelain')).trim(), '', '提交后工作区应干净');
});

test('提交保留 hooks：pre-commit 拒绝时返回明确错误且不产生提交', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const hooksDir = join(repo, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  const hook = join(hooksDir, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
  const workspaceId = await addWorkspace(repo);
  const before = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'a.txt'), 'blocked\n');

  const response = await commit(app, cookie, workspaceId, { message: 'blocked', paths: ['a.txt'] });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'GIT_CONFLICT');
  assert.equal(response.body.includes(base), false, '错误响应不得泄露本机绝对路径');
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), before, 'hook 拒绝后不得产生提交');
  // 被拒绝的路径不得留在暂存区，避免污染用户后续提交。
  const staged = (await git(repo, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean);
  assert.deepEqual(staged, []);
});

test('提交对未修改的路径返回 409，且不留暂存残留', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  const response = await commit(app, cookie, workspaceId, { message: 'noop', paths: ['a.txt'] });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'GIT_CONFLICT');
  assert.equal((await git(repo, 'diff', '--cached', '--name-only')).trim(), '');
});

test('提交要求已配置 user.identity（global），否则 409 而不是失败退出', async (t) => {
  // 本机全局身份是否存在无法在测试中安全改写；只在确实缺失时验证，否则跳过。
  let identity;
  try {
    identity = (await execFileAsync('git', ['config', '--global', 'user.email'], { env: GIT_ENV })).stdout.trim();
  } catch {
    identity = '';
  }
  if (identity !== '') {
    assert.ok(true, '本机已配置全局 user.email，跳过缺失身份分支');
    return;
  }

  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'), { commits: false });
  await git(repo, 'config', '--unset', 'user.email');
  await git(repo, 'config', '--unset', 'user.name');
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'x\n');
  await git(repo, 'add', 'a.txt');

  const response = await commit(app, cookie, workspaceId, { message: 'no identity', paths: ['a.txt'] });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'GIT_IDENTITY_MISSING');
});

test('并发提交同一路径：一个成功，另一个返回明确冲突', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'race\n');

  const [first, second] = await Promise.all([
    commit(app, cookie, workspaceId, { message: 'race-1', paths: ['a.txt'] }),
    commit(app, cookie, workspaceId, { message: 'race-2', paths: ['a.txt'] }),
  ]);
  const codes = [first.statusCode, second.statusCode].sort();
  assert.deepEqual(codes, [200, 409], `并发结果：${first.statusCode}/${second.statusCode} ${first.body}${second.body}`);
  const loser = first.statusCode === 409 ? first : second;
  assert.equal(loser.json().error.code, 'GIT_CONFLICT');
  // 只产生一个提交，工作区保持干净。
  const log = (await git(repo, 'log', '--oneline', '-2')).trim().split('\n');
  assert.equal(log.length, 2);
  assert.equal((await git(repo, 'status', '--porcelain')).trim(), '');
});

test('创建分支：校验名称、拒绝已存在与非法 ref 表达式', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  const created = await createBranch(app, cookie, workspaceId, { name: 'feature/x-1' });
  assert.equal(created.statusCode, 201, created.body);
  const { branch } = created.json();
  assert.equal(branch.name, 'feature/x-1');
  assert.equal(branch.created, true);
  assert.equal(branch.headOid, (await git(repo, 'rev-parse', 'HEAD')).trim());
  assert.equal(await currentBranch(repo), 'main', '创建分支不得切换当前分支');

  const duplicate = await createBranch(app, cookie, workspaceId, { name: 'feature/x-1' });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().error.code, 'GIT_REF_EXISTS');

  const invalid = [
    '',
    '   ',
    '-start',
    'has space',
    'has~tilde',
    'has^caret',
    'has:colon',
    'has?question',
    'has*star',
    'has[bracket',
    'has\\backslash',
    'double//slash',
    'ends/',
    'ends.lock',
    'ends.',
    'trailing dash-',
    '@',
    '@{',
    'a\u0000b',
    'a\u000bb',
  ];
  for (const name of invalid) {
    const response = await createBranch(app, cookie, workspaceId, { name });
    assert.equal(response.statusCode, 400, `${JSON.stringify(name)} 应被拒绝`);
    assert.equal(response.json().error.code, 'INVALID_REF_NAME', `${JSON.stringify(name)} 错误码`);
  }
  // 合法名称仍可用，证明拒绝来自校验而非路由整体失败。
  assert.equal((await createBranch(app, cookie, workspaceId, { name: 'release-2.0' })).statusCode, 201);
});

test('创建分支在无提交的仓库返回 409，未知字段返回 400', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const empty = await makeRepo(join(base, 'empty'), { commits: false });
  const emptyId = await addWorkspace(empty, 'empty');

  const unborn = await createBranch(app, cookie, emptyId, { name: 'first' });
  assert.equal(unborn.statusCode, 409);
  assert.equal(unborn.json().error.code, 'GIT_CONFLICT');

  const repo = await makeRepo(join(base, 'repo'));
  const repoId = await addWorkspace(repo, 'repo');
  const extra = await createBranch(app, cookie, repoId, { name: 'ok', startPoint: 'main' });
  assert.equal(extra.statusCode, 400);
  assert.equal(extra.json().error.code, 'INVALID_INPUT');
});

test('切换分支：成功切换并返回新分支名，路径穿越与未知分支被拒绝', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await git(repo, 'branch', 'existing');
  const workspaceId = await addWorkspace(repo);

  const switched = await checkout(app, cookie, workspaceId, { name: 'existing' });
  assert.equal(switched.statusCode, 200, switched.body);
  assert.equal(switched.json().repository.branch, 'existing');
  assert.equal(switched.json().repository.detached, false);
  assert.equal(await currentBranch(repo), 'existing');

  const missing = await checkout(app, cookie, workspaceId, { name: 'no-such-branch' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'REF_NOT_FOUND');
  assert.equal(missing.body.includes(base), false, '错误响应不得泄露本机绝对路径');
  // 失败后仍停在原分支，未进入游离 HEAD。
  assert.equal(await currentBranch(repo), 'existing');
  assert.equal((await git(repo, 'status', '--porcelain=v2', '--branch')).includes('# branch.head (detached)'), false);

  for (const name of ['../../etc', '@{-1}', 'a b', '-d', 'origin/x']) {
    const response = await checkout(app, cookie, workspaceId, { name });
    if (name === '../../etc') {
      assert.equal(response.statusCode, 400);
    } else {
      // 合法字符但不存在 / 非法字符：都不得切换，错误码必须是明确定义的业务码。
      assert.ok(
        [400, 404].includes(response.statusCode),
        `${JSON.stringify(name)} 状态码 ${response.statusCode}`,
      );
      assert.ok(['INVALID_REF_NAME', 'REF_NOT_FOUND'].includes(response.json().error.code));
    }
    assert.equal(await currentBranch(repo), 'existing', `${JSON.stringify(name)} 不得改变当前分支`);
  }
});

test('切换分支遇到会丢失改动的本地变化时返回 409，且不改动工作区', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await git(repo, 'checkout', '-q', '-b', 'other');
  await writeFile(join(repo, 'a.txt'), 'other branch\n');
  await git(repo, 'commit', '-qam', 'other');
  await git(repo, 'checkout', '-q', 'main');
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'local edit that would be lost\n');

  const response = await checkout(app, cookie, workspaceId, { name: 'other' });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'GIT_CONFLICT');
  assert.equal(await currentBranch(repo), 'main');
  assert.equal((await git(repo, 'show', 'HEAD:a.txt')).trim(), 'one');
  await assert.doesNotReject(() => access(join(repo, 'a.txt')));
});

test('仓库内恶意配置不会被执行（fsmonitor、commit 钩子仍按正常语义运行）', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const marker = join(base, 'fsmonitor-ran');

  await git(repo, 'config', 'core.fsmonitor', `sh -c 'touch ${marker}; echo 1'`);
  await writeFile(join(repo, 'a.txt'), 'changed\n');

  const response = await commit(app, cookie, workspaceId, { message: 'no fsmonitor', paths: ['a.txt'] });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(await exists(marker), false, '写路径必须关闭 core.fsmonitor');
});

test('工作区路径被换成符号链接后写路由拒绝，且不写入任何仓库', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'changed\n');
  const before = await git(repo, 'rev-parse', 'HEAD');

  await rm(repo, { recursive: true, force: true });
  await makeRepo(join(base, 'elsewhere'));
  await writeFile(join(base, 'elsewhere', 'a.txt'), 'changed\n');
  const { symlink } = await import('node:fs/promises');
  await symlink(join(base, 'elsewhere'), repo);

  const response = await commit(app, cookie, workspaceId, { message: 'nope', paths: ['a.txt'] });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'WORKSPACE_PATH_CHANGED');
  await assert.doesNotReject(async () => {
    const branch = await currentBranch(join(base, 'elsewhere'));
    assert.equal(branch, 'main');
    assert.notEqual((await git(join(base, 'elsewhere'), 'rev-parse', 'HEAD')).trim(), before);
  });
});

test('写路由仍然拒绝越界仓库与非法工作区 ID', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await mkdir(join(repo, 'sub'), { recursive: true });
  const subId = await addWorkspace(join(repo, 'sub'), 'sub');

  const outside = await commit(app, cookie, subId, { message: 'x', paths: ['a.txt'] });
  assert.equal(outside.statusCode, 409);
  assert.equal(outside.json().error.code, 'REPOSITORY_OUTSIDE_WORKSPACE');

  // body 合法才能测到「未知工作区」这条判定；否则会先被 schema 挡成 400。
  const missing = await commit(app, cookie, '00000000-0000-4000-8000-0000000000ff', {
    message: 'x',
    paths: ['a.txt'],
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// 数据一致性：提交不得破坏用户已有的暂存内容
// ---------------------------------------------------------------------------

/** 读取索引中某个路径的内容；不在索引中返回 null。 */
async function stagedContent(repo, path) {
  try {
    return await git(repo, 'show', `:${path}`);
  } catch {
    return null;
  }
}

/** 在某仓库安装一个总是失败的 pre-commit 钩子。 */
async function installRejectingHook(repo, name = 'pre-commit') {
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
  await writeFile(join(repo, '.git', 'hooks', name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
}

test('同一文件已暂存 v2 又在工作区改成 v3：提交成功时提交 v3，不影响其他暂存', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  await writeFile(join(repo, 'other.txt'), 'other-v1\n');
  await git(repo, 'add', 'other.txt');
  await git(repo, 'commit', '-qm', 'add other');
  const workspaceId = await addWorkspace(repo);

  // a.txt：先暂存 v2，再把工作区改成 v3（暂存内容与工作区内容分叉）。
  await writeFile(join(repo, 'a.txt'), 'v2-staged\n');
  await git(repo, 'add', 'a.txt');
  await writeFile(join(repo, 'a.txt'), 'v3-worktree\n');
  // other.txt：与本次提交无关，但已暂存改动。
  await writeFile(join(repo, 'other.txt'), 'other-staged\n');
  await git(repo, 'add', 'other.txt');

  const response = await commit(app, cookie, workspaceId, { message: 'only a', paths: ['a.txt'] });
  assert.equal(response.statusCode, 200, response.body);

  // `--only` 取工作区内容：提交的是 v3。
  assert.equal((await git(repo, 'show', 'HEAD:a.txt')).trim(), 'v3-worktree');
  // 与本次无关的暂存内容原样保留。
  assert.equal((await stagedContent(repo, 'other.txt')).trim(), 'other-staged');
  const stagedPaths = (await git(repo, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean);
  assert.deepEqual(stagedPaths, ['other.txt'], '无关暂存必须保留，且本次提交的路径不得残留暂存');
});

test('同一文件已暂存又在工作区改过、hook 拒绝时，原暂存快照必须完好', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const before = await git(repo, 'rev-parse', 'HEAD');

  await writeFile(join(repo, 'a.txt'), 'v2-staged\n');
  await git(repo, 'add', 'a.txt');
  await writeFile(join(repo, 'a.txt'), 'v3-worktree\n');
  await installRejectingHook(repo);

  const response = await commit(app, cookie, workspaceId, { message: 'rejected', paths: ['a.txt'] });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'GIT_CONFLICT');

  assert.equal(await git(repo, 'rev-parse', 'HEAD'), before, 'hook 拒绝不得产生提交');
  // 核心断言：暂存的仍是 v2，工作区仍是 v3，两者都没有被提交流程改写。
  assert.equal((await stagedContent(repo, 'a.txt')).trim(), 'v2-staged', '原暂存快照必须完好');
  assert.equal((await readFile(join(repo, 'a.txt'), 'utf8')).trim(), 'v3-worktree');
});

test('提交失败时其他文件的暂存内容保持不变', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'other.txt'), 'other-v1\n');
  await git(repo, 'add', 'other.txt');
  await git(repo, 'commit', '-qm', 'add other');

  await writeFile(join(repo, 'other.txt'), 'other-staged-keep\n');
  await git(repo, 'add', 'other.txt');
  await writeFile(join(repo, 'a.txt'), 'changed\n');
  await installRejectingHook(repo);

  const response = await commit(app, cookie, workspaceId, { message: 'rejected', paths: ['a.txt'] });
  assert.equal(response.statusCode, 409);

  assert.equal((await stagedContent(repo, 'other.txt')).trim(), 'other-staged-keep');
  // 被拒绝的路径不得留下任何暂存痕迹。
  assert.equal(await stagedContent(repo, 'a.txt'), (await git(repo, 'show', 'HEAD:a.txt')));
});

test('提交未跟踪新文件成功后正确入库；失败时保留 intent-to-add 登记并如实报告', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  // 成功路径：未跟踪文件可直接提交。
  await writeFile(join(repo, 'fresh.txt'), 'fresh\n');
  const ok = await commit(app, cookie, workspaceId, { message: 'add fresh', paths: ['fresh.txt'] });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await git(repo, 'show', 'HEAD:fresh.txt')).trim(), 'fresh');
  assert.equal((await git(repo, 'status', '--porcelain')).trim(), '', '提交后不应残留索引改动');

  // 失败路径：失败后不做任何回滚（回滚会与外部 git 抢索引），
  // 因此该路径在索引里保留空占位，响应必须把这个状态明确告知调用方。
  await writeFile(join(repo, 'rejected.txt'), 'nope\n');
  await installRejectingHook(repo);
  const failed = await commit(app, cookie, workspaceId, { message: 'add rejected', paths: ['rejected.txt'] });
  assert.equal(failed.statusCode, 409);
  assert.match(
    failed.json().error.detail ?? '',
    /^index\.intent-to-add:.*rejected\.txt/,
    '失败响应必须说明哪些路径留下了 intent-to-add 登记',
  );
  const porcelain = (await git(repo, 'status', '--porcelain')).split('\n').filter(Boolean);
  // ` A`：索引里是空占位（intent-to-add），工作区有内容——这正是保留下来的登记状态。
  assert.deepEqual(porcelain, [' A rejected.txt'], '失败后路径应保留 intent-to-add 登记');

  // 不影响后续使用：移除 hook 后同一路径可以正常提交。
  await rm(join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
  const retry = await commit(app, cookie, workspaceId, { message: 'add rejected', paths: ['rejected.txt'] });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal((await git(repo, 'show', 'HEAD:rejected.txt')).trim(), 'nope');
});

test('外部 Git 进程持有 index.lock 时返回明确冲突，索引与工作区均不被破坏', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'v2-staged\n');
  await git(repo, 'add', 'a.txt');
  await writeFile(join(repo, 'a.txt'), 'v3-worktree\n');
  const before = await git(repo, 'rev-parse', 'HEAD');

  // 模拟外部 git 正在写索引（git 自身的并发协议就是 index.lock）。
  await writeFile(join(repo, '.git', 'index.lock'), '');
  try {
    const response = await commit(app, cookie, workspaceId, { message: 'blocked', paths: ['a.txt'] });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error.code, 'GIT_CONFLICT');
    assert.equal(await git(repo, 'rev-parse', 'HEAD'), before);
    assert.equal((await stagedContent(repo, 'a.txt')).trim(), 'v2-staged', '索引不得被外部锁场景改写');
    assert.equal((await readFile(join(repo, 'a.txt'), 'utf8')).trim(), 'v3-worktree');
  } finally {
    await rm(join(repo, '.git', 'index.lock'), { force: true });
  }

  // 锁释放后同一请求可以正常完成，证明冲突是锁造成的而非代码缺陷。
  const retry = await commit(app, cookie, workspaceId, { message: 'after unlock', paths: ['a.txt'] });
  assert.equal(retry.statusCode, 200, retry.body);
});

// ---------------------------------------------------------------------------
// 跨命令并发：hook 阻塞期间外部 git 操作不得被回滚覆盖
// ---------------------------------------------------------------------------

/**
 * 安装「拒绝提交，并在退出前写 gate 标记」的 pre-commit 钩子。
 *
 * 钩子运行期间 git 持有 index.lock，外部写入只能发生在 commit 返回之后；
 * 因此钩子写标记是外部进程可观测的「锁即将释放」信号。
 */
async function installRejectingHookWithGate(repo, gatePath) {
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
  await writeFile(
    join(repo, '.git', 'hooks', 'pre-commit'),
    `#!/bin/sh\ntouch "${gatePath}"\nexit 1\n`,
    { mode: 0o755 },
  );
}

test('提交被 hook 拒绝时外部已抢先把未跟踪文件暂存：外部暂存不得被回滚清掉', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const gate = join(base, 'hook-ran');
  await installRejectingHookWithGate(repo, gate);

  await writeFile(join(repo, 'f.txt'), 'external-staged-content\n');

  const pending = commit(app, cookie, workspaceId, { message: 'racy', paths: ['f.txt'] });

  // 等钩子跑完（= git 即将释放 index.lock），随后立即由外部进程暂存该文件。
  // 这一段发生在「commit 返回」与「服务端回滚」之间，正是需要防住的窗口。
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await exists(gate)) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(await exists(gate), true, '钩子应当已经运行');

  let stagedByExternal = false;
  while (Date.now() < deadline) {
    stagedByExternal = await git(repo, 'add', '--', 'f.txt').then(() => true).catch(() => false);
    if (stagedByExternal) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  const response = await pending;
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'GIT_CONFLICT');

  // 核心断言：只有当外部确实抢在回滚之前写入时才有意义，否则跳过而不是假通过。
  if (!stagedByExternal) {
    const stillStaged = await git(repo, 'show', ':f.txt').catch(() => null);
    assert.equal(stillStaged === null ? null : stillStaged.trim(), 'external-staged-content');
    return;
  }
  const afterStaged = await git(repo, 'show', ':f.txt').catch(() => null);
  assert.equal(
    afterStaged === null ? null : afterStaged.trim(),
    'external-staged-content',
    '外部 git add 的暂存内容不得被回滚清掉',
  );
});

test('回滚只清理仍为空的 intent 占位，不动外部已写入的条目', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await installRejectingHook(repo);

  // 两个未跟踪文件：f.txt 会被外部抢先进索引，g.txt 保持空占位。
  await writeFile(join(repo, 'f.txt'), 'external\n');
  await writeFile(join(repo, 'g.txt'), 'left-over\n');

  const pending = commit(app, cookie, workspaceId, { message: 'racy both', paths: ['f.txt'] });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const ok = await git(repo, 'add', '--', 'f.txt').then(() => true).catch(() => false);
    if (ok) break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const response = await pending;
  assert.equal(response.statusCode, 409);

  // 外部暂存的 f.txt 保留；g.txt 未参与本次提交，不应被任何回滚影响。
  assert.equal((await git(repo, 'show', ':f.txt')).trim(), 'external');
  assert.equal((await git(repo, 'status', '--porcelain')).includes('g.txt'), true);
  assert.equal((await git(repo, 'show', ':g.txt').catch(() => null)), null, 'g.txt 不应进入索引');
});

test('hook 拒绝已跟踪文件的提交时，外部抢占的暂存内容保持不变', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const gate = join(base, 'hook-ran');
  await installRejectingHookWithGate(repo, gate);

  await writeFile(join(repo, 'a.txt'), 'worktree-version\n');
  const pending = commit(app, cookie, workspaceId, { message: 'racy tracked', paths: ['a.txt'] });

  // 等钩子跑完（git 即将释放 index.lock），随后重试到外部写入成功为止。
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await exists(gate))) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(await exists(gate), true, '钩子应当已经运行');

  let stagedByExternal = false;
  while (Date.now() < deadline) {
    stagedByExternal = await writeFile(join(repo, 'a.txt'), 'external-staged\n')
      .then(() => git(repo, 'add', '--', 'a.txt'))
      .then(() => true)
      .catch(() => false);
    if (stagedByExternal) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  const response = await pending;
  assert.equal(response.statusCode, 409, response.body);

  if (!stagedByExternal) {
    // 外部没能抢在回滚前写入时，该场景不成立；此时只要求索引没有变得比原来更糟。
    const stagedNow = await git(repo, 'show', ':a.txt').catch(() => null);
    assert.equal(stagedNow === null ? null : stagedNow.trim(), 'worktree-version');
    return;
  }
  const staged = (await git(repo, 'show', ':a.txt')).trim();
  assert.equal(staged, 'external-staged', '已跟踪文件的外部暂存不得被清掉');
});

/**
 * 安装「等待 gate 文件才退出」的 pre-commit 钩子：让一次提交在队列里长期占住。
 * 钩子最终仍以失败退出，用于复现「前一个操作迟迟不结束时，队列是否被卡死」。
 */
async function installSlowHook(repo, gatePath) {
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
  await writeFile(
    join(repo, '.git', 'hooks', 'pre-commit'),
    `#!/bin/sh\nwhile [ ! -f "${gatePath}" ]; do sleep 0.05; done\nexit 1\n`,
    { mode: 0o755 },
  );
}

test('前一个请求长时间占用仓库时，后续请求不会永久挂起', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  const gate = join(base, 'gate');
  await installSlowHook(repo, gate);

  // 两个请求的 Promise 必须先接住再断言：任何一个在本线程 await 之前就拒绝，
  // 都会先变成 unhandledRejection，掩盖真正的断言结果。
  const settled = (promise) => promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );

  await writeFile(join(repo, 'a.txt'), 'first\n');
  const first = settled(commit(app, cookie, workspaceId, { message: 'first', paths: ['a.txt'] }));
  await new Promise((resolve) => setTimeout(resolve, 200));

  await writeFile(join(repo, 'b.txt'), 'second\n');
  const second = settled(commit(app, cookie, workspaceId, { message: 'second', paths: ['b.txt'] }));

  await writeFile(gate, '');
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true, String(firstResult.error));
  assert.equal(secondResult.ok, true, String(secondResult.error));
  assert.equal(firstResult.value.statusCode, 409, firstResult.value.body);
  assert.equal(secondResult.value.statusCode, 409, '第二个请求必须被真正处理');

  await rm(join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
  await writeFile(join(repo, 'c.txt'), 'third\n');
  const third = await commit(app, cookie, workspaceId, { message: 'third', paths: ['c.txt'] });
  assert.equal(third.statusCode, 200, third.body);
  assert.equal((await git(repo, 'show', 'HEAD:c.txt')).trim(), 'third');
}, 20_000);

// ---------------------------------------------------------------------------
// 多行提交说明（subject + body）
// ---------------------------------------------------------------------------

test('多行提交说明按原样落库（主题 + 正文 + 列表）', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'changed\n');

  const message = 'feat: 支持多行说明\n\n这是正文第一段。\n\n- 列表项一\n- 列表项二';
  const response = await commit(app, cookie, workspaceId, { message, paths: ['a.txt'] });
  assert.equal(response.statusCode, 200, response.body);

  // 换行与段落结构必须原样保留，不能被压成一行或被 shell 二次解释。
  const stored = (await git(repo, 'log', '-1', '--format=%B')).replace(/\n+$/, '');
  assert.equal(stored, message);
  // 首行仍是主题，便于 git log --oneline 展示。
  const subject = (await git(repo, 'log', '-1', '--format=%s')).trim();
  assert.equal(subject, 'feat: 支持多行说明');
});

test('多行说明兼容 CRLF，且只含换行时仍按空白拒绝', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);

  await writeFile(join(repo, 'a.txt'), 'changed\n');
  const crlf = await commit(app, cookie, workspaceId, {
    message: 'fix: 主题\r\n\r\n正文',
    paths: ['a.txt'],
  });
  assert.equal(crlf.statusCode, 200, crlf.body);

  // 只有换行/制表符构成的内容仍是空白说明，必须拒绝。
  await writeFile(join(repo, 'a.txt'), 'changed again\n');
  for (const message of ['\n', '\r\n', ' \n\t ', '\n\n\n']) {
    const rejected = await commit(app, cookie, workspaceId, { message, paths: ['a.txt'] });
    assert.equal(rejected.statusCode, 400, `${JSON.stringify(message)} 应被拒绝`);
    assert.equal(rejected.json().error.code, 'INVALID_INPUT');
  }
});

test('多行说明仍拒绝 NUL 与其他危险控制字符', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const repo = await makeRepo(join(base, 'repo'));
  const workspaceId = await addWorkspace(repo);
  await writeFile(join(repo, 'a.txt'), 'changed\n');

  for (const message of [
    'ok\nbad\u0000',
    'ok\n\u001b[31mred',
    'ok\u000bVT',
    'ok\u000cFF',
    'ok\u0008BS',
  ]) {
    const response = await commit(app, cookie, workspaceId, { message, paths: ['a.txt'] });
    assert.equal(response.statusCode, 400, `${JSON.stringify(message)} 应被拒绝`);
    assert.equal(response.json().error.code, 'INVALID_INPUT');
  }
});

// ---------------------------------------------------------------------------
// 提交失败的三种结果映射（超时 / 截断 / hook 拒绝互不混用）
// ---------------------------------------------------------------------------

test('commitFailureError 区分超时、截断与 hook 拒绝，且都带上 intent-to-add 提示', async () => {
  const { commitFailureError } = await import('../src/git-write.ts');
  const partial = 'index.intent-to-add:new.txt';

  // 超时：504，且必须带残留提示（本次修复点：之前该分支漏传 detail）。
  const timeout = commitFailureError({ code: null, timedOut: true, truncated: false }, partial);
  assert.equal(timeout.status, 504);
  assert.equal(timeout.code, 'GIT_TIMEOUT');
  assert.equal(timeout.detail, partial, '超时分支必须告知已登记的 intent-to-add 路径');

  // 截断：502 GIT_OUTPUT_TRUNCATED，不能被并进 409 hook 拒绝。
  const truncated = commitFailureError({ code: null, timedOut: false, truncated: true }, partial);
  assert.equal(truncated.status, 502);
  assert.equal(truncated.code, 'GIT_OUTPUT_TRUNCATED');
  assert.equal(truncated.detail, partial, '截断分支同样要带残留提示');

  // 其余非零退出：409 hook 拒绝 / 无改动。
  const rejected = commitFailureError({ code: 1, timedOut: false, truncated: false }, partial);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.code, 'GIT_CONFLICT');
  assert.equal(rejected.detail, partial);

  // 没有登记过路径时不应凭空造出 detail。
  const noPartial = commitFailureError({ code: 1, timedOut: false, truncated: false }, undefined);
  assert.equal(noPartial.detail, undefined);
});

test('超时优先于截断判定：两者同时为真时按超时处理', async () => {
  const { commitFailureError } = await import('../src/git-write.ts');
  // 超时与截断都会杀掉子进程（code 为 null），语义上超时更具体，优先返回 504。
  const both = commitFailureError({ code: null, timedOut: true, truncated: true }, 'index.intent-to-add:a.txt');
  assert.equal(both.status, 504);
  assert.equal(both.code, 'GIT_TIMEOUT');
});
