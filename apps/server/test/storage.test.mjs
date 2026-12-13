import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  machines,
  openStorage,
  parseSessionRow,
  parseWorkspaceRow,
  projects,
  sessions,
  tasks,
  workspaces,
} from '../src/storage.ts';

const NOW = 1_700_000_000_000;

/** 建一个临时目录，测试结束后递归删除。返回其中的数据库文件路径。 */
async function tempDb(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-storage-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'app.sqlite');
}

/** 按外键顺序写入完整链路，返回所有 id。 */
async function seed(db) {
  await db.insert(machines).values({ id: 'm1', name: 'local', kind: 'local', createdAt: NOW, lastSeenAt: NOW });
  await db.insert(projects).values({ id: 'p1', machineId: 'm1', name: 'proj', rootPath: '/repo', repositoryRoot: null, createdAt: NOW, updatedAt: NOW });
  await db.insert(workspaces).values({ id: 'w1', projectId: 'p1', name: 'main', path: '/repo', kind: 'primary', gitBranch: null, createdAt: NOW, updatedAt: NOW });
  await db.insert(sessions).values({ id: 's1', workspaceId: 'w1', piSessionId: 'pi-1', piSessionFile: '/pi/sessions/pi-1.jsonl', title: 'hello', status: 'idle', modelProvider: null, modelId: null, createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW });
  await db.insert(tasks).values({ id: 't1', sessionId: 's1', title: 'do it', status: 'queued', createdAt: NOW, startedAt: null, finishedAt: null, summary: null });
}

test('空数据库可迁移并创建最小表，外键开启', async (t) => {
  const dbPath = await tempDb(t);
  const storage = await openStorage({ dbPath });
  t.onTestFinished(() => storage.close());

  const fk = await storage.client.execute('PRAGMA foreign_keys');
  assert.equal(Number(fk.rows[0].foreign_keys), 1);

  const { rows } = await storage.client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  );
  const names = rows.map((row) => row.name);
  for (const name of ['machines', 'projects', 'workspaces', 'sessions', 'tasks']) {
    assert.ok(names.includes(name), `缺少表 ${name}`);
  }
});

test('数据库目录与 SQLite 文件使用私有权限，包括已存在的宽权限数据库', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-storage-permissions-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'data', 'app.sqlite');

  const first = await openStorage({ dbPath });
  t.onTestFinished(() => first.close());
  assert.equal((await stat(dirname(dbPath))).mode & 0o077, 0);
  assert.equal((await stat(dbPath)).mode & 0o077, 0);
  first.close();

  await chmod(dbPath, 0o644);
  const second = await openStorage({ dbPath });
  t.onTestFinished(() => second.close());
  assert.equal((await stat(dbPath)).mode & 0o077, 0);
});

/** drizzle 会把底层错误包进 cause，这里沿错误链检查外键约束。 */
function isForeignKeyError(error) {
  const text = [error?.message, error?.cause?.message, error?.cause?.code].filter(Boolean).join(' ');
  assert.match(text, /foreign key|SQLITE_CONSTRAINT_FOREIGNKEY/i);
  return true;
}

test('外键拒绝悬空引用，并阻止删除仍被引用的父行', async (t) => {
  const dbPath = await tempDb(t);
  const storage = await openStorage({ dbPath });
  t.onTestFinished(() => storage.close());
  const { db } = storage;

  await assert.rejects(
    () => db.insert(projects).values({ id: 'p1', machineId: 'missing', name: 'proj', rootPath: '/repo', repositoryRoot: null, createdAt: NOW, updatedAt: NOW }),
    isForeignKeyError,
  );

  await seed(db);
  await assert.rejects(() => db.delete(machines).where(eq(machines.id, 'm1')), isForeignKeyError);
});

test('重复打开同一文件保留数据且不重复执行迁移', async (t) => {
  const dbPath = await tempDb(t);

  const first = await openStorage({ dbPath });
  await seed(first.db);
  first.close();

  const second = await openStorage({ dbPath });
  t.onTestFinished(() => second.close());

  const rows = await second.db.select().from(sessions);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].piSessionFile, '/pi/sessions/pi-1.jsonl');

  const { rows: migrated } = await second.client.execute(
    'SELECT count(*) AS c FROM __drizzle_migrations',
  );
  // 迁移总数应与 drizzle/meta/_journal.json 的条目数一致，重复打开不会累加。
  const journal = JSON.parse(
    await readFile(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
  );
  assert.equal(Number(migrated[0].c), journal.entries.length);
});

test('数据库行在投影前被校验，未知历史 status/kind 仍按宽口径通过', async (t) => {
  const storage = await openStorage({ dbPath: await tempDb(t) });
  t.onTestFinished(() => storage.close());
  const { db, client } = storage;
  await seed(db);

  // 裸 SQL 写入旧版本才会产生的未知状态与 kind：读侧宽口径必须照常放行。
  await client.execute("UPDATE sessions SET status = 'legacy-paused' WHERE id = 's1'");
  await client.execute("UPDATE workspaces SET kind = 'legacy-shared' WHERE id = 'w1'");

  const sessionRow = (await db.select().from(sessions).where(eq(sessions.id, 's1')))[0];
  assert.equal(parseSessionRow(sessionRow).status, 'legacy-paused');
  const workspaceRow = (await db.select().from(workspaces).where(eq(workspaces.id, 'w1')))[0];
  assert.equal(parseWorkspaceRow(workspaceRow).kind, 'legacy-shared');

  // 列值不符（时间戳被写成文本）时必须抛错，由调用方既有兜底收敛为安全 500。
  await client.execute("UPDATE sessions SET last_active_at = 'not-a-number' WHERE id = 's1'");
  const broken = (await db.select().from(sessions).where(eq(sessions.id, 's1')))[0];
  assert.throws(() => parseSessionRow(broken), { name: 'ZodError' });
});
