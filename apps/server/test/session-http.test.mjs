import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { ensureLocalMachine, registerProjectHttp } from '../src/project-http.ts';
import { registerSessionHttp } from '../src/session-http.ts';
import { machines, openStorage, projects, sessions, workspaces } from '../src/storage.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';
const NOW = 1_700_000_000_000;

/** 搭建临时存储 + 认证 + 项目/会话路由，返回可复用的句柄。 */
async function setup(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pi-session-http-'));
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
  const common = {
    db: storage.db,
    machineId,
    guard: auth.guard,
    allowedOrigin: ORIGIN,
    dataDir,
    ...(options.forkGate ? { forkGate: options.forkGate } : {}),
  };
  registerProjectHttp(app, common);
  registerSessionHttp(app, common);

  t.onTestFinished(async () => {
    await app.close();
    storage.close();
    await rm(base, { recursive: true, force: true });
  });

  return {
    app,
    storage,
    base,
    root,
    dataDir,
    machineId,
    canonicalRoot: await realpath(root),
    privateDir: join(dataDir, 'sessions'),
  };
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

/** 通过项目路由登记项目，返回 { project, workspace } 白名单 DTO。 */
async function createProject(app, cookie, root, name = 'demo') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    payload: { name, rootPath: root, authorize: true },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}

function createSession(app, cookie, workspaceId, payload, origin = ORIGIN) {
  const headers = {};
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const request = { method: 'POST', url: `/api/v1/workspaces/${workspaceId}/sessions`, headers };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    request.payload = payload;
  }
  return app.inject(request);
}

/** 用 SDK 在已有会话文件中追加消息（模拟历史对话），并返回落库行。 */
async function seedMessages(storage, sessionId, privateDir, cwd, messages) {
  const rows = await storage.db.select().from(sessions).where(eq(sessions.id, sessionId));
  const row = rows[0];
  const manager = SessionManager.open(row.piSessionFile, privateDir, cwd);
  for (const message of messages) manager.appendMessage(message);
  return row;
}

async function sessionCount(storage) {
  return (await storage.db.select().from(sessions)).length;
}

test('未认证访问所有会话路由一律 401，且不写库', async (t) => {
  const { app, storage } = await setup(t);

  const list = await app.inject({ method: 'GET', url: '/api/v1/workspaces/w1/sessions' });
  assert.equal(list.statusCode, 401);
  assert.equal(list.json().error.code, 'UNAUTHENTICATED');

  const detail = await app.inject({ method: 'GET', url: '/api/v1/sessions/s1' });
  assert.equal(detail.statusCode, 401);

  const snapshot = await app.inject({ method: 'GET', url: '/api/v1/sessions/s1/snapshot' });
  assert.equal(snapshot.statusCode, 401);

  const create = await createSession(app, undefined, 'w1', {});
  assert.equal(create.statusCode, 401);
  assert.equal(await sessionCount(storage), 0);
});

test('创建空会话返回应用/Pi 会话 ID 与初始状态，列表、详情与空快照可读', async (t) => {
  const { app, root } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);

  const created = await createSession(app, cookie, workspace.id, { title: '首个子会话' });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.session.workspaceId, workspace.id);
  assert.equal(body.session.title, '首个子会话');
  assert.equal(body.session.status, 'idle');
  assert.equal(body.state, 'idle');
  assert.equal(typeof body.session.piSessionId, 'string');
  assert.ok(body.session.piSessionId.length > 0);
  assert.equal('piSessionFile' in body.session, false, '不得暴露会话文件路径');
  assert.deepEqual(
    Object.keys(body.session).sort(),
    ['createdAt', 'id', 'lastActiveAt', 'modelId', 'modelProvider', 'piSessionId',
      'status', 'title', 'updatedAt', 'workspaceId'],
  );

  const list = await app.inject({
    method: 'GET', url: `/api/v1/workspaces/${workspace.id}/sessions`, headers: { cookie },
  });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().sessions.length, 1);
  assert.equal('piSessionFile' in list.json().sessions[0], false);

  const detail = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${body.session.id}`, headers: { cookie },
  });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().session.id, body.session.id);

  const snapshot = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${body.session.id}/snapshot`, headers: { cookie },
  });
  assert.equal(snapshot.statusCode, 200);
  const snap = snapshot.json();
  assert.deepEqual(snap.messages, []);
  assert.deepEqual(snap.page, { limit: 50, total: 0, before: null, nextBefore: null });
  assert.equal(snap.session.id, body.session.id);
});

