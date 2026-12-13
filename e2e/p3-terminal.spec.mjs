/**
 * P3 Terminal 浏览器验收：真实 apps/server/src/main.ts 子进程 + 真实 node-pty + 真实 chromium。
 *
 * 覆盖：
 * - 从 Inspector「终端」入口连接工作区终端并「新建终端」，终端标签与 xterm 视口出现；
 * - 在 xterm 输入命令，输出经真实 WebSocket → PTY → shell → WebSocket 回到浏览器并进入终端屏幕文本；
 * - 展开面板与缩小视口后 xterm 重排，`stty size` 读到的新行数随之下调（resize 真实到达 PTY）；
 * - 关闭终端后标签消失，随后可以再建一个可用终端。
 *
 * 断言以**终端屏幕文本**（xterm 开启 `screenReaderMode` 后维护的 `.xterm-accessibility-tree`
 * 读屏 DOM 行）与 PTY 自己的 `stty size` 输出为准，不靠截图或外观文案：界面显示「已连接」
 * 不算数，命令真的在 shell 里跑出那一行才算数。
 *
 * 与 p2-write.spec.mjs 是两份独立文件：启动主流程按其最小复制，不为少量用例再抽共享模块。
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const MAIN = join(here, '../apps/server/src/main.ts');
const WEB_ROOT = join(here, '../apps/web');
const SHOT_DIR = join(here, '../test-results/e2e');
const TEMP_PREFIX = 'pi-p3-terminal-e2e-';
/** 输入的验收命令：输出行与回显行不同，避免把 shell 回显误当成执行结果。 */
const READY_COMMAND = "printf 'P3_BROWSER_READY\\n'";
const READY_LINE = 'P3_BROWSER_READY';
/** 再建终端后的探测命令，同样让回显行与输出行不同。 */
const AGAIN_COMMAND = 'echo P3_AGAIN';
const AGAIN_LINE = 'P3_AGAIN';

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

