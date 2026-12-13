/**
 * P6 机器切换浏览器验收：两个真实 `apps/server/src/main.ts` 子进程 + 真实 Chromium。
 *
 * controller（本机）与 remote 是互不影响的两个实例：各自数据目录、各自项目/会话、
 * remote 的模型经既有 `--import` hook 指向本地假 Provider。controller 的
 * `remote-machines.json` 已配置 remote 别名，浏览器登录 controller 后切到 remote。
 *
 * 覆盖需求：
 * 1. 机器 select 切到 remote 后，业务 HTTP 走 `/api/v1/machines/<id>/proxy` 并由远端真实响应：
 *    远端项目/会话/文件只出现在远端，本机项目与文件不进入远端，反之亦然。
 * 2. session / workspace / terminal 三条 WebSocket 都连到代理地址，帧里能看到真实订阅、
 *    Prompt 与终端创建命令，Provider 只收到一次 Prompt，界面显示完成。
 * 3. 关键回归：切机必须先作废旧实例在途请求——用 `route.fetch` 拿到本机 createSession 的
 *    真实响应后只延迟交付，切换后再原样释放；旧会话 ID 不得写进新机器的地址栏。
 * 4. 刷新后 URL 同时保留 machine 与 session，界面恢复到同一远端会话。
 * 5. 机器名取 200 字符合法上限：机器目录、select 选项标签与布局都按同一配置链路验证。
 * 6. 桌面与 390px 均无横向溢出；390px 下用原生 select 的键盘选择（Home/End，必要时 Enter 确认）真实切机，
 *    aria-label 仍是现有「切换机器」语义。
 *
 * 不改任何产品代码，不通过 socket.send 伪造命令或事件；启动、登录、项目登记按最小必要复制，
 * 不抽共享模块。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { startFakeProvider } from './fake-provider.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../apps/server/src/main.ts');
const HOOK = join(here, 'provider-hook.mjs');
const WEB_ROOT = join(here, '../apps/web');
/** 截图目录；本文件只产出一张窄屏证据图。 */
const SHOT_DIR = join(here, '../test-results/e2e');
/** 本次临时目录前缀；创建与删除两侧共用。 */
const TEMP_PREFIX = 'pi-p6-machines-e2e-';
/** 假 Provider 占位 Key：只服务本地端点，不接触任何真实凭据。 */
const PLACEHOLDER_KEY = '{{SECRET_p6mach01}}';
const PROVIDER = 'deepseek';
const MODEL = 'deepseek-flash';
/** 远端机器条目：ID 与展示名都来自本用例的临时配置。 */
const REMOTE_ID = 'remote-a';
/** 机械名合法上限 200 字符：固定前缀 + 重复补足，配置链路与展示链路共用同一常量。 */
const REMOTE_NAME_PREFIX = 'P6 远端机器 ';
const REMOTE_NAME = REMOTE_NAME_PREFIX + 'R'.repeat(200 - REMOTE_NAME_PREFIX.length);
/** 与服务端 schema 一致的上限，用断言钉住，避免常量和契约漂移。 */
const REMOTE_NAME_MAX_LENGTH = 200;
/** 远端密码只经该环境变量注入 controller；配置文件与 DTO 都不出现密码。 */
const REMOTE_PASSWORD_ENV = 'PI_REMOTE_P6_MACHINE_LAB';
/** 两个实例各自的标记文件：证明文件读取没有跨机器串数据。 */
const LOCAL_MARKER = 'local-only.txt';
const LOCAL_MARKER_TEXT = 'local machine file\n';
const REMOTE_MARKER = 'remote-only.txt';
const REMOTE_MARKER_TEXT = 'remote machine file\n';
/** 文本模型环境变量；controller 必须显式清空，保持「无模型 controller」。 */
const MODEL_ENV = [
  'PI_TEXT_MODEL_PROVIDER',
  'PI_TEXT_MODEL_MODEL',
  'PI_TEXT_MODEL_API_KEY',
  'E2E_PROVIDER_BASE_URL',
  'E2E_PROVIDER_MODEL_IDS',
];

