import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { createClient } from '@libsql/client';
import { initializeAdminCredentials } from '../src/admin-credentials.ts';
import { acquireDataLock } from '../src/data-maintenance.ts';
import { startFakeProvider } from '../../../e2e/fake-provider.mjs';

/**
 * P5/P6 任务队列生产链路验收：真实 `apps/server/src/main.ts` 子进程 + 真实 Pi SDK，
 * 模型请求只经既有 `--import` hook 指向本地假 Provider，不伪造协调器或队列。
 *
 * 覆盖三条需求：
 * 1. POST 任务 → 真实 SDK 执行 → 任务持久为 completed（GET 读库证明）；
 * 2. SIGTERM 后数据目录锁已释放（测试进程能重新取得同一把锁）；
 * 3. 重启后 queued 任务（直接写入库模拟停机期间入队）被重新调度并 completed。
 */

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../src/main.ts');
const HOOK = join(here, '../../../e2e/provider-hook.mjs');
const PROVIDER = 'deepseek';
const MODEL = 'deepseek-flash';
/** 假 Provider 的占位 Key：不接触任何真实凭据。 */
const PLACEHOLDER_KEY = '{{SECRET_tasks_acceptance}}';
const TASK_PROMPT = 'run acceptance task';
const RESTORED_PROMPT = 'run restored queued task';
/** 文本模型环境变量；无模型用例要显式清空。 */
const MODEL_ENV = ['PI_TEXT_MODEL_PROVIDER', 'PI_TEXT_MODEL_MODEL', 'PI_TEXT_MODEL_API_KEY'];

/** 取一个可用端口，取到后立即释放。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * 轮询 /health，直到真实服务端完成存储迁移并开始监听。
 *
 * 不能用 /ready：未配置文本模型的用例按设计返回 503，健康探针才是「进程已监听」的判据。
 */
async function waitReady(origin, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${origin}/health`)).status === 200) return;
    } catch {
      // 尚未监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('等待服务端就绪超时');
}

/** 结束子进程：SIGTERM → 等真实退出 → SIGKILL 兜底。 */
function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      setTimeout(resolve, 1_000);
    }, 15_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/** 启动 main 子进程；dataDir/env 显式给出，不继承本机模型配置。 */
function startServer(port, dataDir, extraEnv = {}) {
  const origin = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PI_WORKSPACE_PORT: String(port), PI_WORKSPACE_ORIGIN: origin, ...extraEnv };
  env.PI_WORKSPACE_DATA_DIR = dataDir;
  for (const key of MODEL_ENV) delete env[key];
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, ['--import', HOOK, MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { child, origin };
}

/** 登录并返回会话 cookie。 */
async function login(origin, password) {
  const response = await fetch(`${origin}/api/v1/admin/login`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie;
}

/** 轮询任务列表直到指定任务到达终态。 */
async function waitTaskStatus(origin, cookie, sessionId, taskId, expected, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/api/v1/sessions/${sessionId}/tasks`, {
      headers: { origin, cookie },
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const { tasks } = JSON.parse(text);
    last = tasks.find((task) => task.id === taskId);
    if (last?.status === expected) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`任务未在超时内变为 ${expected}：${JSON.stringify(last)}`);
}

/** 关闭并删除临时目录。 */
async function cleanupDir(t, dir) {
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
}

