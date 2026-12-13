/**
 * P6 任务与工作流浏览器验收：真实 apps/server/src/main.ts 子进程 + 真实 Pi SDK + 真实 Chromium。
 *
 * 只把部署模型经既有 `--import` hook 指向本地假 Provider（fake-provider.mjs），
 * 任务、工作流、worktree、会话全部走产品真实 HTTP/UI 链路，不改任何产品代码，
 * 也不通过 socket.send 伪造命令或事件；所有“执行”证据都来自 Provider 真实收到的请求。
 *
 * 一个综合用例覆盖：
 * 1. TaskPanel UI 创建任务 → Provider 真实收到该 Prompt → 任务持久 completed；
 * 2. 同一 Git 仓库的两个真实 worktree 上各建一个独立会话（正式 HTTP 接口），
 *    两个任务同时入队；关闭 Provider 门控后两个真实请求同时停在流上，证明确有并发；
 * 3. 同一会话的后继任务在前者结束前从未到达 Provider（Provider 无该 Prompt 请求）；
 * 4. UI 取消一个真实运行中的任务 → 任务 aborted 且 Provider 记录客户端中途断开；
 * 5. 深链恢复回归：从后置 worktree 的会话深链进入时，工作流下拉必须补齐前置 worktree 的会话，
 *    且不依赖手动展开前置工作区；
 * 6. UI 显式两步跨会话工作流：第一步完成后第二步才被调用（Provider 请求顺序 + completed 基线），
 *    重载浏览器后两步任务仍以 completed 持久存在；
 * 7. Inspector「运行资源」展开后展示真实 token 用量，数值与 `GET /api/v1/runtime/stats` 一致，
 *    且是 Provider usage 尾块的整数累加（输入 ×100、输出 ×20、总量为两者之和）；
 * 8. 390px 下任务/工作流关键控件可用、在视口内，页面无横向溢出；
 * 9. 仅保留最终 dark / narrow 两张截图到 test-results/e2e。
 *
 * 与其余 e2e 文件相互独立：启动、登录、项目登记按最小必要复制，不抽共享模块。
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { startFakeProvider } from './fake-provider.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../apps/server/src/main.ts');
const HOOK = join(here, 'provider-hook.mjs');
const WEB_ROOT = join(here, '../apps/web');
/** 截图目录；文件名统一 p6-tasks-*.png。 */
const SHOT_DIR = join(here, '../test-results/e2e');
/** 本次临时目录前缀；创建与删除两侧共用。 */
const TEMP_PREFIX = 'pi-p6-tasks-e2e-';
/** 假 Provider 占位 Key：只服务本地端点，不接触任何真实凭据。 */
const PLACEHOLDER_KEY = '{{SECRET_p6task01}}';
const PROVIDER = 'deepseek';
/** 部署默认模型；本文件只用一个模型。 */
const MODEL = 'deepseek-flash';
/**
 * 每轮假 Provider 的真实 usage 尾块。
 *
 * SDK 解析后累加到会话统计；断言据此确认「运行资源」里的 token 是真实累加，
 * 而不是零值或测试自算。
 */
const ROUND_USAGE = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
/** 任务轮询间隔在 UI 侧是 3s，状态断言统一放宽到能覆盖两轮以上轮询。 */
const TASK_STATE_TIMEOUT = 60_000;

