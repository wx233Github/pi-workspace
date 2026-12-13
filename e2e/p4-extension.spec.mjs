/**
 * P4 扩展交互浏览器 smoke：真实 apps/server/src/main.ts 子进程 + 真实 Pi SDK + 真实 Chromium。
 *
 * 只把同一 provider 的部署模型经既有 `--import` hook 指向本地假 Provider；扩展、技能与
 * 清单全部来自本次临时数据目录里的应用自有资源（与 apps/server/test/resources-acceptance
 * 同一套夹具形态），不读个人 Pi 配置、不联网、不接触真实凭据。
 *
 * 覆盖一条最小但真实的链路：
 * 1. 390px 且 Inspector 关闭时，扩展的普通 confirm 表单必须真的渲染出来；
 * 2. 确认前 Provider 一个请求都没收到（运行确实被挡住）；
 * 3. 点确认后恢复执行，Provider 收到的真实请求带扩展写入的系统提示标记与本轮 Prompt，
 *    实时输出完成、确认表单消失，且整个过程该 Prompt 只产生一次 Provider 请求；
 * 4. 打开 Inspector 后，部署资源清单真实展示本次配置的技能与扩展。
 *
 * 与 p4-models.spec.mjs 是独立文件：启动/登录/建会话按最小必要复制，不为单个用例抽共享模块。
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
/** 本次临时目录前缀；创建与删除两侧共用。 */
const TEMP_PREFIX = 'pi-p4-extension-e2e-';
/** 假 Provider 占位 Key：只服务本地端点，不接触任何真实凭据。 */
const PLACEHOLDER_KEY = '{{SECRET_extsi0n4}}';
const PROVIDER = 'deepseek';
const MODEL = 'deepseek-flash';
/** 扩展确认表单的固定标题/正文，直接来自本次写入的扩展文件。 */
const CONFIRM_TITLE = 'P4 扩展确认';
const CONFIRM_MESSAGE = '允许本轮继续执行吗？';
/** 扩展确认后追加到系统提示的标记，用于证明确认真的放行了 SDK 运行。 */
const EXTENSION_MARK = 'E2E_EXTENSION_CONFIRMED';
/** 本次写入的技能名与扩展 id，用于断言部署资源清单。 */
const SKILL_NAME = 'acceptance-skill';
const EXTENSION_ID = 'confirm';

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

