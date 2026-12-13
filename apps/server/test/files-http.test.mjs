import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import { FileContentResultSchema, FileListingResultSchema, FileSearchResultSchema } from '@pi-workspace/shared';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ERROR_STATUS, registerFilesHttp } from '../src/files-http.ts';
import { ensureLocalMachine } from '../src/project-http.ts';
import { registerProject } from '../src/project-registration.ts';
import { machines, openStorage, projects, workspaces } from '../src/storage.ts';

/**
 * P2 文件只读 HTTP 路由：目录列举与文件内容读取。
 *
 * 断言来自需求：认证、本机归属、路径越界（.. / 绝对路径 / 符号链接）、
 * 错误安全映射（不泄露绝对路径与底层 errno）、二进制与超限文件。
 */

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 临时存储 + 认证 + 文件路由；返回登记工作区的辅助函数。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-files-http-'));
  const dataDir = join(base, 'data');
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  registerFilesHttp(app, { db: storage.db, machineId, guard: auth.guard });

  t.onTestFinished(async () => {
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  /** 直接登记工作区，绕过项目 HTTP。 */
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

/** 建一个工作区根目录与一个外部目录（用于越界测试）。 */
async function makeRoots(base) {
  const root = join(base, 'repo');
  const outside = join(base, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  return { root, outside };
}

function list(app, cookie, workspaceId, path) {
  const query = path === undefined ? '' : `?${new URLSearchParams({ path }).toString()}`;
  return app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/files${query}`,
    headers: cookie ? { cookie } : {},
  });
}

function content(app, cookie, workspaceId, path) {
  const query = path === undefined ? '' : `?${new URLSearchParams({ path }).toString()}`;
  return app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/files/content${query}`,
    headers: cookie ? { cookie } : {},
  });
}

/** 断言错误响应的状态码与错误码，并确认响应体不含本机绝对路径。 */
function expectSafeError(response, status, code, base) {
  assert.equal(response.statusCode, status, `实际响应：${response.body}`);
  assert.equal(response.json().error.code, code);
  if (base !== undefined) {
    assert.equal(response.body.includes(base), false, `错误响应不得泄露本机绝对路径: ${response.body}`);
  }
}

function search(app, cookie, workspaceId, query) {
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) searchParams.set(key, value);
  return app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/files/search?${searchParams.toString()}`,
    headers: cookie ? { cookie } : {},
  });
}

// ── 认证 ────────────────────────────────────────────────────────────

test('未认证访问文件路由一律 401', async (t) => {
  const { app, base, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await writeFile(join(root, 'a.txt'), 'hello');
  const workspaceId = await addWorkspace(root);

  const listing = await list(app, undefined, workspaceId, '');
  expectSafeError(listing, 401, 'UNAUTHENTICATED');

  const file = await content(app, undefined, workspaceId, 'a.txt');
  expectSafeError(file, 401, 'UNAUTHENTICATED');

  // 伪造 cookie 同样拒绝。
  const forged = await app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/files`,
    headers: { cookie: 'pi_admin_session=forged' },
  });
  expectSafeError(forged, 401, 'UNAUTHENTICATED');
});

// ── 归属 ────────────────────────────────────────────────────────────

test('未知工作区与别台机器的工作区都返回 404', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await writeFile(join(root, 'a.txt'), 'hello');
  const workspaceId = await addWorkspace(root);

  const missing = await list(app, cookie, '00000000-0000-4000-8000-0000000000ff', '');
  expectSafeError(missing, 404, 'RESOURCE_NOT_FOUND', base);

  // 同一路径挂在另一台 Machine 下，不得被本机文件路由读到。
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
    rootPath: root,
    repositoryRoot: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w-other',
    projectId: 'p-other',
    name: 'other',
    path: root,
    kind: 'primary',
    gitBranch: null,
    createdAt: NOW,
    updatedAt: NOW,
  });

  expectSafeError(await list(app, cookie, 'w-other', ''), 404, 'RESOURCE_NOT_FOUND', base);
  expectSafeError(await content(app, cookie, 'w-other', 'a.txt'), 404, 'RESOURCE_NOT_FOUND', base);
  // 本机工作区仍然可读，证明上面的 404 是机器归属判定而非整体失败。
  assert.equal((await list(app, cookie, workspaceId, '')).statusCode, 200);
});

// ── 正常路径 ────────────────────────────────────────────────────────