test('快照读取已保存消息并支持向前分页', async (t) => {
  const { app, storage, root, canonicalRoot, privateDir } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, {})).json();
  const sessionId = created.session.id;

  const user = { role: 'user', content: '你好', timestamp: 1 };
  const assistant = { role: 'assistant', content: '在的', timestamp: 2 };
  await seedMessages(storage, sessionId, privateDir, canonicalRoot, [user, {
    ...assistant,
    content: [{ type: 'thinking', thinking: 'private trace' }, { type: 'text', text: assistant.content }],
    errorMessage: 'private provider diagnostic',
  }]);

  const all = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${sessionId}/snapshot`, headers: { cookie },
  });
  assert.equal(all.statusCode, 200, all.body);
  assert.deepEqual(all.json().messages, [user, assistant]);
  assert.equal(all.json().page.total, 2);

  const lastPage = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${sessionId}/snapshot?limit=1`, headers: { cookie },
  });
  assert.deepEqual(lastPage.json().messages, [assistant]);
  assert.equal(lastPage.json().page.nextBefore, 1);

  const firstPage = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${sessionId}/snapshot?limit=1&before=1`, headers: { cookie },
  });
  assert.deepEqual(firstPage.json().messages, [user]);
  assert.equal(firstPage.json().page.nextBefore, null);

  for (const query of ['limit=0', 'limit=201', 'limit=abc', 'before=-1', 'before=x']) {
    const bad = await app.inject({
      method: 'GET', url: `/api/v1/sessions/${sessionId}/snapshot?${query}`, headers: { cookie },
    });
    assert.equal(bad.statusCode, 400, `${query} 应被拒绝`);
    assert.equal(bad.json().error.code, 'INVALID_INPUT');
  }
});

test('会话文件缺失时快照返回冲突且不生成替换文件', async (t) => {
  const { app, storage, root, privateDir } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, {})).json();

  const rows = await storage.db.select().from(sessions).where(eq(sessions.id, created.session.id));
  const sessionFile = rows[0].piSessionFile;
  assert.equal(existsSync(sessionFile), true);
  await rm(sessionFile);
  assert.equal(existsSync(sessionFile), false);

  const snapshot = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${created.session.id}/snapshot`, headers: { cookie },
  });
  assert.equal(snapshot.statusCode, 409);
  assert.equal(snapshot.json().error.code, 'SESSION_FILE_INVALID');
  assert.equal(existsSync(sessionFile), false, '缺失文件不得被重建');
  assert.equal(existsSync(privateDir) ? true : false, true, '私有目录应仍存在');
});

test('跨源或缺失 Origin 的创建请求被拒绝且不写库', async (t) => {
  const { app, storage, root } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);

  const cross = await createSession(app, cookie, workspace.id, {}, 'https://evil.example');
  assert.equal(cross.statusCode, 403);
  assert.equal(cross.json().error.code, 'ORIGIN_FORBIDDEN');

  const missing = await createSession(app, cookie, workspace.id, {}, null);
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().error.code, 'ORIGIN_FORBIDDEN');
  assert.equal(await sessionCount(storage), 0);
});