/** 同时取若干个互不相同的回环端口：全部监听成功后再统一释放。 */
function freePorts(count) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const ports = [];
    const fail = (error) => {
      for (const server of servers) server.close();
      reject(error);
    };
    const listenNext = () => {
      if (servers.length === count) {
        Promise.all(servers.map((server) => new Promise((done) => server.close(done))))
          .then(() => resolve(ports), reject);
        return;
      }
      const server = createServer();
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => {
        servers.push(server);
        ports.push(server.address().port);
        listenNext();
      });
    };
    listenNext();
  });
}

/**
 * 轮询就绪端点，直到真实实例完成存储迁移并开始监听。
 *
 * 无模型 controller 按设计 `/ready` 返回 503，所以默认探 `/health`；
 * remote 用 `/ready` 额外证明模型配置已生效。
 */
async function waitReady(origin, log, { path = '/health', status = 200, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'unreachable';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}${path}`);
      lastStatus = String(response.status);
      await response.body?.cancel().catch(() => undefined);
      if (response.status === status) return;
    } catch {
      // 尚未监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待 ${origin}${path} 就绪超时（最后状态 ${lastStatus}）\n${log.join('').slice(-2_000)}`);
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

/**
 * 启动一个真实 main 子进程。
 *
 * 先清空本机可能存在的模型配置，再按 `env` 注入；`hook` 只给需要假 Provider 的实例开。
 */
function startServer({ port, origin, dataDir, hook = false, env = {} }) {
  const childEnv = {
    ...process.env,
    PI_WORKSPACE_PORT: String(port),
    PI_WORKSPACE_ORIGIN: origin,
    PI_WORKSPACE_DATA_DIR: dataDir,
  };
  for (const key of MODEL_ENV) delete childEnv[key];
  Object.assign(childEnv, env);
  const args = hook ? ['--import', pathToFileURL(HOOK).href, MAIN] : [MAIN];
  const child = spawn(process.execPath, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => { log.push(data); });
  }
  return { child, log };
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

