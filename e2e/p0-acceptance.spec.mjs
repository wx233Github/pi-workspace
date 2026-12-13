/**
 * P0 浏览器端到端验收：真实 apps/server/src/main.ts 子进程 + 真实浏览器 + 真实 Pi SDK，
 * 只把模型 endpoint 经 `--import` hook 指向本地假 Provider（绝不访问外网真实模型）。
 *
 * 进程全部由本测试创建并管理；失败路径统一 SIGTERM -> 等待 -> SIGKILL（仅本次 PID），
 * 并等其真正退出后才删临时目录。不依赖 3000/5173，也不接管已有服务。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { DONE_MARK, TOOL_MARK, startFakeProvider } from './fake-provider.mjs';
import { TOOL_PROBE_MARKER, installToolProbe } from './vite-tool-probe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../apps/server/src/main.ts');
const HOOK = join(here, 'provider-hook.mjs');
const TOOLS_HOOK = join(here, 'tools-hook.mjs');
const WEB_ROOT = join(here, '../apps/web');
/** 截图目录（root agent 用 read_image 做独立视觉审查）。 */
const SHOT_DIR = join(here, '../test-results/e2e');
/** 本地假 Provider 占位 Key：只为假端点服务，不接触任何真实凭据。 */
const PLACEHOLDER_KEY = 'e2e-placeholder-key';
/** 本次临时目录前缀；创建与删除两侧必须使用同一个常量。 */
const TEMP_PREFIX = 'pi-workspace-e2e-';
/** 焦点循环用的可聚焦元素选择器，与产品 useDrawer 的集合一致。 */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 取一个当前可用的本机端口，取到后立即释放。 */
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

/** 从 Fastify 日志行里解析实际监听地址；有超时上限与有限缓冲，退出即失败。 */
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

/**
 * 结束子进程：SIGTERM -> 等真正退出 -> 超时 SIGKILL -> 再等真正退出。
 *
 * 只注册一次 exit 监听并复用同一个 Promise；所有超时定时器都在返回前清除，
 * 因此「return 之后」必然意味着进程已经退出（或确实被 SIGKILL 且退出事件已到达），
 * 调用方可以安全地删除临时目录。
 */
async function terminate(child, waitMs = 10_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise((resolve) => child.once('exit', resolve));

  /** 带超时的等待：超时返回 false 并清理定时器，不留下悬挂 listener。 */
  const waitExit = async (ms) => {
    let timer;
    try {
      return await Promise.race([
        exited.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  child.kill('SIGTERM');
  if (await waitExit(waitMs)) return;

  // 优雅退出超时：强杀后必须等到真实 exit，不能带着活进程返回。
  child.kill('SIGKILL');
  if (!(await waitExit(waitMs))) {
    // 到这里仍没退出说明进程已不可信号化（如内核级 D 状态）；报错而不是静默继续删目录。
    throw new Error('子进程在 SIGKILL 后仍未退出，未清理其临时目录');
  }
}

/** 用 spawn 初始化管理员（stdin 喂入密码后关闭，等待进程退出；失败给安全错误）。 */
function initAdmin(dataDir, password) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, '--init-admin'], {
      env: { ...process.env, PI_WORKSPACE_DATA_DIR: dataDir },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    /** 只结算一次；清理定时器与监听，避免悬挂。 */
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.off('data', onStderr);
      child.off('error', onError);
      child.off('close', onClose);
      fn();
    };
    const onStderr = (data) => { stderr = (stderr + data).slice(-1_024); };
    const onError = (error) => finish(() => reject(error));
    const onClose = (code) => finish(() => (
      // 不回显密码或凭据内容，只报退出码。
      code === 0 ? resolve() : reject(new Error(`初始化管理员凭据失败（退出码 ${code}）：${stderr.slice(0, 200)}`))
    ));
    // 超时兜底：先 SIGKILL，等 close 真正到达后再 reject（不带着活进程进入下一步）。
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      // 若进程已在退出中，close 会随后到达并结算；这里只处理「close 始终不来」的兜底。
      const hardTimer = setTimeout(() => finish(() => reject(new Error('初始化管理员凭据超时'))), 5_000);
      child.once('close', () => clearTimeout(hardTimer));
    }, 20_000);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('close', onClose);
    child.stdin.end(`${password}\n`);
  });
}