test('其他机器的工作区/会话不可见，返回 404', async (t) => {
  const { app, storage, machineId } = await setup(t);
  const cookie = await login(app);

  await storage.db.insert(machines).values({
    id: 'm2', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW,
  });
  await storage.db.insert(projects).values({
    id: 'p-other', machineId: 'm2', name: 'other', rootPath: '/elsewhere', repositoryRoot: null,
    createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w-other', projectId: 'p-other', name: 'other', path: '/elsewhere', kind: 'primary',
    gitBranch: null, createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(sessions).values({
    id: 's-other', workspaceId: 'w-other', piSessionId: 'pi-other', piSessionFile: '/elsewhere/x.jsonl',
    title: 'other', status: 'idle', modelProvider: null, modelId: null,
    createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
  });

  const list = await app.inject({
    method: 'GET', url: '/api/v1/workspaces/w-other/sessions', headers: { cookie },
  });
  assert.equal(list.statusCode, 404);

  const snapshot = await app.inject({
    method: 'GET', url: '/api/v1/sessions/s-other/snapshot', headers: { cookie },
  });
  assert.equal(snapshot.statusCode, 404);

  assert.equal(machineId.length > 0, true);
});

test('工作区路径不再是规范路径时，创建与快照均拒绝且不新增文件', async (t) => {
  const { app, storage, root, canonicalRoot, base } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, {})).json();

  // 将登记路径替换为指向真实目录的符号链接，模拟事后被替换。
  const link = join(base, 'ws-link');
  await symlink(canonicalRoot, link);
  await storage.db.update(workspaces).set({ path: link }).where(eq(workspaces.id, workspace.id));

  const before = await sessionCount(storage);
  const create = await createSession(app, cookie, workspace.id, {});
  assert.equal(create.statusCode, 409);
  assert.equal(create.json().error.code, 'WORKSPACE_PATH_CHANGED');
  assert.equal(await sessionCount(storage), before, '失败创建不得写库');

  const snapshot = await app.inject({
    method: 'GET', url: `/api/v1/sessions/${created.session.id}/snapshot`, headers: { cookie },
  });
  assert.equal(snapshot.statusCode, 409);
  assert.equal(snapshot.json().error.code, 'WORKSPACE_PATH_CHANGED');
});

test('Session 可安全改名并持久化，响应仍为白名单 DTO', async (t) => {
  const { app, root, storage } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, { title: '旧标题' })).json();

  const renamed = await app.inject({
    method: 'PATCH',
    url: `/api/v1/sessions/${created.session.id}`,
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    payload: { title: '新标题' },
  });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().session.title, '新标题');
  assert.deepEqual(Object.keys(renamed.json().session).sort(), Object.keys(created.session).sort());
  assert.equal('piSessionFile' in renamed.json().session, false);
  const stored = await storage.db.select().from(sessions).where(eq(sessions.id, created.session.id));
  assert.equal(stored[0].title, '新标题');
});