/** 取一个可用端口，取到后立即释放。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 从 Fastify 启动日志解析监听地址。 */
function readAddress(child, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
    };
    const onData = (data) => {
      buffer = (buffer + data).slice(-4_096);
      const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (!match) return;
      cleanup();
      resolve(match[0]);
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`server 提前退出：${code}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('等待 server 监听地址超时'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onData);
    child.once('exit', onExit);
  });
}

/** 结束子进程：SIGTERM → 等真实退出 → SIGKILL 兜底。 */
function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      setTimeout(() => resolve(), 1_000);
    }, 8_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/** 用 stdin 初始化管理员（不回显密码）。 */
function initAdmin(dataDir, password) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, '--init-admin'], {
      env: { ...process.env, PI_WORKSPACE_DATA_DIR: dataDir },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-512); });
    child.once('error', reject);
    child.once('close', (code) => (
      code === 0 ? resolve() : reject(new Error(`初始化管理员失败（退出码 ${code}）：${stderr.slice(0, 200)}`))
    ));
    child.stdin.end(`${password}\n`);
  });
}

/** 在仓库里执行 git，显式指定身份，避免依赖宿主配置。 */
async function git(cwd, ...args) {
  const { stdout } = await run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'P6 E2E',
      GIT_AUTHOR_EMAIL: 'p6@example.com',
      GIT_COMMITTER_NAME: 'P6 E2E',
      GIT_COMMITTER_EMAIL: 'p6@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  return stdout;
}

/** 路径是否存在（不跟随符号链接）。 */
async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** 与运行时统计一致的整数展示。 */
const formatNumber = (value) => new Intl.NumberFormat('zh-CN').format(value);

test.describe('P6 任务与工作流浏览器验收', () => {
  let root;
  let dataDir;
  let repoDir;
  let server;
  let vite;
  let backendOrigin;
  let frontOrigin;
  let password;
  let provider;
  let serverLog = '';

  test.beforeAll(async () => {
    const tmpRoot = realpathSync(tmpdir());
    root = await mkdtemp(join(tmpRoot, TEMP_PREFIX));
    dataDir = join(root, 'data');
    repoDir = join(root, 'repo');
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await mkdir(SHOT_DIR, { recursive: true });

    // 真实 Git 仓库：worktree 创建要求仓库有提交，否则只会得到 orphan 分支。
    await git(repoDir, 'init', '-q', '-b', 'main');
    await writeFile(join(repoDir, 'README.md'), '# P6 tasks e2e\n');
    await git(repoDir, 'add', '-A');
    await git(repoDir, 'commit', '-qm', 'seed');

    password = randomBytes(18).toString('base64url');
    await initAdmin(dataDir, password);
    provider = await startFakeProvider({ usage: ROUND_USAGE });

    const frontPort = await freePort();
    frontOrigin = `http://127.0.0.1:${frontPort}`;
    await startServer(0);

    const { createServer: createViteServer } = await import(
      pathToFileURL(createRequire(join(WEB_ROOT, 'package.json')).resolve('vite')).href
    );
    vite = await createViteServer({
      root: WEB_ROOT,
      server: {
        host: '127.0.0.1',
        port: frontPort,
        strictPort: true,
        proxy: { '/api': { target: backendOrigin, ws: true } },
      },
      logLevel: 'error',
    });
    await vite.listen();
    expect(backendOrigin.startsWith('http://127.0.0.1:'), '服务端只监听回环').toBe(true);
  });

  /** 启动真实服务端子进程；模型请求由 --import hook 指向本次假 Provider。 */
  async function startServer(port) {
    const child = spawn(process.execPath, ['--import', HOOK, MAIN], {
      env: {
        ...process.env,
        PI_WORKSPACE_PORT: String(port),
        PI_WORKSPACE_ORIGIN: frontOrigin,
        PI_WORKSPACE_DATA_DIR: dataDir,
        PI_TEXT_MODEL_PROVIDER: PROVIDER,
        PI_TEXT_MODEL_MODEL: MODEL,
        PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
        E2E_PROVIDER_BASE_URL: provider.url,
        E2E_PROVIDER_MODEL_IDS: JSON.stringify([MODEL]),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => { serverLog = (serverLog + data).slice(-4_096); });
    server = child;
    backendOrigin = await readAddress(child);
    return child;
  }

  test.afterAll(async () => {
    if (vite) await vite.close().catch(() => {});
    await terminate(server);
    if (provider) await provider.close().catch(() => {});
    if (root) {
      // 删除前核验：canonical 路径未漂移、父目录正是临时根、名带本次前缀。
      const canonical = await realpath(root);
      const parent = await realpath(dirname(canonical));
      const tmpRoot = realpathSync(tmpdir());
      if (parent !== tmpRoot || !canonical.startsWith(join(tmpRoot, TEMP_PREFIX))) {
        throw new Error(`拒绝清理非本次临时目录：${canonical}`);
      }
      await rm(canonical, { recursive: true, force: true });
      expect(await exists(canonical), '临时目录应已删除').toBe(false);
    }
    if (serverLog.includes('error')) console.log(`--- server stderr ---\n${serverLog.slice(-1_500)}`);
  });

  test.afterEach(async ({ page }) => {
    await page.close().catch(() => {});
  });

  /** 登录并进入应用。 */
  async function login(page) {
    await page.goto(`${frontOrigin}/`);
    await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('login-password').fill(password);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 20_000 });
  }

  /** 新增项目并显式授权；创建成功后自动展开工作区。 */
  async function addProject(page, name, dir) {
    await page.getByTestId('new-project-toggle').click();
    await page.getByTestId('project-name').fill(name);
    await page.getByTestId('project-root').fill(dir);
    await page.getByTestId('project-authorize').check();
    await page.getByTestId('project-submit').click();
    await expect(page.getByTestId('project-row').filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByTestId('project-row').filter({ hasText: name }).locator('../..').getByTestId('workspace-row'),
    ).toBeVisible({ timeout: 20_000 });
  }

  /**
   * 在页面里调用正式 HTTP 接口（带管理员 Cookie 与同源 Origin）。
   *
   * 状态变更路由要求 Origin 严格相等；同源 fetch 由浏览器自动带上 Origin。
   */
  async function api(page, path, init) {
    return page.evaluate(async ({ requestPath, requestInit }) => {
      const response = await fetch(requestPath, {
        method: requestInit.method ?? 'GET',
        ...(requestInit.body === undefined ? {} : { body: JSON.stringify(requestInit.body) }),
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
      });
      return {
        status: response.status,
        body: await response.json().catch(() => null),
      };
    }, { requestPath: path, requestInit: init ?? {} });
  }

  /** 通过正式 HTTP 接口在主工作区下创建真实 worktree，返回 worktree DTO。 */
  async function createWorktree(page, primaryWorkspaceId, name) {
    const response = await api(page, `/api/v1/workspaces/${primaryWorkspaceId}/worktrees`, {
      method: 'POST',
      body: { name, branch: name },
    });
    expect(response.status, `创建 worktree ${name} 应返回 201`).toBe(201);
    expect(response.body?.worktree?.kind).toBe('worktree');
    expect(response.body.worktree.branch).toBe(name);
    return response.body.worktree;
  }

  /** 在指定工作区（这里是 worktree）下通过正式 HTTP 接口创建 Pi 会话。 */
  async function createSessionOn(page, workspaceId, title) {
    const response = await api(page, `/api/v1/workspaces/${workspaceId}/sessions`, {
      method: 'POST',
      body: { title },
    });
    expect(response.status, '创建会话应返回 201').toBe(201);
    expect(response.body?.session?.workspaceId, '会话应绑定到目标 worktree').toBe(workspaceId);
    return response.body.session;
  }

  /** 打开指定会话（URL 深链），等连接与任务区就绪。 */
  async function openSession(page, sessionId, title) {
    await page.goto(`${frontOrigin}/?session=${sessionId}`);
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 30_000 });
    await expect(page.getByTestId('session-title')).toHaveText(title, { timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get('session'), '深链应保留目标会话').toBe(sessionId);
    await expect(page.getByTestId('task-panel')).toBeVisible({ timeout: 20_000 });
  }

  /** 任务行定位：按标题唯一匹配，不依赖服务端顺序。 */
  const taskRow = (page, title) => page.getByTestId('task-row').filter({ hasText: title });

  /** UI 创建任务并等它出现在列表与提示里。 */
  async function submitTask(page, title, prompt) {
    await page.getByTestId('task-title').fill(title);
    await page.getByTestId('task-prompt').fill(prompt);
    await expect(page.getByTestId('task-submit')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('task-submit').click();
    await expect(page.getByTestId('task-notice')).toContainText('已加入队列', { timeout: 20_000 });
    await expect(taskRow(page, title)).toBeVisible({ timeout: 20_000 });
  }

  /** 等任务行暴露的 DTO 原值状态变为期望值。 */
  async function expectTaskStatus(page, title, status, timeout = TASK_STATE_TIMEOUT) {
    await expect(taskRow(page, title)).toHaveAttribute('data-task-status', status, { timeout });
  }

  /** 等 Provider 真实收到某条 Prompt（唯一随机标记，按最后一条 user 文本包含匹配）。 */
  async function waitProviderCall(text, timeoutMs = 30_000) {
    await provider.waitFor(
      (state) => state.calls.some((call) => call.includes(text)),
      timeoutMs,
    );
  }

  /** Provider 实际收到的请求里首次出现该 Prompt 的下标；没有时返回 -1。 */
  const providerCallIndex = (text) => provider.state.calls.findIndex((call) => call.includes(text));

  /** Provider 是否收到过包含该 Prompt 的请求。 */
  const providerSaw = (text) => provider.state.calls.some((call) => call.includes(text));

  /** 同一 Prompt 只应产生一次真实 Provider 请求（队列不得重复派发）。 */
  const expectSingleCall = (text) => {
    expect(
      provider.state.calls.filter((call) => call.includes(text)),
      `Prompt 只应产生一次 Provider 请求：${text}`,
    ).toHaveLength(1);
  };

  /** 读取某会话的服务端任务列表。 */
  async function listTasks(page, sessionId) {
    const response = await api(page, `/api/v1/sessions/${sessionId}/tasks`);
    expect(response.status).toBe(200);
    return response.body.tasks;
  }

  /** 服务端任务列表里某标题的状态；找不到时返回 undefined。 */
  const statusOf = (tasks, title) => tasks.find((task) => task.title === title)?.status;

  /**
   * 展开 Inspector「运行资源」，把 UI 文本与 `GET /api/v1/runtime/stats` 对比。
   *
   * 除了 UI=接口，还校验累计值是 Provider 真实 usage 的整数累加：
   * 每轮输入 100、输出 20、总量为输入输出之和，取消/未完成的一轮不计入。
   */
  async function expectRuntimeStats(page) {
    // 宽屏 Inspector 是固定列（无 .open 类、toggle 按钮隐藏）；窄屏才是抽屉。
    await page.setViewportSize({ width: 1280, height: 860 });
    const inspector = page.locator('aside[aria-label="会话信息"]');
    await expect(inspector).toBeVisible({ timeout: 20_000 });

    const details = page.getByTestId('runtime-stats-details');
    await details.scrollIntoViewIfNeeded();
    await details.locator('summary').click();
    const list = page.getByTestId('runtime-stats-sessions');
    await expect(list).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('runtime-stats-process')).toContainText('内存 RSS');

    const response = await api(page, '/api/v1/runtime/stats');
    expect(response.status, '运行资源接口应 200').toBe(200);
    const stats = response.body;
    expect(stats.sessions.length, '至少两个会话已加载').toBeGreaterThanOrEqual(2);

    const rendered = await list.locator('li').allTextContents();
    let checked = 0;
    for (const entry of stats.sessions) {
      if (entry.usage === undefined) continue;
      const { input, output, cacheRead, cacheWrite, total } = entry.usage;
      expect(input % ROUND_USAGE.prompt_tokens, '输入应是真实 provider usage 的整数累加').toBe(0);
      expect(output % ROUND_USAGE.completion_tokens, '输出应是真实 provider usage 的整数累加').toBe(0);
      expect(total, '总量应为输入输出之和').toBe(input + output);
      expect(total, '已运行会话的用量应大于 0').toBeGreaterThan(0);

      const text = rendered.find((item) => item.includes(entry.sessionId));
      expect(text, `运行资源应展示已加载会话 ${entry.sessionId}`).toBeDefined();
      expect(text).toContain(
        `输入 ${formatNumber(input)} · 输出 ${formatNumber(output)} · 缓存读 ${formatNumber(cacheRead)} · 缓存写 ${formatNumber(cacheWrite)}`,
      );
      expect(text).toContain(`总计 ${formatNumber(total)} tokens`);
      checked += 1;
    }
    expect(checked, '两个已加载会话都应提供真实用量').toBeGreaterThanOrEqual(2);
  }

  test('P6 任务与工作流：UI 创建、双 worktree 并发、同会话串行、UI 取消、跨会话工作流与运行统计', async ({ page }) => {
    test.setTimeout(300_000);
    const tag = randomBytes(3).toString('hex');
    const projectName = `P6 任务项目 ${tag}`;
    const titleA = `P6 任务会话 A ${tag}`;
    const titleB = `P6 任务会话 B ${tag}`;

    // 1. 登录、登记带提交的真实 Git 仓库（其主工作区即仓库根）。
    await login(page);
    await addProject(page, projectName, repoDir);

    // 2. 用正式 HTTP 接口在同一仓库建两个真实 worktree，并在各自工作区建独立会话。
    const projects = await api(page, '/api/v1/projects');
    expect(projects.status).toBe(200);
    const project = projects.body.projects.find((item) => item.name === projectName);
    expect(project, '刚登记的项目应出现在项目列表').toBeDefined();
    const workspaces = await api(page, `/api/v1/projects/${project.id}/workspaces`);
    expect(workspaces.status).toBe(200);
    const primary = workspaces.body.workspaces.find((item) => item.kind === 'primary');
    expect(primary, '项目应有主工作区').toBeDefined();

    const worktreeA = await createWorktree(page, primary.id, 'p6-wt-a');
    const worktreeB = await createWorktree(page, primary.id, 'p6-wt-b');
    expect(worktreeA.workspaceId, '两个 worktree 应是不同工作区').not.toBe(worktreeB.workspaceId);

    // 磁盘与 git 的真实状态：不是只写了一条数据库记录。
    for (const name of ['p6-wt-a', 'p6-wt-b']) {
      expect(await exists(join(repoDir, '.worktrees', name, '.git')), `${name} 应是真实 worktree`).toBe(true);
    }
    const worktreeList = await git(repoDir, 'worktree', 'list');
    expect(worktreeList).toContain(join(repoDir, '.worktrees', 'p6-wt-a'));
    expect(worktreeList).toContain(join(repoDir, '.worktrees', 'p6-wt-b'));

    const sessionA = await createSessionOn(page, worktreeA.workspaceId, titleA);
    const sessionB = await createSessionOn(page, worktreeB.workspaceId, titleB);
    expect(sessionA.id).not.toBe(sessionB.id);
    expect(sessionB.workspaceId).toBe(worktreeB.workspaceId);

    // 深链回归的前置条件用真实返回顺序确认：B 必须排在 A 之后（A 才是「前置工作区」）。
    const orderedWorkspaces = await api(page, `/api/v1/projects/${project.id}/workspaces`);
    expect(orderedWorkspaces.status).toBe(200);
    const workspaceOrder = orderedWorkspaces.body.workspaces.map((item) => item.id);
    const aIndex = workspaceOrder.indexOf(worktreeA.workspaceId);
    const bIndex = workspaceOrder.indexOf(worktreeB.workspaceId);
    expect(aIndex, 'worktree A 应在项目工作区列表里').toBeGreaterThanOrEqual(0);
    expect(bIndex, 'worktree B 应在项目工作区列表里').toBeGreaterThanOrEqual(0);
    expect(bIndex, '深链目标 worktree 必须排在前置 worktree 之后').toBeGreaterThan(aIndex);

    // 2b. 深链恢复回归：从后置 worktree 的会话深链进入，工作流下拉必须补齐前置 worktree 会话。
    //     根因（已确认）：恢复循环扫描前置工作区后不缓存 sessionList，auto 补读又因 seq>0 跳过。
    //     这里不手动展开前置工作区，只走产品自身的恢复/补读路径。
    await openSession(page, sessionB.id, titleB);
    const deepLinkWorkflow = page.getByTestId('workflow-panel');
    await expect(deepLinkWorkflow).toBeVisible({ timeout: 20_000 });
    if (!(await deepLinkWorkflow.getByTestId('workflow-editor').isVisible())) {
      await deepLinkWorkflow.getByTestId('workflow-toggle').click();
    }
    await expect(deepLinkWorkflow.getByTestId('workflow-editor')).toBeVisible();
    const deepLinkOptions = deepLinkWorkflow.getByTestId('workflow-step-session').first();
    await expect(
      page.getByTestId('workspace-row').filter({ hasText: 'p6-wt-a' }),
      '前置 worktree 不手动展开也应出现在下拉里',
    ).toHaveAttribute('data-state', 'closed');
    await expect(
      deepLinkOptions.locator(`option[value="${sessionA.id}"]`),
      '深链恢复后应补齐前置 worktree 的会话',
    ).toHaveCount(1, { timeout: 20_000 });
    await expect(
      deepLinkOptions.locator(`option[value="${sessionB.id}"]`),
      '深链目标会话应在下拉里',
    ).toHaveCount(1, { timeout: 20_000 });

    // 3. TaskPanel UI 创建任务：真实 Provider 收到 Prompt，任务最终 completed。
    await openSession(page, sessionA.id, titleA);
    const basicTitle = `基础任务 ${tag}`;
    const basicPrompt = `P6 task basic ${tag}`;
    const completedBeforeBasic = provider.state.completed;
    await submitTask(page, basicTitle, basicPrompt);
    await waitProviderCall(basicPrompt);
    await expectTaskStatus(page, basicTitle, 'completed');
    await provider.waitFor((state) => state.completed > completedBeforeBasic, 30_000);
    expectSingleCall(basicPrompt);

    // 4. 双 worktree 两个会话同时入队：关掉 Provider 门控，两个真实请求必须同时停在流上。
    const gatedBefore = provider.state.gated;
    const completedBeforeConcurrent = provider.state.completed;
    provider.closeGate();
    const concurrentATitle = `并发任务 A ${tag}`;
    const concurrentAPrompt = `P6 concurrent A ${tag}`;
    const concurrentBTitle = `并发任务 B ${tag}`;
    const concurrentBPrompt = `P6 concurrent B ${tag}`;
    await submitTask(page, concurrentATitle, concurrentAPrompt);
    await waitProviderCall(concurrentAPrompt);
    await expectTaskStatus(page, concurrentATitle, 'running');

    await openSession(page, sessionB.id, titleB);
    await submitTask(page, concurrentBTitle, concurrentBPrompt);
    await waitProviderCall(concurrentBPrompt);
    // 门控未放行：两个响应各自停在分块上，说明两个真实请求确实同时在途。
    await provider.waitFor((state) => state.gated >= gatedBefore + 2, 30_000);

    const runningA = await listTasks(page, sessionA.id);
    const runningB = await listTasks(page, sessionB.id);
    expect(statusOf(runningA, concurrentATitle), '会话 A 的真实请求应在运行中').toBe('running');
    expect(statusOf(runningB, concurrentBTitle), '会话 B 的真实请求应在运行中').toBe('running');

    provider.openGate();
    await expectTaskStatus(page, concurrentBTitle, 'completed');
    await provider.waitFor((state) => state.completed >= completedBeforeConcurrent + 2, 30_000);
    expect(statusOf(await listTasks(page, sessionA.id), concurrentATitle), '并发的会话 A 任务应完成').toBe('completed');
    expectSingleCall(concurrentAPrompt);
    expectSingleCall(concurrentBPrompt);

    // 5. 同一会话串行：后继任务在首任务结束前从未到达 Provider。
    const completedBeforeSerial = provider.state.completed;
    provider.closeGate();
    const serialFirstTitle = `串行任务一 ${tag}`;
    const serialFirstPrompt = `P6 serial one ${tag}`;
    const serialSecondTitle = `串行任务二 ${tag}`;
    const serialSecondPrompt = `P6 serial two ${tag}`;
    await submitTask(page, serialFirstTitle, serialFirstPrompt);
    await waitProviderCall(serialFirstPrompt);
    await expectTaskStatus(page, serialFirstTitle, 'running');
    await submitTask(page, serialSecondTitle, serialSecondPrompt);
    await expectTaskStatus(page, serialSecondTitle, 'queued');
    expect(providerSaw(serialSecondPrompt), '首任务未结束时后继任务的 Prompt 不得到达 Provider')
      .toBe(false);

    provider.openGate();
    await waitProviderCall(serialSecondPrompt);
    // 第二个请求出现时，第一轮已经在 Provider 侧正常收尾。
    expect(provider.state.completed, '后继任务必须在首任务完成之后才被调用')
      .toBeGreaterThanOrEqual(completedBeforeSerial + 1);
    expect(providerCallIndex(serialFirstPrompt), 'Provider 调用顺序应保持先一后二')
      .toBeLessThan(providerCallIndex(serialSecondPrompt));
    await expectTaskStatus(page, serialFirstTitle, 'completed');
    await expectTaskStatus(page, serialSecondTitle, 'completed');
    expectSingleCall(serialFirstPrompt);
    expectSingleCall(serialSecondPrompt);

    // 6. UI 取消真实运行中的任务：任务落 aborted，Provider 记录客户端中途断开。
    const abortedBefore = provider.state.aborted;
    provider.closeGate();
    const cancelTitle = `待取消任务 ${tag}`;
    const cancelPrompt = `P6 task cancel ${tag}`;
    await submitTask(page, cancelTitle, cancelPrompt);
    await waitProviderCall(cancelPrompt);
    await expectTaskStatus(page, cancelTitle, 'running');
    await taskRow(page, cancelTitle).getByTestId('task-cancel').click();
    await expectTaskStatus(page, cancelTitle, 'aborted');
    await expect(page.getByTestId('task-notice')).toContainText('已取消任务', { timeout: 20_000 });
    await provider.waitFor((state) => state.aborted > abortedBefore, 30_000);
    provider.openGate();
    expectSingleCall(cancelPrompt);

    // 7. 工作流 UI：显式两步、跨两个 worktree 会话；依赖链保证顺序，之后重载仍持久。
    //    在会话 A 的页面发起：当前项目其余工作区的会话会由工作流选项的补读路径加载，
    //    两个 worktree 的会话都应出现在下拉里（选项缺失直接失败，不做兜底）。
    await openSession(page, sessionA.id, titleA);
    const workflowPanel = page.getByTestId('workflow-panel');
    await expect(workflowPanel, '工作流面板应已挂载到会话主列').toBeVisible({ timeout: 20_000 });
    const completedBeforeWorkflow = provider.state.completed;
    provider.closeGate();
    if (!(await workflowPanel.getByTestId('workflow-editor').isVisible())) {
      await workflowPanel.getByTestId('workflow-toggle').click();
    }
    await expect(workflowPanel.getByTestId('workflow-editor')).toBeVisible();
    const stepSessions = workflowPanel.getByTestId('workflow-step-session');
    await expect(stepSessions.nth(0).locator(`option[value="${sessionA.id}"]`), '工作流选项应包含会话 A')
      .toHaveCount(1, { timeout: 20_000 });
    await expect(stepSessions.nth(0).locator(`option[value="${sessionB.id}"]`), '工作流选项应包含会话 B')
      .toHaveCount(1, { timeout: 20_000 });
    await workflowPanel.getByTestId('workflow-add-step').click();
    await expect(workflowPanel.getByTestId('workflow-step-editor')).toHaveCount(2);

    const wfFirstTitle = `工作流步骤一 ${tag}`;
    const wfFirstPrompt = `P6 workflow one ${tag}`;
    const wfSecondTitle = `工作流步骤二 ${tag}`;
    const wfSecondPrompt = `P6 workflow two ${tag}`;
    await stepSessions.nth(0).selectOption({ value: sessionA.id });
    await workflowPanel.getByTestId('workflow-step-title').nth(0).fill(wfFirstTitle);
    await workflowPanel.getByTestId('workflow-step-prompt').nth(0).fill(wfFirstPrompt);
    await stepSessions.nth(1).selectOption({ value: sessionB.id });
    await workflowPanel.getByTestId('workflow-step-title').nth(1).fill(wfSecondTitle);
    await workflowPanel.getByTestId('workflow-step-prompt').nth(1).fill(wfSecondPrompt);
    // 只观测真实网络响应（不拦截、不改写）：工作流 ID 由 UI 生成并直接作为持久聚合 ID。
    const workflowResponse = page.waitForResponse((response) => (
      response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/v1/workflows'
    ));
    await workflowPanel.getByTestId('workflow-submit').click();
    await expect(workflowPanel.getByTestId('workflow-notice')).toContainText('工作流已创建', { timeout: 20_000 });
    const workflowCreated = await workflowResponse;
    expect(workflowCreated.status(), '创建工作流应 201').toBe(201);
    const workflow = await workflowCreated.json();
    expect(workflow.tasks.map((task) => task.title), '步骤顺序应与 UI 提交一致')
      .toEqual([wfFirstTitle, wfSecondTitle]);

    const stepStatuses = workflowPanel.getByTestId('workflow-step-status');
    await expect(stepStatuses).toHaveCount(2, { timeout: 20_000 });
    await waitProviderCall(wfFirstPrompt);
    await expect(stepStatuses.nth(0)).toHaveAttribute('data-task-status', 'running', { timeout: 20_000 });
    await expect(stepStatuses.nth(1)).toHaveAttribute('data-task-status', 'queued', { timeout: 20_000 });
    expect(providerSaw(wfSecondPrompt), '第一步未完成时第二步不得被调用').toBe(false);

    provider.openGate();
    await waitProviderCall(wfSecondPrompt);
    expect(provider.state.completed, '第二步只在第一步完成后才启动')
      .toBeGreaterThanOrEqual(completedBeforeWorkflow + 1);
    expect(providerCallIndex(wfFirstPrompt), '跨会话工作流必须按步骤顺序执行')
      .toBeLessThan(providerCallIndex(wfSecondPrompt));
    await expect(stepStatuses.nth(0)).toHaveAttribute('data-task-status', 'completed', { timeout: 60_000 });
    await expect(stepStatuses.nth(1)).toHaveAttribute('data-task-status', 'completed', { timeout: 60_000 });
    const completedWorkflow = await api(page, `/api/v1/workflows/${workflow.workflowId}`);
    expect(completedWorkflow.status, '工作流应按 ID 持久可读').toBe(200);
    expect(completedWorkflow.body.tasks.map((task) => task.status), '两步都应以 completed 持久化')
      .toEqual(['completed', 'completed']);
    expectSingleCall(wfFirstPrompt);
    expectSingleCall(wfSecondPrompt);

    // 8. Inspector「运行资源」：展开后 token 用量与接口一致，且来自真实 usage 累加。
    await expectRuntimeStats(page);

    // 9. 最终证据截图（仅 dark 桌面与 390px 窄屏两张）。
    const html = page.locator('html');
    if ((await html.getAttribute('data-theme')) !== 'dark') {
      await page.getByTestId('theme-toggle').click();
    }
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await workflowPanel.getByTestId('workflow-steps').scrollIntoViewIfNeeded();
    await expect(workflowPanel.getByTestId('workflow-steps')).toBeInViewport();
    await page.getByTestId('runtime-stats-sessions').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('runtime-stats-sessions')).toBeInViewport();
    await page.screenshot({ path: join(SHOT_DIR, 'p6-tasks-desktop-dark.png'), animations: 'disabled' });

    // 390px：关闭 Inspector 抽屉，任务与工作流关键控件可用且无横向溢出。
    await page.setViewportSize({ width: 390, height: 844 });
    if ((await page.locator('.inspector.open').count()) > 0) {
      await page.keyboard.press('Escape');
    }
    await expect(page.locator('.inspector.open')).toHaveCount(0);

    const narrowTaskTitle = page.getByTestId('task-title');
    await narrowTaskTitle.scrollIntoViewIfNeeded();
    await expect(narrowTaskTitle).toBeVisible();
    await expect(narrowTaskTitle).toBeInViewport();
    await narrowTaskTitle.fill(`窄屏任务 ${tag}`);
    await page.getByTestId('task-prompt').fill(`P6 narrow prompt ${tag}`);
    const narrowSubmit = page.getByTestId('task-submit');
    await expect(narrowSubmit).toBeEnabled({ timeout: 20_000 });

    const workflowToggle = workflowPanel.getByTestId('workflow-toggle');
    await workflowToggle.scrollIntoViewIfNeeded();
    await expect(workflowToggle).toBeInViewport();
    if (!(await workflowPanel.getByTestId('workflow-editor').isVisible())) {
      await workflowToggle.click();
    }
    const narrowStepTitle = workflowPanel.getByTestId('workflow-step-title').first();
    await narrowStepTitle.scrollIntoViewIfNeeded();
    await expect(narrowStepTitle).toBeInViewport();
    await expect(narrowStepTitle).toBeEnabled();
    await expect(workflowPanel.getByTestId('workflow-step-prompt').first()).toBeEnabled();
    await expect(workflowPanel.getByTestId('workflow-step-session').first()).toBeEnabled();

    const viewport = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(viewport.scrollWidth, '390px 下不得出现横向溢出').toBeLessThanOrEqual(viewport.clientWidth + 1);
    for (const [label, locator] of [
      ['任务区', page.getByTestId('task-panel')],
      ['任务标题', narrowTaskTitle],
      ['任务提交', narrowSubmit],
      ['工作流步骤标题', narrowStepTitle],
    ]) {
      const box = await locator.boundingBox();
      expect(box, `${label} 应可测量`).not.toBeNull();
      expect(box.x, `${label} 不得超出左侧`).toBeGreaterThanOrEqual(-1);
      expect(box.x + box.width, `${label} 不得横向溢出`).toBeLessThanOrEqual(391);
    }
    await page.getByTestId('task-panel').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOT_DIR, 'p6-tasks-narrow-390.png'), animations: 'disabled' });

    // 10. 持久状态：整页重载后，两个 worktree 会话里的工作流步骤仍是 completed。
    await page.setViewportSize({ width: 1280, height: 860 });
    await openSession(page, sessionA.id, titleA);
    await expectTaskStatus(page, wfFirstTitle, 'completed');
    await openSession(page, sessionB.id, titleB);
    await expectTaskStatus(page, wfSecondTitle, 'completed');
    const persistedWorkflow = await api(page, `/api/v1/workflows/${workflow.workflowId}`);
    expect(persistedWorkflow.status, '重载后工作流聚合仍应存在').toBe(200);
    expect(persistedWorkflow.body.tasks.map((task) => [task.title, task.status]))
      .toEqual([[wfFirstTitle, 'completed'], [wfSecondTitle, 'completed']]);
  });
});