/** 解析帧负载为 JSON；非 JSON 帧返回 null（HMR、二进制帧等一律忽略）。 */
function parseFrame(payload) {
  const text = typeof payload === 'string' ? payload : payload.toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

test.describe('P6 机器切换浏览器验收', () => {
  let root;
  let localDataDir;
  let remoteDataDir;
  let localRepo;
  let remoteRepo;
  let remote;
  let controller;
  let vite;
  let provider;
  let frontOrigin;
  let controllerOrigin;
  let remoteOrigin;
  let localPassword;
  let remotePassword;

  test.beforeAll(async () => {
    const tmpRoot = realpathSync(tmpdir());
    root = await mkdtemp(join(tmpRoot, TEMP_PREFIX));
    localDataDir = join(root, 'controller-data');
    remoteDataDir = join(root, 'remote-data');
    localRepo = join(root, 'local-repo');
    remoteRepo = join(root, 'remote-repo');
    await mkdir(localRepo, { recursive: true });
    await mkdir(remoteRepo, { recursive: true });
    await mkdir(localDataDir, { recursive: true, mode: 0o700 });
    await mkdir(remoteDataDir, { recursive: true, mode: 0o700 });
    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(join(localRepo, LOCAL_MARKER), LOCAL_MARKER_TEXT);
    await writeFile(join(remoteRepo, REMOTE_MARKER), REMOTE_MARKER_TEXT);

    localPassword = randomBytes(18).toString('base64url');
    remotePassword = randomBytes(18).toString('base64url');
    await initAdmin(localDataDir, localPassword);
    await initAdmin(remoteDataDir, remotePassword);

    provider = await startFakeProvider();
    const [remotePort, controllerPort, frontPort] = await freePorts(3);
    remoteOrigin = `http://127.0.0.1:${remotePort}`;
    controllerOrigin = `http://127.0.0.1:${controllerPort}`;
    frontOrigin = `http://127.0.0.1:${frontPort}`;

    // controller 的远端目录是启动期只读快照，必须在启动前写好。
    await writeFile(
      join(localDataDir, 'remote-machines.json'),
      JSON.stringify({
        version: 1,
        machines: [{ id: REMOTE_ID, name: REMOTE_NAME, origin: remoteOrigin, passwordEnv: REMOTE_PASSWORD_ENV }],
      }),
    );

    // remote 的 Origin 必须是它自己的 origin：controller 代理转发时把 Origin 改写成远端 origin，
    // 远端按自己的 CSRF 口径校验；controller 则按浏览器 origin 校验。
    remote = startServer({
      port: remotePort,
      origin: remoteOrigin,
      dataDir: remoteDataDir,
      hook: true,
      env: {
        PI_TEXT_MODEL_PROVIDER: PROVIDER,
        PI_TEXT_MODEL_MODEL: MODEL,
        PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
        E2E_PROVIDER_BASE_URL: provider.url,
      },
    });
    controller = startServer({
      port: controllerPort,
      origin: frontOrigin,
      dataDir: localDataDir,
      env: { [REMOTE_PASSWORD_ENV]: remotePassword },
    });

    await waitReady(remoteOrigin, remote.log, { path: '/ready', status: 200 });
    await waitReady(controllerOrigin, controller.log);

    const { createServer: createViteServer } = await import(
      pathToFileURL(createRequire(join(WEB_ROOT, 'package.json')).resolve('vite')).href
    );
    vite = await createViteServer({
      root: WEB_ROOT,
      server: {
        host: '127.0.0.1',
        port: frontPort,
        strictPort: true,
        proxy: { '/api': { target: controllerOrigin, ws: true } },
      },
      logLevel: 'error',
    });
    await vite.listen();
    expect(remoteOrigin, '两个真实实例必须是不同 origin').not.toBe(controllerOrigin);
    expect(controllerOrigin, '浏览器 origin 与服务端 origin 必须区分').not.toBe(frontOrigin);
  });

  test.afterAll(async () => {
    if (vite) await vite.close().catch(() => {});
    await terminate(controller?.child);
    await terminate(remote?.child);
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
    for (const [label, log] of [['controller', controller?.log], ['remote', remote?.log]]) {
      const text = (log ?? []).join('');
      if (text.includes('error')) console.log(`--- ${label} stderr ---\n${text.slice(-1_500)}`);
    }
  });

  test.afterEach(async ({ page }) => {
    await page.close().catch(() => {});
  });

  /** 登录并进入应用。 */
  async function login(page) {
    await page.goto(`${frontOrigin}/`);
    await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('login-password').fill(localPassword);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('machine-select')).toBeVisible({ timeout: 30_000 });
  }

  /** 新增项目并显式授权；创建成功后自动展开工作区。 */
  async function addProject(page, name, dir) {
    await page.getByTestId('new-project-toggle').click();
    await page.getByTestId('project-name').fill(name);
    await page.getByTestId('project-root').fill(dir);
    await page.getByTestId('project-authorize').check();
    await page.getByTestId('project-submit').click();
    await expect(page.getByTestId('project-row').filter({ hasText: name })).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByTestId('project-row').filter({ hasText: name }).locator('../..').getByTestId('workspace-row'),
    ).toBeVisible({ timeout: 30_000 });
  }

  /**
   * 在页面里调用正式 HTTP 接口（带管理员 Cookie 与同源 Origin）。
   *
   * `path` 可为本机 `/api/v1/...` 或代理 `/api/v1/machines/<id>/proxy/...`。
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

  /** 通过本机接口找到项目的主工作区。 */
  async function primaryWorkspace(page, prefix, projectName) {
    const projects = await api(page, `${prefix}/projects`);
    expect(projects.status, `${prefix} 项目列表应 200`).toBe(200);
    const project = projects.body.projects.find((item) => item.name === projectName);
    expect(project, `项目 ${projectName} 应存在`).toBeDefined();
    const workspaces = await api(page, `${prefix}/projects/${project.id}/workspaces`);
    expect(workspaces.status, `${prefix} 工作区列表应 200`).toBe(200);
    const workspace = workspaces.body.workspaces.find((item) => item.kind === 'primary');
    expect(workspace, `项目 ${projectName} 应有主工作区`).toBeDefined();
    return { project, workspace };
  }

  /** 当前地址栏的查询参数。 */
  const searchParams = (page) => new URL(page.url()).searchParams;

  /** 窄屏资源树是抽屉：必须点顶栏「项目」打开，才能操作项目/工作区/会话行。 */
  async function openNav(page) {
    const toggle = page.getByTestId('nav-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }

  /**
   * 抽屉挡在顶栏之上时先收起，机器选择器才可点。
   *
   * 打开态的抽屉覆盖顶栏，nav-toggle 自身点不到；界面的关闭入口是抽屉外的 scrim。
   */
  async function closeNav(page) {
    const toggle = page.getByTestId('nav-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') return;
    const scrim = page.getByRole('button', { name: '关闭导航' });
    const box = await scrim.boundingBox();
    expect(box, '抽屉遮罩应可测量').not.toBeNull();
    // 遮罩铺满视口，但抽屉盖住其左侧：点遮罩最右侧的真实空白处才是用户关闭动作。
    await page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  }

  /**
   * 用原生 select 的键盘操作切机。
   *
   * Home/End 在聚焦的关闭态 select 上直接改选中项；若当前平台/弹层模式只是把焦点
   * 移到选项而未提交，则按原生确认键 Enter 提交。断言只针对「键盘操作后产品真的切机」，
   * 不绑定某一个按键在某一平台上的中间行为。
   */
  async function keyboardSelectMachine(page, select, key) {
    await select.focus();
    await expect(select).toBeFocused();
    const before = await select.inputValue();
    await page.keyboard.press(key);
    if ((await select.inputValue()) === before) {
      // 弹层路径：Enter 才是原生 select 的确认键。
      await page.keyboard.press('Enter');
    }
    await expect(select).not.toHaveValue(before, { timeout: 15_000 });
  }

  test('P6 机器切换：代理三通道、远端真实 Prompt、200 字符机器名、迟到创建不覆盖、刷新恢复与 390px', async ({ page }) => {
    test.setTimeout(300_000);
    const tag = randomBytes(3).toString('hex');
    const localProjectName = `本机项目 ${tag}`;
    const remoteProjectName = `远端项目 ${tag}`;
    const prompt = `P6 machine switch ${tag}`;
    const proxyPrefix = `/api/v1/machines/${REMOTE_ID}/proxy`;

    /**
     * 记录每一次地址栏写入（writeSessionParam / writeMachineParam 都走 replaceState）。
     *
     * 迟到的旧 createSession 应答若仍续段，会在这里留下一条带旧会话 ID 的写入，
     * 从而能断言「从未把旧会话 ID 写进新机器地址栏」，而不是只看最终稳定态。
     */
    await page.addInitScript(() => {
      window.__e2eUrlWrites = [];
      const original = window.history.replaceState.bind(window.history);
      window.history.replaceState = (data, unused, url) => {
        window.__e2eUrlWrites.push(String(url));
        return original(data, unused, url);
      };
    });

    /** 产品 WebSocket 记录：URL 与收发帧原文，用于证明三条通道都走代理。 */
    const sockets = [];
    page.on('websocket', (socket) => {
      const record = { url: socket.url(), sent: [], received: [] };
      sockets.push(record);
      socket.on('framesent', (event) => record.sent.push(event.payload));
      socket.on('framereceived', (event) => record.received.push(event.payload));
    });
    const proxySockets = () => sockets.filter((record) => {
      try {
        return new URL(record.url).pathname.endsWith('/proxy/ws');
      } catch {
        return false;
      }
    });
    const framesOf = (records, direction) => records
      .flatMap((record) => record[direction])
      .map(parseFrame)
      .filter((frame) => frame !== null);

    /** 代理 HTTP 响应证据：方法、路径与真实状态码，不拦截也不改写。 */
    const proxyResponses = [];
    page.on('response', (response) => {
      try {
        const pathname = new URL(response.url()).pathname;
        if (!pathname.includes('/proxy/')) return;
        proxyResponses.push({ pathname, method: response.request().method(), status: response.status() });
      } catch {
        // 忽略不可解析的 URL
      }
    });

    // 1. 登录 controller，登记本机项目（只用于证明两台机器的数据不混用）。
    await login(page);
    const machineSelect = page.getByTestId('machine-select');
    await expect(machineSelect).toHaveValue('local');
    await expect(machineSelect).toHaveAttribute('aria-label', '切换机器');
    await expect(machineSelect).toHaveAttribute('title', '切换机器');
    expect(await machineSelect.evaluate((element) => element.tagName), '机器切换沿用原生 select').toBe('SELECT');

    // 200 字符机器名走完整配置链路：remote-machines.json → GET /machines → select 选项标签。
    const catalog = await api(page, '/api/v1/machines');
    expect(catalog.status).toBe(200);
    const remoteEntry = catalog.body.machines.find((machine) => machine.id === REMOTE_ID);
    expect(remoteEntry, '机器目录应包含配置的远端').toBeDefined();
    expect(remoteEntry.kind).toBe('remote');
    expect(remoteEntry.name).toBe(REMOTE_NAME);
    expect(remoteEntry.name.length, '远端展示名应取合法上限').toBe(REMOTE_NAME_MAX_LENGTH);
    const machineOptions = machineSelect.locator('option');
    await expect(machineOptions).toHaveCount(2);
    expect(await machineOptions.nth(0).innerText()).toBe('本机');
    expect(await machineOptions.nth(0).getAttribute('value')).toBe('local');
    expect(await machineOptions.nth(1).innerText(), '选项标签保留完整 200 字符').toBe(REMOTE_NAME);
    expect(await machineOptions.nth(1).getAttribute('value')).toBe(REMOTE_ID);

    // 桌面：200 字符机器名不得把顶栏撑出视口。
    const desktopOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(desktopOverflow.scrollWidth, '桌面顶栏不得因长机器名横向溢出')
      .toBeLessThanOrEqual(desktopOverflow.clientWidth + 1);
    const desktopBox = await machineSelect.boundingBox();
    expect(desktopBox, '桌面 machine-select 应可测量').not.toBeNull();
    expect(desktopBox.x + desktopBox.width, '桌面 machine-select 不得横向溢出')
      .toBeLessThanOrEqual(desktopOverflow.clientWidth + 1);

    await addProject(page, localProjectName, localRepo);
    const localSide = await primaryWorkspace(page, '/api/v1', localProjectName);
    const localProject = localSide.project;
    const localWorkspace = localSide.workspace;

    // 2. 迟到的本机 createSession：真实响应只延迟交付，切换机器后再原样释放。
    let captured = null;
    let releaseCaptured = () => {};
    const capturedGate = new Promise((resolve) => { releaseCaptured = resolve; });
    const sessionRoute = '**/api/v1/workspaces/*/sessions';
    const sessionHandler = async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() !== 'POST' || !/^\/api\/v1\/workspaces\/[^/]+\/sessions$/.test(pathname)) {
        await route.continue();
        return;
      }
      // route.fetch 发出的是真实请求：状态、正文与响应头都来自真实服务端。
      const response = await route.fetch();
      captured = { status: response.status(), body: await response.json() };
      await capturedGate;
      try {
        await route.fulfill({ response });
      } catch {
        // 切换机器已中止本机请求，浏览器不再需要这份响应。
      }
    };
    await page.route(sessionRoute, sessionHandler);
    await page.getByTestId('create-session').click();
    await expect.poll(() => captured !== null, { timeout: 30_000 }).toBe(true);
    expect(captured.status, '真实本机 createSession 应 201').toBe(201);
    const lateSession = captured.body.session;
    expect(lateSession.workspaceId, '真实响应应绑定本机主工作区').toBe(localWorkspace.id);

    // 3. 切到 remote：必须先作废旧实例在途请求，再改地址栏。
    await page.getByTestId('machine-select').selectOption(REMOTE_ID);
    releaseCaptured();
    await expect.poll(() => searchParams(page).get('machine'), { timeout: 30_000 }).toBe(REMOTE_ID);
    await expect(page.getByTestId('machine-select')).toHaveValue(REMOTE_ID);
    await expect(page.getByTestId('project-row').filter({ hasText: localProjectName })).toHaveCount(0, {
      timeout: 30_000,
    });
    // 给迟到的 finally/catch 留出执行窗口，再核对地址栏从未出现旧会话 ID。
    await page.waitForTimeout(800);
    expect(searchParams(page).get('machine'), '地址栏应停在远端机器').toBe(REMOTE_ID);
    expect(searchParams(page).get('session'), '旧机器的会话 ID 不得写回新机器').toBeNull();
    const urlWrites = await page.evaluate(() => window.__e2eUrlWrites ?? []);
    expect(urlWrites.length, '切换机器应真实改写地址栏').toBeGreaterThan(0);
    expect(
      urlWrites.some((value) => value.includes(lateSession.id)),
      `地址栏从未写入迟到的旧会话 ID：${JSON.stringify(urlWrites)}`,
    ).toBe(false);

    // 4. 远端机器登记项目：项目、工作区、文件都只存在于远端。
    await addProject(page, remoteProjectName, remoteRepo);
    const remoteSide = await primaryWorkspace(page, proxyPrefix, remoteProjectName);
    const remoteWorkspace = remoteSide.workspace;

    const localProjects = await api(page, '/api/v1/projects');
    expect(localProjects.status).toBe(200);
    expect(localProjects.body.projects.map((item) => item.name)).toEqual([localProjectName]);
    const remoteProjects = await api(page, `${proxyPrefix}/projects`);
    expect(remoteProjects.status, '代理项目列表应 200').toBe(200);
    expect(remoteProjects.body.projects.map((item) => item.name)).toEqual([remoteProjectName]);
    expect(remoteProjects.body.projects.some((item) => item.id === localProject.id), '本机项目不得出现在远端')
      .toBe(false);

    const remoteListing = await api(page, `${proxyPrefix}/workspaces/${remoteWorkspace.id}/files`);
    expect(remoteListing.status).toBe(200);
    const remoteNames = remoteListing.body.entries.map((entry) => entry.name);
    expect(remoteNames, '远端目录应有远端标记文件').toContain(REMOTE_MARKER);
    expect(remoteNames, '远端目录不得出现本机标记文件').not.toContain(LOCAL_MARKER);
    const remoteContent = await api(
      page,
      `${proxyPrefix}/workspaces/${remoteWorkspace.id}/files/content?path=${encodeURIComponent(REMOTE_MARKER)}`,
    );
    expect(remoteContent.status).toBe(200);
    expect(remoteContent.body.file.text, '代理读到的是远端真实文件正文').toBe(REMOTE_MARKER_TEXT);

    const localListing = await api(page, `/api/v1/workspaces/${localWorkspace.id}/files`);
    expect(localListing.status).toBe(200);
    const localNames = localListing.body.entries.map((entry) => entry.name);
    expect(localNames, '本机目录应有本机标记文件').toContain(LOCAL_MARKER);
    expect(localNames, '本机目录不得出现远端标记文件').not.toContain(REMOTE_MARKER);

    // 5. 远端会话 + 真实 Prompt：会话走代理创建，Prompt 经代理 session WS 到达远端 Provider。
    await expect(page.getByTestId('create-session')).toHaveCount(1);
    await page.getByTestId('create-session').click();
    await expect.poll(() => searchParams(page).get('session'), { timeout: 30_000 }).not.toBeNull();
    const remoteSessionId = searchParams(page).get('session');
    expect(searchParams(page).get('machine'), '创建会话不得丢掉机器参数').toBe(REMOTE_ID);
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 30_000 });
    await expect(page.getByTestId('session-title')).not.toHaveText('未选择会话', { timeout: 30_000 });

    await page.getByTestId('composer-input').fill(prompt);
    await expect(page.getByTestId('composer-submit')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === 1, 30_000);
    expect(provider.state.calls[0], 'Provider 收到的必须是通过代理转发的真实 Prompt').toBe(prompt);
    const live = page.locator('section[aria-label="实时输出"]');
    await expect(live).toContainText(`E2E-ECHO ${prompt}`, { timeout: 30_000 });
    await expect(live).toContainText('已完成', { timeout: 30_000 });
    await expect(page.getByTestId('status-bar')).toContainText('空闲', { timeout: 30_000 });
    expect(provider.state.delivered[0], '远端真实响应写完整轮回复').toBe(`E2E-ECHO ${prompt}`);

    // 6. 终端：打开终端分区后连接代理终端通道，并真实创建 PTY。
    await page.getByTestId('terminal-toggle').click();
    const terminalPanel = page.getByTestId('terminal-panel');
    await expect(terminalPanel).toBeVisible({ timeout: 30_000 });
    const createTerminal = terminalPanel.getByTestId('terminal-create');
    await expect(createTerminal).toBeEnabled({ timeout: 30_000 });
    await createTerminal.click();
    await expect(terminalPanel.locator('[data-testid^="terminal-tab-"]')).toHaveCount(1, { timeout: 30_000 });

    // 7. 三条实时通道都连到代理地址，帧里是真实协议命令与真实事件。
    const proxied = proxySockets();
    expect(proxied.length, 'session / workspace / terminal 应是三条独立代理 WS').toBeGreaterThanOrEqual(3);
    for (const record of proxied) {
      expect(new URL(record.url).pathname).toBe(`/api/v1/machines/${REMOTE_ID}/proxy/ws`);
    }
    const outbound = framesOf(proxied, 'sent');
    const inbound = framesOf(proxied, 'received');
    expect(
      outbound.some((frame) => frame.type === 'workspace.subscribe' && frame.workspaceId === remoteWorkspace.id),
      '工作区订阅应经代理通道发出',
    ).toBe(true);
    expect(
      outbound.some((frame) => frame.type === 'stream.subscribe' && frame.sessionId === remoteSessionId),
      '会话订阅应经代理通道发出',
    ).toBe(true);
    expect(
      outbound.some((frame) => (
        frame.type === 'agent.prompt'
        && frame.sessionId === remoteSessionId
        && frame.payload?.text === prompt
      )),
      'Prompt 应是代理通道上的真实命令帧',
    ).toBe(true);
    expect(
      outbound.some((frame) => frame.type === 'terminal.create' && frame.workspaceId === remoteWorkspace.id),
      '终端创建应经代理通道发出',
    ).toBe(true);
    expect(
      inbound.some((frame) => frame.type === 'message.delta' && frame.payload?.delta?.length > 0),
      '代理通道应回传真实增量事件',
    ).toBe(true);
    expect(
      inbound.some((frame) => frame.type === 'agent.idle'),
      '代理通道应回传真实终态事件',
    ).toBe(true);

    // 代理 HTTP 证据：业务请求的方法/路径与真实状态码。
    expect(
      proxyResponses.some((item) => item.method === 'POST' && item.pathname === `${proxyPrefix}/projects` && item.status === 201),
      `代理创建项目应 201：${JSON.stringify(proxyResponses)}`,
    ).toBe(true);
    expect(
      proxyResponses.some((item) => (
        item.method === 'POST'
        && item.pathname === `${proxyPrefix}/workspaces/${remoteWorkspace.id}/sessions`
        && item.status === 201
      )),
      '代理创建会话应 201',
    ).toBe(true);
    expect(
      proxyResponses.some((item) => item.method === 'GET' && item.pathname === `${proxyPrefix}/projects` && item.status === 200),
      '代理项目列表应 200',
    ).toBe(true);

    // 远端会话索引里没有本机会话；本机也没有远端会话。
    const remoteSessions = await api(page, `${proxyPrefix}/workspaces/${remoteWorkspace.id}/sessions`);
    expect(remoteSessions.status).toBe(200);
    expect(remoteSessions.body.sessions.map((item) => item.id)).toContain(remoteSessionId);
    expect(remoteSessions.body.sessions.some((item) => item.id === lateSession.id), '本机会话不得出现在远端')
      .toBe(false);

    // 8. 刷新：machine 与 session 同时从 URL 恢复，界面回到同一远端会话。
    const remoteTitle = await page.getByTestId('session-title').innerText();
    await page.reload();
    await expect(page.getByTestId('machine-select')).toHaveValue(REMOTE_ID, { timeout: 30_000 });
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 30_000 });
    await expect(page.getByTestId('session-title')).toHaveText(remoteTitle, { timeout: 30_000 });
    expect(searchParams(page).get('machine'), '刷新后仍停在远端机器').toBe(REMOTE_ID);
    expect(searchParams(page).get('session'), '刷新后仍恢复同一会话').toBe(remoteSessionId);

    // 9. 390px：无横向溢出，machine-select 在视口内且可真实操作。
    await page.setViewportSize({ width: 390, height: 844 });
    if ((await page.locator('.inspector.open').count()) > 0) {
      await page.keyboard.press('Escape');
    }
    await expect(page.locator('.inspector.open')).toHaveCount(0);
    await machineSelect.scrollIntoViewIfNeeded();
    await expect(machineSelect).toBeVisible();
    await expect(machineSelect).toBeInViewport();
    await expect(machineSelect).toBeEnabled();
    await expect(machineSelect).toHaveValue(REMOTE_ID);
    // 200 字符机器名在当前选项上仍完整保留，只是被顶栏宽度约束裁切。
    await expect(machineSelect.locator(`option[value="${REMOTE_ID}"]`)).toHaveText(REMOTE_NAME);
    const narrowOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(narrowOverflow.scrollWidth, '390px 下不得出现横向溢出').toBeLessThanOrEqual(narrowOverflow.clientWidth + 1);

    // 键盘选择：原生 select 聚焦后 Home 选第一项（本机），沿现有 aria-label 语义真实切机。
    await keyboardSelectMachine(page, machineSelect, 'Home');
    await expect.poll(() => searchParams(page).has('machine'), { timeout: 30_000 }).toBe(false);
    expect(searchParams(page).has('session'), '切回本机应清掉远端会话参数').toBe(false);
    await openNav(page);
    const localProjectRow = page.getByTestId('project-row').filter({ hasText: localProjectName });
    await expect(localProjectRow).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('project-row').filter({ hasText: remoteProjectName })).toHaveCount(0);
    // 项目默认收起：展开项目后还要展开工作区，会话行才会挂载。
    await localProjectRow.click();
    const localWorkspaceRow = page.getByTestId('workspace-row').filter({ hasText: localWorkspace.name });
    await expect(localWorkspaceRow).toBeVisible({ timeout: 30_000 });
    await localWorkspaceRow.click();
    const lateSessionRow = page.getByTestId('session-row').filter({ hasText: lateSession.title });
    await expect(lateSessionRow, '迟到的本机 createSession 应已在真实服务端落地').toHaveCount(1, {
      timeout: 30_000,
    });

    // 再切回远端并重新打开同一会话：End 选最后一项，机器操作可重复且不残留本机数据。
    await closeNav(page);
    await expect(machineSelect.locator(`option[value="${REMOTE_ID}"]`)).toHaveCount(1, { timeout: 30_000 });
    await keyboardSelectMachine(page, machineSelect, 'End');
    await expect.poll(() => searchParams(page).get('machine'), { timeout: 30_000 }).toBe(REMOTE_ID);
    await openNav(page);
    const remoteProjectRow = page.getByTestId('project-row').filter({ hasText: remoteProjectName });
    await expect(remoteProjectRow).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('project-row').filter({ hasText: localProjectName })).toHaveCount(0);
    await remoteProjectRow.click();
    const remoteWorkspaceRow = page.getByTestId('workspace-row').filter({ hasText: remoteWorkspace.name });
    await expect(remoteWorkspaceRow).toBeVisible({ timeout: 30_000 });
    await remoteWorkspaceRow.click();
    await page.getByTestId('session-row').filter({ hasText: remoteTitle }).click();
    await expect.poll(() => searchParams(page).get('session'), { timeout: 30_000 }).toBe(remoteSessionId);
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 30_000 });

    // 10. 最终窄屏证据图：machine-select 与恢复后的远端会话同屏。
    await expect(page.getByTestId('session-title')).toHaveText(remoteTitle);
    await expect(page.getByTestId('session-title')).toBeInViewport();
    const finalOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(finalOverflow.scrollWidth, '最终态仍无横向溢出').toBeLessThanOrEqual(finalOverflow.clientWidth + 1);
    const selectBox = await machineSelect.boundingBox();
    expect(selectBox, 'machine-select 应可测量').not.toBeNull();
    expect(selectBox.x, 'machine-select 不得超出左侧').toBeGreaterThanOrEqual(-1);
    expect(selectBox.x + selectBox.width, 'machine-select 不得横向溢出').toBeLessThanOrEqual(391);
    await page.screenshot({ path: join(SHOT_DIR, 'p6-machines-narrow-390.png'), animations: 'disabled' });

    await page.unroute(sessionRoute, sessionHandler);
  });
});
