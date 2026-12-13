/**
 * P4 模型选择浏览器验收：真实 apps/server/src/main.ts 子进程 + 真实 Pi SDK + 真实 Chromium，
 * 只把同一 provider 下白名单模型的 baseUrl 经 `--import` hook 指向本地假 Provider。
 *
 * 覆盖一条完整链路：
 * 1. 未登录 `GET /api/v1/models` 必须 401；登录后目录只含 SDK 内置白名单字段，且不含 Key/baseUrl；
 * 2. Inspector 的「会话模型」下拉是草稿：只改选择不发命令、不改真实运行模型；
 * 3. 点「应用模型」只发一条 `agent.setModel`，ACK 与可回放 `runtime.updated` 都带真实模型，
 *    `runtime-model` 显示服务端投影而不是草稿；
 * 4. 发 Prompt 后，假 Provider 收到的真实请求体 `body.model` 就是所选模型（不经 WS 改写或状态伪造）；
 * 5. 切回默认模型同样可运行；
 * 6. 运行中控件禁用，且直接发 `agent.setModel` 被后端拒绝；
 * 7. 再选回第二模型后重启同一 server（同 data 目录、同端口），重新登录并发 Prompt，
 *    Provider 的 `body.model` 仍是重启前的选择（Pi 原生 model_change 恢复）；
 * 8. 390px 窄屏 Inspector 内选择控件可见，并输出桌面深浅主题截图。
 *
 * 同一文件额外覆盖会话上下文与累计用量（真实 usage 尾块驱动）：
 * 每轮 Provider 在本轮 assistant 文本后补一个真实 OpenAI 风格 usage 尾块，
 * UI 与可回放 `runtime.updated` 都必须显示 SDK 累加的整会话用量 120 → 240 → 360，
 * 重启同一 data 目录后再跑一轮逼近 480（不是重置），上下文只校验「估算可用」与投影白名单。
 *
 * 末尾再覆盖真实会话分支：从已完成 4 轮的源会话按「第一轮 assistant」条目创建分支，
 * 校验新会话 URL/工作区索引、历史精确截断、分支请求真实上下文与切回/刷新恢复。
 *
 * 与 p0/p3 是独立文件：启动与清理按最小必要复制，不为少量用例抽共享模块。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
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
/** 截图目录；文件名统一 p4-models-*.png。 */
const SHOT_DIR = join(here, '../test-results/e2e');
/** 本次临时目录前缀；创建与删除两侧共用。 */
const TEMP_PREFIX = 'pi-p4-models-e2e-';
/** 假 Provider 占位 Key：只服务本地端点，不接触任何真实凭据。 */
const PLACEHOLDER_KEY = 'p4-models-e2e-marker-key';
const PROVIDER = 'deepseek';
/** 部署默认模型。 */
const DEFAULT_MODEL = 'deepseek-flash';
/** 同 provider 的第二个内置模型（已按 SDK 1.9 内置目录核对存在）。 */
const ALT_MODEL = 'deepseek-v4-pro';
/** UI 下拉取值编码，与产品 `encodeModelValue` 一致。 */
const modelValue = (id) => JSON.stringify([PROVIDER, id]);
const runtimeLabel = (id) => `${PROVIDER} / ${id}`;
/**
 * 每轮假 Provider 回报的真实 usage；SDK 的 openai-completions parser 解析后累加到会话统计。
 *
 * 只在本文件传入，P0/P3 不传时响应内容与语义保持原样。
 */
const ROUND_USAGE = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
/** 第 n 轮后整会话累计用量：input 100n、output 20n、无缓存、total 120n。 */
const cumulativeUsage = (rounds) => ({
  input: 100 * rounds,
  output: 20 * rounds,
  cacheRead: 0,
  cacheWrite: 0,
  total: 120 * rounds,
});
/**
 * 上下文（估算）文案的合法形态。
 *
 * token 数由 SDK 按会话内容估算，测试只校验形态与「非 0」，不预设具体估算值。
 */
const CONTEXT_LABEL = /^(尚未记录|待确认 \/ [\d,]+ tokens|[\d,]+ \/ [\d,]+ tokens(（[\d.]+%）)?)$/;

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