test('列举工作区根目录返回条目、类型与 truncated', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await writeFile(join(root, 'a.txt'), 'hello');
  await mkdir(join(root, 'sub'));
  const workspaceId = await addWorkspace(root);

  // 不传 path 等价于根目录。
  const response = await list(app, cookie, workspaceId);
  assert.equal(response.statusCode, 200);
  const parsed = FileListingResultSchema.safeParse(response.json());
  assert.ok(parsed.success, '响应必须符合共享 FileListingResultSchema');

  const byName = new Map(parsed.data.entries.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName.get('a.txt'), { name: 'a.txt', kind: 'file', size: 5 });
  assert.deepEqual(byName.get('sub'), { name: 'sub', kind: 'directory', size: null });
  assert.equal(parsed.data.truncated, false);
  assert.equal(response.body.includes(root), false, '响应不得包含本机绝对路径');
});

test('列举子目录与空目录', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', 'inner.txt'), 'x');
  await mkdir(join(root, 'empty'));
  const workspaceId = await addWorkspace(root);

  const sub = await list(app, cookie, workspaceId, 'sub');
  assert.equal(sub.statusCode, 200);
  assert.deepEqual(sub.json().entries.map((entry) => entry.name), ['inner.txt']);

  const empty = await list(app, cookie, workspaceId, 'empty');
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(empty.json(), { entries: [], truncated: false });
});

test('读取文件内容返回 path、text 与 size', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await mkdir(join(root, '子目录'), { recursive: true });
  await writeFile(join(root, '子目录', '文件.txt'), '你好\nworld\n');
  const workspaceId = await addWorkspace(root);

  const response = await content(app, cookie, workspaceId, '子目录/文件.txt');
  assert.equal(response.statusCode, 200);
  const parsed = FileContentResultSchema.safeParse(response.json());
  assert.ok(parsed.success, '响应必须符合共享 FileContentResultSchema');
  assert.deepEqual(parsed.data.file, {
    path: '子目录/文件.txt',
    text: '你好\nworld\n',
    size: Buffer.byteLength('你好\nworld\n'),
  });
  assert.equal(response.body.includes(root), false, '响应不得包含本机绝对路径');
});

// ── 路径校验与越界 ─────────────────────────────────────────────────

test('拒绝 .. 穿越、绝对路径与空段', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root, outside } = await makeRoots(base);
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  await writeFile(join(root, 'a.txt'), 'ok');
  const workspaceId = await addWorkspace(root);

  const rejected = ['../outside/secret.txt', 'a/../../outside/secret.txt', '/etc/passwd', 'sub//a.txt'];
  for (const path of rejected) {
    for (const response of [
      await list(app, cookie, workspaceId, path),
      await content(app, cookie, workspaceId, path),
    ]) {
      // 路径内容在共享 schema 阶段即被拒绝，按仓库约定归入 INVALID_INPUT。
      expectSafeError(response, 400, 'INVALID_INPUT', base);
      assert.equal(response.body.includes('SECRET'), false);
    }
  }

  // 合法路径仍可用，证明拒绝来自校验而非路由整体失败。
  assert.equal((await list(app, cookie, workspaceId, '')).statusCode, 200);
});

test('指向工作区外的符号链接被 400 拒绝', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root, outside } = await makeRoots(base);
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  await symlink(outside, join(root, 'escape'));
  const workspaceId = await addWorkspace(root);

  expectSafeError(await list(app, cookie, workspaceId, 'escape'), 400, 'INVALID_PATH', base);
  const response = await content(app, cookie, workspaceId, 'escape/secret.txt');
  expectSafeError(response, 400, 'INVALID_PATH', base);
  assert.equal(response.body.includes('SECRET'), false);
});

test('拒绝目录当文件读、文件当目录列举', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'a.txt'), 'x');
  const workspaceId = await addWorkspace(root);

  expectSafeError(await content(app, cookie, workspaceId, 'sub'), 400, 'NOT_A_FILE', base);
  expectSafeError(await list(app, cookie, workspaceId, 'a.txt'), 400, 'NOT_A_DIRECTORY', base);
});