test('Session 改名检查认证、Origin、存在性与输入格式', async (t) => {
  const { app, root } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, {})).json();
  const url = `/api/v1/sessions/${created.session.id}`;
  const headers = { origin: ORIGIN, cookie, 'content-type': 'application/json' };

  assert.equal((await app.inject({ method: 'PATCH', url, payload: { title: '未认证' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PATCH', url, headers: { ...headers, origin: 'https://evil.example' }, payload: { title: '跨源' } })).statusCode, 403);
  for (const payload of [{ title: '   ' }, { title: '非法\u0000名' }, { title: '合法', extra: true }]) {
    assert.equal((await app.inject({ method: 'PATCH', url, headers, payload })).statusCode, 400);
  }
  const missing = await app.inject({ method: 'PATCH', url: '/api/v1/sessions/missing', headers, payload: { title: '不存在' } });
  assert.equal(missing.statusCode, 404);
});

// ---------------------------------------------------------------------------
// 会话分支：fork-entries（只读入口摘要）与 fork（整个会话 / at-entry）
// ---------------------------------------------------------------------------

/** 会话 DTO 的白名单字段；分支响应不得多出 piSessionFile 等本机路径。 */
const FORK_SESSION_KEYS = [
  'createdAt', 'id', 'lastActiveAt', 'modelId', 'modelProvider',
  'piSessionId', 'status', 'title', 'updatedAt', 'workspaceId',
];
/** 分支入口的白名单字段：只有可展示摘要。 */
const FORK_ENTRY_KEYS = ['entryId', 'preview', 'role', 'timestamp'];

function listForkEntries(app, cookie, sessionId) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  return app.inject({ method: 'GET', url: `/api/v1/sessions/${sessionId}/fork-entries`, headers });
}

function forkSession(app, cookie, sessionId, payload, origin = ORIGIN) {
  const headers = {};
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const request = { method: 'POST', url: `/api/v1/sessions/${sessionId}/fork`, headers };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    request.payload = payload;
  }
  return app.inject(request);
}

/** 取会话文件中消息条目的真实 Pi entry ID，用于证明 entryId 是透传的不透明 ID。 */
function messageEntryIds(row, privateDir, cwd) {
  const manager = SessionManager.open(row.piSessionFile, privateDir, cwd);
  return manager.getEntries()
    .filter((entry) => entry.type === 'message')
    .map((entry) => entry.id);
}

/** 读取某会话文件中的消息文本（用于断言 at-entry 保留的历史前缀）。 */
async function readStoredMessages(storage, sessionId, privateDir, cwd) {
  const rows = await storage.db.select().from(sessions).where(eq(sessions.id, sessionId));
  const manager = SessionManager.open(rows[0].piSessionFile, privateDir, cwd);
  return manager.buildSessionContext().messages.map((message) => ({
    role: message.role,
    text: typeof message.content === 'string'
      ? message.content
      : message.content.filter((block) => block.type === 'text').map((block) => block.text).join(''),
  }));
}

test('分支路由要求认证，未认证不写库', async (t) => {
  const { app, storage } = await setup(t);

  assert.equal((await listForkEntries(app, undefined, 's1')).statusCode, 401);
  const created = await forkSession(app, undefined, 's1', {});
  assert.equal(created.statusCode, 401);
  assert.equal(created.json().error.code, 'UNAUTHENTICATED');
  assert.equal(await sessionCount(storage), 0);
});

test('fork-entries 只返回 user/assistant 文本摘要，entryId 透传且不泄露路径', async (t) => {
  const { app, storage, root, canonicalRoot, privateDir } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, { title: '父会话' })).json();
  const sessionId = created.session.id;
  const row = await seedMessages(storage, sessionId, privateDir, canonicalRoot, [
    { role: 'user', content: 'hi', timestamp: 1 },
    { role: 'assistant', content: 'hello', timestamp: 2 },
    { role: 'user', content: '  build \n the app  ', timestamp: 3 },
  ]);
  const ids = messageEntryIds(row, privateDir, canonicalRoot);

  const response = await listForkEntries(app, cookie, sessionId);
  assert.equal(response.statusCode, 200, response.body);
  const { entries } = response.json();
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(({ role }) => role), ['user', 'assistant', 'user']);
  assert.deepEqual(entries.map(({ entryId }) => entryId), ids);
  // 空白折叠 + trim，只给摘要。
  assert.deepEqual(entries.map(({ preview }) => preview), ['hi', 'hello', 'build the app']);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), [...FORK_ENTRY_KEYS].sort());
    assert.equal(typeof entry.timestamp, 'number');
  }
  assert.equal(response.body.includes(privateDir), false, '响应不得包含私有目录路径');
  assert.equal(response.body.includes(canonicalRoot), false, '响应不得包含工作区绝对路径');
});

