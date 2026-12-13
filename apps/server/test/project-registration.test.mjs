import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  machines,
  openStorage,
  projects,
  workspaces,
} from '../src/storage.ts';
import { ProjectPathConflictError, registerProject } from '../src/project-registration.ts';

const NOW = 1_700_000_000_000;

async function tempStorage(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-register-'));
  const storage = await openStorage({ dbPath: join(dir, 'app.sqlite') });
  t.onTestFinished(async () => {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return storage;
}

async function seedMachine(db, id = 'm1') {
  await db.insert(machines).values({ id, name: 'local', kind: 'local', createdAt: NOW, lastSeenAt: NOW });
}

test('原子创建 Project 与 primary Workspace', async (t) => {
  const storage = await tempStorage(t);
  const { db } = storage;
  await seedMachine(db);

  const result = await registerProject(db, { machineId: 'm1', name: 'proj', rootPath: '/repo/a' }, { now: () => NOW });

  assert.equal(result.project.name, 'proj');
  assert.equal(result.project.rootPath, '/repo/a');
  assert.equal(result.project.createdAt, NOW);
  assert.equal(result.workspace.projectId, result.project.id);
  assert.equal(result.workspace.name, 'proj');
  assert.equal(result.workspace.path, '/repo/a');
  assert.equal(result.workspace.kind, 'primary');

  const projectRows = await db.select().from(projects);
  const workspaceRows = await db.select().from(workspaces);
  assert.equal(projectRows.length, 1);
  assert.equal(workspaceRows.length, 1);

  const { rows } = await storage.client.execute('SELECT count(*) AS c FROM __drizzle_migrations');
  assert.equal(Number(rows[0].c), 2, '应应用全部迁移');
});

test('重复登记同一机器同一根路径被拒绝且不落半条记录', async (t) => {
  const storage = await tempStorage(t);
  const { db } = storage;
  await seedMachine(db);

  await registerProject(db, { machineId: 'm1', name: 'proj', rootPath: '/repo/a' });

  await assert.rejects(
    () => registerProject(db, { machineId: 'm1', name: 'other', rootPath: '/repo/a' }),
    (error) => error instanceof ProjectPathConflictError && error.machineId === 'm1' && error.rootPath === '/repo/a',
  );

  assert.equal((await db.select().from(projects)).length, 1);
  assert.equal((await db.select().from(workspaces)).length, 1);
});

test('相同根路径在不同机器下可分别登记', async (t) => {
  const storage = await tempStorage(t);
  const { db } = storage;
  await seedMachine(db, 'm1');
  await seedMachine(db, 'm2');

  await registerProject(db, { machineId: 'm1', name: 'a', rootPath: '/repo/a' });
  await registerProject(db, { machineId: 'm2', name: 'a', rootPath: '/repo/a' });

  assert.equal((await db.select().from(projects)).length, 2);
});

test('Workspace 插入失败时回滚已插入的 Project', async (t) => {
  const storage = await tempStorage(t);
  const { db } = storage;
  await seedMachine(db);

  const first = await registerProject(db, { machineId: 'm1', name: 'proj', rootPath: '/repo/a' });
  const existingWorkspaceId = first.workspace.id;

  // 第二次登记：Project 用新 id，Workspace 故意撞已存在的 workspace 主键，触发插入失败。
  const ids = ['p2', existingWorkspaceId];
  await assert.rejects(
    () => registerProject(
      db,
      { machineId: 'm1', name: 'proj2', rootPath: '/repo/b' },
      { newId: () => ids.shift() },
    ),
  );

  const orphan = await db.select().from(projects).where(eq(projects.id, 'p2'));
  assert.equal(orphan.length, 0, '回滚后不应残留 Project');
  assert.equal((await db.select().from(projects)).length, 1);
  assert.equal((await db.select().from(workspaces)).length, 1);
});
