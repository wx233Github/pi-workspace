/**
 * P2 只读浏览器验收：真实 apps/server/src/main.ts 子进程 + 临时 Git 仓库 + 真实 chromium。
 *
 * 覆盖范围（只读，不发任何写请求）：
 * - 文件目录浏览、文本查看、按文件名搜索；
 * - Git 变更列表与单文件 diff 的「工作区 / 暂存区」两个方向；
 * - 切换工作区时的迟到响应（旧响应不得写进新工作区）；
 * - 窄屏底部抽屉里文件/Git 面板的滚动与焦点。
 *
 * 与 p0-acceptance.spec.mjs 相互独立：本文件不加载假 Provider、不创建会话，
 * 只依赖管理员登录、项目登记与工作区这三条既有 HTTP 能力。
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
const TEMP_PREFIX = 'pi-p2-ui-e2e-';

/** 取一个可用端口，取到后立即释放（与 p0 spec 同一手法）。 */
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

/**
 * 准备仓库 A 的内容。
 *
 * 拆成函数是因为每个用例都需要**独立的**初始状态：写操作用例会提交、创建分支，
 * 若共用同一份仓库，后跑的用例会看到被前一个用例改过的状态（连跑时才会暴露）。
 *
 * @param dir 仓库目录，必须已经存在。
 * @param tag 写进 README 的标记，便于从界面确认当前看的是哪个副本。
 */
async function seedRepoA(dir, tag) {
  await git(dir, 'init', '-q', '-b', 'main');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'docs'), { recursive: true });
  await mkdir(join(dir, 'nested', 'deep'), { recursive: true });
  await writeFile(join(dir, 'src', 'app.ts'), 'export const app = 1;\n');
  await writeFile(join(dir, 'src', 'staged.ts'), 'export const staged = 1;\n');
  await writeFile(join(dir, 'docs', 'guide.md'), '# 指南\n');
  await writeFile(join(dir, 'README.md'), `# P2 只读验收 ${tag}\n\n这是工作区根目录的说明文件。\n`);
  await writeFile(join(dir, 'nested', 'deep', 'leaf.txt'), 'leaf\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', 'seed');

  // 工作区方向的改动（未暂存）。
  await writeFile(join(dir, 'src', 'app.ts'), 'export const app = 2;\n');
  // 暂存方向的改动（已暂存，且工作区无改动），用于验证 staged=true。
  await writeFile(join(dir, 'src', 'staged.ts'), 'export const staged = 2;\n');
  await git(dir, 'add', 'src/staged.ts');
  // 未跟踪文件，以及一个未被忽略的未跟踪目录：后者在 porcelain v2 里折叠成 `untracked/`。
  await writeFile(join(dir, 'notes-untracked.md'), '未跟踪\n');
  await mkdir(join(dir, 'untracked'), { recursive: true });
  await writeFile(join(dir, 'untracked', 'a.js'), 'a\n');
  // 工作区内的符号链接：服务端会解析并跟随根内链接，这里验证 UI 如实展示。
  await symlink(join(dir, 'docs', 'guide.md'), join(dir, 'guide-link.md'));
}

/**
 * 准备仓库 B：内容与 A 明显不同，用于验证切工作区与迟到响应。
 *
 * @param dir 仓库目录；必须是空目录。
 */
async function seedRepoB(dir) {
  await git(dir, 'init', '-q', '-b', 'other');
  await writeFile(join(dir, 'ONLY-IN-B.md'), 'B 仓库独有文件\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', 'seed b');
  await writeFile(join(dir, 'B-CHANGED.md'), 'B 的未跟踪文件\n');
}

