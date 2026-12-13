import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine, registerProjectHttp } from '../src/project-http.ts';
import { machines, openStorage, projects, workspaces } from '../src/storage.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 搭建临时存储 + 认证 + 项目路由；root 为可登记的合法目录，dataDir 为受保护数据目录。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-project-http-'));
  const root = join(base, 'repo');
  const dataDir = join(base, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  const machineId = await ensureLocalMachine(storage.db, { now: () => NOW });
  registerProjectHttp(app, {
    db: storage.db,
    machineId,
    guard: auth.guard,
    allowedOrigin: ORIGIN,
    dataDir,
  });

  t.onTestFinished(async () => {
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  return { app, storage, base, root, dataDir, machineId, canonicalRoot: await realpath(root) };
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

/** 统计实际落库的 Project / Workspace 数量，用于断言“失败不写库”。 */
async function counts(storage) {
  return {
    projects: (await storage.db.select().from(projects)).length,
    workspaces: (await storage.db.select().from(workspaces)).length,
  };
}

function register(app, cookie, payload, origin = ORIGIN) {
  const headers = { 'content-type': 'application/json' };
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  return app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload });
}

test('未认证访问所有项目路由一律 401，且不写库', async (t) => {
  const { app, storage, root } = await setup(t);

  const list = await app.inject({ method: 'GET', url: '/api/v1/projects' });
  assert.equal(list.statusCode, 401);
  assert.equal(list.json().error.code, 'UNAUTHENTICATED');

  const detail = await app.inject({ method: 'GET', url: '/api/v1/projects/p1' });
  assert.equal(detail.statusCode, 401);

  const workspacesList = await app.inject({ method: 'GET', url: '/api/v1/projects/p1/workspaces' });
  assert.equal(workspacesList.statusCode, 401);

  const create = await register(app, undefined, { name: 'proj', rootPath: root, authorize: true });
  assert.equal(create.statusCode, 401);
  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('明确授权后登记项目，返回不含私有路径的白名单 DTO 并原子写入', async (t) => {
  const { app, storage, root, canonicalRoot } = await setup(t);
  const cookie = await login(app);

  const created = await register(app, cookie, {
    name: 'demo',
    rootPath: root,
    authorize: true,
    workspaceName: 'main',
  });
  assert.equal(created.statusCode, 201);
  const body = created.json();
  assert.equal(body.project.name, 'demo');
  assert.equal(body.workspace.name, 'main');
  assert.equal(body.workspace.kind, 'primary');
  assert.deepEqual(Object.keys(body.project).sort(), ['createdAt', 'id', 'name', 'updatedAt']);
  assert.deepEqual(
    Object.keys(body.workspace).sort(),
    ['createdAt', 'gitBranch', 'id', 'kind', 'name', 'projectId', 'updatedAt'],
  );
  assert.equal('rootPath' in body.project, false, '不得暴露 rootPath');
  assert.equal('path' in body.workspace, false, '不得暴露 workspace 路径');
  assert.deepEqual(await counts(storage), { projects: 1, workspaces: 1 });

  // 存储层保存的是规范化后的绝对路径。
  const stored = await storage.db.select().from(projects).where(eq(projects.id, body.project.id));
  assert.equal(stored[0].rootPath, canonicalRoot);

  const list = await app.inject({ method: 'GET', url: '/api/v1/projects', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().projects.length, 1);
  assert.equal('rootPath' in list.json().projects[0], false);

  const detail = await app.inject({ method: 'GET', url: `/api/v1/projects/${body.project.id}`, headers: { cookie } });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().project.id, body.project.id);

  const wss = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${body.project.id}/workspaces`,
    headers: { cookie },
  });
  assert.equal(wss.statusCode, 200);
  assert.equal(wss.json().workspaces.length, 1);
  assert.equal('path' in wss.json().workspaces[0], false);
});

test('根路径已存在目录但带冗余段时按 realpath 规范化后登记', async (t) => {
  const { app, storage, root, canonicalRoot } = await setup(t);
  const cookie = await login(app);

  const created = await register(app, cookie, { name: 'canon', rootPath: `${root}/./`, authorize: true });
  assert.equal(created.statusCode, 201);
  const stored = await storage.db.select().from(projects);
  assert.equal(stored[0].rootPath, canonicalRoot);
});

test('重复登记同一根路径返回 409 且不新增记录', async (t) => {
  const { app, storage, root } = await setup(t);
  const cookie = await login(app);

  assert.equal((await register(app, cookie, { name: 'a', rootPath: root, authorize: true })).statusCode, 201);
  const dup = await register(app, cookie, { name: 'b', rootPath: root, authorize: true });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().error.code, 'PROJECT_PATH_CONFLICT');
  assert.deepEqual(await counts(storage), { projects: 1, workspaces: 1 });
});

test('跨源或缺失 Origin 的 POST 被拒绝且不写库', async (t) => {
  const { app, storage, root } = await setup(t);
  const cookie = await login(app);

  const cross = await register(app, cookie, { name: 'proj', rootPath: root, authorize: true }, 'https://evil.example');
  assert.equal(cross.statusCode, 403);
  assert.equal(cross.json().error.code, 'ORIGIN_FORBIDDEN');

  const missing = await register(app, cookie, { name: 'proj', rootPath: root, authorize: true }, null);
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().error.code, 'ORIGIN_FORBIDDEN');
  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('未确认授权（authorize 非 true 或缺失）被拒绝且不写库', async (t) => {
  const { app, storage, root } = await setup(t);
  const cookie = await login(app);

  const notConfirmed = await register(app, cookie, { name: 'proj', rootPath: root, authorize: false });
  assert.equal(notConfirmed.statusCode, 403);
  assert.equal(notConfirmed.json().error.code, 'CONFIRMATION_REQUIRED');

  const missing = await register(app, cookie, { name: 'proj', rootPath: root });
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('authorize 为字符串/数字等被隐式转换前一律拒绝且不写库', async (t) => {
  const { app, storage, root } = await setup(t);
  const cookie = await login(app);

  for (const coerced of ['true', 'false', 1, 0, null]) {
    const response = await register(app, cookie, { name: 'proj', rootPath: root, authorize: coerced });
    assert.equal(response.statusCode, 403, `authorize=${JSON.stringify(coerced)} 应被拒绝`);
    assert.equal(response.json().error.code, 'CONFIRMATION_REQUIRED');
  }
  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('非法名称或非绝对/不存在/非目录路径被拒绝且不写库', async (t) => {
  const { app, storage, root, base } = await setup(t);
  const cookie = await login(app);

  const blank = await register(app, cookie, { name: '   ', rootPath: root, authorize: true });
  assert.equal(blank.statusCode, 400);

  const relative = await register(app, cookie, { name: 'proj', rootPath: 'relative/dir', authorize: true });
  assert.equal(relative.statusCode, 400);
  assert.equal(relative.json().error.code, 'INVALID_PATH');

  const traversal = await register(app, cookie, {
    name: 'proj',
    rootPath: `${base}/repo/../repo`,
    authorize: true,
  });
  assert.equal(traversal.statusCode, 400);
  assert.equal(traversal.json().error.code, 'INVALID_PATH', '含 .. 组件的路径必须拒绝');

  const missing = await register(app, cookie, { name: 'proj', rootPath: join(base, 'nope'), authorize: true });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().error.code, 'INVALID_PATH');

  const filePath = join(base, 'file.txt');
  await writeFile(filePath, 'x');
  const notDir = await register(app, cookie, { name: 'proj', rootPath: filePath, authorize: true });
  assert.equal(notDir.statusCode, 400);
  assert.equal(notDir.json().error.code, 'INVALID_PATH');

  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('受保护区域及其祖先/子目录（含本应用数据目录）被拒绝且不写库', async (t) => {
  const { app, storage, base, dataDir } = await setup(t);
  const cookie = await login(app);

  const cases = [
    ['/', '根目录'],
    [homedir(), '用户 home'],
    ['/etc', '系统敏感目录'],
    [dataDir, '本应用数据目录'],
    [base, '数据目录的祖先'],
  ];
  for (const [path, label] of cases) {
    const response = await register(app, cookie, { name: 'proj', rootPath: path, authorize: true });
    assert.equal(response.statusCode, 400, `${label} 应被拒绝`);
    assert.equal(response.json().error.code, 'PROTECTED_PATH', `${label} 应命中受保护错误`);
  }
  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('指向受保护区域的符号链接按 realpath 解析后被拒绝', async (t) => {
  const { app, storage, base } = await setup(t);
  const cookie = await login(app);

  const link = join(base, 'home-link');
  await symlink(homedir(), link);
  const response = await register(app, cookie, { name: 'proj', rootPath: link, authorize: true });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, 'PROTECTED_PATH');
  assert.deepEqual(await counts(storage), { projects: 0, workspaces: 0 });
});

test('不存在的项目详情/工作区返回 404，且列表只含本机项目', async (t) => {
  const { app, storage } = await setup(t);
  const cookie = await login(app);

  // 另一台机器上的项目不应出现在本机列表中。
  await storage.db.insert(machines).values({ id: 'm2', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW });
  await storage.db.insert(projects).values({
    id: 'p-other', machineId: 'm2', name: 'other', rootPath: '/elsewhere', repositoryRoot: null,
    createdAt: NOW, updatedAt: NOW,
  });

  const list = await app.inject({ method: 'GET', url: '/api/v1/projects', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().projects, []);

  const detail = await app.inject({ method: 'GET', url: '/api/v1/projects/p-other', headers: { cookie } });
  assert.equal(detail.statusCode, 404);
  assert.equal(detail.json().error.code, 'RESOURCE_NOT_FOUND');

  const wss = await app.inject({ method: 'GET', url: '/api/v1/projects/p-missing/workspaces', headers: { cookie } });
  assert.equal(wss.statusCode, 404);
});

test('并发初始化本机 Machine 只落一条记录且 ID 一致', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-machine-init-'));
  const storage = await openStorage({ dbPath: join(dir, 'app.sqlite') });
  t.onTestFinished(async () => {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const ids = await Promise.all(
    Array.from({ length: 8 }, () => ensureLocalMachine(storage.db, { now: () => NOW })),
  );
  assert.equal(new Set(ids).size, 1, '并发调用应返回同一 Machine ID');
  const rows = await storage.db.select().from(machines).where(eq(machines.kind, 'local'));
  assert.equal(rows.length, 1, '本机 Machine 只应存在一条');
  assert.equal(rows[0].id, ids[0]);
});

test('项目可在同源认证后改名，更新时间变化且私有路径不进入响应', async (t) => {
  const { app, root, storage } = await setup(t);
  const cookie = await login(app);
  const created = await register(app, cookie, { name: '旧名称', rootPath: root, authorize: true });
  const projectId = created.json().project.id;
  const before = created.json().project.updatedAt;

  const renamed = await app.inject({
    method: 'PATCH',
    url: `/api/v1/projects/${projectId}`,
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    payload: { name: '新名称' },
  });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().project.name, '新名称');
  assert.ok(renamed.json().project.updatedAt >= before);
  assert.deepEqual(Object.keys(renamed.json().project).sort(), ['createdAt', 'id', 'name', 'updatedAt']);
  assert.equal('rootPath' in renamed.json().project, false);
  assert.equal((await storage.db.select().from(projects).where(eq(projects.id, projectId)))[0].name, '新名称');
});

test('项目改名校验认证、Origin、资源存在与名称格式', async (t) => {
  const { app, root } = await setup(t);
  const cookie = await login(app);
  const created = await register(app, cookie, { name: '原名', rootPath: root, authorize: true });
  const url = `/api/v1/projects/${created.json().project.id}`;
  const headers = { origin: ORIGIN, cookie, 'content-type': 'application/json' };

  assert.equal((await app.inject({ method: 'PATCH', url, payload: { name: '无认证' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PATCH', url, headers: { ...headers, origin: 'https://evil.example' }, payload: { name: '跨源' } })).statusCode, 403);
  for (const payload of [{ name: '   ' }, { name: '非法\u0000名' }, { name: '合法', extra: true }]) {
    assert.equal((await app.inject({ method: 'PATCH', url, headers, payload })).statusCode, 400);
  }
  const missing = await app.inject({ method: 'PATCH', url: '/api/v1/projects/missing', headers, payload: { name: '不存在' } });
  assert.equal(missing.statusCode, 404);
});