/** 路径是否存在（不跟随符号链接）。 */
async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test.describe('P4 扩展交互浏览器验收', () => {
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
    const agentDir = join(dataDir, 'pi-agent');
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    // 应用自有资源：一个技能 + 一个扩展；扩展在 before_agent_start 发起普通 confirm。
    const skillDir = join(agentDir, 'skills', SKILL_NAME);
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      `---\nname: ${SKILL_NAME}\ndescription: acceptance fixture skill for P4 resources\n---\n\nACCEPTANCE-SKILL-BODY\n`,
    );
    const extensionsDir = join(agentDir, 'extensions');
    await mkdir(extensionsDir, { recursive: true });
    await writeFile(join(extensionsDir, `${EXTENSION_ID}.ts`), `/**
 * P4 验收扩展：before_agent_start 发起一次普通确认。
 * 未确认时抛出，运行不得继续；确认后只追加一个可断言的系统提示标记。
 */
export default function acceptanceConfirm(pi) {
  pi.on('before_agent_start', async (event, ctx) => {
    const confirmed = await ctx.ui.confirm(${JSON.stringify(CONFIRM_TITLE)}, ${JSON.stringify(CONFIRM_MESSAGE)});
    if (!confirmed) throw new Error('acceptance confirm declined');
    return { systemPrompt: \`\${event.systemPrompt}\\n\\n${EXTENSION_MARK}\` };
  });
}
`);
    await writeFile(
      join(agentDir, 'workspace-resources.json'),
      JSON.stringify({ extensions: [`${EXTENSION_ID}.ts`] }),
    );

    password = randomBytes(18).toString('base64url');
    await initAdmin(dataDir, password);
    provider = await startFakeProvider();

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

  /** 启动真实服务端子进程；部署模型与只读资源目录都只用临时数据目录。 */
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

  /** 新增项目并显式授权。 */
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

  /** 新建会话并等连接就绪，返回会话 id。 */
  async function createSession(page) {
    const before = await page.getByTestId('session-row').count();
    await page.getByTestId('create-session').click();
    await expect(page.getByTestId('session-row')).toHaveCount(before + 1, { timeout: 20_000 });
    await expect(page.getByTestId('session-title')).not.toHaveText('未选择会话', { timeout: 20_000 });
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 20_000 });
    const sessionId = new URL(page.url()).searchParams.get('session');
    expect(sessionId, '新建会话后 URL 应带 session').toBeTruthy();
    return sessionId;
  }

  test('P4 扩展：390px 关闭 Inspector 时确认表单可用，确认真实放行并展示部署资源清单', async ({ page }) => {
    test.setTimeout(180_000);
    await login(page);
    await addProject(page, 'P4 扩展项目', repoDir);
    await createSession(page);

    // 1. 先切到 390px 并确认 Inspector 关闭：确认表单必须能在主列直接使用。
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.locator('.inspector.open').count(), 'Inspector 应默认关闭').toBe(0);

    // 2. 发送 Prompt：扩展的普通确认先出现，此时 Provider 一个请求都没收到。
    const promptText = `P4 extension prompt ${randomBytes(3).toString('hex')}`;
    await page.getByTestId('composer-input').fill(promptText);
    await expect(page.getByTestId('composer-submit')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('composer-submit').click();

    const panel = page.getByTestId('extension-ui');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('extension-ui-title')).toHaveText(CONFIRM_TITLE);
    await expect(page.getByTestId('extension-ui-message')).toHaveText(CONFIRM_MESSAGE);
    expect(provider.state.calls.length, '确认前 Provider 不应收到任何请求').toBe(0);
    // 表单在 390px、Inspector 关闭时必须真实可达（只滚动，不改布局）。
    const submit = page.getByTestId('extension-ui-submit');
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeVisible();
    await expect(submit).toBeInViewport();
    await expect(submit).toBeEnabled();

    // 3. 点确认：同一 Prompt 继续执行，Provider 收到真实请求且带扩展写入的系统提示标记。
    const callsBefore = provider.state.calls.length;
    await submit.click();
    await provider.waitFor((state) => state.calls.length === callsBefore + 1, 30_000);
    const index = provider.state.calls.indexOf(promptText);
    expect(index, 'Provider 应收到本轮 Prompt').toBeGreaterThanOrEqual(0);
    const requestBody = provider.state.all[index];
    expect(requestBody, '确认后系统提示应带扩展标记').toContain(EXTENSION_MARK);
    expect(requestBody, '请求应包含本轮 Prompt 原文').toContain(promptText);

    // 4. 本轮正常收尾，确认表单消失；整个过程该 Prompt 只产生一次 Provider 请求。
    await expect(page.locator('section[aria-label="实时输出"]')).toContainText(`E2E-ECHO ${promptText}`, { timeout: 30_000 });
    await expect(page.locator('section[aria-label="实时输出"]')).toContainText('已完成', { timeout: 30_000 });
    await expect(page.getByTestId('extension-ui')).toHaveCount(0, { timeout: 30_000 });
    expect(provider.state.calls.length, '同一 Prompt 只应产生一次 Provider 请求').toBe(callsBefore + 1);

    // 5. 打开 Inspector：部署资源清单应真实展示本次配置的技能与扩展（只读、不含路径/URL）。
    await page.getByTestId('inspector-toggle').click();
    await expect(page.locator('.inspector.open')).toBeVisible({ timeout: 20_000 });
    const inventory = page.getByTestId('resource-inventory');
    await inventory.scrollIntoViewIfNeeded();
    await expect(inventory).toBeVisible();
    await expect(inventory).not.toContainText('部署方尚未配置');
    await expect(page.getByTestId('resource-group-skill')).toContainText(SKILL_NAME, { timeout: 20_000 });
    await expect(page.getByTestId('resource-group-extension')).toContainText(EXTENSION_ID, { timeout: 20_000 });
    const inventoryText = (await inventory.textContent()) ?? '';
    for (const forbidden of [dataDir, repoDir, 'http://', 'https://', '.ts']) {
      expect(inventoryText.includes(forbidden), `清单不得暴露 ${forbidden}`).toBe(false);
    }
  });
});