test('无 entryId 时 fork 整个会话：新 id / 新 Pi 身份 / 派生标题，源文件不变', async (t) => {
  const { app, storage, root, canonicalRoot, privateDir } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, { title: '父会话' })).json();
  const sessionId = created.session.id;
  const row = await seedMessages(storage, sessionId, privateDir, canonicalRoot, [
    { role: 'user', content: 'hi', timestamp: 1 },
    { role: 'assistant', content: 'hello', timestamp: 2 },
  ]);
  const sourceBytes = readFileSync(row.piSessionFile);

  const forked = await forkSession(app, cookie, sessionId, {});
  assert.equal(forked.statusCode, 201, forked.body);
  const body = forked.json();
  assert.deepEqual(Object.keys(body.session).sort(), FORK_SESSION_KEYS);
  assert.equal('piSessionFile' in body.session, false, '不得暴露会话文件路径');
  assert.equal(body.state, 'idle');
  assert.equal(body.session.status, 'idle');
  assert.equal(body.session.workspaceId, workspace.id);
  assert.equal(body.session.title, '父会话分支');
  assert.equal(body.session.modelProvider, null);
  assert.equal(body.session.modelId, null);
  assert.notEqual(body.session.id, sessionId);
  assert.notEqual(body.session.piSessionId, created.session.piSessionId);
  assert.equal(forked.body.includes(privateDir), false);

  // 源文件字节不变；新会话行与文件确实存在，且内容为完整历史。
  assert.deepEqual(readFileSync(row.piSessionFile), sourceBytes);
  const rows = await storage.db.select().from(sessions);
  assert.equal(rows.length, 2);
  const forkRow = rows.find(({ id }) => id === body.session.id);
  assert.notEqual(forkRow.piSessionFile, row.piSessionFile);
  assert.equal(existsSync(forkRow.piSessionFile), true);
  assert.deepEqual(
    await readStoredMessages(storage, body.session.id, privateDir, canonicalRoot),
    [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }],
  );

  // 标题接近上限时派生标题仍不超过共享上限（200）。
  const longTitle = 'a'.repeat(200);
  const long = (await createSession(app, cookie, workspace.id, { title: longTitle })).json();
  const longFork = await forkSession(app, cookie, long.session.id, {});
  assert.equal(longFork.statusCode, 201, longFork.body);
  const derived = longFork.json().session.title;
  assert.equal(derived.length, 200);
  assert.equal(derived.endsWith('分支'), true);
});

test('entryId 采用 at-entry 语义：保留所选消息及之前历史，首条也可分支', async (t) => {
  const { app, storage, root, canonicalRoot, privateDir } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, { title: '历史' })).json();
  const sessionId = created.session.id;
  const row = await seedMessages(storage, sessionId, privateDir, canonicalRoot, [
    { role: 'user', content: 'one', timestamp: 1 },
    { role: 'assistant', content: 'two', timestamp: 2 },
    { role: 'user', content: 'three', timestamp: 3 },
    { role: 'assistant', content: 'four', timestamp: 4 },
  ]);
  const ids = messageEntryIds(row, privateDir, canonicalRoot);

  // 首条 user 消息：新会话只包含这一条。
  const first = await forkSession(app, cookie, sessionId, { entryId: ids[0] });
  assert.equal(first.statusCode, 201, first.body);
  assert.deepEqual(
    await readStoredMessages(storage, first.json().session.id, privateDir, canonicalRoot),
    [{ role: 'user', text: 'one' }],
  );

  // 中间 assistant：只保留 root→该条目的路径（含所选消息本身）。
  const middle = await forkSession(app, cookie, sessionId, { entryId: ids[1], title: '  中间分支  ' });
  assert.equal(middle.statusCode, 201, middle.body);
  assert.equal(middle.json().session.title, '中间分支');
  assert.deepEqual(
    await readStoredMessages(storage, middle.json().session.id, privateDir, canonicalRoot),
    [{ role: 'user', text: 'one' }, { role: 'assistant', text: 'two' }],
  );
  // 源会话仍是完整四条。
  assert.equal((await readStoredMessages(storage, sessionId, privateDir, canonicalRoot)).length, 4);

  // 不存在的入口是资源缺失，不改库也不新建文件。
  const before = await sessionCount(storage);
  const filesBefore = readdirSync(privateDir).length;
  const missing = await forkSession(app, cookie, sessionId, { entryId: 'missing-entry' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'ENTRY_NOT_FOUND');
  assert.equal(await sessionCount(storage), before);
  assert.equal(readdirSync(privateDir).length, filesBefore);

  // 结构性非法 entryId 一律 400。
  for (const payload of [
    { entryId: '' },
    { entryId: 'a'.repeat(201) },
    { entryId: 'bad\u0000id' },
    { entryId: 123 },
    { entryId: ids[0], extra: true },
  ]) {
    const bad = await forkSession(app, cookie, sessionId, payload);
    assert.equal(bad.statusCode, 400, JSON.stringify(payload));
    assert.equal(bad.json().error.code, 'INVALID_INPUT');
  }
});