test('不存在的路径返回 404，缺失 path 参数返回 400', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  const workspaceId = await addWorkspace(root);

  expectSafeError(await list(app, cookie, workspaceId, 'missing'), 404, 'RESOURCE_NOT_FOUND', base);
  expectSafeError(await content(app, cookie, workspaceId, 'missing.txt'), 404, 'RESOURCE_NOT_FOUND', base);
  expectSafeError(await content(app, cookie, workspaceId), 400, 'INVALID_INPUT', base);

  const repeated = await app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/files?path=a&path=b`,
    headers: { cookie },
  });
  expectSafeError(repeated, 400, 'INVALID_INPUT', base);
});

test('路径过长或含控制字符被 400 拒绝', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  const workspaceId = await addWorkspace(root);

  expectSafeError(await list(app, cookie, workspaceId, `${'a'.repeat(5000)}`), 400, 'INVALID_INPUT', base);
  expectSafeError(await content(app, cookie, workspaceId, 'a\u0001b'), 400, 'INVALID_INPUT', base);
});

// ── 文件内容限制 ───────────────────────────────────────────────────

test('二进制文件返回 415，超限文件返回 413', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await writeFile(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
  // 上限 2MB：写一个略大于上限的文本文件。
  await writeFile(join(root, 'big.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
  const workspaceId = await addWorkspace(root);

  expectSafeError(await content(app, cookie, workspaceId, 'bin.dat'), 415, 'BINARY_FILE', base);
  expectSafeError(await content(app, cookie, workspaceId, 'big.txt'), 413, 'FILE_TOO_LARGE', base);

  // 列举不受内容限制影响：超限与二进制文件仍出现在目录列表里。
  const listing = await list(app, cookie, workspaceId, '');
  assert.equal(listing.statusCode, 200);
  assert.deepEqual(listing.json().entries.map((entry) => entry.name), ['big.txt', 'bin.dat']);
});

// ── 工作区根失效 ───────────────────────────────────────────────────

test('工作区根被删除或替换为符号链接后返回 409', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root, outside } = await makeRoots(base);
  await writeFile(join(root, 'a.txt'), 'hello');
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  const workspaceId = await addWorkspace(root);

  // 整体替换为指向外部的符号链接：不得读到外部内容。
  await rename(root, `${root}-moved`);
  await symlink(outside, root);
  const escaped = await content(app, cookie, workspaceId, 'secret.txt');
  expectSafeError(escaped, 409, 'WORKSPACE_UNAVAILABLE', base);
  assert.equal(escaped.body.includes('SECRET'), false);
  expectSafeError(await list(app, cookie, workspaceId, ''), 409, 'WORKSPACE_UNAVAILABLE', base);

  // 根被删除同样视为不可用。
  await rm(root, { force: true });
  expectSafeError(await list(app, cookie, workspaceId, ''), 409, 'WORKSPACE_UNAVAILABLE', base);
});

test('非法 workspaceId 参数返回 400', async (t) => {
  const { app, cookie, base } = await setup(t);
  const tooLong = 'x'.repeat(65);
  expectSafeError(await list(app, cookie, tooLong, ''), 400, 'INVALID_INPUT', base);
  expectSafeError(await content(app, cookie, tooLong, 'a.txt'), 400, 'INVALID_INPUT', base);
});

// ── fail closed ─────────────────────────────────────────────

test('平台不具备竞态保护时返回 501，不降级为可能越界的读取', () => {
  // 平台不支持逐级 fd 时必须明确失败：调用方拿到 501，而不是一份可能越界的目录或内容。
  const unsupported = ERROR_STATUS.UNSUPPORTED_PLATFORM;
  assert.equal(unsupported.status, 501);
  assert.equal(unsupported.code, 'UNSUPPORTED_PLATFORM');

  // 每个错误码都有明确映射，不存在静默走兜底的错误码。
  const codes = Object.keys(ERROR_STATUS);
  assert.ok(codes.length > 0);
  for (const code of codes) {
    const mapped = ERROR_STATUS[code];
    assert.ok(mapped.status >= 400, `${code} 必须映射为错误状态`);
    assert.ok(mapped.code.length > 0, `${code} 必须有错误码`);
  }
});

test('列举途中目标目录被替换为指向外部的符号链接，不返回外部条目', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root, outside } = await makeRoots(base);
  await mkdir(join(root, 'safe'));
  await writeFile(join(root, 'safe', 'benign.txt'), 'x');
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  const workspaceId = await addWorkspace(root);

  // 先确认原目录可正常列举。
  const before = await list(app, cookie, workspaceId, 'safe');
  assert.deepEqual(before.json().entries.map((entry) => entry.name), ['benign.txt']);

  // 把 safe 挪走并换成指向外部的符号链接，再列举。
  await rename(join(root, 'safe'), join(root, 'safe-moved'));
  await symlink(outside, join(root, 'safe'));

  const after = await list(app, cookie, workspaceId, 'safe');
  // 拒绝或返回原目录条目都可以，但绝不能带出外部目录的条目名。
  assert.equal(after.body.includes('secret.txt'), false, '不得返回工作区外的条目');
  if (after.statusCode === 200) {
    assert.deepEqual(after.json().entries.map((entry) => entry.name), ['benign.txt']);
  } else {
    expectSafeError(after, 400, 'INVALID_PATH', base);
  }
});

// ── 文件名搜索 ──────────────────────────────────────────────

test('未认证搜索一律 401', async (t) => {
  const { app, base, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  const workspaceId = await addWorkspace(root);
  expectSafeError(await search(app, undefined, workspaceId, { q: 'a' }), 401, 'UNAUTHENTICATED');
});

test('搜索返回命中、截断标记与诊断字段', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'readme.md'), 'x');
  await writeFile(join(root, 'src', 'main.ts'), 'x');
  await writeFile(join(root, 'src', 'other.txt'), 'x');
  const workspaceId = await addWorkspace(root);

  const response = await search(app, cookie, workspaceId, { q: 'MAIN' });
  assert.equal(response.statusCode, 200);
  const parsed = FileSearchResultSchema.safeParse(response.json());
  assert.ok(parsed.success, '响应必须符合共享 FileSearchResultSchema');
  const body = parsed.data;

  // 大小写不敏感的子串匹配，路径为工作区相对路径。
  assert.deepEqual(body.hits, [{ path: 'src/main.ts', kind: 'file', size: 1 }]);
  assert.equal(body.truncated, false);
  assert.equal(body.limitReached, 'none');
  assert.ok(body.scannedNodes > 0);
  assert.equal(response.body.includes(root), false, '响应不得包含本机绝对路径');
  // 内部竞态标记不暴露给浏览器。
  assert.equal('raceProtected' in body, false);
});

test('搜索命中目录与符号链接，且不跟随越界链接', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root, outside } = await makeRoots(base);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(outside, 'secret-target.txt'), 'SECRET');
  await symlink(outside, join(root, 'docs-link'));
  const workspaceId = await addWorkspace(root);

  const dirs = await search(app, cookie, workspaceId, { q: 'docs' });
  const byPath = new Map(dirs.json().hits.map((hit) => [hit.path, hit.kind]));
  assert.equal(byPath.get('docs'), 'directory');
  // 符号链接自身作为条目命中，但不进入其目标，越界内容不可见。
  assert.equal(byPath.get('docs-link'), 'symlink');
  assert.equal(dirs.body.includes('secret-target'), false);
});

test('搜索结果数截断时置 truncated 与 limitReached', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  for (let index = 0; index < 12; index += 1) {
    await writeFile(join(root, `match-${index}.txt`), 'x');
  }
  const workspaceId = await addWorkspace(root);

  const response = await search(app, cookie, workspaceId, { q: 'match', limit: '5' });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.hits.length, 5);
  assert.equal(body.truncated, true);
  assert.equal(body.limitReached, 'results');
});

test('搜索查询校验：缺失、空白、超长与重复参数都 400', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  await writeFile(join(root, 'a.txt'), 'x');
  const workspaceId = await addWorkspace(root);

  // 缺 q、空白 q、超长 q。
  expectSafeError(await search(app, cookie, workspaceId, {}), 400, 'INVALID_INPUT', base);
  expectSafeError(await search(app, cookie, workspaceId, { q: '   ' }), 400, 'INVALID_INPUT', base);
  expectSafeError(await search(app, cookie, workspaceId, { q: 'a'.repeat(201) }), 400, 'INVALID_INPUT', base);

  // 同名参数重复会被解析成数组，不得猜测取首值。
  const repeated = await app.inject({
    method: 'GET',
    url: `/api/v1/workspaces/${workspaceId}/files/search?q=a&q=b`,
    headers: { cookie },
  });
  expectSafeError(repeated, 400, 'INVALID_INPUT', base);

  // 合法查询仍可用，证明拒绝来自校验而非路由整体失败。
  assert.equal((await search(app, cookie, workspaceId, { q: 'a' })).statusCode, 200);
});

test('搜索同样执行本机归属检查，别台机器的工作区返回 404', async (t) => {
  const { app, storage, base, cookie, addWorkspace } = await setup(t);
  const { root } = await makeRoots(base);
  const workspaceId = await addWorkspace(root);

  const otherMachine = '00000000-0000-4000-8000-0000000000bb';
  await storage.db.insert(machines).values({
    id: otherMachine,
    name: 'other',
    kind: 'server',
    createdAt: NOW,
    lastSeenAt: NOW,
  });
  await storage.db.insert(projects).values({
    id: 'p-search-other',
    machineId: otherMachine,
    name: 'other',
    rootPath: root,
    repositoryRoot: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w-search-other',
    projectId: 'p-search-other',
    name: 'other',
    path: root,
    kind: 'primary',
    gitBranch: null,
    createdAt: NOW,
    updatedAt: NOW,
  });

  expectSafeError(await search(app, cookie, 'w-search-other', { q: 'a' }), 404, 'RESOURCE_NOT_FOUND', base);
  assert.equal((await search(app, cookie, workspaceId, { q: 'a' })).statusCode, 200);
});

test('工作区根被替换为符号链接后搜索返回 409', async (t) => {
  const { app, base, cookie, addWorkspace } = await setup(t);
  const { root, outside } = await makeRoots(base);
  await writeFile(join(outside, 'secret.txt'), 'SECRET');
  const workspaceId = await addWorkspace(root);

  await rename(root, `${root}-moved`);
  await symlink(outside, root);
  const response = await search(app, cookie, workspaceId, { q: 'secret' });
  expectSafeError(response, 409, 'WORKSPACE_UNAVAILABLE', base);
  assert.equal(response.body.includes('SECRET'), false);
});