test.describe('P0 端到端验收', () => {
  /** 本批 fixture 资源；beforeAll 失败时只清理已经创建成功的部分。 */
  let root;
  let dataDir;
  let repoDir;
  let repoDirAlt;
  let repoDirRestore;
  let repoDirRestart;
  let repoDirQueue;
  let repoDirTools;
  let repoDirP1;
  let repoDirP1Second;
  let password;
  let provider;
  let server;
  let vite;
  /** 前端同源入口（同时也是服务端的 PI_WORKSPACE_ORIGIN）。 */
  let serverOrigin;
  /** 服务端实际监听地址（Vite 代理目标）。 */
  let backendOrigin;
  let serverLog = '';
  /** 规范化后的系统临时目录根与本次创建的临时根，删除前据此核验。 */
  let tmpRoot;

  /**
   * 用给定 Origin 启动真实服务端子进程。
   *
   * 首次传 0 由系统选端口；重启恢复场景传上一次实际端口（复用预留端口），
   * Vite 代理目标因此保持不变，无需重建前端服务器。
   */
  const startServer = async (origin, port = 0, extraArgs = [], extraEnv = {}, overrides = {}) => {
    const child = spawn(process.execPath, ['--import', HOOK, ...extraArgs, MAIN], {
      env: {
        ...process.env,
        PI_WORKSPACE_PORT: String(port),
        PI_WORKSPACE_ORIGIN: origin,
        PI_WORKSPACE_DATA_DIR: dataDir,
        PI_TEXT_MODEL_PROVIDER: 'deepseek',
        PI_TEXT_MODEL_MODEL: 'deepseek-flash',
        PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
        E2E_PROVIDER_BASE_URL: provider.url,
        ...extraEnv,
        // 场景级覆盖最后生效（例如切到独立的 data 目录），避免共享默认值把它盖回去。
        ...overrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => { serverLog = (serverLog + data).slice(-4_096); });
    // 先把 child 挂到外层，readAddress 失败时 afterAll/pre-destroy 仍能收掉它。
    server = child;
    backendOrigin = await readAddress(child);
    return child;
  };

  test.beforeAll(async () => {
    // 逐项创建；任何一步失败都只回滚已成功的资源（见 afterAll 的 guard）。
    // 先固化 canonical 临时根，清理前核对 realpath 的 dirname 与 basename，只删本次目录。
    tmpRoot = realpathSync(tmpdir());
    root = await mkdtemp(join(tmpRoot, TEMP_PREFIX));
    dataDir = join(root, 'data');
    repoDir = join(root, 'repo');
    repoDirAlt = join(root, 'repo-alt');
    repoDirRestore = join(root, 'repo-restore');
    repoDirRestart = join(root, 'repo-restart');
    repoDirQueue = join(root, 'repo-queue');
    repoDirTools = join(root, 'repo-tools');
    repoDirP1 = join(root, 'repo-p1');
    repoDirP1Second = join(root, 'repo-p1-second');
    for (const dir of [dataDir, repoDir, repoDirAlt, repoDirRestore, repoDirRestart, repoDirQueue, repoDirTools, repoDirP1, repoDirP1Second]) await mkdir(dir, { recursive: true });
    await mkdir(SHOT_DIR, { recursive: true });

    password = randomBytes(18).toString('base64url');
    await initAdmin(dataDir, password);

    provider = await startFakeProvider();

    // 先占号再释放：以该地址作为服务端 Origin，再让 Vite 在同一端口 listen（strictPort）。
    // ponytail: 取号到 listen 之间仍有极小竞争窗口；strictPort 失败即重取端口并重启服务端（仅一次）。
    let frontPort = await freePort();
    serverOrigin = `http://127.0.0.1:${frontPort}`;
    await startServer(serverOrigin);

    const { createServer: createViteServer } = await import(
      pathToFileURL(createRequire(join(WEB_ROOT, 'package.json')).resolve('vite')).href
    );
    /** 复用生产配置，只内联覆盖 server 端口与代理目标。 */
    const startVite = (port, target) => createViteServer({
      root: WEB_ROOT,
      server: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target, ws: true } } },
      logLevel: 'error',
    });

    vite = await startVite(frontPort, backendOrigin);
    // 只给本测试的 Vite 注入 E2E 页面探针（产品 vite.config / 页面代码都不改）。
    await installToolProbe(vite);
    try {
      await vite.listen();
    } catch {
      // 端口冲突：先关掉启动失败的实例与旧服务端，重取端口、重建 Origin 后重试一次。
      await vite.close().catch(() => {});
      await terminate(server);
      frontPort = await freePort();
      serverOrigin = `http://127.0.0.1:${frontPort}`;
      await startServer(serverOrigin);
      vite = await startVite(frontPort, backendOrigin);
      await installToolProbe(vite);
      await vite.listen();
    }

    expect(backendOrigin.startsWith('http://127.0.0.1:'), '服务端应只监听回环').toBe(true);
    expect(serverOrigin, 'Origin 必须等于前端入口').toBe(`http://127.0.0.1:${frontPort}`);
  });

  test.afterAll(async () => {
    // 只清理本次创建成功的资源；beforeAll 早期失败时各变量可能为 undefined。
    if (vite) await vite.close().catch(() => {});
    await terminate(server);
    if (provider) await provider.close().catch(() => {});
    if (root) {
      // 删除前核验（与 apps/server/test/sdk-lifecycle.test.mjs 同一模式）：
      // canonical 路径未漂移、父目录正是本次 canonical 临时根、名带本次前缀且不认识其他目录。
      const canonical = await realpath(root);
      const parent = await realpath(dirname(canonical));
      if (parent !== tmpRoot || !canonical.startsWith(join(tmpRoot, TEMP_PREFIX))) {
        throw new Error(`拒绝清理非本次临时目录：${canonical}`);
      }
      await rm(canonical, { recursive: true, force: true });
      // 删除后核对：目录确实已不存在（force 不报错，只能直接读真实状态）。
      expect(await realpath(canonical).then(() => true, () => false), '临时目录应已删除').toBe(false);
    }
    if (serverLog.includes('error')) console.log(`--- server stderr ---\n${serverLog.slice(-1_500)}`);
  });

  /**
   * 在页面加载前包装 WebSocket：记录每条连接的 open/close 与收发帧。
   *
   * 只做观测、主动断开与可控的入站帧延迟，不改产品封装的任何行为；帧记录用于证明
   * 「断线是真实 close」「重连后发的是 stream.resume 而不是重发 agent.prompt」。
   *
   * 入站门控 `window.__e2eAckGate`：武装后，下一条「命令结果帧」（带 requestId、无 eventId）
   * 只记录不交付，直到测试显式 release，用来构造「切走之后才回来的旧 ACK」。
   * 产品用 `socket.onmessage = fn` 订阅，因此本探针接管该属性并自行分发；
   * 否则原生 onmessage 与 addEventListener 会各分发一次。
   *
   * 页面同时存在两条 WS：产品连接 pathname 为 `/api/v1/ws`，Vite HMR 连接 pathname 为 `/`。
   * 因此每条连接必须记录 url，后续所有帧证据、close 操作与重连计数都按产品 pathname 过滤；
   * 关闭 HMR 会让 Vite 客户端重载页面并清空本探针日志。
   */
  async function installSocketProbe(page) {
    await page.addInitScript(() => {
      const Native = window.WebSocket;
      /** 每条连接一条记录：序号、开合时间与收发帧。 */
      window.__e2eSockets = [];
      window.__e2eSocketLog = [];
      /** 入站命令结果帧的门控：armed 次数的帧会被暂存，只有 release 后才交给产品。 */
      window.__e2eAckGate = { armed: 0, delayed: [] };
      let index = 0;
      window.WebSocket = class extends Native {
        constructor(...args) {
          super(...args);
          const id = ++index;
          const record = { id, socket: this, url: String(this.url || args[0] || ''), events: [], frames: [] };
          window.__e2eSockets.push(record);
          window.__e2eSocketLog.push({ id, at: 'construct' });
          this.addEventListener('open', () => window.__e2eSocketLog.push({ id, at: 'open' }));
          this.addEventListener('close', () => window.__e2eSocketLog.push({ id, at: 'close' }));
          /** 接管 onmessage：产品写入的处理器存在这里，事件统一由下面的 listener 分发一次。 */
          let handler = null;
          Object.defineProperty(this, 'onmessage', {
            configurable: true,
            get: () => handler,
            set: (next) => { handler = next; },
          });
          this.addEventListener('message', (event) => {
            const data = String(event.data);
            record.frames.push({ dir: 'in', data });
            const gate = window.__e2eAckGate;
            if (gate && gate.armed > 0) {
              let parsed = null;
              try { parsed = JSON.parse(data); } catch { /* 非 JSON 帧按普通帧直接交付 */ }
              // 命令结果帧：带 requestId 且不是事件信封（事件带 eventId）。
              if (parsed !== null && typeof parsed.requestId === 'string' && !('eventId' in parsed)) {
                gate.armed -= 1;
                gate.delayed.push({ requestId: parsed.requestId, data });
                return;
              }
            }
            handler?.({ data });
          });
          record.dispatch = (data) => handler?.({ data });
          const send = this.send.bind(this);
          this.send = (data) => {
            record.frames.push({ dir: 'out', data: String(data) });
            return send(data);
          };
        }
      };
      // 子类天然继承原类的 CONNECTING/OPEN/CLOSING/CLOSED 静态常量，无需再赋值
      //（对只读静态属性赋值会抛 TypeError）。
    });
  }

  /** 武装入站门控：接下来的 n 条命令结果帧会被暂存，直到 {@link releaseAck} 显式放行。 */
  const armAckGate = (page, n = 1) => page.evaluate((count) => {
    window.__e2eAckGate ??= { armed: 0, delayed: [] };
    window.__e2eAckGate.armed += count;
  }, n);

  /** 放行已暂存的旧 ACK，返回被放行的 requestId；没有任何暂存帧时返回 null。 */
  const releaseAck = (page) => page.evaluate(() => {
    const gate = window.__e2eAckGate;
    const pending = gate?.delayed?.shift();
    if (!pending) return null;
    const active = [...window.__e2eSockets].reverse().find((record) => {
      try {
        return new URL(record.url).pathname === '/api/v1/ws' && record.socket.readyState === WebSocket.OPEN;
      } catch {
        return false;
      }
    });
    active?.dispatch(pending.data);
    return pending.requestId;
  });

  /** 登录并进入应用；桌面下 nav-toggle 被 CSS 隐藏，因此以资源树按钮为成功标志。 */
  async function login(page) {
    await page.goto(`${serverOrigin}/`);
    await expect(page.getByTestId('login-password')).toBeVisible();
    await page.getByTestId('login-password').fill(password);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 20_000 });
  }

  /** 新增项目：服务机目录 + 显式授权；创建成功后自动展开该项目的 workspace。 */
  async function addProject(page, name, dir) {
    await page.getByTestId('new-project-toggle').click();
    await page.getByTestId('project-name').fill(name);
    await page.getByTestId('project-root').fill(dir);
    await expect(page.getByTestId('project-submit')).toBeDisabled();
    await page.getByTestId('project-authorize').check();
    await expect(page.getByTestId('project-submit')).toBeEnabled();
    await page.getByTestId('project-submit').click();
    // 创建成功后项目自动展开，直接等 workspace 层级出现（不要再去点 project-row，那会把它收起）。
    await expect(page.getByTestId('project-row').filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('project-row').filter({ hasText: name }).locator('../..').getByTestId('workspace-row')).toBeVisible({ timeout: 20_000 });
  }

  /**
   * 新建会话；创建成功后自动展开并选中，因此不再点 session-row。
   *
   * 同一 workspace 可以有多个会话行，所以不能对 `session-row` 断言「唯一可见」；
   * 这里以「行数 +1」和「被选中的那一行就是新增行」为准，返回它的标题与被选中的序号。
   */
  async function createSession(page) {
    const rows = page.getByTestId('session-row');
    const before = await rows.count();
    await page.getByTestId('create-session').click();
    await expect(rows).toHaveCount(before + 1, { timeout: 20_000 });
    await expect(page.getByTestId('session-title')).not.toHaveText('未选择会话', { timeout: 20_000 });
    // 新会话必须是被选中的那一个（aria-current 由产品按当前选中会话设置）。
    const current = page.locator('[data-testid="session-row"][aria-current="true"]');
    await expect(current).toHaveCount(1, { timeout: 20_000 });
    await expect(current).toBeVisible({ timeout: 20_000 });
    // 连接就绪后发送才可用（未选中时 composer 被阻塞）。
    await expect(page.getByTestId('composer-submit')).toBeDisabled();
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 20_000 });
    return {
      title: (await current.locator('.tree-name').innerText()).trim(),
      sessionId: new URL(page.url()).searchParams.get('session'),
    };
  }

  /** 通过受保护的 HTTP API 创建具名会话，供多会话浏览器场景稳定定位。 */
  async function createNamedSession(page, projectName, title) {
    return page.evaluate(async ({ expectedProject, sessionTitle }) => {
      const read = async (path) => {
        const response = await fetch(path);
        if (!response.ok) throw new Error(`GET ${path} failed: ${response.status}`);
        return response.json();
      };
      const { projects } = await read('/api/v1/projects');
      const project = projects.find((item) => item.name === expectedProject);
      if (!project) throw new Error(`Project not found: ${expectedProject}`);
      const { workspaces } = await read(`/api/v1/projects/${encodeURIComponent(project.id)}/workspaces`);
      if (workspaces.length !== 1) throw new Error(`Expected one workspace for ${expectedProject}`);
      const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(workspaces[0].id)}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: sessionTitle }),
      });
      if (!response.ok) throw new Error(`POST session failed: ${response.status}`);
      return (await response.json()).session;
    }, { expectedProject: projectName, sessionTitle: title });
  }

  /** 已保存对话区块（服务端快照）。 */
  const history = (page) => page.locator('section[aria-label="已保存对话"]');
  /** 实时输出区块（WS 增量与本地提交）。 */
  const live = (page) => page.locator('section[aria-label="实时输出"]');

  /**
   * 抽屉焦点循环断言：从「实际初始焦点」出发，验证 Tab 从末尾回到首部、Shift+Tab 从首部回到末尾。
   *
   * 面板内可聚焦元素列表与落点全部取自浏览器真实 `document.activeElement`，
   * 因此右面板只有 1 个控件时同样成立；起点按实际初始焦点决定（不在面板内时先退到第 1 个）。
   */
  async function expectFocusTrap(page, panelSelector) {
    /** 读面板内可聚焦元素个数与当前焦点序号（-1 表示焦点不在面板内）。 */
    const read = () => page.evaluate(([selector, focusable]) => {
      const panel = document.querySelector(selector);
      const items = panel ? [...panel.querySelectorAll(focusable)].filter((element) => element.offsetParent !== null) : [];
      return { count: items.length, index: items.indexOf(document.activeElement) };
    }, [panelSelector, FOCUSABLE]);
    const { count, index: initial } = await read();
    expect(count, `抽屉内应至少有 1 个可聚焦控件：${panelSelector}`).toBeGreaterThan(0);
    expect(initial, '打开后初始焦点应落在抽屉内').toBeGreaterThanOrEqual(0);

    // 走到面板末尾控件（起点就是末尾时不必按键）。
    for (let step = 0; step < count && (await read()).index !== count - 1; step += 1) {
      await page.keyboard.press('Tab');
    }
    expect((await read()).index, 'Tab 应能走到抽屉内末尾控件').toBe(count - 1);
    // 末尾再 Tab：必须回绕到首部控件，而不是离开面板。
    await page.keyboard.press('Tab');
    expect(await read(), 'Tab 越过末尾必须回到抽屉首个控件').toEqual({ count, index: 0 });
    // 首部再 Shift+Tab：必须回绕到末尾控件。
    await page.keyboard.press('Shift+Tab');
    expect(await read(), 'Shift+Tab 越过首部必须回到抽屉末尾控件').toEqual({ count, index: count - 1 });
  }

  test('P0 主流程：登录 -> 授权项目 -> 会话 -> 增量/终态 -> 刷新 -> 断线重连 -> 取消 -> 退出', async ({ page }) => {
    await installSocketProbe(page);
    /** 主框架导航记录：证明关闭产品 WS 没有连带触发 Vite HMR 重载页面。 */
    const navigations = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigations.push(frame.url());
    });

    // 1. 空库启动：错误密码被拒，正确密码登录。
    await page.goto(`${serverOrigin}/`);
    await expect(page.getByTestId('login-password')).toBeVisible();
    await page.getByTestId('login-password').fill('wrong-password');
    await page.getByTestId('login-submit').click();
    await expect(page.getByRole('alert')).toHaveText(/密码不正确/);
    await login(page);

    // 2. 新增项目（显式授权）-> 自动展开 -> 新建会话（自动选中）。
    await addProject(page, 'E2E 项目', repoDir);
    await createSession(page);

    // 3. 纯文本 prompt：本地立即出现提交态，真实 SDK 只调用一次本地 Provider。
    await page.getByTestId('composer-input').fill('hello e2e');
    await expect(page.getByTestId('composer-submit')).toBeEnabled();
    await page.getByTestId('composer-submit').click();
    await expect(live(page)).toContainText('已提交，等待确认');
    await provider.waitFor((state) => state.calls.length === 1, 30_000);
    expect(provider.state.calls[0]).toBe('hello e2e');

    // 4. 增量：以「真实到达的 text delta」为准证明先部分后完整（完整文本本身包含前缀，
    //    所以不能只断言前缀存在）。Provider 每块 120ms，DOM 中间态可观察。
    const fullText = 'E2E-ECHO hello e2e';
    // 4a. DOM 中间态：实时块里必须出现过「非空但不等于完整文本」的助手正文。
    await expect.poll(async () => page.evaluate((full) => {
      const bodies = [...document.querySelectorAll('section[aria-label="实时输出"] .msg.assistant .msg-body')];
      return bodies.some((body) => {
        const text = body.textContent ?? '';
        return text.length > 0 && text !== full && full.startsWith(text);
      });
    }, fullText), { timeout: 30_000 }).toBe(true);

    // 4b. 帧级证据：WS 上确实收到 >=2 个 message.delta，且拼接精确等于完整文本（不靠宽容匹配）。
    await expect.poll(async () => page.evaluate(() => {
      // 只统计产品 WS；Vite HMR 也走 window.WebSocket，但 pathname 是 '/'。
      const isProduct = (record) => {
        try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
      };
      const frames = window.__e2eSockets.filter(isProduct).flatMap((record) => record.frames);
      return frames
        .filter((frame) => frame.dir === 'in')
        .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
        .filter((event) => event?.type === 'message.delta')
        .map((event) => event.payload?.delta ?? '')
        .join('');
    }), { timeout: 30_000 }).toBe(fullText);
    const deltaEvidence = await page.evaluate(() => {
      const isProduct = (record) => {
        try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
      };
      const frames = window.__e2eSockets.filter(isProduct).flatMap((record) => record.frames);
      return frames
        .filter((frame) => frame.dir === 'in')
        .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
        .filter((event) => event?.type === 'message.delta')
        .map((event) => event.payload?.delta ?? '');
    });
    expect(deltaEvidence.length, '真实增量应分多次到达').toBeGreaterThanOrEqual(2);
    expect(deltaEvidence.join(''), '增量拼接必须精确等于完整回复').toBe(fullText);

    // 4c. 终态：实时块输出结束 + 本地消息已完成；输入已清空，故发送按钮此时必然禁用。
    await expect(live(page)).toContainText('输出结束', { timeout: 30_000 });
    await expect(live(page)).toContainText('已完成', { timeout: 30_000 });
    await expect(page.getByTestId('composer-input')).toHaveValue('');
    await expect(page.getByTestId('composer-submit')).toBeDisabled();

    // 5. 刷新历史：已保存对话来自服务端快照，两份来源都保留同一条回复（设计上显式展示）。
    await page.getByTestId('refresh-history').click();
    await expect(history(page)).toContainText('hello e2e', { timeout: 30_000 });
    await expect(history(page)).toContainText('E2E-ECHO hello e2e', { timeout: 30_000 });
    await expect(page.getByTestId('refresh-history')).toBeEnabled({ timeout: 20_000 });

    // 6. 断线重连：真实 WS 连接被主动关闭，观察 reconnecting 证据；服务端 Agent 继续跑完，
    //    重连后补齐文本，且 Provider 不收到重发 Prompt。
    await page.getByTestId('composer-input').fill('E2E_SLOW: reconnect');
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === 2, 20_000);
    await expect(live(page)).toContainText('E2E-SLOW r', { timeout: 20_000 });

    // 断开前先记录「最后实际消费的事件游标」并立即关闭产品 WS：两件事放在同一次 evaluate 内，
    // 避免读取与 close 之间又收到新帧，导致 resume 游标与证据不一致。
    // 只关 pathname '/api/v1/ws'；Vite HMR（'/'）必须保持打开，否则客户端会重载页面并清空探针日志。
    const navCountBeforeClose = navigations.length;
    const beforeClose = await page.evaluate(() => {
      const isProduct = (record) => {
        try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
      };
      const product = window.__e2eSockets.filter(isProduct);
      const frames = product
        .flatMap((record) => record.frames)
        .filter((frame) => frame.dir === 'in')
        .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
        .filter((frame) => frame !== null);
      // 游标 epoch 来自 stream.subscribe / stream.resume 的 ACK data，普通事件 payload 不带 epoch。
      const ack = frames
        .filter((frame) => frame.ok === true && frame.data
          && typeof frame.data.sessionId === 'string' && typeof frame.data.epoch === 'string')
        .at(-1);
      const sessionId = ack?.data.sessionId;
      // 服务端事件序号单调递增，最后一条即本连接已消费到的位置。
      const events = frames
        .filter((frame) => typeof frame.sequence === 'number' && frame.type !== 'runtime.snapshot')
        .filter((frame) => sessionId === undefined || frame.sessionId === sessionId);
      const open = product.filter((record) => record.socket.readyState === 1);
      for (const record of open) record.socket.close();
      return {
        cursor: events.length > 0 && ack
          ? { sequence: events.at(-1).sequence, epoch: ack.data.epoch }
          : null,
        closedIds: open.map((record) => record.id),
        productUrls: product.map((record) => record.url),
      };
    });
    const cursorBeforeClose = beforeClose.cursor;
    const closedIds = beforeClose.closedIds;
    expect(beforeClose.productUrls.length, '探针应记录到产品 WS').toBeGreaterThan(0);
    expect(beforeClose.productUrls.every((url) => new URL(url).pathname === '/api/v1/ws'), '产品 WS 必须能按 pathname 识别').toBe(true);
    expect(cursorBeforeClose, '断开前应已消费到真实事件并拿到 ACK 纪元').not.toBeNull();
    expect(Number.isSafeInteger(cursorBeforeClose.sequence), '断开前游标必须是整数序号').toBe(true);
    expect(typeof cursorBeforeClose.epoch, 'epoch 必须来自订阅 ACK').toBe('string');
    expect(closedIds.length, '应关闭至少一条已建立的产品 WS').toBeGreaterThan(0);
    // 真实 close 事件已写入连接日志（不是只改了 UI 状态）。
    await expect.poll(() => page.evaluate((ids) => ids.every((id) => window.__e2eSocketLog
      .some((entry) => entry.id === id && entry.at === 'close')), closedIds)).toBe(true);

    // 服务端执行独立于连接：Provider 侧应继续写完这一轮。
    await provider.waitFor((state) => state.completed === 2, 30_000);

    // 重连：产品连接必须出现新 open，且页面不得发生导航（HMR 未被关闭）。
    await expect.poll(() => page.evaluate(() => {
      const isProduct = (record) => {
        try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
      };
      const productIds = new Set(window.__e2eSockets.filter(isProduct).map((record) => record.id));
      return window.__e2eSocketLog.filter((entry) => entry.at === 'open' && productIds.has(entry.id)).length;
    })).toBeGreaterThan(closedIds.length);
    expect(navigations.length, '关闭产品 WS 不得触发页面重载（HMR 保持打开）').toBe(navCountBeforeClose);

    // 新连接上必须发过 stream.resume（携带游标），证明补齐走的是重放而不是另起一轮。
    const resumeEvidence = await page.evaluate((closed) => {
      const closedSet = new Set(closed);
      const isProduct = (record) => {
        try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
      };
      const newer = window.__e2eSockets.filter((record) => isProduct(record) && !closedSet.has(record.id));
      const commands = newer.flatMap((record) => record.frames
        .filter((frame) => frame.dir === 'out')
        .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
        .filter((command) => command !== null));
      return {
        resume: commands.filter((command) => command.type === 'stream.resume').map((command) => ({
          lastSequence: command.payload?.lastSequence,
          epoch: command.payload?.epoch,
        })),
        reprompt: commands.filter((command) => command.type === 'agent.prompt').length,
      };
    }, closedIds);
    expect(resumeEvidence.resume.length, '重连必须发送 stream.resume 补齐事件').toBeGreaterThan(0);
    // 游标必须是从断开前实际位置续传：整数且等于断线前最后消费的 sequence，epoch 与 ACK 一致。
    for (const command of resumeEvidence.resume) {
      expect(Number.isSafeInteger(command.lastSequence), `resume.lastSequence 必须是整数：${command.lastSequence}`).toBe(true);
      expect(command.lastSequence, 'resume 必须从断开前最后消费的位置续传').toBe(cursorBeforeClose.sequence);
      expect(command.epoch, 'resume 的 epoch 必须与订阅 ACK 一致').toBe(cursorBeforeClose.epoch);
    }
    expect(resumeEvidence.reprompt, '重连不得重发 agent.prompt').toBe(0);

    // 文本补齐 + 状态回到已连接，且调用次数没有增加（未重发 Prompt）。
    await expect(live(page)).toContainText('E2E-SLOW reconnect', { timeout: 40_000 });
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 40_000 });
    expect(provider.state.calls.length, '重连不应重发 Prompt').toBe(2);

    // 7. 取消：慢速执行中点中止，Provider 连接被真正断开，界面收敛为已中止。
    const beforeAbortCalls = provider.state.calls.length;
    await page.getByTestId('composer-input').fill('E2E_SLOW: cancel');
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === beforeAbortCalls + 1, 20_000);
    await expect(page.getByTestId('composer-abort')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('composer-abort').click();
    await provider.waitFor((state) => state.aborted >= 1, 20_000);
    await expect(live(page)).toContainText('已中止', { timeout: 20_000 });
    expect(provider.state.calls.length, '取消不应产生新请求').toBe(beforeAbortCalls + 1);

    // 8. 刷新页面：会话仍在（服务端持久化 + 浏览器恢复），历史文本可重新读到。
    await page.reload();
    await expect(page.getByTestId('session-row')).toBeVisible({ timeout: 20_000 });
    await expect(history(page)).toContainText('hello e2e', { timeout: 30_000 });

    // 9. 退出登录：认证 cookie 清除，本地仅保留主题偏好。
    await page.getByTestId('logout').click();
    await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 20_000 });
    expect(await page.context().cookies()).toEqual([]);
    const storage = await page.evaluate(() => ({
      local: Object.fromEntries(Object.entries(localStorage)),
      session: Object.keys(sessionStorage).length,
    }));
    expect(storage).toEqual({ local: { 'pi-workspace-theme': 'dark' }, session: 0 });
  });

  test('P1 资源管理与呈现：改名、搜索排序、主题持久化和安全 Markdown', async ({ page }) => {
    await login(page);
    await addProject(page, 'P1 Zulu', repoDirP1);
    await createSession(page);

    page.once('dialog', (dialog) => dialog.accept('P1 Alpha'));
    await page.getByTestId('project-row').filter({ hasText: 'P1 Zulu' })
      .locator('..').getByRole('button', { name: '重命名' }).click();
    await expect(page.getByTestId('project-row').filter({ hasText: 'P1 Alpha' })).toBeVisible();

    page.once('dialog', (dialog) => dialog.accept('P1 Session Alpha'));
    await page.locator('.session-group').filter({ has: page.locator('[aria-current="true"]') })
      .getByRole('button', { name: '重命名' }).click();
    await expect(page.getByTestId('session-title')).toHaveText('P1 Session Alpha');

    await addProject(page, 'P1 Beta', repoDirP1Second);
    const search = page.getByTestId('resource-search');
    await page.keyboard.press('Control+k');
    await expect(search).toBeFocused();
    await search.fill('P1');
    await expect(page.getByTestId('project-row')).toHaveCount(2, { timeout: 20_000 });
    await page.getByTestId('resource-sort').selectOption('name');
    await expect.poll(() => page.getByTestId('project-row').allTextContents()).toEqual(['▾P1 Alpha', '▾P1 Beta']);

    await search.fill('P1 Session Alpha');
    const sessionRow = page.getByTestId('session-row').filter({ hasText: 'P1 Session Alpha' });
    await expect(sessionRow).toBeVisible({ timeout: 20_000 });
    await sessionRow.click();
    await expect(page.getByTestId('session-title')).toHaveText('P1 Session Alpha');

    await page.getByTestId('theme-toggle').click();
    await expect.poll(() => page.locator('html').getAttribute('data-theme')).toBe('light');
    await page.reload();
    await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    const callsBefore = provider.state.calls.length;
    const prompt = 'P1 markdown **bold**\n\n```js\nconst answer = 42;\n```\n\n<script>window.p1Injected = true</script>\n\n[unsafe](javascript:alert(1))\n\n![外部图片](https://example.invalid/p1.png)';
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBefore + 1, 20_000);
    await expect(live(page).locator('.msg-body strong')).toContainText('bold', { timeout: 20_000 });
    await expect(live(page).locator('.msg-body pre code')).toContainText('const answer = 42;', { timeout: 20_000 });
    await expect(live(page).locator('.msg.assistant .markdown-image-alt')).toContainText('外部图片');
    await expect(live(page).locator('.msg.assistant img')).toHaveCount(0);
    await expect(live(page).locator('.msg.assistant a')).not.toHaveAttribute('href', /javascript:/i);
    expect(await page.evaluate(() => window.p1Injected)).toBeUndefined();

    await page.setViewportSize({ width: 390, height: 600 });
    await page.keyboard.press('Control+k');
    await expect(search).toBeFocused();
    await page.keyboard.press('Control+k');
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.tree')).not.toHaveClass(/\bopen\b/);
    await page.getByTestId('composer-input').focus();
    await expect(page.getByTestId('composer-input')).toBeInViewport();
  });

  test('视觉审查：桌面深色/浅色、移动抽屉（截图供独立审查）', async ({ page }) => {
    await login(page);
    // 用独立目录建项目，避免与主流程的项目路径唯一约束冲突。
    await addProject(page, '视觉项目', repoDirAlt);
    await createSession(page);

    const darkShot = join(SHOT_DIR, 'desktop-dark.png');
    await page.screenshot({ path: darkShot });
    console.log(`SCREENSHOT dark=${darkShot}`);

    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    const lightShot = join(SHOT_DIR, 'desktop-light.png');
    await page.screenshot({ path: lightShot });
    console.log(`SCREENSHOT light=${lightShot}`);

    // 移动：切换窄屏后 nav-toggle 才可见（桌面下被 CSS 隐藏）。
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('nav-toggle')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, '移动页面不应出现横向溢出').toBeLessThanOrEqual(1);

    // 抽屉：打开时焦点进入面板，Escape 可关，关闭后焦点回到触发按钮。
    await page.getByTestId('nav-toggle').click();
    await expect(page.getByLabel('关闭导航')).toBeVisible();
    await expect(page.locator('.tree')).toHaveClass(/open/);
    // 160ms 滑入动画期间 transform 仍为负值；必须等计算样式稳定为 none 再截图，
    // 并直接读 rect 证明左边界没有留在屏幕外，而不是靠裁图掩盖。
    await expect(page.locator('.tree')).toHaveCSS('transform', 'none');
    const drawerRect = await page.locator('.tree').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, width: rect.width, right: rect.right, viewport: window.innerWidth };
    });
    expect(drawerRect.x, '抽屉终态左边界不得为负').toBeGreaterThanOrEqual(0);
    expect(drawerRect.width, '抽屉宽度应为 min(84vw, 300px)').toBeCloseTo(Math.min(390 * 0.84, 300), 0);
    expect(drawerRect.right, '抽屉终态不得超出视口').toBeLessThanOrEqual(drawerRect.viewport);
    // 打开时背景必须 inert（键盘焦点不会落到背景）。
    await expect(page.locator('main.main')).toHaveAttribute('inert', '');
    const mobileShot = join(SHOT_DIR, 'mobile-drawer.png');
    // animations:'disabled' 会把有限过渡快进到终态，双保险避免截到动画中间帧。
    await page.screenshot({ path: mobileShot, animations: 'disabled' });
    console.log(`SCREENSHOT mobile=${mobileShot}`);

    await page.keyboard.press('Escape');
    await expect(page.getByLabel('关闭导航')).toHaveCount(0);
    await expect(page.locator('.tree')).not.toHaveClass(/open/);
    await expect(page.locator('main.main')).not.toHaveAttribute('inert', '');
    await expect(page.getByTestId('nav-toggle')).toBeFocused();

    // 键盘：抽屉打开时 Tab 焦点留在抽屉面板（背景被 inert）。
    await page.getByTestId('nav-toggle').click();
    await expect(page.locator('.tree')).toHaveCSS('transform', 'none');
    await page.keyboard.press('Tab');
    const focusInDrawer = await page.evaluate(() => {
      const active = document.activeElement;
      return Boolean(active && document.querySelector('.tree')?.contains(active));
    });
    expect(focusInDrawer, 'Tab 焦点应留在抽屉面板内').toBe(true);
    // 左抽屉焦点循环：末尾 Tab 回首部，首部 Shift+Tab 回末尾。
    await expectFocusTrap(page, 'aside.tree');
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('关闭导航')).toHaveCount(0);

    // 会话信息面板：窄屏下用 inspector-toggle 打开，底部面板有「关闭」。
    await page.getByTestId('inspector-toggle').click();
    await expect(page.locator('.inspector.open')).toBeVisible();
    // 打开后焦点必须进入面板、背景 inert，Tab 不得落到背景。
    const focusInInspectorOnOpen = await page.evaluate(
      () => Boolean(document.querySelector('.inspector.open')?.contains(document.activeElement)),
    );
    expect(focusInInspectorOnOpen, '打开信息面板后焦点应进入面板').toBe(true);
    await expect(page.locator('main.main')).toHaveAttribute('inert', '');
    const inspectorRect = await page.locator('.inspector.open').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, right: rect.right, height: rect.height, viewport: window.innerWidth };
    });
    expect(inspectorRect.x, '信息面板不得超出左边界').toBeGreaterThanOrEqual(0);
    expect(inspectorRect.right, '信息面板不得超出右边界').toBeLessThanOrEqual(inspectorRect.viewport);
    expect(inspectorRect.height, '信息面板应有实际高度').toBeGreaterThan(0);
    await page.keyboard.press('Tab');
    const focusInInspector = await page.evaluate(
      () => Boolean(document.querySelector('.inspector.open')?.contains(document.activeElement)),
    );
    expect(focusInInspector, 'Tab 焦点应留在信息面板内').toBe(true);
    // 右面板只有「关闭」一个控件：仍必须形成首尾互绕的循环。
    await expectFocusTrap(page, 'aside.inspector');
    await page.keyboard.press('Escape');
    await expect(page.locator('.inspector.open')).toHaveCount(0);
    await expect(page.locator('main.main')).not.toHaveAttribute('inert', '');
    await expect(page.getByTestId('inspector-toggle')).toBeFocused();
  });

  /**
   * 深链恢复 + 资源树列表响应延迟：恢复必须等真实响应后再定位会话，
   * 期间不得清空 URL、不得误报「不在授权资源」；完成后资源树/URL/历史都完整。
   */
  test('恢复延迟：深链恢复等列表响应，不清 URL、不抢选择、资源树完整', async ({ page }) => {
    /**
     * 产品树行只暴露标题（新建会话一律 "New session"），所以用「会话内容」作为身份：
     * A 会话的 Prompt 带 `DEEP-A-<随机>`，模型回复会原样回显该标记；B 会话带 `DEEP-B-<随机>`。
     * 恢复完成后，选中行的会话快照里必须能找到 A 标记，证明选中的正是深链指向的那一个会话。
     */
    const seedA = `DEEP-A-${randomBytes(4).toString('hex')}`;
    const seedB = `DEEP-B-${randomBytes(4).toString('hex')}`;

    await login(page);
    await addProject(page, '恢复项目', repoDirRestore);
    // 会话 A：产品按钮创建并自动选中，是深链目标。
    await createSession(page);
    const callsBeforeA = provider.state.calls.length;
    await page.getByTestId('composer-input').fill(`restore seed ${seedA}`);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBeforeA + 1, 30_000);
    await expect(live(page)).toContainText(`E2E-ECHO restore seed ${seedA}`, { timeout: 30_000 });
    await expect(live(page)).toContainText('已完成', { timeout: 30_000 });
    // A 的深链在 goto 之前就记录，重载后不再拿「跳转之后的 URL」自证。
    const deepLink = new URL(page.url());
    const wanted = deepLink.searchParams.get('session');
    expect(wanted, '创建会话后 URL 必须带 session 深链').toBeTruthy();

    // 会话 B：第二个真实会话，让「恢复期间被自动选中」这件事可观察。
    await createSession(page);
    const callsBeforeB = provider.state.calls.length;
    await page.getByTestId('composer-input').fill(`restore second ${seedB}`);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBeforeB + 1, 30_000);
    await expect(live(page)).toContainText(`E2E-ECHO restore second ${seedB}`, { timeout: 30_000 });

    // 人为延迟资源树列表响应，制造「恢复请求先发出、列表后返回」的竞态窗口。
    const delayMs = 700;
    const listPaths = [
      /^\/api\/v1\/projects$/,
      /^\/api\/v1\/projects\/[^/]+\/workspaces$/,
      /^\/api\/v1\/workspaces\/[^/]+\/sessions$/,
    ];
    let delayed = 0;
    await page.route('**/api/v1/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (route.request().method() === 'GET' && listPaths.some((pattern) => pattern.test(pathname))) {
        delayed += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      await route.continue();
    });

    await page.goto(deepLink.href);
    // 列表尚未返回时，深链参数必须原样保留，不能提前清空。
    expect(new URL(page.url()).searchParams.get('session')).toBe(wanted);

    await expect(page.getByTestId('project-row').filter({ hasText: '恢复项目' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('workspace-row')).toBeVisible({ timeout: 30_000 });
    // 两个会话都在树上：抢选择场景真实存在，而不是只有一个候选。
    await expect(page.getByTestId('session-row')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('[data-testid="session-row"][aria-current="true"]')).toBeVisible({ timeout: 30_000 });
    expect(delayed, '恢复流程应实际经过被延迟的列表请求').toBeGreaterThan(0);

    // 恢复完成后：URL 深链不变、未误报清除。
    expect(new URL(page.url()).searchParams.get('session')).toBe(wanted);
    await expect(page.getByText(/上次打开的会话不在当前授权资源中/)).toHaveCount(0);

    /**
     * 身份证据只认「URL 里的 wanted + 每个会话独有的历史 seed」，不拿树上的 DOM 序号去和并发
     * 返回的会话列表按位置对齐（两者排序各自独立，位置对不上就变成自证）。
     *
     * 1) UI：选中行的会话快照必须带 A 标记、不带 B 标记；
     * 2) API：直接按 URL 里的 wanted 回读快照，正文同样只含 A 标记。
     * 两条都指向同一个 wanted，说明恢复落到深链指向的那一个，而不是后建的 B。
     */
    const selectedSnapshot = await page.evaluate(async () => {
      const row = document.querySelector('[data-testid="session-row"][aria-current="true"]');
      if (!row) return null;
      const tree = await fetch('/api/v1/projects').then((response) => response.json());
      const { workspaces } = await fetch(`/api/v1/projects/${encodeURIComponent(tree.projects[0].id)}/workspaces`)
        .then((response) => response.json());
      const { sessions } = await fetch(`/api/v1/workspaces/${encodeURIComponent(workspaces[0].id)}/sessions`)
        .then((response) => response.json());
      return sessions.map((item) => item.id);
    });
    expect(selectedSnapshot, '应能读到会话索引').not.toBeNull();
    expect(selectedSnapshot.length, '两个会话都应出现在索引里').toBe(2);

    // 直接按深链 identity 回读：不经过任何 DOM 位置信息。
    const snapshotOfWanted = await page.evaluate(async (sessionId) => {
      const response = await fetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot?limit=50`);
      if (!response.ok) return null;
      return response.json();
    }, wanted);
    expect(snapshotOfWanted?.session?.id, '按深链 identity 回读到的会话必须就是 wanted').toBe(wanted);
    const wantedText = JSON.stringify(snapshotOfWanted?.messages ?? []);
    expect(wantedText, '深链会话的历史必须带 A 标记').toContain(seedA);
    expect(wantedText, '深链会话的历史不得混入 B 标记').not.toContain(seedB);

    // UI 证据：当前选中行确实对应 wanted —— 选中行的快照请求由产品自己发起，
    // 这里改为断言历史区展示的唯一内容与 wanted 的历史一致（含 A、不含 B）。
    await expect(page.locator('[data-testid="session-row"][aria-current="true"]')).toHaveCount(1);
    expect(new URL(page.url()).searchParams.get('session'), '选中后 URL 仍是深链 wanted').toBe(wanted);

    await expect(history(page)).toContainText(`E2E-ECHO restore seed ${seedA}`, { timeout: 30_000 });
    await expect(history(page)).not.toContainText(seedB);
    await expect(page.getByTestId('refresh-history')).toBeEnabled({ timeout: 20_000 });
  });

  /** 读本次页面上所有产品 WS 发出的命令帧。 */
  const commands = (page) => page.evaluate(() => {
    const isProduct = (record) => {
      try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
    };
    return window.__e2eSockets.filter(isProduct).flatMap((record) => record.frames
      .filter((frame) => frame.dir === 'out')
      .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
      .filter((command) => command !== null));
  });

  /**
   * 运行中指令（Steer / Follow-up）真实消费 + 模式保持 + 晚 ACK 隔离。
   *
   * 证据全部来自真实链路：浏览器 WS 命令帧 → 真实服务端 → 真实 Pi SDK → 假 Provider。
   * 「被消费」以 Provider 收到的真实模型请求里的消息为准（`state.all` 是每次请求的完整 messages），
   * 不看 ACK 文案、也不看 SSE 输出的回声——回声只能说明模型回答里出现了该文本。
   *
   * 运行时长由 Provider 门控决定（closeGate/openGate），不用超长文本 + sleep。
   */
  test('运行中指令：真实注入被模型消费、模式保持到切会话、晚 ACK 不清新 pending', async ({ page }) => {
    await installSocketProbe(page);
    await login(page);
    await addProject(page, '队列项目', repoDirQueue);
    const sessionTitleA = `Queue A ${randomBytes(3).toString('hex')}`;
    const createdA = await createNamedSession(page, '队列项目', sessionTitleA);
    const sessionA = createdA.id;
    const deepLinkA = new URL(serverOrigin);
    deepLinkA.searchParams.set('session', sessionA);
    await page.goto(deepLinkA.toString());
    await expect(page.getByTestId('session-title')).toHaveText(sessionTitleA, { timeout: 20_000 });
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 20_000 });
    expect(sessionA, '会话 A 应有 session 深链').toBeTruthy();

    const steerText = `STEER-${randomBytes(3).toString('hex')}`;
    const followUpText = `FOLLOWUP-${randomBytes(3).toString('hex')}`;
    // Prompt 只含运行标记，队列标记只从真实 Steer/Follow-up 输入进入。
    const runA = `QUEUEA-${randomBytes(3).toString('hex')}`;

    // 1. 关掉 Provider 门控后再提交：第一轮运行会稳定停在分块之间，不会自己跑完。
    provider.closeGate();
    const callsBeforeRun = provider.state.calls.length;
    const completedBeforeRun = provider.state.completed;
    await page.getByTestId('composer-input').fill(`E2E_SLOW: ${runA}`);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBeforeRun + 1, 30_000);
    // 真实运行状态到达前端后，队列模式才可用。
    await expect(page.getByTestId('composer-mode').locator('option[value="steer"]')).toBeEnabled({ timeout: 20_000 });

    // 2. Steer：拦截旧 ACK，保持 A 上的请求 pending 后再切到 B。
    await armAckGate(page, 1);
    await page.getByTestId('composer-mode').selectOption('steer');
    await expect(page.getByTestId('composer-submit')).toHaveText('发送调整本轮（Steer）');
    await page.getByTestId('composer-input').fill(steerText);
    await page.getByTestId('composer-submit').click();
    await expect(page.getByTestId('composer-submit')).toHaveText('提交中…', { timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => window.__e2eAckGate.delayed.length), {
      timeout: 20_000,
    }).toBe(1);

    // 提交后模式保持所选：产品只在切会话时回到 Prompt。
    await expect(page.getByTestId('composer-mode')).toHaveValue('steer', { timeout: 20_000 });

    const steerFrames = (await commands(page)).filter((command) => command.type === 'agent.steer');
    expect(steerFrames.length, '应只发出一次 agent.steer').toBe(1);
    // 协议形状：sessionId 在信封顶层，payload 只有 text。
    expect(steerFrames[0].sessionId, 'queue 命令的 sessionId 在信封顶层').toBe(sessionA);
    expect(steerFrames[0].payload, 'payload 只带 text').toEqual({ text: steerText });
    const steerRequestId = steerFrames[0].requestId;
    expect(typeof steerRequestId, '命令必须带 requestId').toBe('string');
    const delayedRequestId = await page.evaluate(() => window.__e2eAckGate.delayed[0]?.requestId);
    expect(delayedRequestId, '被拦截的 ACK 必须属于本次 Steer').toBe(steerRequestId);

    // 3. 新建具名会话 B 并刷新资源树，再切换过去。
    const sessionTitleB = `Queue B ${randomBytes(3).toString('hex')}`;
    const createdB = await createNamedSession(page, '队列项目', sessionTitleB);
    const sessionB = createdB.id;
    expect(sessionB, '会话 B 必须是另一个会话').not.toBe(sessionA);
    await page.getByTestId('workspace-row').click();
    await page.getByTestId('workspace-row').click();
    await expect(page.getByTestId('session-row').filter({ hasText: sessionTitleB })).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('session-row').filter({ hasText: sessionTitleB }).click();
    await expect(page.getByTestId('session-title')).toHaveText(sessionTitleB, { timeout: 20_000 });
    await expect(page.getByTestId('composer-mode')).toHaveValue('prompt', { timeout: 20_000 });
    await expect(page.getByTestId('composer-mode').locator('option[value="steer"]')).toBeDisabled({ timeout: 20_000 });
    await expect(page.getByTestId('composer-submit')).toHaveText('发送', { timeout: 20_000 });

    // A 切走期间让原运行和 Steer 收敛。切回后的连接若运行状态待确认，先用显式 Prompt 建立新运行。
    provider.openGate();
    await expect.poll(async () => provider.state.all.some((request) => request.includes(steerText)), {
      timeout: 60_000,
    }).toBe(true);
    await provider.waitFor((state) => state.completed >= completedBeforeRun + 2, 60_000);

    // 4. 切回 A：模式随会话切换回 Prompt，旧 pending 已清理。新 Prompt 为后续队列提供正在运行的轮次。
    await expect(page.getByTestId('composer-submit')).not.toHaveText('提交中…');
    await page.getByTestId('session-row').filter({ hasText: sessionTitleA }).click();
    await expect(page.getByTestId('session-title')).toHaveText(sessionTitleA, { timeout: 20_000 });
    await expect(page.getByTestId('composer-mode')).toHaveValue('prompt', { timeout: 20_000 });
    const secondRun = `QUEUEA2-${randomBytes(3).toString('hex')}`;
    provider.closeGate();
    const callsBeforeSecondRun = provider.state.calls.length;
    await page.getByTestId('composer-input').fill(`E2E_SLOW: ${secondRun}`);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBeforeSecondRun + 1, 30_000);
    await expect(page.getByTestId('composer-mode').locator('option[value="followUp"]')).toBeEnabled({ timeout: 20_000 });
    await armAckGate(page, 1);
    await page.getByTestId('composer-mode').selectOption('followUp');
    await page.getByTestId('composer-input').fill(followUpText);
    await page.getByTestId('composer-submit').click();
    // ACK 被挡住：产品确实处于 pending，按钮说明还没拿到确认。
    await expect(page.getByTestId('composer-submit')).toHaveText('提交中…', { timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => window.__e2eAckGate.delayed.length), {
      timeout: 20_000,
    }).toBe(2);

    // 5. 将旧 Steer ACK 交给 A 的当前处理器：过期 requestId 不得清除 Follow-up pending。
    const releasedRequestId = await releaseAck(page);
    expect(releasedRequestId, '先放行的必须是旧 Steer ACK').toBe(steerRequestId);
    await expect(page.getByTestId('composer-submit')).toHaveText('提交中…');
    const followUpFrames = (await commands(page)).filter((command) => command.type === 'agent.followUp');
    expect(followUpFrames).toHaveLength(1);
    const releasedFollowUpId = await releaseAck(page);
    expect(releasedFollowUpId, '第二个 ACK 应对应 Follow-up 命令').toBe(followUpFrames[0].requestId);
    await expect(page.getByTestId('composer-submit')).toHaveText('发送本轮后继续（Follow-up）', { timeout: 20_000 });
    await expect(page.getByTestId('composer-mode')).toHaveValue('followUp', { timeout: 20_000 });
    await expect(page.getByText(/本轮后继续已(排队|交给当前运行处理)/)).toBeVisible();

    // 6. 放行第二轮 Provider：Follow-up 文本作为真实 user 消息进入模型请求（可多轮调用）。
    provider.openGate();
    await expect.poll(async () => provider.state.all.some((request) => request.includes(`${followUpText}`)), {
      timeout: 60_000,
    }).toBe(true);

    // 7. 除了两次显式 Prompt 外，队列命令本身不另发 agent.prompt。
    const prompts = (await commands(page)).filter((command) => command.type === 'agent.prompt');
    expect(prompts.length, '只应有两次明确提交的 agent.prompt').toBe(2);

    // 8. 真实消费：Steer 和 Follow-up 文本均作为 user 消息进入真实模型请求。
    await expect.poll(async () => {
      const all = provider.state.all.join('\n');
      return all.includes(steerText) && all.includes(followUpText);
    }, { timeout: 60_000 }).toBe(true);
    const consumed = provider.state.all.join('\n');
    expect(consumed.split(steerText).length - 1, 'Steer 文本应进入模型请求').toBeGreaterThanOrEqual(1);
    expect(consumed.split(followUpText).length - 1, 'Follow-up 文本应进入模型请求').toBeGreaterThanOrEqual(1);
  });

  /**
   * 真实 SDK 工具事件在浏览器端到端的可验证场景。
   *
   * 生产会话固定 `tools: []`（安全默认），因此这里用隔离且受控的 E2E 配置：
   * - 服务端以 `--import e2e/tools-hook.mjs` + `E2E_TOOLS=probe` 启动，只启用无副作用探针 `e2e_probe`
   *   （回显参数，不读写文件、不起子进程、不访问网络）；其余设置与生产完全一致；
   * - 模型仍指向本地假 Provider（绝不访问外网）；
   * - 假 Provider 回一次真实 OpenAI 风格 `tool_calls`，SDK 执行探针后发第二次请求收尾。
   *
   * 断言都在浏览器侧取证：WS 帧里的 `tool.started` / `tool.completed`、页面工具状态行，
   * 并证明事件确实来自真实 SDK（Provider 收到了探针工具白名单与 tool 结果消息）。
   */
  test('工具事件：真实 SDK 工具调用在页面显示执行中/已完成，且事件经 WS 到达', async ({ page }) => {
    // 用独立 data 目录与原服务并行：重启场景要独占 data 目录，这里不与之共享。
    const toolDataDir = join(root, 'data-tools');
    await mkdir(toolDataDir, { recursive: true });
    const toolPassword = randomBytes(18).toString('base64url');
    await initAdmin(toolDataDir, toolPassword);

    // 端口占号与全局场景一致：先占后释放前端端口，把它作为服务端 Origin；
    // 本场景的服务端只监听自己的临时端口，前端 Vite 监听 Origin 端口并代理过去。
    const frontPort = await freePort();
    const toolOrigin = `http://127.0.0.1:${frontPort}`;
    const toolsServer = await startServer(toolOrigin, 0, ['--import', TOOLS_HOOK], {
      E2E_TOOLS: 'probe',
      E2E_TOOL_PROBE_MARKER: TOOL_PROBE_MARKER,
    }, { PI_WORKSPACE_DATA_DIR: toolDataDir });
    // startServer 已把 backendOrigin 更新为本场景服务端地址。
    const toolsBackend = backendOrigin;
    expect(toolsBackend, '本场景服务端应只监听回环').toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const { createServer: createViteServer } = await import(
      pathToFileURL(createRequire(join(WEB_ROOT, 'package.json')).resolve('vite')).href
    );
    const toolsVite = await createViteServer({
      root: WEB_ROOT,
      server: {
        host: '127.0.0.1',
        port: frontPort,
        strictPort: true,
        proxy: { '/api': { target: toolsBackend, ws: true } },
      },
      logLevel: 'error',
    });
    await installToolProbe(toolsVite);
    try {
      await toolsVite.listen();

      await installSocketProbe(page);
      await page.goto(`${toolOrigin}/`);
      await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 20_000 });
      // 页面探针只能由本测试的 Vite 注入，说明当前页面确实连接的是隔离实例。
      expect(await page.evaluate(() => window.__e2eToolProbe), '页面应加载 E2E 工具探针').toBe(TOOL_PROBE_MARKER);
      await page.getByTestId('login-password').fill(toolPassword);
      await page.getByTestId('login-submit').click();
      await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 20_000 });

      await addProject(page, '工具项目', repoDirTools);
      await createSession(page);

      // 触发一次真实的工具调用：模型（本地假 Provider）先回 tool_calls，SDK 执行探针后收尾。
      provider.state.toolRuns += 1;
      await page.getByTestId('composer-input').fill(`${TOOL_MARK} 请调用探针工具`);
      await page.getByTestId('composer-submit').click();

      // 1. 页面工具状态行：出现探针名字，先「执行中」后「已完成」。
      const toolLine = page.getByTestId('tool-line');
      await expect(toolLine).toHaveCount(1, { timeout: 40_000 });
      await expect(toolLine).toContainText('e2e_probe');
      await expect(toolLine).toContainText('已完成', { timeout: 40_000 });
      await expect(live(page)).toContainText(DONE_MARK, { timeout: 40_000 });
      await toolLine.locator('summary').click();
      await expect(toolLine.locator('.tool-detail')).toContainText('服务端已确认工具调用完成。');
      await expect(toolLine.locator('.tool-detail')).not.toContainText('e2e-marker');
      await expect(toolLine.locator('.tool-detail')).not.toContainText('e2e-probe-ok');

      // 2. WS 帧证据：真实到达 tool.started 与 tool.completed，属于同一 toolCallId，且请求 id 一致。
      const frames = await page.evaluate(() => {
        const isProduct = (record) => {
          try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
        };
        return window.__e2eSockets.filter(isProduct)
          .flatMap((record) => record.frames)
          .filter((frame) => frame.dir === 'in')
          .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
          .filter((event) => event !== null && typeof event.type === 'string' && event.type.startsWith('tool.'));
      });
      const started = frames.filter((event) => event.type === 'tool.started');
      const completed = frames.filter((event) => event.type === 'tool.completed');
      expect(started.length, '应收到 tool.started').toBeGreaterThan(0);
      expect(completed.length, '应收到 tool.completed').toBeGreaterThan(0);
      expect(started.at(-1).payload.toolName).toBe('e2e_probe');
      expect(completed.at(-1).payload.toolName).toBe('e2e_probe');
      expect(completed.at(-1).payload.toolCallId).toBe(started.at(-1).payload.toolCallId);
      expect(completed.at(-1).payload.requestId).toBe(started.at(-1).payload.requestId);
      expect(Number.isFinite(completed.at(-1).payload.durationMs), '完成事件应带 SDK 实测耗时').toBe(true);
      // 安全边界：事件里不得出现工具参数或工具结果。
      const serialized = JSON.stringify(frames);
      expect(serialized).not.toContain('e2e-marker');
      expect(serialized).not.toContain('e2e-probe-ok');

      // 3. 真实 SDK 证据：模型请求里确实带着探针白名单，并且第二回合带回了 tool 结果消息。
      expect(provider.state.tools.some((names) => names.includes('e2e_probe')), 'Provider 应收到探针工具白名单').toBe(true);
      expect(provider.state.toolCalls.length, 'Provider 应实际下发过一次工具调用').toBeGreaterThan(0);
      expect(provider.state.all.some((text) => text.includes('tool:')), '第二回合应带回 tool 结果消息').toBe(true);
      expect(provider.state.completed, '工具回合应正常收尾').toBeGreaterThan(0);
    } finally {
      await toolsVite.close().catch(() => {});
      await terminate(toolsServer);
    }
  });

  /**
   * 真正重启服务进程（不是 page.reload）：同一 data 目录、复用原监听端口重启，
   * 验证历史可读、运行中被关停的会话标记 interrupted、且不会自动重发原 Prompt。
   */
  test('服务重启恢复：同 data 重启后历史可读，运行中关停标记 interrupted 且不重发', async ({ page }) => {
    await installSocketProbe(page);
    await login(page);
    await addProject(page, '重启项目', repoDirRestart);
    await createSession(page);

    // 先完成一条真实回复并刷新历史，证明已落库。
    await page.getByTestId('composer-input').fill('restart seed');
    await page.getByTestId('composer-submit').click();
    await expect(live(page)).toContainText('E2E-ECHO restart seed', { timeout: 30_000 });
    await expect(live(page)).toContainText('已完成', { timeout: 30_000 });
    await page.getByTestId('refresh-history').click();
    await expect(history(page)).toContainText('E2E-ECHO restart seed', { timeout: 30_000 });

    // 起一条足够长的慢速运行，在运行中关停服务端。
    const callsBeforeRun = provider.state.calls.length;
    const abortedBefore = provider.state.aborted;
    await page.getByTestId('composer-input').fill(`E2E_SLOW: ${'restart in flight '.repeat(40)}`);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBeforeRun + 1, 20_000);
    await expect(live(page)).toContainText('E2E-SLOW r', { timeout: 20_000 });
    await expect(page.getByTestId('composer-abort')).toBeEnabled({ timeout: 20_000 });

    // 关停前记录深链目标与探针下标：want 必须在 SIGTERM 之前取值，重启后只做对照，
    // 否则「重启后仍停在 wanted」就可能是拿关停后的 URL 自证。
    const wantedBeforeRestart = new URL(page.url()).searchParams.get('session');
    expect(wantedBeforeRestart, '关停前 URL 应带 session 深链').toBeTruthy();

    // SIGTERM 本次 server 并等它真正退出；Provider 的 SSE 连接随之中断，不会产生新请求。
    const restartPort = Number(new URL(backendOrigin).port);
    await terminate(server);
    await provider.waitFor((state) => state.aborted > abortedBefore, 20_000);
    expect(provider.state.calls.length, '关停不应重发 Prompt').toBe(callsBeforeRun + 1);

    // 同一 data 目录、原端口重启：Vite 代理目标不变。
    await startServer(serverOrigin, restartPort);

    // 服务重启后进程内管理员会话已清空，重载页面触发登录态重新检查；URL 深链继续保留。
    await page.reload();
    await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 30_000 });
    // 跨重启对照：URL 仍是关停前那一个 wanted（不重新取值再拿它自证）。
    expect(new URL(page.url()).searchParams.get('session'), '重启后 URL 必须仍是关停前的深链').toBe(wantedBeforeRestart);
    await page.getByTestId('login-password').fill(password);
    await page.getByTestId('login-submit').click();

    // 原 project/workspace/session/历史仍可读，深链自动恢复选中。
    await expect(page.getByTestId('project-row').filter({ hasText: '重启项目' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('workspace-row')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="session-row"][aria-current="true"]')).toBeVisible({ timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get('session'), '恢复后仍停留在关停前的深链').toBe(wantedBeforeRestart);
    // 深链仍指向关停前的 ID，且下方唯一历史 seed 会确认恢复到了同一 Pi Session。
    await expect(history(page)).toContainText('E2E-ECHO restart seed', { timeout: 30_000 });

    // 运行中被关停的会话在启动恢复里标记为 interrupted。
    await expect.poll(() => page.locator('aside[aria-label="会话信息"] .meta').evaluate((meta) => {
      const term = [...meta.querySelectorAll('dt')].find((item) => item.textContent === '服务端状态');
      return term?.nextElementSibling?.textContent ?? null;
    }), { timeout: 30_000 }).toBe('interrupted');

    // 重启后的新连接只做订阅/恢复，不得自动重发 agent.prompt。
    const afterRestart = await page.evaluate(() => {
      const isProduct = (record) => {
        try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
      };
      const commands = window.__e2eSockets.filter(isProduct).flatMap((record) => record.frames
        .filter((frame) => frame.dir === 'out')
        .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
        .filter((command) => command !== null));
      return {
        prompts: commands.filter((command) => command.type === 'agent.prompt').length,
        streams: commands.filter((command) => command.type === 'stream.subscribe' || command.type === 'stream.resume').length,
      };
    });
    expect(afterRestart.streams, '重启后应重新订阅或恢复事件流').toBeGreaterThan(0);
    expect(afterRestart.prompts, '重启不得自动重发 agent.prompt').toBe(0);
    expect(provider.state.calls.length, '重启后 Provider 不应收到新请求').toBe(callsBeforeRun + 1);
  });
});
