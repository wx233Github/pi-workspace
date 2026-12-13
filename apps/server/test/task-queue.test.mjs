import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { eq } from 'drizzle-orm';
import { machines, openStorage, projects, sessions, tasks, workspaces } from '../src/storage.ts';
import { createTaskQueue, TaskQueueError } from '../src/task-queue.ts';

const NOW = 1_700_000_000_000;

/** 建临时库、Machine → Project → Workspace → Session 链路，工作区是真实规范目录。 */
async function setup(t, sessionIds = ['s1']) {
  const root = await mkdtemp(join(tmpdir(), 'pi-task-queue-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const canonical = await realpath(workspaceDir);
  const storage = await openStorage({ dbPath: join(root, 'app.sqlite') });
  t.onTestFinished(() => storage.close());
  const db = storage.db;
  await db.insert(machines).values({
    id: 'm1', name: 'local', kind: 'local', createdAt: NOW, lastSeenAt: NOW,
  });
  await db.insert(projects).values({
    id: 'p1', machineId: 'm1', name: 'proj', rootPath: canonical, repositoryRoot: null,
    createdAt: NOW, updatedAt: NOW,
  });
  await db.insert(workspaces).values({
    id: 'w1', projectId: 'p1', name: 'main', path: canonical, kind: 'primary', gitBranch: null,
    createdAt: NOW, updatedAt: NOW,
  });
  for (const id of sessionIds) {
    await db.insert(sessions).values({
      id, workspaceId: 'w1', piSessionId: `pi-${id}`, piSessionFile: `/pi/${id}.jsonl`,
      title: id, status: 'idle', modelProvider: null, modelId: null,
      createdAt: NOW, updatedAt: NOW, lastActiveAt: NOW,
    });
  }
  return { root, canonical, storage, db, machineId: 'm1' };
}

/**
 * 受控执行器：默认挂起，用例按 requestId 决定终态；
 * preloaded 用于让前 N 次调用直接返回给定结果。
 */
function fakeExecutor(preloaded = []) {
  const calls = [];
  const aborts = [];
  const pending = [];
  const results = [...preloaded];
  return {
    calls,
    aborts,
    pending,
    prompt(input) {
      calls.push(input);
      if (results.length > 0) return Promise.resolve(results.shift());
      return new Promise((resolve, reject) => pending.push({ input, resolve, reject }));
    },
    abort(sessionId, expectedRequestId) {
      aborts.push([sessionId, expectedRequestId]);
      return Promise.resolve(true);
    },
  };
}

/** 让指定 requestId 的挂起调用返回终态。 */
function settle(executor, requestId, outcome) {
  const index = executor.pending.findIndex((call) => call.input.requestId === requestId);
  assert.ok(index >= 0, `缺少 requestId=${requestId} 的挂起调用`);
  const [call] = executor.pending.splice(index, 1);
  call.resolve(outcome);
}

/** 让指定 requestId 的挂起调用抛错。 */
function rejectPending(executor, requestId, error = new Error('executor boom')) {
  const index = executor.pending.findIndex((call) => call.input.requestId === requestId);
  assert.ok(index >= 0, `缺少 requestId=${requestId} 的挂起调用`);
  const [call] = executor.pending.splice(index, 1);
  call.reject(error);
}

/** 递增时钟：保证 createdAt 与 id 的稳定先后断言可用。 */
function queueFor(store, executor, extra = {}) {
  let clock = NOW;
  return createTaskQueue({
    db: store.db,
    machineId: store.machineId,
    executor,
    tickIntervalMs: 5,
    now: () => clock++,
    ...extra,
  });
}

async function waitFor(predicate, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function rowOf(store, taskId) {
  const rows = await store.db.select().from(tasks).where(eq(tasks.id, taskId));
  return rows[0];
}

async function queueTask(store, executor, fields) {
  const queue = queueFor(store, executor);
  const result = await queue.enqueue({ sessionId: 's1', title: 'task', prompt: 'hello', ...fields });
  return { queue, result };
}

test('基本路径：先持久 running 再调用执行器，完成后落 completed', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const { queue, result } = await queueTask(store, executor, { requestId: 'r1' });
  t.onTestFinished(() => queue.close());
  assert.equal(result.deduped, false);
  assert.equal(result.task.status, 'queued');

  queue.start();
  await waitFor(() => executor.calls.length === 1);

  // 执行器被调用时库里必须已是 running（先持久化，后执行）。
  const runningRow = await rowOf(store, result.task.id);
  assert.equal(runningRow.status, 'running');
  assert.equal(typeof runningRow.startedAt, 'number');
  assert.equal(executor.calls[0].sessionId, 's1');
  assert.equal(executor.calls[0].requestId, 'r1');
  assert.equal(executor.calls[0].text, 'hello');

  settle(executor, 'r1', 'completed');
  const done = await waitFor(async () => {
    const task = await queue.get(result.task.id);
    return task.status === 'completed' ? task : undefined;
  });
  assert.equal(typeof done.finishedAt, 'number');
  assert.equal(executor.calls.length, 1);
  const list = await queue.list('s1');
  assert.equal(list.length, 1);
  assert.equal(list[0].id, result.task.id);
  queue.stopDispatch();
});

test('多会话最多并行 2 个，同会话严格串行且按创建顺序', async (t) => {
  const store = await setup(t, ['s1', 's2', 's3']);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());

  const a = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 'a', prompt: 'a' });
  const b = await queue.enqueue({ sessionId: 's1', requestId: 'r2', title: 'b', prompt: 'b' });
  const c = await queue.enqueue({ sessionId: 's2', requestId: 'r3', title: 'c', prompt: 'c' });
  const d = await queue.enqueue({ sessionId: 's3', requestId: 'r4', title: 'd', prompt: 'd' });
  queue.start();

  await waitFor(() => executor.calls.length === 2);
  assert.deepEqual(executor.calls.map((call) => call.requestId).sort(), ['r1', 'r3']);

  settle(executor, 'r1', 'completed');
  await waitFor(() => executor.calls.length === 3);
  assert.equal(executor.calls[2].requestId, 'r2', '同会话的下一个任务必须等前一个结束');

  settle(executor, 'r3', 'completed');
  settle(executor, 'r2', 'completed');
  await waitFor(() => executor.calls.length === 4);
  assert.equal(executor.calls[3].requestId, 'r4');

  settle(executor, 'r4', 'completed');
  for (const task of [a, b, c, d]) {
    await waitFor(async () => (await queue.get(task.task.id)).status === 'completed');
  }
  const list = await queue.list('s1');
  assert.deepEqual(list.map((task) => task.id), [a.task.id, b.task.id], '列表按创建顺序');
  queue.stopDispatch();
});