/** 在仓库里执行 git，显式指定身份，避免依赖宿主配置。 */
async function git(cwd, ...args) {
  const { stdout } = await run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'P3 E2E',
      GIT_AUTHOR_EMAIL: 'p3@example.com',
      GIT_COMMITTER_NAME: 'P3 E2E',
      GIT_COMMITTER_EMAIL: 'p3@example.com',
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

test.describe('P3 Terminal 浏览器验收', () => {
  let root;
  let dataDir;
  let server;
  let vite;
  let backendOrigin;
  let frontOrigin;
  let password;
  let serverLog = '';

  test.beforeAll(async () => {
    const tmpRoot = realpathSync(tmpdir());
    root = await mkdtemp(join(tmpRoot, TEMP_PREFIX));
    dataDir = join(root, 'data');
    await mkdir(dataDir, { recursive: true });
    await mkdir(SHOT_DIR, { recursive: true });

    password = randomBytes(18).toString('base64url');
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MAIN, '--init-admin'], {
        env: { ...process.env, PI_WORKSPACE_DATA_DIR: dataDir },
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`初始化管理员失败：${code}`))));
      child.stdin.end(`${password}\n`);
    });

    const frontPort = await freePort();
    frontOrigin = `http://127.0.0.1:${frontPort}`;
    server = spawn(process.execPath, [MAIN], {
      env: {
        ...process.env,
        PI_WORKSPACE_PORT: '0',
        PI_WORKSPACE_ORIGIN: frontOrigin,
        PI_WORKSPACE_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stderr.setEncoding('utf8');
    server.stderr.on('data', (data) => { serverLog = (serverLog + data).slice(-4_096); });
    backendOrigin = await readAddress(server);

    const { createServer: createViteServer } = await import(
      pathToFileURL(createRequire(join(WEB_ROOT, 'package.json')).resolve('vite')).href
    );
    vite = await createViteServer({
      root: WEB_ROOT,
      server: { host: '127.0.0.1', port: frontPort, strictPort: true, proxy: { '/api': { target: backendOrigin, ws: true } } },
      logLevel: 'error',
    });
    await vite.listen();
    expect(backendOrigin.startsWith('http://127.0.0.1:'), '服务端只监听回环').toBe(true);
  });

  test.afterAll(async () => {
    if (vite) await vite.close().catch(() => {});
    await terminate(server);
    if (root) {
      // 删除前核验：canonical 路径未漂移、父目录正是临时根、名带本次前缀。
      const canonical = await realpath(root);
      const parent = await realpath(dirname(canonical));
      const tmpRoot = realpathSync(tmpdir());
      if (parent !== tmpRoot || !canonical.startsWith(join(tmpRoot, TEMP_PREFIX))) {
        throw new Error(`拒绝清理非本次临时目录：${canonical}`);
      }
      await rm(canonical, { recursive: true, force: true });
      // 删除后核对：目录确实已不存在。
      expect(await exists(canonical), '临时目录应已删除').toBe(false);
    }
    if (serverLog.includes('error')) console.log(`--- server stderr ---\n${serverLog.slice(-1_500)}`);
  });

  // 浏览器页面由本文件用例显式关闭；fixture 的再次关闭是幂等的。
  test.afterEach(async ({ page }) => {
    await page.close().catch(() => {});
  });

  /** 登录并停在应用内。 */
  async function login(page) {
    await page.goto(`${frontOrigin}/`);
    await page.getByTestId('login-password').fill(password);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 20_000 });
  }

  /** 登记一个项目（其 primary workspace 即该目录）。 */
  async function addProject(page, name, dir) {
    await page.getByTestId('new-project-toggle').click();
    await page.getByTestId('project-name').fill(name);
    await page.getByTestId('project-root').fill(dir);
    await page.getByTestId('project-authorize').check();
    await page.getByTestId('project-submit').click();
    await expect(page.getByTestId('project-row').filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
  }

  /** 点选项目下的工作区行。 */
  async function selectWorkspace(page, projectName) {
    const project = page.getByTestId('project-row').filter({ hasText: projectName });
    await project.locator('..').locator('..').getByTestId('workspace-row').first().click();
    await expect(page.getByTestId('inspector-tab-changes')).toBeVisible({ timeout: 20_000 });
  }

  /** 建一个带初始提交的临时 Git 仓库。 */
  async function freshRepo(tag) {
    const dir = join(root, `repo-${tag}`);
    await mkdir(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', 'main');
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(dir, 'README.md'), `# ${tag}\n`);
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', 'seed');
    return dir;
  }

  /** 读终端屏幕文本：xterm 的读屏 DOM 逐行给出视口内每行内容。 */
  async function screenRows(panel) {
    const rows = await panel.locator('.xterm-accessibility-tree > div').allTextContents();
    return rows.map((row) => row.trim());
  }

  /** 把焦点放进终端并逐键输入一行命令（走 xterm 的隐藏 textarea，与真人键盘同路径）。 */
  async function typeCommand(page, panel, command) {
    await panel.locator('.xterm-screen').click();
    const focused = await page.evaluate(() => document.activeElement?.className ?? '');
    if (!focused.includes('xterm-helper-textarea')) {
      await panel.locator('.xterm-helper-textarea').evaluate((element) => element.focus());
    }
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  }

  /** 屏幕文本里最后一次 `stty size` 的输出（行 列）；还没有输出时为 null。 */
  async function lastSttySize(panel) {
    const sizes = (await screenRows(panel)).filter((row) => /^\d+ \d+$/.test(row));
    if (sizes.length === 0) return null;
    return sizes[sizes.length - 1].split(' ').map(Number);
  }

  test('P3 终端：新建、真实 PTY 输入输出、resize、关闭与再建', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await login(page);
    const dir = await freshRepo('terminal');
    await addProject(page, 'P3 终端项目', dir);
    await selectWorkspace(page, 'P3 终端项目');

    // Inspector 终端入口 → 面板激活并连上工作区终端 WebSocket。
    await page.getByTestId('inspector-tab-terminal').click();
    const panel = page.getByTestId('terminal-panel');
    await expect(panel).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByRole('status')).toHaveText('已连接', { timeout: 20_000 });
    await expect(panel.getByText('尚无终端。新建终端会在所选工作区启动 Shell。')).toBeVisible();

    // 新建终端：标签出现，xterm 视口与输入 textarea 就位。
    await panel.getByTestId('terminal-create').click();
    await expect(panel.locator('.terminal-tab')).toHaveCount(1, { timeout: 20_000 });
    await expect(panel.locator('.terminal-tab').first()).toContainText('终端 1');
    await expect(panel.locator('.xterm-screen')).toBeVisible({ timeout: 20_000 });
    await expect(panel.locator('.xterm-helper-textarea')).toHaveCount(1);
    // 读屏行数等于终端行数：xterm 已经完成布局与 fit。
    expect((await screenRows(panel)).length).toBeGreaterThan(0);

    // 真实输入 → PTY → shell → 输出回到终端屏幕文本。
    await typeCommand(page, panel, READY_COMMAND);
    await expect.poll(
      async () => (await screenRows(panel)).includes(READY_LINE),
      { timeout: 30_000, message: `终端屏幕文本应出现 ${READY_LINE}` },
    ).toBe(true);
    await page.screenshot({ path: join(SHOT_DIR, 'p3-terminal-ready.png') });

    // resize：展开面板后 PTY 行数应比默认高度更多，再缩小视口行数必须随之下降。
    await panel.getByRole('button', { name: '展开终端面板' }).click();
    await expect(page.locator('.app')).toHaveClass(/terminal-expanded/, { timeout: 10_000 });
    await typeCommand(page, panel, 'stty size');
    await expect.poll(async () => (await lastSttySize(panel))?.[0] ?? null, { timeout: 30_000 }).toBeGreaterThan(0);
    const expandedRows = (await lastSttySize(panel))[0];

    await page.setViewportSize({ width: 1280, height: 600 });
    await typeCommand(page, panel, 'stty size');
    await expect.poll(
      async () => (await lastSttySize(panel))?.[0] ?? null,
      { timeout: 30_000, message: '缩小视口后 PTY 行数应下降' },
    ).toBeLessThan(expandedRows);
    await page.screenshot({ path: join(SHOT_DIR, 'p3-terminal-resized.png') });

    // 关闭终端：标签与 xterm 视口一起消失，回到「尚无终端」。
    await panel.getByRole('button', { name: '关闭终端 1' }).click();
    await expect(panel.locator('.terminal-tab')).toHaveCount(0, { timeout: 20_000 });
    await expect(panel.locator('.xterm-screen')).toHaveCount(0);
    await expect(panel.getByText('尚无终端。新建终端会在所选工作区启动 Shell。')).toBeVisible();

    // 再建一个终端：标签回来，且新 PTY 真的能跑命令。
    await panel.getByTestId('terminal-create').click();
    await expect(panel.locator('.terminal-tab')).toHaveCount(1, { timeout: 20_000 });
    await expect(panel.locator('.xterm-screen')).toBeVisible({ timeout: 20_000 });
    await typeCommand(page, panel, AGAIN_COMMAND);
    await expect.poll(
      async () => (await screenRows(panel)).includes(AGAIN_LINE),
      { timeout: 30_000, message: `再建终端后屏幕文本应出现 ${AGAIN_LINE}` },
    ).toBe(true);
    await page.screenshot({ path: join(SHOT_DIR, 'p3-terminal-reopened.png') });
  });
});