test.describe('P4 模型选择浏览器验收', () => {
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

  /**
   * 启动真实服务端子进程。
   *
   * 首次传 0 由系统选端口；重启恢复场景传上一次实际端口（复用同一代理目标）。
   * 允许名单同时包含默认模型与第二模型，其余模型保持内置 baseUrl（不会被重定向）。
   */
  async function startServer(port) {
    const child = spawn(process.execPath, ['--import', HOOK, MAIN], {
      env: {
        ...process.env,
        PI_WORKSPACE_PORT: String(port),
        PI_WORKSPACE_ORIGIN: frontOrigin,
        PI_WORKSPACE_DATA_DIR: dataDir,
        PI_TEXT_MODEL_PROVIDER: PROVIDER,
        PI_TEXT_MODEL_MODEL: DEFAULT_MODEL,
        PI_TEXT_MODEL_API_KEY: PLACEHOLDER_KEY,
        E2E_PROVIDER_BASE_URL: provider.url,
        E2E_PROVIDER_MODEL_IDS: JSON.stringify([DEFAULT_MODEL, ALT_MODEL]),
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

  // 页面由本文件用例显式关闭；fixture 的再次关闭是幂等的。
  test.afterEach(async ({ page }) => {
    await page.close().catch(() => {});
  });

  /**
   * 在页面加载前包装 WebSocket：记录每条连接的开合与收发帧。
   *
   * 只做观测与「由测试直接发一条命令」，不改产品行为；页面同时有产品 WS
   * （pathname `/api/v1/ws`）与 Vite HMR WS，所有证据只按产品 pathname 过滤。
   */
  async function installSocketProbe(page) {
    await page.addInitScript(() => {
      const Native = window.WebSocket;
      window.__e2eSockets = [];
      let index = 0;
      let frameOrder = 0;
      window.WebSocket = class extends Native {
        constructor(...args) {
          super(...args);
          const id = ++index;
          const record = { id, socket: this, url: String(this.url || args[0] || ''), frames: [] };
          window.__e2eSockets.push(record);
          this.addEventListener('message', (event) => {
            record.frames.push({ order: ++frameOrder, dir: 'in', data: String(event.data) });
          });
          const send = this.send.bind(this);
          this.send = (data) => {
            record.frames.push({ order: ++frameOrder, dir: 'out', data: String(data) });
            return send(data);
          };
        }
      };
    });
  }

  /** 读产品 WS 某一方向的帧并解析 JSON；非 JSON 帧忽略。 */
  const productFrames = (page, direction) => page.evaluate((dir) => {
    const isProduct = (record) => {
      try { return new URL(record.url).pathname === '/api/v1/ws'; } catch { return false; }
    };
    return window.__e2eSockets.filter(isProduct)
      .flatMap((record) => record.frames)
      // Session 与 Workspace 各有连接，合并时按实际观测顺序恢复帧序。
      .sort((left, right) => left.order - right.order)
      .filter((frame) => frame.dir === dir)
      .map((frame) => { try { return JSON.parse(frame.data); } catch { return null; } })
      .filter((frame) => frame !== null);
  }, direction);

  /** 已发出的命令帧。 */
  const commands = (page) => productFrames(page, 'out');
  /** 已收到的入站帧（事件与控制帧混在一起，用 eventId 区分）。 */
  const inbound = (page) => productFrames(page, 'in');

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

  /** 选择模型草稿（只改下拉，不点应用）。 */
  async function chooseDraft(page, modelId) {
    await expect(page.getByTestId('model-select')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('model-select').selectOption({ value: modelValue(modelId) });
    await expect(page.getByTestId('model-select')).toHaveValue(modelValue(modelId));
  }

  /** 等指定类型的命令帧累计到 minCount 条，返回最新一条（同类型可多次出现）。 */
  async function waitCommand(page, type, minCount = 1) {
    await expect.poll(
      async () => (await commands(page)).filter((command) => command.type === type).length,
      { timeout: 20_000, message: `应发出 ${type}` },
    ).toBeGreaterThanOrEqual(minCount);
    return (await commands(page)).filter((command) => command.type === type).at(-1);
  }

  /**
   * 选模型并点应用，等「新增」一条命令后返回它。
   *
   * 命令计数以点击前为基线：本用例先发过一条裸 WS `agent.setModel`，
   * 只按「至少一条」等待会误取旧命令的结果帧。
   */
  async function applyModel(page, modelId) {
    await chooseDraft(page, modelId);
    const apply = page.getByTestId('model-apply');
    await expect(apply).toBeEnabled({ timeout: 20_000 });
    const before = (await commands(page)).filter((command) => command.type === 'agent.setModel').length;
    await apply.click();
    return waitCommand(page, 'agent.setModel', before + 1);
  }

  /** 等某 requestId 的命令结果帧，返回它。 */
  async function waitAck(page, requestId) {
    await expect.poll(
      async () => (await inbound(page)).some((frame) => frame.requestId === requestId && !('eventId' in frame)),
      { timeout: 20_000, message: '应收到该命令的结果帧' },
    ).toBe(true);
    return (await inbound(page)).find((frame) => frame.requestId === requestId && !('eventId' in frame));
  }

  /** 等一条带指定模型投影的 `runtime.updated` 事件。 */
  async function waitRuntimeUpdated(page, modelId) {
    await expect.poll(async () => (await inbound(page)).some((event) => (
      event.type === 'runtime.updated'
      && event.eventId !== undefined
      && event.payload?.runtime?.model?.provider === PROVIDER
      && event.payload?.runtime?.model?.id === modelId
    )), { timeout: 20_000, message: `应收到 ${modelId} 的 runtime.updated` }).toBe(true);
    return (await inbound(page)).find((event) => (
      event.type === 'runtime.updated' && event.payload?.runtime?.model?.id === modelId
    ));
  }

  /** 发送一条 Prompt 并等本轮正常收尾。 */
  async function sendPrompt(page, text) {
    const completedBefore = provider.state.completed;
    const callsBefore = provider.state.calls.length;
    await page.getByTestId('composer-input').fill(text);
    await expect(page.getByTestId('composer-submit')).toBeEnabled();
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBefore + 1, 30_000);
    await expect(page.locator('section[aria-label="实时输出"]')).toContainText(`E2E-ECHO ${text}`, { timeout: 30_000 });
    await expect(page.locator('section[aria-label="实时输出"]')).toContainText('已完成', { timeout: 30_000 });
    await provider.waitFor((state) => state.completed > completedBefore, 30_000);
    // 真实 SDK 请求里该条 Prompt 的 body.model 即本轮实际使用的模型。
    const index = provider.state.calls.indexOf(text);
    expect(index, 'Provider 应收到该条 Prompt').toBeGreaterThanOrEqual(0);
    return provider.state.models[index];
  }

  /** 当前已真实收到的最大 event.sequence：新事件断言以此为基线，旧帧不算命中。 */
  async function receivedSequence(page) {
    const events = (await inbound(page)).filter(
      (frame) => frame.eventId !== undefined && Number.isInteger(frame.sequence),
    );
    return events.reduce((max, frame) => Math.max(max, frame.sequence), 0);
  }

  /**
   * 等一条本轮之后、累计 usage 正好等于期望值的 `runtime.updated`。
   *
   * 只按「sequence 大于发 Prompt 前的最大值」过滤：旧帧即使带相同字段也不算本轮证据。
   * 累计值必须是 SDK 对 Provider usage 尾块的真实累加结果。
   */
  async function waitRuntimeUsage(page, since, expected) {
    const matches = async () => (await inbound(page)).filter((event) => (
      event.type === 'runtime.updated'
      && event.eventId !== undefined
      && event.sequence > since
      && event.payload?.runtime?.usage?.input === expected.input
      && event.payload?.runtime?.usage?.output === expected.output
      && event.payload?.runtime?.usage?.cacheRead === expected.cacheRead
      && event.payload?.runtime?.usage?.cacheWrite === expected.cacheWrite
      && event.payload?.runtime?.usage?.total === expected.total
    ));
    await expect.poll(async () => (await matches()).length > 0, {
      timeout: 20_000,
      message: `应收到累计 ${expected.total} tokens 的 runtime.updated`,
    }).toBe(true);
    return (await matches()).at(-1);
  }

  /**
   * 断言一轮 Prompt 后的真实累计用量：帧投影白名单 + Inspector 文案。
   *
   * 上下文只要求「可用且按估算展示」，不预设 SDK 的估算 token 数。
   */
  async function expectPromptUsage(page, since, rounds) {
    const expected = cumulativeUsage(rounds);
    const frame = await waitRuntimeUsage(page, since, expected);
    const runtime = frame.payload.runtime;

    // 投影只含白名单维度，且不夹带会话文件、原始消息或凭据。
    const allowed = ['model', 'thinkingLevel', 'context', 'usage'];
    expect(Object.keys(runtime).filter((key) => !allowed.includes(key)), '投影不得出现白名单外字段')
      .toEqual([]);
    expect(Object.keys(runtime.usage).sort(), 'usage 只投影白名单标量')
      .toEqual(['cacheRead', 'cacheWrite', 'costUsd', 'input', 'output', 'total'].sort());
    expect(runtime.usage, '累计用量应与本轮真实 usage 累加一致').toMatchObject(expected);
    expect(Number.isFinite(runtime.usage.costUsd) && runtime.usage.costUsd >= 0, 'costUsd 应是非负有限数')
      .toBe(true);
    const context = runtime.context;
    expect(context, '本轮后上下文投影应可用').toBeDefined();
    expect(Number.isInteger(context.contextWindow) && context.contextWindow > 0, 'contextWindow 应为正整数')
      .toBe(true);
    expect(Number.isInteger(context.tokens) && context.tokens > 0, '上下文 token 由 SDK 估算且非 0').toBe(true);
    expect(context.percent === null || (Number.isFinite(context.percent) && context.percent >= 0),
      'percent 只能是 null 或非负数').toBe(true);
    const payloadText = JSON.stringify(frame.payload);
    for (const forbidden of ['sessionFile', 'messages', 'apiKey', 'baseUrl', PLACEHOLDER_KEY]) {
      expect(payloadText.includes(forbidden), `投影不得包含 ${forbidden}`).toBe(false);
    }

    // UI 与帧同源：累计四项、总量、上下文估算与费用都按真实值展示。
    await expect(page.getByTestId('runtime-usage')).toHaveText(
      `输入 ${expected.input} · 输出 ${expected.output} · 缓存读取 0 · 缓存写入 0`,
      { timeout: 20_000 },
    );
    await expect(page.getByTestId('runtime-total-tokens')).toHaveText(`${expected.total} tokens`, { timeout: 20_000 });
    await expect(page.getByTestId('runtime-context')).toHaveText(CONTEXT_LABEL, { timeout: 20_000 });
    await expect(page.getByTestId('runtime-cost')).toHaveText(/^(USD [\d.]+|< USD 0\.000001)$/, { timeout: 20_000 });
    return frame;
  }

  /**
   * 发一条 Prompt 并按轮次断言累计用量。
   *
   * 基线 sequence 在提交前采集：只有本轮之后产生的新帧才算证据。
   */
  async function sendPromptWithUsage(page, text, rounds) {
    const since = await receivedSequence(page);
    const model = await sendPrompt(page, text);
    await expectPromptUsage(page, since, rounds);
    return model;
  }

  /** 读取分支条目下拉的真实选项：entryId 与展示文案，顺序即服务端返回的会话文件顺序。 */
  async function forkOptionList(page) {
    return page.evaluate(() => {
      const select = document.querySelector('[data-testid="fork-entry-select"]');
      if (!(select instanceof HTMLSelectElement)) return [];
      return [...select.options].map((option) => ({ value: option.value, label: option.textContent ?? '' }));
    });
  }

  /** 等分支条目真实加载完成，返回除「整个会话」外的条目。 */
  async function waitForkEntries(page) {
    await expect.poll(
      async () => (await forkOptionList(page)).length,
      { timeout: 20_000, message: '应读取到分支条目' },
    ).toBeGreaterThan(1);
    return (await forkOptionList(page)).filter((option) => option.value !== '');
  }

  /** 点击左侧「非当前」会话行；本用例工作区恰好只有源会话与分支会话两行。 */
  async function selectOtherSession(page) {
    const other = page.locator('[data-testid="session-row"]:not([aria-current="true"])');
    await expect(other, '应恰好有一个非当前会话可切换').toHaveCount(1, { timeout: 20_000 });
    await other.click();
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 20_000 });
    return new URL(page.url()).searchParams.get('session');
  }

  test('P4 模型：白名单目录、草稿/应用、真实 SDK 选模、运行中拒绝与重启恢复', async ({ page }) => {
    test.setTimeout(240_000);
    await installSocketProbe(page);

    // 1. 未登录：模型目录必须要求管理员会话。
    await page.goto(`${frontOrigin}/`);
    await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 20_000 });
    const unauth = await page.evaluate(async () => {
      const response = await fetch('/api/v1/models');
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    expect(unauth.status, '未登录访问模型目录应 401').toBe(401);
    expect(unauth.body?.error?.code, '未登录应返回 UNAUTHENTICATED').toBe('UNAUTHENTICATED');

    // 2. 登录 -> 授权项目 -> 新建会话。
    await login(page);
    await addProject(page, 'P4 模型项目', repoDir);
    const sessionId = await createSession(page);

    // 3. 登录后目录：部署默认模型、同 provider 第二模型、白名单字段、无 Key/baseUrl。
    const catalog = await page.evaluate(async () => {
      const response = await fetch('/api/v1/models');
      return { status: response.status, body: await response.json() };
    });
    expect(catalog.status, '登录后模型目录应 200').toBe(200);
    const { models, providers, active } = catalog.body;
    expect(active, '目录应给出部署默认模型').toEqual({ provider: PROVIDER, id: DEFAULT_MODEL });
    expect(providers.find((item) => item.id === PROVIDER)?.credentialConfigured, '部署 provider 应标记已配置').toBe(true);
    expect(
      providers.filter((item) => item.id !== PROVIDER).every((item) => item.credentialConfigured === false),
      '其它 provider 一律未配置',
    ).toBe(true);
    const providerModels = models.filter((model) => model.provider === PROVIDER);
    expect(providerModels.map((model) => model.id).sort(), '同 provider 的两个内置模型都应在目录里')
      .toEqual([DEFAULT_MODEL, ALT_MODEL].sort());
    const modelKeys = ['contextWindow', 'id', 'input', 'maxTokens', 'name', 'provider', 'reasoning'];
    for (const model of models) {
      expect(Object.keys(model).sort(), '目录条目只暴露白名单字段').toEqual(modelKeys);
    }
    const catalogText = JSON.stringify(catalog.body);
    for (const forbidden of [PLACEHOLDER_KEY, 'apiKey', 'baseUrl', 'headers', 'cost']) {
      expect(catalogText.includes(forbidden), `目录不得包含 ${forbidden}`).toBe(false);
    }

    // 4. 初始真实运行模型未知：运行投影还没加载，不得显示成任何具体模型。
    const runtimeModel = page.getByTestId('runtime-model');
    await expect(runtimeModel).not.toHaveText(runtimeLabel(ALT_MODEL));
    await expect(runtimeModel).not.toHaveText(runtimeLabel(DEFAULT_MODEL));

    // 5. 草稿语义：只改下拉不发送命令，真实模型显示不变。
    await chooseDraft(page, ALT_MODEL);
    expect((await commands(page)).filter((command) => command.type === 'agent.setModel').length,
      '仅选择草稿不得发命令').toBe(0);
    await expect(runtimeModel).not.toHaveText(runtimeLabel(ALT_MODEL));

    // 6. 点「应用模型」：只发一条 agent.setModel，ACK 与 runtime.updated 都是真实 B。
    const applyCommand = await applyModel(page, ALT_MODEL);
    expect(applyCommand.sessionId, '命令信封应带当前会话').toBe(sessionId);
    expect(applyCommand.payload, 'setModel 载荷只带 provider 与 id')
      .toEqual({ provider: PROVIDER, id: ALT_MODEL });
    const applyAck = await waitAck(page, applyCommand.requestId);
    expect(applyAck.ok, '选模应成功 ACK').toBe(true);
    expect(applyAck.data?.sessionId).toBe(sessionId);
    expect(applyAck.data?.runtime?.model, 'ACK 应返回真实运行模型').toEqual({ provider: PROVIDER, id: ALT_MODEL });
    const updated = await waitRuntimeUpdated(page, ALT_MODEL);
    expect(updated.payload.runtime.model, 'runtime.updated 应广播真实模型')
      .toEqual({ provider: PROVIDER, id: ALT_MODEL });
    await expect(runtimeModel).toHaveText(runtimeLabel(ALT_MODEL), { timeout: 20_000 });
    await expect(page.getByText('模型已切换')).toBeVisible({ timeout: 20_000 });

    // 7. 首次 Prompt 前：累计用量未知或为 0；上下文只能按 SDK 估算，测试不预设具体值。
    await expect(page.getByTestId('runtime-total-tokens')).toHaveText(/^(0 tokens|尚未记录)$/, { timeout: 20_000 });
    await expect(page.getByTestId('runtime-usage'))
      .toHaveText(/^(尚未记录|输入 0 · 输出 0 · 缓存读取 0 · 缓存写入 0)$/);
    await expect(page.getByTestId('runtime-context')).toHaveText(CONTEXT_LABEL);

    // 8. 第一次 Prompt：假 Provider 收到的真实请求体 model 就是 B；累计用量首次变为 120。
    const textB = `P4 model B ${randomBytes(3).toString('hex')}`;
    expect(await sendPromptWithUsage(page, textB, 1), '新一轮必须真实使用所选 B').toBe(ALT_MODEL);

    // 9. 切回默认 A 同样可运行；第二轮累计用量为 240。
    const backCommand = await applyModel(page, DEFAULT_MODEL);
    expect(backCommand.payload).toEqual({ provider: PROVIDER, id: DEFAULT_MODEL });
    const backAck = await waitAck(page, backCommand.requestId);
    expect(backAck.ok).toBe(true);
    await waitRuntimeUpdated(page, DEFAULT_MODEL);
    await expect(runtimeModel).toHaveText(runtimeLabel(DEFAULT_MODEL), { timeout: 20_000 });
    const textA = `P4 model A ${randomBytes(3).toString('hex')}`;
    expect(await sendPromptWithUsage(page, textA, 2), '切回默认模型后必须真实使用默认模型').toBe(DEFAULT_MODEL);

    // 10. 运行中：控件禁用，且直接发命令被后端拒绝（不靠 UI 按钮兜底）。
    //     本轮同样是正常文本回复，放行收尾后累计用量应为 360（按真实已完成请求计数）。
    provider.closeGate();
    const slowText = `E2E_SLOW: p4 busy ${randomBytes(3).toString('hex')}`;
    const callsBeforeBusy = provider.state.calls.length;
    const completedBeforeBusy = provider.state.completed;
    const sinceBusy = await receivedSequence(page);
    await page.getByTestId('composer-input').fill(slowText);
    await page.getByTestId('composer-submit').click();
    await provider.waitFor((state) => state.calls.length === callsBeforeBusy + 1, 30_000);
    await expect(page.getByTestId('composer-abort')).toBeEnabled({ timeout: 20_000 });
    await expect(page.getByTestId('model-select')).toBeDisabled({ timeout: 20_000 });
    await expect(page.getByTestId('model-apply')).toBeDisabled({ timeout: 20_000 });

    const busyRequestId = `p4-busy-${randomBytes(4).toString('hex')}`;
    const busyResult = await page.evaluate(async ({ requestId, sessionId: target, provider: targetProvider, id }) => {
      const record = [...window.__e2eSockets].reverse().find((item) => {
        try {
          return new URL(item.url).pathname === '/api/v1/ws' && item.socket.readyState === WebSocket.OPEN;
        } catch {
          return false;
        }
      });
      if (!record) throw new Error('没有可用的产品 WebSocket');
      const results = [];
      const onMessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data));
          if (parsed.requestId === requestId && !('eventId' in parsed)) results.push(parsed);
        } catch {
          // 非 JSON 帧与本命令无关。
        }
      };
      record.socket.addEventListener('message', onMessage);
      record.socket.send(JSON.stringify({
        protocolVersion: 1,
        requestId,
        type: 'agent.setModel',
        sessionId: target,
        payload: { provider: targetProvider, id },
      }));
      const deadline = Date.now() + 15_000;
      while (results.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      record.socket.removeEventListener('message', onMessage);
      return results[0] ?? null;
    }, { requestId: busyRequestId, sessionId, provider: PROVIDER, id: ALT_MODEL });
    expect(busyResult, '运行中直接发命令必须收到结果').not.toBeNull();
    expect(busyResult.ok, '运行中选模必须被拒绝').toBe(false);
    expect(busyResult.error?.code, '拒绝错误码应为 AGENT_BUSY').toBe('AGENT_BUSY');

    // 放行本轮并等它收尾，恢复空闲。
    provider.openGate();
    await provider.waitFor((state) => state.completed > completedBeforeBusy, 30_000);
    // 以「中止按钮回到禁用」作为真实空闲证据；『已完成』文本在前面几轮就已存在，不能当本轮收尾判据。
    await expect(page.getByTestId('composer-abort')).toBeDisabled({ timeout: 30_000 });
    await expect(page.getByTestId('model-select')).toBeEnabled({ timeout: 20_000 });
    await expectPromptUsage(page, sinceBusy, 3);

    // 11. 再选回 B，准备重启恢复。
    const againCommand = await applyModel(page, ALT_MODEL);
    expect(againCommand.payload).toEqual({ provider: PROVIDER, id: ALT_MODEL });
    expect((await waitAck(page, againCommand.requestId)).ok).toBe(true);
    await waitRuntimeUpdated(page, ALT_MODEL);
    await expect(runtimeModel).toHaveText(runtimeLabel(ALT_MODEL), { timeout: 20_000 });

    // 12. 窄屏 Inspector：390px 下抽屉内选择控件可见；此时已完成 3 轮，累计用量为 360。
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('inspector-toggle').click();
    await expect(page.locator('.inspector.open')).toBeVisible({ timeout: 20_000 });
    // 模型区在 Worktree 面板下方：390px 内需滚动才能看到，先滚动到控件再断言可达，
    // 不把初始视口位置当作产品失败，也不改产品布局来迁就测试。
    const modelSelectNarrow = page.getByTestId('model-select');
    await expect(modelSelectNarrow).toBeVisible();
    await modelSelectNarrow.scrollIntoViewIfNeeded();
    await expect(modelSelectNarrow).toBeInViewport();
    const modelApplyNarrow = page.getByTestId('model-apply');
    await modelApplyNarrow.scrollIntoViewIfNeeded();
    await expect(modelApplyNarrow).toBeVisible();
    await expect(modelApplyNarrow).toBeInViewport();
    // 上下文/累计用量在模型控件之后，390px 高 844 时仍在折叠线以下：
    // 先滚进视口并逐项断言可见，再截图，避免截图停在 model-select。
    await expect(page.getByTestId('runtime-total-tokens')).toHaveText('360 tokens', { timeout: 20_000 });
    await page.getByTestId('runtime-cost').scrollIntoViewIfNeeded();
    for (const testId of ['runtime-context', 'runtime-usage', 'runtime-total-tokens', 'runtime-cost']) {
      await expect(page.getByTestId(testId)).toBeInViewport();
    }
    await page.screenshot({ path: join(SHOT_DIR, 'p4-models-narrow-390.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');

    // 13. 桌面深/浅主题截图（只截当前界面，不改布局）。
    await page.setViewportSize({ width: 1280, height: 860 });
    const html = page.locator('html');
    if ((await html.getAttribute('data-theme')) !== 'dark') {
      await page.getByTestId('theme-toggle').click();
    }
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByTestId('model-select')).toBeVisible();
    // 截图前只调整滚动位置，不改产品布局：把累计用量块滚进视口，
    // 让截图能看到已完成 3 轮 Prompt 后的真实累计（360 tokens）与上下文估算。
    await page.getByTestId('runtime-cost').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('runtime-usage')).toBeInViewport();
    await expect(page.getByTestId('runtime-total-tokens')).toBeInViewport();
    await expect(page.getByTestId('runtime-total-tokens')).toHaveText('360 tokens');
    await page.screenshot({ path: join(SHOT_DIR, 'p4-models-desktop-dark.png') });
    await page.getByTestId('theme-toggle').click();
    await expect(html).toHaveAttribute('data-theme', 'light');
    await page.screenshot({ path: join(SHOT_DIR, 'p4-models-desktop-light.png') });

    // 14. 重启同一 server（同 data 目录、同端口），重新登录后 Prompt 仍使用 B；
    //     累计用量沿会话文件继续累加为 480，不能重置回一轮的 120。
    const wantedSession = new URL(page.url()).searchParams.get('session');
    expect(wantedSession, '重启前 URL 应仍是同一会话').toBe(sessionId);
    const restartPort = Number(new URL(backendOrigin).port);
    await terminate(server);
    await startServer(restartPort);

    await page.reload();
    await expect(page.getByTestId('login-password')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('login-password').fill(password);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('session-title')).not.toHaveText('未选择会话', { timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get('session'), '重启后仍停留在同一会话').toBe(sessionId);
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 30_000 });

    const textAfterRestart = `P4 model after restart ${randomBytes(3).toString('hex')}`;
    expect(await sendPromptWithUsage(page, textAfterRestart, 4), '重启后必须恢复 Pi 原生会话里保存的 B')
      .toBe(ALT_MODEL);

    // 15. 全程只发生白名单模型的本地请求，没有任何一次请求缺 model 或指向其它模型。
    const observed = provider.state.models.filter((model) => model !== null);
    expect(observed.length, '本次会话的模型请求都应记录到真实 body.model').toBe(provider.state.calls.length);
    expect(new Set(observed), '只应出现白名单内的两个模型').toEqual(new Set([DEFAULT_MODEL, ALT_MODEL]));

    // 16. 真实会话分支：以已完成 4 轮的源会话，按「第一轮 assistant」条目创建分支。
    //     条目列表来自服务端的真实会话文件（旧 → 新），不是本地拼出来的。
    await page.setViewportSize({ width: 1280, height: 860 });
    const forkSelect = page.getByTestId('fork-entry-select');
    await expect(forkSelect).toBeVisible({ timeout: 20_000 });
    await forkSelect.scrollIntoViewIfNeeded();
    const entries = await waitForkEntries(page);
    expect(entries.length, '4 轮 user+assistant 应恰好 8 条分支入口').toBe(8);
    expect(entries[0].label.startsWith('用户'), '首条应为第一轮 user').toBe(true);
    // 四轮的用户原文必须都出现在条目预览里：证明列表覆盖完整会话文件。
    for (const marker of [textB, textA, slowText, textAfterRestart]) {
      expect(entries.some((entry) => entry.label.includes(marker)), `条目应包含用户消息 ${marker}`).toBe(true);
    }
    const firstAssistant = entries.find((entry) => (
      entry.label.startsWith('助手') && entry.label.includes(`E2E-ECHO ${textB}`)
    ));
    expect(firstAssistant, '应能定位到第一轮 assistant 条目').toBeDefined();

    await forkSelect.selectOption({ value: firstAssistant.value });
    await expect(forkSelect).toHaveValue(firstAssistant.value);
    const rowsBeforeFork = await page.getByTestId('session-row').count();
    await page.getByTestId('fork-create').click();
    // 成功反馈显示在切换后的新会话面板；URL 同步新会话，索引多一行且仍在同一工作区。
    await expect(page.getByTestId('fork-status')).toContainText('已创建分支会话。', { timeout: 30_000 });
    await expect(page.getByTestId('session-row')).toHaveCount(rowsBeforeFork + 1, { timeout: 20_000 });
    const forkId = new URL(page.url()).searchParams.get('session');
    expect(forkId, '创建后应自动切到分支会话').toBeTruthy();
    expect(forkId, '分支会话必须是与源会话不同的新 id').not.toBe(sessionId);
    await expect(
      page.getByTestId('workspace-row').filter({ hasText: 'P4 模型项目' }).locator('../..').getByTestId('session-row'),
      '源会话与分支会话应在同一工作区索引下',
    ).toHaveCount(2, { timeout: 20_000 });

    // 分支历史必须精确停在所选条目：第一轮 user+assistant 两条，后续轮次一律缺席。
    const history = page.locator('section[aria-label="已保存对话"]');
    await expect(history).toContainText(`E2E-ECHO ${textB}`, { timeout: 30_000 });
    await expect(history.locator('article.msg'), '分支历史应只含所选条目前的消息').toHaveCount(2, { timeout: 30_000 });
    for (const later of [textA, slowText, textAfterRestart]) {
      await expect(history, `分支历史不得包含 ${later}`).not.toContainText(later);
    }

    // 17. 从分支会话发 Prompt：真实 SDK 请求体必须带第一轮历史，且不带被截断的后续消息。
    const branchText = `P4 fork branch ${randomBytes(3).toString('hex')}`;
    expect([DEFAULT_MODEL, ALT_MODEL], '分支会话应使用白名单内的模型')
      .toContain(await sendPrompt(page, branchText));
    const branchCall = provider.state.all[provider.state.calls.indexOf(branchText)] ?? '';
    expect(branchCall, '分支请求应包含所选条目的历史文本').toContain(`E2E-ECHO ${textB}`);
    expect(branchCall, '分支请求应包含第一轮用户原文').toContain(textB);
    for (const later of [textA, slowText, textAfterRestart]) {
      expect(branchCall.includes(later), `分支请求不得包含被截断的消息 ${later}`).toBe(false);
    }

    // 18. 切回源会话：原历史不受分支影响。
    expect(await selectOtherSession(page), '应切回源会话').toBe(sessionId);
    await expect(history).toContainText(textAfterRestart, { timeout: 30_000 });
    await expect(history.locator('article.msg'), '源会话 4 轮共 8 条消息').toHaveCount(8, { timeout: 30_000 });
    await expect(history, '源历史不得混入分支的 Prompt').not.toContainText(branchText);

    // 19. 切回分支并刷新：URL 与分支历史都能真实恢复（不是内存状态）。
    expect(await selectOtherSession(page), '应切回分支会话').toBe(forkId);
    await expect(history.locator('article.msg'), '分支历史应为第一轮两条 + 分支本轮两条')
      .toHaveCount(4, { timeout: 30_000 });
    await expect(history).toContainText(branchText);
    await page.reload();
    await expect(page.getByTestId('status-bar')).toContainText('已连接', { timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get('session'), '刷新后仍停留在分支会话').toBe(forkId);
    await expect(history.locator('article.msg')).toHaveCount(4, { timeout: 30_000 });
    await expect(history).toContainText(`E2E-ECHO ${textB}`);
    await expect(history).not.toContainText(textAfterRestart);
    // 整会话 Fork（不带 entryId）已由 apps/web/test/session-fork.test.mjs 的接口级用例覆盖，
    // 这里不重复一遍 UI 流程，避免本文件继续变长。
  });
});