test('同 requestId 幂等：同载荷返回既有任务，不同载荷 conflict', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const { queue, result } = await queueTask(store, executor, { requestId: 'r1' });
  t.onTestFinished(() => queue.close());

  const replay = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 'task', prompt: 'hello' });
  assert.equal(replay.deduped, true);
  assert.equal(replay.task.id, result.task.id);
  const rows = await store.db.select().from(tasks).where(eq(tasks.requestId, 'r1'));
  assert.equal(rows.length, 1);

  await assert.rejects(
    queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 'other', prompt: 'hello' }),
    (error) => error instanceof TaskQueueError && error.code === 'request_conflict',
  );
  await assert.rejects(
    queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 'task', prompt: 'different' }),
    (error) => error instanceof TaskQueueError && error.code === 'request_conflict',
  );
  await assert.rejects(
    queue.enqueue({ sessionId: 'nope', requestId: 'r2', title: 'task', prompt: 'hello' }),
    (error) => error instanceof TaskQueueError && error.code === 'session_not_found',
  );
  await assert.rejects(
    queue.enqueue({ sessionId: 's1', requestId: 'r3', title: '', prompt: 'hello' }),
    (error) => error instanceof TaskQueueError && error.code === 'invalid_input',
  );
});

test('取消：queued 不执行，running 先落 aborted 再中止且不被成功结果覆盖', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queued = await queueTask(store, executor, { requestId: 'q1' });
  t.onTestFinished(() => queued.queue.close());

  const aborted = await queued.queue.cancel(queued.result.task.id);
  assert.equal(aborted.status, 'aborted');
  // 幂等：再次取消仍返回 aborted，不报错。
  assert.equal((await queued.queue.cancel(queued.result.task.id)).status, 'aborted');
  queued.queue.start();
  await sleep(30);
  assert.equal(executor.calls.length, 0);

  const running = await queueTask(store, executor, { requestId: 'r1' });
  t.onTestFinished(() => running.queue.close());
  running.queue.start();
  await waitFor(() => executor.calls.some((call) => call.requestId === 'r1'));
  const cancelled = await running.queue.cancel(running.result.task.id);
  assert.equal(cancelled.status, 'aborted');
  assert.deepEqual(executor.aborts, [['s1', 'r1']], '必须按 requestId 精确中止');

  settle(executor, 'r1', 'completed');
  await sleep(30);
  assert.equal((await running.queue.get(running.result.task.id)).status, 'aborted');

  await assert.rejects(
    running.queue.cancel('missing-task'),
    (error) => error instanceof TaskQueueError && error.code === 'task_not_found',
  );
});

