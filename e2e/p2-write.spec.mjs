/**
 * P2 写链路浏览器验收：真实 apps/server/src/main.ts 子进程 + 临时 Git 仓库 + 真实 chromium。
 *
 * 覆盖：
 * - 提交（只提交勾选路径，其余暂存内容留在索引）；
 * - 新建 / 切换本地分支；
 * - 工作树创建、列表、两步删除；
 * - 外部修改文件后由 `workspace.changed` 自动刷新面板。
 *
 * 断言以**磁盘与 git 的真实状态**为准，不以外观文案为准：界面说提交成功，
 * 就去 `git log` 里找那条提交；界面说删了工作树，就去磁盘看目录还在不在。
 *
 * 与 p2-readonly.spec.mjs 是两份独立文件：那边的辅助函数全部作用域在其 describe 内，
 * 这里按需最小复制，不为少量用例再抽一层共享模块。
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
const TEMP_PREFIX = 'pi-p2-write-e2e-';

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
      GIT_AUTHOR_NAME: 'P2 E2E',
      GIT_AUTHOR_EMAIL: 'p2@example.com',
      GIT_COMMITTER_NAME: 'P2 E2E',
      GIT_COMMITTER_EMAIL: 'p2@example.com',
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

test.describe('P2 写链路浏览器验收', () => {
  let root;
  let dataDir;
  let server;
  let vite;
  let backendOrigin;
  let frontOrigin;
  let password;
  let serverLog = '';

  const startServer = async (origin) => {
    const child = spawn(process.execPath, [MAIN], {
      env: {
        ...process.env,
        PI_WORKSPACE_PORT: '0',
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

  /** 点选项目下的工作区行，并把 Inspector 打开到「变更」分区。 */
  async function selectWorkspace(page, projectName) {
    const project = page.getByTestId('project-row').filter({ hasText: projectName });
    await project.locator('..').locator('..').getByTestId('workspace-row').first().click();
    await expect(page.getByTestId('inspector-tab-changes')).toBeVisible({ timeout: 20_000 });
  }

  /**
   * 建一个带初始提交与一处未暂存改动的新仓库。
   *
   * @param tag 目录与项目名的后缀，保证每个用例的路径唯一（项目登记要求目录唯一）。
   */
  async function freshRepo(tag) {
    const dir = join(root, `repo-${tag}`);
    await mkdir(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', 'main');
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(dir, 'src', 'b.ts'), 'export const b = 1;\n');
    await writeFile(join(dir, 'README.md'), `# ${tag}\n`);
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', 'seed');
    return dir;
  }

  test('P2 写：提交只提交勾选路径，其余暂存内容留在索引', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await login(page);
    const dir = await freshRepo('commit');
    await addProject(page, 'P2 提交项目', dir);
    await selectWorkspace(page, 'P2 提交项目');

    // 两个文件都有未暂存改动；两处都暂存（保证都在索引里），再勾选其中一个提交。
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 2;\n');
    await writeFile(join(dir, 'src', 'b.ts'), 'export const b = 2;\n');
    await git(dir, 'add', 'src/a.ts', 'src/b.ts');

    const changes = page.getByTestId('git-changes');
    await changes.getByRole('button', { name: '刷新' }).click();
    await expect(changes.getByTestId('git-entry').filter({ hasText: 'src/a.ts' })).toBeVisible({ timeout: 20_000 });

    // 只勾 a.ts（复选框按 aria-label 精确定位，不依赖列表顺序）。
    await page.getByLabel('选择 src/a.ts').check();
    await expect(page.getByLabel('选择 src/a.ts')).toBeChecked();
    await expect(page.getByLabel('选择 src/b.ts')).not.toBeChecked();

    await changes.getByTestId('commit-message').fill('feat: 只提交 a');
    const submit = changes.getByTestId('commit-submit');
    await expect(submit).toBeEnabled();
    await submit.click();

    // 界面确认。
    await expect(changes.getByTestId('commit-feedback')).toContainText('已提交', { timeout: 20_000 });
    await page.screenshot({ path: join(SHOT_DIR, 'p2-write-commit.png') });

    // 真相 1：HEAD 的提交说明就是这条。
    expect((await git(dir, 'log', '-1', '--format=%s')).trim()).toBe('feat: 只提交 a');
    // 真相 2：只有 a.ts 进了这次提交。
    const committed = (await git(dir, 'show', '--name-only', '--format=', 'HEAD')).split('\n').filter(Boolean);
    expect(committed).toEqual(['src/a.ts']);
    // 真相 3：b.ts 仍在索引里（未被顺手带进提交，也没被回滚掉）。
    expect((await git(dir, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean)).toEqual(['src/b.ts']);
  });

  test('P2 写：新建分支与切换分支', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await login(page);
    const dir = await freshRepo('branch');
    await addProject(page, 'P2 分支项目', dir);
    await selectWorkspace(page, 'P2 分支项目');

    const changes = page.getByTestId('git-changes');
    await expect(changes.getByTestId('git-branch')).toHaveText('main', { timeout: 20_000 });

    // 新建分支。
    await changes.getByTestId('branch-name').fill('feat/e2e');
    await changes.getByTestId('branch-create').click();
    await expect(changes.getByTestId('branch-feedback')).toContainText('已创建分支 feat/e2e', { timeout: 20_000 });
    expect((await git(dir, 'branch', '--list', 'feat/e2e')).trim()).toContain('feat/e2e');

    // 切过去：在同一个输入框里填分支名，点「切换到此分支」（不与新建按钮混用）。
    await changes.getByTestId('branch-name').fill('feat/e2e');
    await changes.getByTestId('branch-switch-input').click();
    await expect(changes.getByTestId('branch-feedback')).toContainText('已切换到 feat/e2e', { timeout: 20_000 });

    // 真相：git 里的 HEAD 真的换了；界面刷新后也显示新分支。
    expect((await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()).toBe('feat/e2e');
    await expect(changes.getByTestId('git-branch')).toHaveText('feat/e2e', { timeout: 20_000 });
    // 切完之后输入框内容与当前分支相同，切换按钮应消失（避免重复点击）。
    await expect(changes.getByTestId('branch-switch-input')).toHaveCount(0);
    await page.screenshot({ path: join(SHOT_DIR, 'p2-write-branch.png') });
  });

  test('P2 写：工作树创建、列表与两步删除', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);
    const dir = await freshRepo('worktree');
    await addProject(page, 'P2 工作树项目', dir);
    await selectWorkspace(page, 'P2 工作树项目');

    const panel = page.getByTestId('worktree-panel');
    await expect(panel).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByText('还没有经本应用登记的工作树。')).toBeVisible({ timeout: 20_000 });

    // 创建：分支名不存在时服务端会一并创建分支，目录落点由服务端决定。
    await panel.getByTestId('worktree-branch').fill('feat/wt');
    await panel.getByTestId('worktree-name').fill('wt-e2e');
    await panel.getByTestId('worktree-create').click();
    await expect(panel.getByTestId('worktree-feedback')).toContainText('已创建工作树', { timeout: 30_000 });

    // 真相 1：磁盘上真的有这个工作树目录。
    const worktreeDir = join(dir, '.worktrees', 'wt-e2e');
    expect(await exists(worktreeDir), '工作树目录应真实存在').toBe(true);
    // 真相 2：它是一个 git worktree（有自己的 .git 文件），不是普通空目录。
    expect(await exists(join(worktreeDir, '.git'))).toBe(true);
    // 真相 3：git 自己也认得它。
    expect((await git(dir, 'worktree', 'list')).includes('wt-e2e')).toBe(true);

    // 列表：面板里出现该工作树，且左树出现对应的 Workspace 行。
    await expect(panel.getByTestId('worktree-remove')).toHaveCount(1, { timeout: 20_000 });
    await expect(panel.locator('.worktree-info').filter({ hasText: 'wt-e2e' })).toHaveCount(1);
    await page.screenshot({ path: join(SHOT_DIR, 'p2-write-worktree-created.png') });

    // 两步删除：第一次点击只进入确认态，不发请求。
    await panel.getByTestId('worktree-remove').click();
    const confirm = panel.getByTestId('worktree-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('wt-e2e');
    await expect(confirm).toContainText('不可撤销');
    expect(await exists(worktreeDir), '未确认前目录必须还在').toBe(true);

    await panel.getByTestId('worktree-confirm-remove').click();
    await expect(panel.getByTestId('worktree-feedback')).toContainText('已删除工作树 wt-e2e', { timeout: 30_000 });

    // 真相 4：目录真实消失，git 也不再列出它。
    expect(await exists(worktreeDir), '删除后工作树目录应消失').toBe(false);
    expect((await git(dir, 'worktree', 'list')).includes('wt-e2e')).toBe(false);
    await expect(panel.getByTestId('worktree-remove')).toHaveCount(0, { timeout: 20_000 });
    await page.screenshot({ path: join(SHOT_DIR, 'p2-write-worktree-removed.png') });
  });

  test('P2 监听：外部修改文件后面板自动刷新（不点刷新按钮）', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await login(page);
    const dir = await freshRepo('watch');
    await addProject(page, 'P2 监听项目', dir);
    await selectWorkspace(page, 'P2 监听项目');

    const changes = page.getByTestId('git-changes');
    // 初始状态：工作区干净，没有任何变更条目。
    await expect(changes.getByTestId('git-branch')).toHaveText('main', { timeout: 20_000 });
    await expect(changes.getByTestId('git-entry')).toHaveCount(0, { timeout: 20_000 });

    // 页面外改一个已跟踪文件：应当收到 workspace.changed 并自动重取，全程不点刷新。
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 42;\n');
    await expect(
      changes.getByTestId('git-entry').filter({ hasText: 'src/a.ts' }),
      '外部修改后应自动出现该变更条目',
    ).toHaveCount(1, { timeout: 30_000 });
    await page.screenshot({ path: join(SHOT_DIR, 'p2-write-watch-refresh.png') });

    // 再把它提交掉（同样在页面外）：条目应自动消失，证明刷新是持续推进的。
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', 'external');
    await expect(
      changes.getByTestId('git-entry').filter({ hasText: 'src/a.ts' }),
      '外部提交后条目应自动消失',
    ).toHaveCount(0, { timeout: 30_000 });
  });
});