test('分支路由检查 Origin、参数、存在性与跨机器归属', async (t) => {
  const { app, storage, root } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, {})).json();
  const sessionId = created.session.id;

  const cross = await forkSession(app, cookie, sessionId, {}, 'https://evil.example');
  assert.equal(cross.statusCode, 403);
  assert.equal(cross.json().error.code, 'ORIGIN_FORBIDDEN');
  const noOrigin = await forkSession(app, cookie, sessionId, {}, null);
  assert.equal(noOrigin.statusCode, 403);
  assert.equal(noOrigin.json().error.code, 'ORIGIN_FORBIDDEN');
  assert.equal(await sessionCount(storage), 1, '被拒请求不得写库');

  // 长度/类型非法的 sessionId 在参数校验阶段即 400。
  const tooLong = 'a'.repeat(65);
  assert.equal((await listForkEntries(app, cookie, tooLong)).statusCode, 400);
  assert.equal((await forkSession(app, cookie, tooLong, {})).statusCode, 400);

  // 不存在的会话（含 GET）为 404。
  assert.equal((await listForkEntries(app, cookie, 'missing')).statusCode, 404);
  assert.equal((await forkSession(app, cookie, 'missing', {})).statusCode, 404);

  // 其它机器的工作区/会话不可见。
  await storage.db.insert(machines).values({
    id: 'm2-fork', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW,
  });
  await storage.db.insert(projects).values({
    id: 'p-other-fork', machineId: 'm2-fork', name: 'other', rootPath: '/elsewhere',
    repositoryRoot: null, createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(workspaces).values({
    id: 'w-other-fork', projectId: 'p-other-fork', name: 'other', path: '/elsewhere',
    kind: 'primary', gitBranch: null, createdAt: NOW, updatedAt: NOW,
  });
  await storage.db.insert(sessions).values({
    id: 's-other-fork', workspaceId: 'w-other-fork', piSessionId: 'pi-other',
    piSessionFile: '/elsewhere/x.jsonl', title: 'other', status: 'idle',
    modelProvider: null, modelId: null, createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
  });
  assert.equal((await listForkEntries(app, cookie, 's-other-fork')).statusCode, 404);
  assert.equal((await forkSession(app, cookie, 's-other-fork', {})).statusCode, 404);
});

test('工作区路径被替换后两条分支路由均拒绝，且不新增文件或会话', async (t) => {
  const { app, storage, root, canonicalRoot, base, privateDir } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, {})).json();
  const sessionId = created.session.id;

  const link = join(base, 'fork-ws-link');
  await symlink(canonicalRoot, link);
  await storage.db.update(workspaces).set({ path: link }).where(eq(workspaces.id, workspace.id));

  const sessionsBefore = await sessionCount(storage);
  const filesBefore = readdirSync(privateDir).length;

  const entries = await listForkEntries(app, cookie, sessionId);
  assert.equal(entries.statusCode, 409);
  assert.equal(entries.json().error.code, 'WORKSPACE_PATH_CHANGED');
  const forked = await forkSession(app, cookie, sessionId, {});
  assert.equal(forked.statusCode, 409);
  assert.equal(forked.json().error.code, 'WORKSPACE_PATH_CHANGED');
  assert.equal(await sessionCount(storage), sessionsBefore);
  assert.equal(readdirSync(privateDir).length, filesBefore);
});