test('手工 Prompt 占用会话：busy 退回 queued，稍后重试成功', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor(['busy']);
  const queue = queueFor(store, executor, { tickIntervalMs: 100 });
  t.onTestFinished(() => queue.close());

  const { task } = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  queue.start();
  await waitFor(() => executor.calls.length === 1);
  const requeued = await waitFor(async () => {
    const row = await rowOf(store, task.id);
    return row.status === 'queued' && row.startedAt === null && row.finishedAt === null ? row : undefined;
  });
  assert.equal(requeued.status, 'queued');

  // 退回 queued 后由轮询再次派发同一任务。
  await waitFor(() => executor.calls.length === 2);
  assert.equal(executor.calls[1].requestId, 'r1');
  settle(executor, 'r1', 'completed');
  await waitFor(async () => (await queue.get(task.id)).status === 'completed');
});

test('重启只恢复 queued，不重试遗留 running', async (t) => {
  const store = await setup(t);
  const firstExecutor = fakeExecutor();
  const first = queueFor(store, firstExecutor);
  const queued = await first.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  await first.close();
  assert.equal(firstExecutor.calls.length, 0);

  // 模拟崩溃前遗留的 running 记录（真实启动时会由 recoverInterruptedRuns 改为 interrupted）。
  await store.db.insert(tasks).values({
    id: 'legacy-running', sessionId: 's1', title: 'legacy', status: 'running',
    createdAt: NOW - 10, startedAt: NOW - 5, finishedAt: null, summary: null,
    prompt: 'legacy', requestId: 'legacy',
  });

  const secondExecutor = fakeExecutor();
  const second = queueFor(store, secondExecutor);
  t.onTestFinished(() => second.close());
  second.start();
  await waitFor(() => secondExecutor.calls.length === 1);
  assert.deepEqual(secondExecutor.calls.map((call) => call.requestId), ['r1']);
  assert.equal((await rowOf(store, 'legacy-running')).status, 'running');

  settle(secondExecutor, 'r1', 'completed');
  await waitFor(async () => (await second.get(queued.task.id)).status === 'completed');
  assert.equal((await rowOf(store, 'legacy-running')).status, 'running');
  second.stopDispatch();
});

test('写 running 失败不执行，且停止后续调度', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());
  await store.storage.client.execute(
    "CREATE TRIGGER block_running BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );

  const { task } = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  queue.start();
  await sleep(60);
  assert.equal(executor.calls.length, 0, '写 running 失败不得调用执行器');
  assert.equal((await rowOf(store, task.id)).status, 'queued', '写失败保持 queued 待恢复');

  await store.storage.client.execute('DROP TRIGGER block_running');
  // 故障后不得继续调度，也不再接收永远得不到调度的新任务。
  await assert.rejects(
    queue.enqueue({ sessionId: 's1', requestId: 'r2', title: 't2', prompt: 'p2' }),
    (error) => error instanceof TaskQueueError && error.code === 'storage_failure',
  );
  await sleep(60);
  assert.equal(executor.calls.length, 0, '终态/运行态写失败后停止调度');
});

test('终态写失败保留 running 并停止调度', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());
  const { task } = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  await store.storage.client.execute(
    "CREATE TRIGGER block_completed BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );
  queue.start();
  await waitFor(() => executor.calls.length === 1);
  settle(executor, 'r1', 'completed');
  await waitFor(async () => {
    const row = await rowOf(store, task.id);
    // 终态写失败后既不是 completed 也不是 queued：保留 running 给重启恢复。
    return row.status === 'running' && row.finishedAt === null;
  });
  await store.storage.client.execute('DROP TRIGGER block_completed');
  await assert.rejects(
    queue.enqueue({ sessionId: 's1', requestId: 'r2', title: 't2', prompt: 'p2' }),
    (error) => error instanceof TaskQueueError && error.code === 'storage_failure',
  );
  await sleep(60);
  assert.equal(executor.calls.length, 1, '终态写失败后停止调度');
});

