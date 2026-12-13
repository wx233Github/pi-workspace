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
  sessions,
  tasks,
  workspaces,
} from '../src/storage.ts';
import { persistSessionState, recoverInterruptedRuns, setSessionState } from '../src/session-state.ts';
import { RealtimeHub } from '../src/realtime.ts';
import { TextExecutionCoordinator } from '../src/text-execution-coordinator.ts';

const NOW = 1_700_000_000_000;

/** 建临时库并写入两台机器链路，覆盖本机与其他机器、运行/idle/error 与不同任务状态。 */
async function seed(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-session-state-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const storage = await openStorage({ dbPath: join(dir, 'app.sqlite') });
  t.onTestFinished(() => storage.close());
  const { db } = storage;

  await db.insert(machines).values([
    { id: 'm1', name: 'local', kind: 'local', createdAt: NOW, lastSeenAt: NOW },
    { id: 'm2', name: 'other', kind: 'server', createdAt: NOW, lastSeenAt: NOW },
  ]);
  await db.insert(projects).values([
    { id: 'p1', machineId: 'm1', name: 'p1', rootPath: '/repo1', repositoryRoot: null, createdAt: NOW, updatedAt: NOW },
    { id: 'p2', machineId: 'm2', name: 'p2', rootPath: '/repo2', repositoryRoot: null, createdAt: NOW, updatedAt: NOW },
  ]);
  await db.insert(workspaces).values([
    { id: 'w1', projectId: 'p1', name: 'main', path: '/repo1', kind: 'primary', gitBranch: null, createdAt: NOW, updatedAt: NOW },
    { id: 'w2', projectId: 'p2', name: 'main', path: '/repo2', kind: 'primary', gitBranch: null, createdAt: NOW, updatedAt: NOW },
  ]);
  const base = { piSessionFile: '/pi/s/x.jsonl', modelProvider: null, modelId: null, createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW };
  await db.insert(sessions).values([
    { ...base, id: 's-run', workspaceId: 'w1', piSessionId: 'pi-run', title: 'run', status: 'running' },
    { ...base, id: 's-idle', workspaceId: 'w1', piSessionId: 'pi-idle', title: 'idle', status: 'idle' },
    { ...base, id: 's-err', workspaceId: 'w1', piSessionId: 'pi-err', title: 'err', status: 'error' },
    { ...base, id: 's-other', workspaceId: 'w2', piSessionId: 'pi-other', title: 'other', status: 'running' },
  ]);
  await db.insert(tasks).values([
    { id: 't-run', sessionId: 's-run', title: 'run', status: 'running', createdAt: NOW, startedAt: NOW, finishedAt: null, summary: null },
    { id: 't-queue', sessionId: 's-run', title: 'queue', status: 'queued', createdAt: NOW, startedAt: null, finishedAt: null, summary: null },
    { id: 't-done', sessionId: 's-run', title: 'done', status: 'completed', createdAt: NOW, startedAt: NOW, finishedAt: NOW, summary: null },
    { id: 't-other', sessionId: 's-other', title: 'other', status: 'running', createdAt: NOW, startedAt: NOW, finishedAt: null, summary: null },
  ]);
  return storage;
}

test('setSessionState 更新状态与活动时间，running 时写入模型信息', async (t) => {
  const { db } = await seed(t);
  const ok = await setSessionState(db, 's-idle', 'running', {
    modelProvider: 'probe', modelId: 'probe-1', now: () => NOW + 5,
  });
  assert.equal(ok, true);
  let row = (await db.select().from(sessions).where(eq(sessions.id, 's-idle')))[0];
  assert.equal(row.status, 'running');
  assert.equal(row.modelProvider, 'probe');
  assert.equal(row.modelId, 'probe-1');
  assert.equal(row.lastActiveAt, NOW + 5);

  // 终态不写模型字段（保留 running 时记录），仅更新状态与时间。
  await setSessionState(db, 's-idle', 'idle', { now: () => NOW + 9 });
  row = (await db.select().from(sessions).where(eq(sessions.id, 's-idle')))[0];
  assert.equal(row.status, 'idle');
  assert.equal(row.modelProvider, 'probe');
  assert.equal(row.lastActiveAt, NOW + 9);

  assert.equal(await setSessionState(db, 'missing', 'idle'), false);
});