test('落库失败时只清理本次新建文件，源会话与源文件保持原状', async (t) => {
  const { app, storage, root, canonicalRoot, privateDir, dataDir, machineId } = await setup(t);
  const cookie = await login(app);
  const { workspace } = await createProject(app, cookie, root);
  const created = (await createSession(app, cookie, workspace.id, { title: '源会话' })).json();
  const row = await seedMessages(storage, created.session.id, privateDir, canonicalRoot, [
    { role: 'user', content: 'keep me', timestamp: 1 },
  ]);
  const sourceBytes = readFileSync(row.piSessionFile);

  // 只让 insert 失败：其余数据库能力仍走真实实现。
  const failingDb = new Proxy(storage.db, {
    get(target, prop) {
      if (prop === 'insert') return () => { throw new Error('insert failed'); };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const failingApp = Fastify({ logger: false });
  const failingAuth = registerAdminAuth(failingApp, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  registerSessionHttp(failingApp, {
    db: failingDb,
    machineId,
    guard: failingAuth.guard,
    allowedOrigin: ORIGIN,
    dataDir,
  });
  t.onTestFinished(async () => { await failingApp.close(); });
  const failingCookie = await login(failingApp);

  const sessionsBefore = await sessionCount(storage);
  const filesBefore = readdirSync(privateDir).length;
  const response = await forkSession(failingApp, failingCookie, created.session.id, {});
  assert.equal(response.statusCode, 500);
  assert.equal(response.json().error.code, 'INTERNAL_ERROR');
  // 新文件已被回收，源文件字节与登记行不变。
  assert.equal(readdirSync(privateDir).length, filesBefore);
  assert.equal(await sessionCount(storage), sessionsBefore);
  assert.deepEqual(readFileSync(row.piSessionFile), sourceBytes);
});

test('gate 返回 busy/closed 时分别映射为 409 SESSION_BUSY 与 503 SERVICE_CLOSED', async (t) => {
  const busy = await setup(t, { forkGate: { exclusive: async () => ({ ok: false, reason: 'busy' }) } });
  const busyCookie = await login(busy.app);
  const { workspace: busyWorkspace } = await createProject(busy.app, busyCookie, busy.root);
  const busyCreated = (await createSession(busy.app, busyCookie, busyWorkspace.id, {})).json();

  const busyEntries = await listForkEntries(busy.app, busyCookie, busyCreated.session.id);
  assert.equal(busyEntries.statusCode, 409);
  assert.equal(busyEntries.json().error.code, 'SESSION_BUSY');
  const busyFork = await forkSession(busy.app, busyCookie, busyCreated.session.id, {});
  assert.equal(busyFork.statusCode, 409);
  assert.equal(busyFork.json().error.code, 'SESSION_BUSY');
  assert.equal(await sessionCount(busy.storage), 1);

  const closed = await setup(t, { forkGate: { exclusive: async () => ({ ok: false, reason: 'closed' }) } });
  const closedCookie = await login(closed.app);
  const { workspace: closedWorkspace } = await createProject(closed.app, closedCookie, closed.root);
  const closedCreated = (await createSession(closed.app, closedCookie, closedWorkspace.id, {})).json();

  const closedEntries = await listForkEntries(closed.app, closedCookie, closedCreated.session.id);
  assert.equal(closedEntries.statusCode, 503);
  assert.equal(closedEntries.json().error.code, 'SERVICE_CLOSED');
  const closedFork = await forkSession(closed.app, closedCookie, closedCreated.session.id, {});
  assert.equal(closedFork.statusCode, 503);
  assert.equal(closedFork.json().error.code, 'SERVICE_CLOSED');
});