test('生产 main：任务经真实 SDK 执行并持久 completed，重启恢复 queued，SIGTERM 释放数据锁', { timeout: 120_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'pi-tasks-acceptance-'));
  await cleanupDir(t, base);
  const dataDir = join(base, 'data');
  const repoDir = join(base, 'repo');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(repoDir, { recursive: true });
  const password = randomBytes(18).toString('base64url');
  await initializeAdminCredentials(join(dataDir, 'admin.credentials'), password);

  const provider = await startFakeProvider();
  t.onTestFinished(() => provider.close());
  const port = await freePort();
  const modelEnv = {
    PI_TEXT_MODEL_PROVIDER: PROVIDER,
    PI_TEXT_MODEL_MODEL: MODEL,
    PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
    E2E_PROVIDER_BASE_URL: provider.url,
  };

  // 第一次启动：POST 任务 → 真实 SDK 执行 → 持久 completed。
  let { child, origin } = startServer(port, dataDir, modelEnv);
  let exited = new Promise((resolve) => child.once('exit', resolve));
  t.onTestFinished(async () => {
    await terminate(child);
    await exited;
  });
  await waitReady(origin);

  const cookie = await login(origin, password);
  const baseHeaders = { origin, cookie, 'content-type': 'application/json' };

  const project = await fetch(`${origin}/api/v1/projects`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ name: 'tasks-acceptance', rootPath: repoDir, authorize: true }),
  });
  const projectBody = await project.text();
  assert.equal(project.status, 201, projectBody);
  const { workspace } = JSON.parse(projectBody);
  const created = await fetch(`${origin}/api/v1/workspaces/${workspace.id}/sessions`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({}),
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody);
  const sessionId = JSON.parse(createdBody).session.id;

  const taskId = randomUUID();
  const createdTask = await fetch(`${origin}/api/v1/sessions/${sessionId}/tasks`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ requestId: `req-${taskId}`, title: 'acceptance task', prompt: TASK_PROMPT }),
  });
  const createdTaskBody = await createdTask.text();
  assert.equal(createdTask.status, 201, createdTaskBody);
  const { task } = JSON.parse(createdTaskBody);
  assert.equal(task.status, 'queued');
  assert.equal(task.sessionId, sessionId);
  assert.ok(!('prompt' in task) && !('requestId' in task), '任务 DTO 不得回传 prompt/requestId');

  const completed = await waitTaskStatus(origin, cookie, sessionId, task.id, 'completed');
  assert.equal(completed.finishedAt !== null, true);
  // 真实 SDK 消费了这条任务：Provider 收到过该 Prompt 文本。
  assert.ok(provider.state.all.some((text) => text.includes(TASK_PROMPT)), 'Provider 应收到任务 Prompt');

  // 统计路由在配置模型时可用，且只回白名单字段。
  const stats = await fetch(`${origin}/api/v1/runtime/stats`, { headers: { origin, cookie } });
  const statsText = await stats.text();
  assert.equal(stats.status, 200, statsText);
  const statsBody = JSON.parse(statsText);
  assert.ok(Array.isArray(statsBody.sessions));
  assert.equal(typeof statsBody.process.rssBytes, 'number');

  // SIGTERM：进程正常退出，数据目录锁随之释放。
  child.kill('SIGTERM');
  await exited;
  assert.equal(child.exitCode, 0);
  const release = await acquireDataLock(dataDir);
  assert.equal(typeof release, 'function', 'SIGTERM 后应能重新获得数据目录锁');
  await release();

  // 停机期间「入队」一条 queued 任务：直接写库，模拟上次停机时遗留的排队任务。
  const queuedId = randomUUID();
  const db = createClient({ url: `file:${join(dataDir, 'app.sqlite')}` });
  await db.execute({
    sql: `INSERT INTO tasks
      (id, session_id, title, status, created_at, started_at, finished_at, summary, prompt, request_id, workflow_id, depends_on_task_id)
      VALUES (?, ?, ?, 'queued', ?, NULL, NULL, NULL, ?, ?, NULL, NULL)`,
    args: [queuedId, sessionId, 'restored queued task', Date.now(), RESTORED_PROMPT, `req-${queuedId}`],
  });
  await db.close();

  // 第二次启动：queue.start() 立即扫一轮，queued 任务被真实执行并 completed。
  ({ child, origin } = startServer(port, dataDir, modelEnv));
  exited = new Promise((resolve) => child.once('exit', resolve));
  t.onTestFinished(async () => {
    await terminate(child);
    await exited;
  });
  await waitReady(origin);
  const cookieAfterRestart = await login(origin, password);
  const restored = await waitTaskStatus(origin, cookieAfterRestart, sessionId, queuedId, 'completed');
  assert.equal(restored.title, 'restored queued task');
  assert.ok(provider.state.all.some((text) => text.includes(RESTORED_PROMPT)), '重启后 Provider 应收到恢复的 Prompt');

  child.kill('SIGTERM');
  await exited;
  assert.equal(child.exitCode, 0);
});

test('未配置文本模型时任务路由回 503，统计仍可用且会话为空', { timeout: 60_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'pi-tasks-nomodel-'));
  await cleanupDir(t, base);
  const dataDir = join(base, 'data');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const password = randomBytes(18).toString('base64url');
  await initializeAdminCredentials(join(dataDir, 'admin.credentials'), password);

  const port = await freePort();
  const { child, origin } = startServer(port, dataDir);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.onTestFinished(async () => {
    await terminate(child);
    await exited;
  });
  await waitReady(origin);
  const cookie = await login(origin, password);

  const tasks = await fetch(`${origin}/api/v1/sessions/00000000-0000-4000-8000-000000000000/tasks`, {
    headers: { origin, cookie },
  });
  assert.equal(tasks.status, 503);
  const tasksBody = await tasks.json();
  assert.equal(tasksBody.error.code, 'TASK_EXECUTOR_UNAVAILABLE');

  const stats = await fetch(`${origin}/api/v1/runtime/stats`, { headers: { origin, cookie } });
  const statsText = await stats.text();
  assert.equal(stats.status, 200, statsText);
  const statsBody = JSON.parse(statsText);
  assert.deepEqual(statsBody.sessions, []);

  child.kill('SIGTERM');
  await exited;
  assert.equal(child.exitCode, 0);
});