test('执行入口重验会话归属与 canonical 工作区', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());
  const { task } = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  // 入队后把项目迁走：dispatch 前的归属重验必须拦下执行。
  await store.db.insert(machines).values({
    id: 'other', name: 'other', kind: 'local', createdAt: NOW, lastSeenAt: NOW,
  });
  await store.db.update(projects).set({ machineId: 'other' }).where(eq(projects.id, 'p1'));
  queue.start();
  await sleep(60);
  assert.equal(executor.calls.length, 0);
  // 归属已被移走：本机候选查询不会再挑到它，保持 queued 而非被派发或误改 failed。
  assert.equal((await rowOf(store, task.id)).status, 'queued');

  const store2 = await setup(t);
  const executor2 = fakeExecutor();
  const queue2 = queueFor(store2, executor2);
  t.onTestFinished(() => queue2.close());
  const second = await queue2.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  // 工作区被替换为指向规范目录的符号链接：realpath 与库内值不一致。
  const link = join(store2.root, 'workspace-link');
  await symlink(store2.canonical, link);
  await store2.db.update(workspaces).set({ path: link }).where(eq(workspaces.id, 'w1'));
  queue2.start();
  await sleep(60);
  assert.equal(executor2.calls.length, 0);
  assert.equal((await rowOf(store2, second.task.id)).status, 'failed');
});

test('stopDispatch 可重复且停止新调度；drain 等待在途执行', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(async () => {
    await queue.close();
  });
  const { task } = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  queue.start();
  await waitFor(() => executor.calls.length === 1);

  queue.stopDispatch();
  queue.stopDispatch();
  await assert.rejects(
    queue.enqueue({ sessionId: 's1', requestId: 'r2', title: 't2', prompt: 'p2' }),
    (error) => error instanceof TaskQueueError && error.code === 'closed',
  );

  let drained = false;
  const drain = queue.drain().then(() => { drained = true; });
  await sleep(30);
  assert.equal(drained, false, '存在在途执行时 drain 不得提前结束');

  settle(executor, 'r1', 'completed');
  await drain;
  // 停调度后仍允许在途任务写终态。
  assert.equal((await queue.get(task.id)).status, 'completed');
  await queue.close();
});

test('前置依赖：仅在前置 completed 后运行，前置失败则下游 aborted', async (t) => {
  const store = await setup(t, ['s1', 's2']);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());

  const upstream = await queue.enqueue({ sessionId: 's1', requestId: 'u1', title: 'u', prompt: 'u' });
  const downstream = await queue.enqueue({
    sessionId: 's2', requestId: 'd1', title: 'd', prompt: 'd',
    workflowId: 'w1', dependsOnTaskId: upstream.task.id,
  });
  queue.start();
  await waitFor(() => executor.calls.length === 1);
  assert.equal(executor.calls[0].requestId, 'u1');
  await sleep(30);
  assert.equal(executor.calls.length, 1, '前置未完成时下游不得运行');

  settle(executor, 'u1', 'completed');
  await waitFor(() => executor.calls.length === 2);
  assert.equal(executor.calls[1].requestId, 'd1');
  settle(executor, 'd1', 'completed');
  await waitFor(async () => (await queue.get(downstream.task.id)).status === 'completed');
  assert.equal((await rowOf(store, downstream.task.id)).workflowId, 'w1');

  // 前置失败：下游在下一轮扫描直接落 aborted，不执行。
  const failedUpstream = await queue.enqueue({ sessionId: 's1', requestId: 'u2', title: 'u2', prompt: 'u2' });
  const blocked = await queue.enqueue({
    sessionId: 's2', requestId: 'd2', title: 'd2', prompt: 'd2',
    dependsOnTaskId: failedUpstream.task.id,
  });
  await waitFor(() => executor.calls.length === 3);
  settle(executor, 'u2', 'failed');
  const blockedTask = await waitFor(async () => {
    const task = await queue.get(blocked.task.id);
    return task.status === 'aborted' ? task : undefined;
  });
  assert.equal(blockedTask.status, 'aborted');
  assert.equal(executor.calls.filter((call) => call.requestId === 'd2').length, 0);
});