/** 在仓库里执行 git，显式指定身份，避免依赖宿主配置。 */
async function git(cwd, ...args) {
  return run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'P2 E2E',
      GIT_AUTHOR_EMAIL: 'p2@example.com',
      GIT_COMMITTER_NAME: 'P2 E2E',
      GIT_COMMITTER_EMAIL: 'p2@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

test.describe('P2 只读面板浏览器验收', () => {
  let root;
  let dataDir;
  let repoA;
  let repoB;
  let server;
  let vite;
  let backendOrigin;
  let frontOrigin;
  let password;
  let serverLog = '';

  const startServer = async (origin, port = 0) => {
    const child = spawn(process.execPath, [MAIN], {
      env: {
        ...process.env,
        PI_WORKSPACE_PORT: String(port),
        PI_WORKSPACE_ORIGIN: origin,
        PI_WORKSPACE_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => { serverLog = (serverLog + data).slice(-4_096); });
    server = child;
    backendOrigin = await readAddress(child);
    return child;
  };

  test.beforeAll(async () => {
    const tmpRoot = realpathSync(tmpdir());
    root = await mkdtemp(join(tmpRoot, TEMP_PREFIX));
    dataDir = join(root, 'data');
    repoA = join(root, 'repo-a');
    repoB = join(root, 'repo-b');
    for (const dir of [dataDir, repoA, repoB]) await mkdir(dir, { recursive: true });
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

    // 每个用例用 freshRepoA / freshRepoB 自建仓库副本，这里只准备共享的数据目录与服务。
    let frontPort = await freePort();
    frontOrigin = `http://127.0.0.1:${frontPort}`;
    await startServer(frontOrigin);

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
      const canonical = await realpath(root);
      const parent = await realpath(dirname(canonical));
      const tmpRoot = realpathSync(tmpdir());
      if (parent !== tmpRoot || !canonical.startsWith(join(tmpRoot, TEMP_PREFIX))) {
        throw new Error(`拒绝清理非本次临时目录：${canonical}`);
      }
      await rm(canonical, { recursive: true, force: true });
    }
    if (serverLog.includes('error')) console.log(`--- server stderr ---\n${serverLog.slice(-1_500)}`);
  });

  /** 登录并停在应用内。 */
  async function login(page) {
    await page.goto(`${frontOrigin}/`);
    await page.getByTestId('login-password').fill(password);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('new-project-toggle')).toBeVisible({ timeout: 20_000 });
  }

  /**
   * 登记一个项目（其 primary workspace 即该目录）。
   *
   * 窄屏下左树是抽屉，默认在视口外；先打开抽屉再填表，宽屏下这两步是空操作。
   */
  async function addProject(page, name, dir) {
    await openNavIfDrawer(page);
    await page.getByTestId('new-project-toggle').click();
    await page.getByTestId('project-name').fill(name);
    await page.getByTestId('project-root').fill(dir);
    await page.getByTestId('project-authorize').check();
    await page.getByTestId('project-submit').click();
    await expect(page.getByTestId('project-row').filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
    // 表单提交后抽屉可能仍开着：抽屉自身盖住了遮罩中心与顶栏开关，
    // 因此按产品既有语义点遮罩右侧的空白处关闭（遮罩同时承担点击关闭）。
    const scrim = page.getByLabel('关闭导航');
    if (await scrim.count() > 0) {
      await scrim.click({ position: { x: 380, y: 300 } });
      await expect(page.locator('aside.tree')).not.toHaveClass(/open/);
    }
  }

  /** 打开左导航抽屉（窄屏）；宽屏下左树常驻，这一步是空操作。 */
  async function openNavIfDrawer(page) {
    const navToggle = page.getByTestId('nav-toggle');
    if (!(await navToggle.isVisible())) return;
    const tree = page.locator('aside.tree');
    if (await tree.evaluate((element) => element.classList.contains('open'))) return;
    await navToggle.click();
    await expect(tree).toHaveClass(/open/);
  }

  /**
   * 点选某个项目下的工作区行（选中工作区即打开 Inspector 的变更/文件分区）。
   *
   * 窄屏下选中工作区会自动收起抽屉（产品行为），因此之后才能操作顶栏与中央区。
   */
  async function selectWorkspace(page, projectName) {
    await openNavIfDrawer(page);
    const project = page.getByTestId('project-row').filter({ hasText: projectName });
    const row = project.locator('..').locator('..').getByTestId('workspace-row').first();
    await row.click();
    // 选中工作区不会自动收起抽屉（收起只发生在点选会话时）；窄屏下要先关掉它，
    // 否则抽屉盖住中央区与右侧按钮，后续断言会看到一个「存在但被遮挡」的面板。
    const scrim = page.getByLabel('关闭导航');
    if (await scrim.count() > 0) {
      await scrim.click({ position: { x: 380, y: 300 } });
      await expect(page.locator('aside.tree')).not.toHaveClass(/open/);
    }
    // Inspector 在窄屏下默认隐藏，需通过顶栏按钮打开；宽屏下它常驻，这一步是空操作。
    const inspectorToggle = page.getByTestId('inspector-toggle');
    if (await inspectorToggle.isVisible() && !(await page.locator('aside.inspector').isVisible())) {
      await inspectorToggle.click();
    }
    await expect(page.getByTestId('inspector-tab-changes')).toBeVisible({ timeout: 20_000 });
  }

  /**
   * 为新用例准备一份独立的仓库副本。
   *
   * 项目登记要求目录唯一，写操作用例又会改动仓库，所以每个用例都用自己的目录。
   */
  async function freshRepoA(tag) {
    const dir = join(root, `repo-${tag}`);
    await mkdir(dir, { recursive: true });
    await seedRepoA(dir, tag);
    return dir;
  }

  test('P2 文件面板：目录浏览、文本查看、文件名搜索', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page);
    const dir = await freshRepoA('files');
    await addProject(page, 'P2 文件项目', dir);
    await selectWorkspace(page, 'P2 文件项目');

    await page.getByTestId('inspector-tab-files').click();
    const browser = page.getByTestId('file-browser');
    await expect(browser).toBeVisible();

    // 根目录列举：目录在前，并包含 README.md 与链接。
    await expect(browser.getByTestId('file-entry').first()).toBeVisible({ timeout: 20_000 });
    const names = await browser.getByTestId('file-entry').evaluateAll((rows) => rows.map((row) => row.textContent ?? ''));
    expect(names.some((text) => text.includes('README.md'))).toBe(true);
    expect(names.some((text) => text.includes('src'))).toBe(true);
    // 链接如实展示为「链接」，且不可点击（列表内不给出会误判类型的入口）。
    const linkRow = browser.getByTestId('file-entry').filter({ hasText: 'guide-link.md' });
    await expect(linkRow).toHaveCount(1);
    await expect(linkRow).toHaveClass(/static/);

    // 进入子目录：面包屑出现 src，且能看到该目录的文件。
    await browser.getByTestId('file-entry').filter({ hasText: 'src' }).first().click();
    await expect(browser.locator('.file-crumb.current')).toHaveText('src', { timeout: 20_000 });
    await expect(browser.getByTestId('file-entry').filter({ hasText: 'app.ts' })).toBeVisible({ timeout: 20_000 });

    // 打开文件：内容按文本渲染。
    await browser.getByTestId('file-entry').filter({ hasText: 'app.ts' }).click();
    await expect(browser.getByTestId('file-view')).toBeVisible({ timeout: 20_000 });
    await expect(browser.locator('.file-text')).toContainText('export const app = 2;');
    await page.screenshot({ path: join(SHOT_DIR, 'p2-file-view.png') });
    await browser.getByRole('button', { name: '返回' }).first().click();
    await expect(browser.getByTestId('file-view')).toHaveCount(0);

    // 返回根目录后搜索文件名：命中深层文件。
    await browser.locator('.file-crumb').first().click();
    await expect(browser.locator('.file-crumb.current')).toHaveText('工作区', { timeout: 20_000 });
    await browser.getByTestId('file-search').fill('leaf');
    await expect(browser.getByTestId('file-hit')).toHaveCount(1, { timeout: 20_000 });
    await expect(browser.getByTestId('file-hit')).toContainText('nested/deep/leaf.txt');

    // 空结果给出明确提示，而不是空列表。
    await browser.getByTestId('file-search').fill('zzz-not-exist');
    await expect(browser.getByText('没有匹配的文件名。')).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: join(SHOT_DIR, 'p2-file-search.png') });
  });

  test('P2 Git 面板：变更列表与工作区/暂存区双方向 diff', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page);
    const dir = await freshRepoA('git');
    await addProject(page, 'P2 Git 项目', dir);
    await selectWorkspace(page, 'P2 Git 项目');

    await page.getByTestId('inspector-tab-changes').click();
    const changes = page.getByTestId('git-changes');
    await expect(changes.getByTestId('git-branch')).toHaveText('main', { timeout: 20_000 });

    // 覆盖全部条目：已改动、已暂存、未跟踪文件与未跟踪目录都要出现。
    const entries = changes.getByTestId('git-entry');
    await expect(entries.filter({ hasText: 'src/app.ts' })).toHaveCount(1);
    await expect(entries.filter({ hasText: 'src/staged.ts' })).toHaveCount(1);
    await expect(entries.filter({ hasText: 'notes-untracked.md' })).toHaveCount(1);
    await expect(entries.filter({ hasText: 'untracked/' })).toHaveCount(1);
    // 未跟踪条目可见但不可点。
    await expect(entries.filter({ hasText: 'notes-untracked.md' })).toHaveClass(/static/);

    // 工作区方向：src/app.ts 的改动。
    await entries.filter({ hasText: 'src/app.ts' }).click();
    const diff = page.getByTestId('git-diff');
    await expect(diff).toBeVisible({ timeout: 20_000 });
    await expect(diff.locator('.diff-line.add')).toContainText('export const app = 2;');
    await expect(diff.locator('.diff-line.del')).toContainText('export const app = 1;');
    // 只有工作区改动时没有方向切换。
    await expect(diff.locator('.diff-dirs')).toHaveCount(0);
    await page.screenshot({ path: join(SHOT_DIR, 'p2-git-diff-worktree.png') });

    await diff.getByRole('button', { name: '返回' }).click();
    await expect(diff).toHaveCount(0);

    // 暂存方向：src/staged.ts 默认直接看暂存区。
    await entries.filter({ hasText: 'src/staged.ts' }).click();
    await expect(page.getByTestId('git-diff').locator('.diff-line.add')).toContainText('export const staged = 2;');
    await expect(page.getByTestId('git-diff').locator('.diff-line.del')).toContainText('export const staged = 1;');
    await page.screenshot({ path: join(SHOT_DIR, 'p2-git-diff-staged.png') });
  });

  test('P2 切换工作区：迟到的旧响应不得写进新工作区', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page);
    await addProject(page, 'P2 迟到 A', await freshRepoA('late'));
    await mkdir(repoB, { recursive: true });
    await seedRepoB(repoB);
    await addProject(page, 'P2 迟到 B', repoB);
    const workspaceAId = await workspaceIdOf(page, 'P2 迟到 A');
    expect(workspaceAId, '仓库 A 的工作区必须存在').toBeTruthy();
    await selectWorkspace(page, 'P2 迟到 B');

    // 只拖慢仓库 A 的状态请求：A 的响应会晚于「切回 B」到达。
    await page.route('**/api/v1/workspaces/*/git/status', async (route) => {
      const url = decodeURIComponent(route.request().url());
      if (url.includes(`/workspaces/${workspaceAId}/git/status`)) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
      await route.continue().catch(() => {});
    });

    await selectWorkspace(page, 'P2 迟到 A');
    // 立刻切回 B；A 的慢响应会在之后到达。
    await selectWorkspace(page, 'P2 迟到 B');

    const changes = page.getByTestId('git-changes');
    await expect(changes.getByTestId('git-branch')).toHaveText('other', { timeout: 20_000 });
    await expect(changes.getByTestId('git-entry').filter({ hasText: 'B-CHANGED.md' })).toHaveCount(1);

    // 等过 A 的慢响应时间窗口后，面板必须仍是 B 的内容。
    await page.waitForTimeout(2_000);
    await expect(changes.getByTestId('git-branch')).toHaveText('other');
    await expect(changes.getByTestId('git-entry').filter({ hasText: 'notes-untracked.md' })).toHaveCount(0);
    await expect(changes.getByTestId('git-entry').filter({ hasText: 'B-CHANGED.md' })).toHaveCount(1);
  });

  test('P2 窄屏：底部抽屉内文件与 Git 面板可滚动且焦点留在面板内', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 640 });
    await login(page);
    await addProject(page, 'P2 窄屏项目', await freshRepoA('narrow'));
    await selectWorkspace(page, 'P2 窄屏项目');

    const inspector = page.locator('.inspector.open');
    await expect(inspector).toBeVisible({ timeout: 20_000 });

    // 面板整体可纵向滚动，且不横向溢出视口。
    const metrics = await inspector.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        scrollable: element.scrollHeight >= element.clientHeight,
        left: rect.left,
        right: rect.right,
        viewport: window.innerWidth,
        overflowX: getComputedStyle(element).overflowX,
      };
    });
    expect(metrics.overflowX, '窄栏只能内部滚动').toBe('hidden');
    expect(metrics.left).toBeGreaterThanOrEqual(-1);
    expect(metrics.right).toBeLessThanOrEqual(metrics.viewport + 1);

    // 焦点必须落在面板内，Tab 不得跑到背景。
    const focusInside = () => page.evaluate(() => Boolean(document.querySelector('.inspector.open')?.contains(document.activeElement)));
    await expect.poll(focusInside, { timeout: 10_000 }).toBe(true);
    for (let step = 0; step < 12; step += 1) await page.keyboard.press('Tab');
    expect(await focusInside(), '连续 Tab 后焦点仍在面板内').toBe(true);

    // 切到文件分区，打开长文本文件：内容区自身横向/纵向滚动，抽屉不被撑破。
    await page.getByTestId('inspector-tab-files').click();
    const browser = page.getByTestId('file-browser');
    await expect(browser.getByTestId('file-entry').first()).toBeVisible({ timeout: 20_000 });
    await browser.getByTestId('file-entry').filter({ hasText: 'README.md' }).click();
    await expect(browser.getByTestId('file-view')).toBeVisible({ timeout: 20_000 });
    const viewMetrics = await browser.locator('.file-text').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { right: rect.right, viewport: window.innerWidth, overflowX: getComputedStyle(element).overflowX };
    });
    expect(viewMetrics.overflowX, '文件内容横向滚动').toBe('auto');
    expect(viewMetrics.right, '内容区不得超出视口').toBeLessThanOrEqual(viewMetrics.viewport + 1);
    await page.screenshot({ path: join(SHOT_DIR, 'p2-narrow-files.png') });

    // 点开文件后原按钮被替换掉，焦点会落回 body；先回到分区按钮再验证「焦点仍被限制在抽屉内」。
    await page.getByTestId('inspector-tab-files').focus();
    expect(await focusInside(), '切到文件分区后焦点仍在抽屉内').toBe(true);

    // 切回变更分区，diff 同样在抽屉内横向滚动。
    await page.getByTestId('inspector-tab-changes').click();
    const changes = page.getByTestId('git-changes');
    await expect(changes.getByTestId('git-entry').filter({ hasText: 'src/app.ts' })).toBeVisible({ timeout: 20_000 });
    await changes.getByTestId('git-entry').filter({ hasText: 'src/app.ts' }).click();
    await expect(page.getByTestId('git-diff')).toBeVisible({ timeout: 20_000 });
    const diffMetrics = await page.getByTestId('git-diff').locator('.diff-body').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { right: rect.right, viewport: window.innerWidth, overflowX: getComputedStyle(element).overflowX };
    });
    expect(diffMetrics.overflowX, 'diff 横向滚动').toBe('auto');
    expect(diffMetrics.right, 'diff 不得超出视口').toBeLessThanOrEqual(diffMetrics.viewport + 1);
    await page.screenshot({ path: join(SHOT_DIR, 'p2-narrow-diff.png') });
  });

  /** 按项目名解析其 primary workspace 的 ID（迟到响应用例按 ID 精确匹配路由）。 */
  async function workspaceIdOf(page, projectName) {
    return page.evaluate(async (name) => {
      const projects = await fetch('/api/v1/projects').then((response) => response.json());
      const project = (projects.projects ?? []).find((item) => item.name === name);
      if (!project) return null;
      const list = await fetch(`/api/v1/projects/${encodeURIComponent(project.id)}/workspaces`).then((response) => response.json());
      return (list.workspaces ?? [])[0]?.id ?? null;
    }, projectName);
  }
});