test('启动恢复只把本机 running 会话/任务标记 interrupted，且幂等', async (t) => {
  const { db } = await seed(t);
  const first = await recoverInterruptedRuns(db, 'm1', () => NOW + 100);
  assert.deepEqual(first, { sessions: 1, tasks: 1 });

  const byId = async (id) => (await db.select().from(sessions).where(eq(sessions.id, id)))[0];
  assert.equal((await byId('s-run')).status, 'interrupted');
  assert.equal((await byId('s-idle')).status, 'idle'); // 旧状态不被破坏
  assert.equal((await byId('s-err')).status, 'error');
  assert.equal((await byId('s-other')).status, 'running'); // 其他机器不受影响

  const taskById = async (id) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0];
  assert.equal((await taskById('t-run')).status, 'interrupted');
  assert.equal((await taskById('t-run')).finishedAt, NOW + 100);
  assert.equal((await taskById('t-queue')).status, 'queued');
  assert.equal((await taskById('t-done')).status, 'completed');
  assert.equal((await taskById('t-other')).status, 'running');

  // 第二次运行没有 running 残留，不再改动任何记录。
  assert.deepEqual(await recoverInterruptedRuns(db, 'm1'), { sessions: 0, tasks: 0 });
  assert.equal((await byId('s-run')).status, 'interrupted');
});

test('persistSessionState 在记录不存在时抛固定错误，存在时正常写入', async (t) => {
  const { db } = await seed(t);
  await assert.rejects(
    persistSessionState(db, 'missing', 'running', { modelProvider: 'p', modelId: 'm' }),
    /Session record not found/,
  );
  await persistSessionState(db, 's-run', 'running', { modelProvider: 'p', modelId: 'm' });
});

test('恢复在任务更新失败时整体回滚（事务）', async (t) => {
  const { db, client } = await seed(t);
  await client.execute(
    "CREATE TRIGGER fail_tasks BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'boom'); END",
  );

  await assert.rejects(recoverInterruptedRuns(db, 'm1', () => NOW + 1));

  // 会话更新在任务失败后必须回滚，不能留下半更新的 interrupted 状态。
  const session = (await db.select().from(sessions).where(eq(sessions.id, 's-run')))[0];
  const task = (await db.select().from(tasks).where(eq(tasks.id, 't-run')))[0];
  assert.equal(session.status, 'running');
  assert.equal(task.status, 'running');
});

test('会话记录不存在时不得发起模型执行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-session-state-noexec-'));
  const storage = await openStorage({ dbPath: join(dir, 'app.sqlite') });
  try {
    let prompts = 0;
    const coordinator = new TextExecutionCoordinator({
      hub: new RealtimeHub({ machineId: 'm1' }),
      load: async () => ({
        async prompt() { prompts += 1; },
        async abort() {},
        subscribe() { return () => {}; },
        async steer() { return 'queued'; },
        async followUp() { return 'queued'; },
        isRunning() { return false; },
        clearQueue() { return 0; },
        getState() { return { model: { provider: 'p', id: 'm' }, thinkingLevel: 'off' }; },
        dispose() {},
      }),
      // 生产同款：记录缺失时 persistSessionState 抛固定错误。
      persistState: (sessionId, state) => persistSessionState(storage.db, sessionId, state, {
        modelProvider: 'p', modelId: 'm',
      }),
    });

    const result = await coordinator.prompt({ sessionId: 'ghost', requestId: 'r1', text: 'go' });
    assert.equal(result.status, 'failed');
    assert.equal(prompts, 0);
    await coordinator.close();
  } finally {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('setSessionState 拒绝枚举外的状态值且不写库', async (t) => {
  const { db } = await seed(t);
  // 写侧只接受四个枚举状态：任何其它字符串在落库前被拦截，库内保持原值。
  await assert.rejects(() => setSessionState(db, 's-idle', 'bogus'), { name: 'ZodError' });
  const row = (await db.select().from(sessions).where(eq(sessions.id, 's-idle')))[0];
  assert.equal(row.status, 'idle');
});