test('执行器抛错落 failed；取消导致的中止落 aborted', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());
  const failed = await queue.enqueue({ sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p' });
  queue.start();
  await waitFor(() => executor.calls.length === 1);
  rejectPending(executor, 'r1');
  await waitFor(async () => (await queue.get(failed.task.id)).status === 'failed');

  // 执行器返回 closed（协调器已关闭）收敛为 interrupted。
  const interrupted = await queue.enqueue({ sessionId: 's1', requestId: 'r2', title: 't2', prompt: 'p2' });
  await waitFor(() => executor.calls.some((call) => call.requestId === 'r2'));
  settle(executor, 'r2', 'closed');
  await waitFor(async () => (await queue.get(interrupted.task.id)).status === 'interrupted');
  queue.stopDispatch();
});

test('list 有界，会话不存在返回 session_not_found', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const { queue } = await queueTask(store, executor, { requestId: 'r1' });
  t.onTestFinished(() => queue.close());
  await queue.enqueue({ sessionId: 's1', requestId: 'r2', title: 't2', prompt: 'p2' });

  assert.equal((await queue.list('s1', 1)).length, 1);
  await assert.rejects(
    queue.list('s1', 0),
    (error) => error instanceof TaskQueueError && error.code === 'invalid_input',
  );
  await assert.rejects(
    queue.list('nope'),
    (error) => error instanceof TaskQueueError && error.code === 'session_not_found',
  );
});

test('候选只加载本机任务，他机 queued 不被本机派发或改成 failed', async (t) => {
  const store = await setup(t);
  const now = NOW;
  await store.db.insert(machines).values({
    id: 'm2', name: 'other', kind: 'local', createdAt: now, lastSeenAt: now,
  });
  await store.db.insert(projects).values({
    id: 'p2', machineId: 'm2', name: 'other', rootPath: store.canonical,
    repositoryRoot: null, createdAt: now, updatedAt: now,
  });
  await store.db.insert(workspaces).values({
    id: 'w2', projectId: 'p2', name: 'other', path: store.canonical, kind: 'primary',
    gitBranch: null, createdAt: now, updatedAt: now,
  });
  await store.db.insert(sessions).values({
    id: 's2', workspaceId: 'w2', piSessionId: 'pi-s2', piSessionFile: '/pi/s2.jsonl',
    title: 's2', status: 'idle', modelProvider: null, modelId: null,
    createdAt: now, updatedAt: now, lastActiveAt: now,
  });
  await store.db.insert(tasks).values({
    id: 'other-task', sessionId: 's2', title: 'other', status: 'queued',
    createdAt: now, startedAt: null, finishedAt: null, summary: null,
    prompt: 'p', requestId: 'other',
  });

  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());
  queue.start();
  await sleep(60);
  assert.equal(executor.calls.length, 0);
  assert.equal((await rowOf(store, 'other-task')).status, 'queued', '他机任务保持原状');
});

test('同一 now 的固定 createdAt：依赖链按持久插入序调度，不受 UUID 排序影响', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = createTaskQueue({
    db: store.db,
    machineId: store.machineId,
    executor,
    tickIntervalMs: 5,
    now: () => NOW,
  });
  t.onTestFinished(() => queue.close());

  const chain = [];
  let previous;
  for (let index = 0; index < 6; index += 1) {
    const enqueued = await queue.enqueue({
      sessionId: 's1',
      requestId: `r${index}`,
      title: `t${index}`,
      prompt: `p${index}`,
      ...(previous === undefined ? {} : { dependsOnTaskId: previous }),
    });
    chain.push(enqueued.task);
    previous = enqueued.task.id;
  }
  queue.start();

  for (let index = 0; index < chain.length; index += 1) {
    await waitFor(() => executor.calls.length === index + 1);
    assert.equal(executor.calls[index].requestId, `r${index}`, '必须按插入序推进依赖链');
    settle(executor, `r${index}`, 'completed');
    await waitFor(async () => (await queue.get(chain[index].id)).status === 'completed');
  }
});

test('候选读取期间 stopDispatch：不再派发新任务，任务保持 queued', async (t) => {
  const store = await setup(t);
  const executor = fakeExecutor();
  const queue = queueFor(store, executor);
  t.onTestFinished(() => queue.close());
  const { task } = await queue.enqueue({
    sessionId: 's1', requestId: 'r1', title: 't', prompt: 'p',
  });
  // start 触发的 tick 正停在 loadCandidates 的 await 上；此时关闭不得再派发。
  queue.start();
  queue.stopDispatch();
  await sleep(60);
  assert.equal(executor.calls.length, 0);
  assert.equal((await rowOf(store, task.id)).status, 'queued');
});
