import { mkdir, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyWebsocket from '@fastify/websocket';
import { MAX_RESOURCES, ResourceSummarySchema, type ResourceSummary } from '@pi-workspace/shared';
import { RuntimeProjectionSchema } from '@pi-workspace/protocol';
import { z } from 'zod';
import { createExtensionUiBridge, type ExtensionUiBridge } from './adapters/pi/extension-ui.ts';
import { createConfiguredResources } from './adapters/pi/configured-resources.ts';
import { loadPiResourceConfig, PI_AGENT_DIR_NAME } from './adapters/pi/resource-config.ts';
import { openSessionFile } from './adapters/pi/session-files.ts';
import {
  createModelCatalog,
  createTextModelRuntime,
  type TextModelRuntime,
} from './adapters/pi/text-model-config.ts';
import { createTextSession, loadAppSkills, toRuntimeProjection } from './adapters/pi/text-session.ts';
import { registerAdminAuth } from './admin-auth.ts';
import { initializeAdminCredentials, loadAdminPasswordVerifier } from './admin-credentials.ts';
import { acquireDataLock } from './data-maintenance.ts';
import { registerFilesHttp } from './files-http.ts';
import { registerGitHttp } from './git-http.ts';
import { registerGitWrite } from './git-write.ts';
import { createHttpServer } from './http.ts';
import { registerMachinesHttp } from './machines-http.ts';
import { registerModelsHttp } from './models-http.ts';
import { ensureLocalMachine, registerProjectHttp } from './project-http.ts';
import { registerRealtimeHttp, REALTIME_MAX_MESSAGE_BYTES, type RealtimeHub } from './realtime.ts';
import { loadRemoteMachinesConfig } from './remote-machines.ts';
import { createRepoWriteQueue } from './repo-write-queue.ts';
import { registerResourcesHttp } from './resources-http.ts';
import { registerRuntimeStatsHttp } from './runtime-stats-http.ts';
import { findSession, registerSessionHttp } from './session-http.ts';
import { persistSessionState, recoverInterruptedRuns } from './session-state.ts';
import { openStorage, type Storage } from './storage.ts';
import { createTaskQueue, type TaskExecutor, type TaskQueue } from './task-queue.ts';
import { registerTasksHttp } from './tasks-http.ts';
import { TextExecutionCoordinator } from './text-execution-coordinator.ts';
import { registerWorkflowsHttp } from './workflows-http.ts';
import { registerWorktreeHttp } from './worktree-http.ts';

/** 默认数据目录锚定到项目根，不依赖进程工作目录。 */
const defaultDataDir = fileURLToPath(new URL('../../../data', import.meta.url));

/**
 * 监听端口配置。
 *
 * 沿用 `Number(...)` 的既有接受集：空串与前后空白按 Number 语义处理，浮点不是整数即拒绝。
 */
const PortSchema = z.coerce.number({ error: 'Invalid port' }).int({ error: 'Invalid port' })
  .min(0, { error: 'Invalid port' })
  .max(65535, { error: 'Invalid port' });

/**
 * 监听地址：只接受 IP 字面量，默认回环。
 *
 * 不接受主机名，避免把「看起来是本地」的名字解析到非预期地址；
 * 显式部署到容器/内网时使用 0.0.0.0 或具体 IP。
 */
const HostSchema = z.string({ error: 'Invalid host' }).refine(
  (value) => isIP(value) !== 0,
  { error: 'Invalid host' },
);

/** 关闭宽限期：0 表示立即中止，上限 60s；非整数一律拒绝。 */
const ShutdownGraceSchema = z.coerce.number({ error: 'Invalid shutdown grace' })
  .int({ error: 'Invalid shutdown grace' })
  .min(0, { error: 'Invalid shutdown grace' })
  .max(60_000, { error: 'Invalid shutdown grace' });

/**
 * 外部 Origin 配置：必须能被 URL 解析、与其 origin 完全一致，
 * 且只能是 https，或指向 127.0.0.1 的 http。
 */
const AllowedOriginSchema = z.string({ error: 'Invalid application origin' }).refine((value) => {
  try {
    const origin = new URL(value);
    return origin.origin === value && (origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && origin.hostname === '127.0.0.1'));
  } catch {
    return false;
  }
}, { error: 'Invalid application origin' });

let storage: Storage | undefined;
let storageClosed = false;
/** 部署方显式配置的文本模型运行时；未配置时保持 undefined，文本执行与就绪均不启用。 */
let textRuntime: TextModelRuntime | undefined;
/** 实时层创建的执行协调器；SIGTERM 时先同步拒绝新 Prompt，再由 onClose 收敛。 */
let coordinatorRef: TextExecutionCoordinator | undefined;
/** 生产任务队列；仅在配置了模型运行时（有协调器）时创建。 */
let taskQueueRef: TaskQueue | undefined;
/** 数据目录锁的释放函数；打开数据库前获取，存储完全关闭后释放。 */
let releaseDataLock: (() => Promise<void>) | undefined;

const app = createHttpServer(async () => {
  if (!storage) throw new Error('存储尚未初始化');
  if (!textRuntime) throw new Error('Pi 文本模型运行时尚未配置');
  // 只有模型运行时与 SQLite 都可用才算就绪，任一缺失都保持 503。
  await storage.client.execute('SELECT 1');
});

/** 幂等关闭存储，供 onClose 与初始化竞态共用。 */
function closeStorage(): void {
  if (!storage || storageClosed) return;
  storageClosed = true;
  storage.close();
}

app.addHook('onClose', async () => {
  closeStorage();
});

let shutdownPromise: Promise<void> | undefined;
/** 仅包装 start() 本身；shutdown 先等它收敛再关闭共享资源，避免在途 DB/插件/listen 被中途关闭。 */
let startupPromise: Promise<void> | undefined;

/** 启动流程在检查点发现已进入关闭时抛出的哨兵，用于把「因关闭取消的初始化」与真实错误区分开。 */
const SHUTDOWN_DURING_STARTUP = Symbol('shutdown-during-startup');

/** 关闭 HTTP（连带 onClose 关闭存储）；重复调用复用同一过程。 */
function shutdown(): Promise<void> {
  shutdownPromise ??= (async () => {
    // 同步停止新任务派发：queued 任务保留给下次启动恢复，绝不在此后新开模型执行。
    taskQueueRef?.stopDispatch();
    // 信号到达即拒绝新 Prompt / 队列命令 / 选模 / 分支：不等启动收敛与 Fastify preClose，
    // 避免关闭窗口内再启动新的模型执行；在途执行由 onClose 的宽限期收敛。
    coordinatorRef?.beginShutdown();
    // 先等启动流程完全停下（含其内部 DB/插件/listen await），再关闭共享资源，杜绝 use-after-close。
    try {
      await startupPromise;
    } catch {
      // 启动错误由顶层安全 catch 判定；这里只负责等待其收敛。
    }
    try {
      await app.close();
    } catch {
      app.log.error('HTTP shutdown failed');
      process.exitCode = 1;
    }
    // app.close() 已让全部路由与存储 onClose 收敛；此时释放数据锁，
    // 保证外部备份/恢复只在服务不再写库时才可能拿到锁。
    try {
      await releaseDataLock?.();
    } catch {
      app.log.error('Data lock release failed');
      process.exitCode = 1;
    }
  })();
  return shutdownPromise;
}

/** 启动顺序中每个必要 await 之后调用；一旦已进入关闭流程，立即中止后续初始化。 */
function ensureStartupNotShuttingDown(): void {
  if (shutdownPromise) throw SHUTDOWN_DURING_STARTUP;
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

/**
 * 把文本执行协调器适配为任务队列执行器。
 *
 * 每个任务派发前同步登记自己的 AbortController；abort 只按「会话 + requestId」
 * 精确取消对应执行，避免退化为会话级 abort 误杀手工作业或其他任务。
 * Prompt 结果按队列契约映射：completed/busy/cancelled/closed 直接透传，
 * duplicate/not_found/failed 视为本次未产生有效结果，按 failed 收敛。
 */
function createTaskExecutor(coordinator: TextExecutionCoordinator): TaskExecutor {
  const controllers = new Map<string, { sessionId: string; controller: AbortController }>();
  return {
    async prompt(input) {
      const controller = new AbortController();
      controllers.set(input.requestId, { sessionId: input.sessionId, controller });
      try {
        const result = await coordinator.prompt({ ...input, signal: controller.signal });
        switch (result.status) {
          case 'completed':
            return 'completed';
          case 'busy':
            return 'busy';
          case 'cancelled':
            return 'cancelled';
          case 'closed':
            return 'closed';
          default:
            return 'failed';
        }
      } finally {
        controllers.delete(input.requestId);
      }
    },
    async abort(sessionId, requestId) {
      const entry = controllers.get(requestId);
      // 会话不匹配说明该 requestId 属于别的会话：拒绝，绝不跨会话取消。
      if (!entry || entry.sessionId !== sessionId) return false;
      entry.controller.abort();
      return true;
    },
  };
}

async function start(): Promise<void> {
  const dataDir = process.env.PI_WORKSPACE_DATA_DIR?.trim() || defaultDataDir;
  const credentialPath = join(dataDir, 'admin.credentials');
  if (process.argv[2] === '--init-admin') {
    let password = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      password += chunk;
      if (password.length > 1026) throw new Error('Invalid administrator password length');
    }
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    // init-admin 会写 admin.credentials：短暂持有数据锁，与运行中的服务/离线备份互斥。
    const release = await acquireDataLock(dataDir);
    try {
      await initializeAdminCredentials(credentialPath, password.replace(/\r?\n$/, ''));
    } finally {
      await release();
    }
    return;
  }

  const port = PortSchema.parse(process.env.PI_WORKSPACE_PORT ?? '3000');
  const host = HostSchema.parse(process.env.PI_WORKSPACE_HOST ?? '127.0.0.1');
  const shutdownGraceMs = ShutdownGraceSchema.parse(process.env.PI_WORKSPACE_SHUTDOWN_GRACE_MS ?? '5000');
  // 打开数据库前获取数据目录锁：另一个服务实例、备份或恢复进行时直接启动失败。
  releaseDataLock = await acquireDataLock(dataDir);
  ensureStartupNotShuttingDown();
  const verifyAdminPassword = await loadAdminPasswordVerifier(credentialPath);
  const allowedOrigin = AllowedOriginSchema.parse(process.env.PI_WORKSPACE_ORIGIN ?? `http://127.0.0.1:${port}`);
  ensureStartupNotShuttingDown();
  // WebSocket 插件必须先于所有路由加载，才能拦截升级请求；帧大小上限与命令校验一致。
  await app.register(fastifyWebsocket, { options: { maxPayload: REALTIME_MAX_MESSAGE_BYTES } });
  ensureStartupNotShuttingDown();
  const adminAuth = registerAdminAuth(app, { verifyAdminPassword, allowedOrigin });
  storage = await openStorage({ dbPath: join(dataDir, 'app.sqlite') });

  ensureStartupNotShuttingDown();

  const db = storage.db;
  // 文本模型完全由部署方的环境变量驱动；缺省即禁用文本执行，不做任何默认或开发模型回退。
  const textModel = await createTextModelRuntime();
  ensureStartupNotShuttingDown();
  textRuntime = textModel;
  // 模型目录是启动期一次构建的只读快照：来自内置目录与部署配置，不含凭据原文。
  const modelCatalog = await createModelCatalog(textModel);
  ensureStartupNotShuttingDown();
  registerModelsHttp(app, { guard: adminAuth.guard, catalog: () => modelCatalog });
  const privateDir = join(dataDir, 'sessions');
  const canonicalDataDir = await realpath(dataDir);
  const agentDir = join(canonicalDataDir, PI_AGENT_DIR_NAME);
  const skillsDir = join(agentDir, 'skills');
  const resourceConfig = await loadPiResourceConfig(canonicalDataDir);
  // 远端机器目录是启动期只读快照：非法配置直接抛出，让启动失败而不是半可用运行。
  const remoteMachines = await loadRemoteMachinesConfig(canonicalDataDir);
  ensureStartupNotShuttingDown();
  registerResourcesHttp(app, {
    guard: adminAuth.guard,
    resources: () => {
      const entries: ResourceSummary[] = [...resourceConfig.resources];
      for (const skill of loadAppSkills(skillsDir)) {
        if (entries.length >= MAX_RESOURCES) break;
        const summary = ResourceSummarySchema.safeParse({ id: skill.name, kind: 'skill' });
        if (summary.success) entries.push(summary.data);
      }
      return entries;
    },
  });
  const hasConfiguredResources = resourceConfig.resources.length > 0;
  // Pi 1.9 的 MCP OAuth 存储按进程级 agent 目录定位，不使用会话自身的 agentDir。
  if (resourceConfig.mcp.servers.length > 0) process.env.PI_CODING_AGENT_DIR = agentDir;

  // 项目路由依赖稳定的本机 Machine ID，必须在注册路由前独立初始化。
  const machineId = await ensureLocalMachine(db);
  ensureStartupNotShuttingDown();
  // 启动恢复只在此处触发：把本机残留 running 的会话/任务标记为 interrupted 后才允许监听。
  await recoverInterruptedRuns(db, machineId);
  ensureStartupNotShuttingDown();
  registerProjectHttp(app, {
    db,
    machineId,
    guard: adminAuth.guard,
    allowedOrigin,
    dataDir,
  });
  // 会话分支的互斥 gate 由协调器提供；路由先注册、闭包在请求时才读取，
  // 因此协调器可以在之后（实时路由）创建。未配置模型运行时没有执行者，直接执行任务。
  registerSessionHttp(app, {
    db,
    machineId,
    guard: adminAuth.guard,
    allowedOrigin,
    dataDir,
    forkGate: {
      exclusive: (sessionId, task) => {
        const coordinator = coordinatorRef;
        return coordinator
          ? coordinator.forkExclusive(sessionId, task)
          : task().then((value) => ({ ok: true as const, value }));
      },
    },
  });
  // 只读 Git 路由：cwd 由存储解析，客户端只提交 workspaceId 与仓库相对路径。
  registerGitHttp(app, { db, machineId, guard: adminAuth.guard });
  registerFilesHttp(app, { db, machineId, guard: adminAuth.guard });
  // Git 写（提交/分支/切换）与 Worktree（创建/删除）都会在同一仓库上抢
  // index.lock 与 worktree 元数据锁，必须共用同一份写队列才能互斥；
  // 因此这里只创建一个实例，分别注入两个路由模块。
  const repoWriteQueue = createRepoWriteQueue();
  registerGitWrite(app, { db, machineId, guard: adminAuth.guard, allowedOrigin, queue: repoWriteQueue });
  registerWorktreeHttp(app, { db, machineId, guard: adminAuth.guard, allowedOrigin, queue: repoWriteQueue });
  const extensionBridges = new Map<string, ExtensionUiBridge>();
  // 关闭顺序依赖 LIFO：本 hook 注册在实时层 onClose 之前，因此实际先跑
  // coordinator.close(graceMs) 让在途 Prompt 收敛，再 queue.drain 收敛任务，
  // 最后才关闭最早注册的存储；反过来先 drain 会等一个只能由 coordinator 结束的 Promise。
  app.addHook('onClose', async () => {
    await taskQueueRef?.drain();
  });
  registerRealtimeHttp(app, {
    db,
    machineId,
    authorize: adminAuth.authorize,
    allowedOrigin,
    extensionUi: {
      snapshot: (sessionId) => extensionBridges.get(sessionId)?.snapshot(),
      respond: (sessionId, response) => extensionBridges.get(sessionId)?.respond(response) ?? false,
    },
    // 仅在模型运行时已配置时接线文本执行；未配置则保持 agent 命令不支持。
    ...(textModel
      ? {
        createCoordinator: (hub: RealtimeHub) => {
          const coordinator = new TextExecutionCoordinator({
            hub,
            // 会话由服务端按 sessionId 解析并打开，客户端无法指定 cwd、模型或凭据。
            load: async (sessionId) => {
              const found = await findSession(db, machineId, sessionId);
              if (!found) return undefined;
              const opened = await openSessionFile({
                privateDir,
                cwd: found.path,
                sessionId: found.session.piSessionId,
                sessionFile: found.session.piSessionFile,
              });
              // E2E 的 `--import` hook 可在本进程注册带无副作用探针工具的会话工厂；
              // 生产会话仅在应用技能目录存在有效技能时启用受限 read 工具。
              const extensionUi = hasConfiguredResources ? createExtensionUiBridge((message) => {
                const type = message.type === 'extension_ui_request' ? 'extension.uiRequest'
                  : message.type === 'extension_ui_notify' ? 'extension.uiNotify' : 'extension.uiSettled';
                hub.publish(sessionId, { type, payload: message });
              }) : undefined;
              if (extensionUi) extensionBridges.set(sessionId, extensionUi);
              const releaseBridge = () => {
                if (extensionBridges.get(sessionId) === extensionUi) extensionBridges.delete(sessionId);
              };
              const sessionOptions: Parameters<typeof createTextSession>[0] = {
                cwd: found.path,
                modelRuntime: textModel.modelRuntime,
                model: textModel.model,
                sessionManager: opened.manager,
                skillsDir,
                ...(extensionUi ? {
                  extensionUi,
                  onDispose: releaseBridge,
                  loadExtensions: (settingsManager) => createConfiguredResources({
                    cwd: found.path, dataDir: canonicalDataDir, config: resourceConfig, settingsManager,
                  }),
                } : {}),
              };
              const e2eFactory = (globalThis as {
                __e2eCreateTextSession?: (options: typeof sessionOptions) => ReturnType<typeof createTextSession>;
              }).__e2eCreateTextSession;
              try {
                return await (e2eFactory ? e2eFactory(sessionOptions) : createTextSession(sessionOptions));
              } catch (error) {
                extensionUi?.close();
                releaseBridge();
                throw error;
              }
            },
            // 运行状态落库：写失败不得发起模型执行，终态写失败向上传播。
            // running 时保存会话真实选中的模型（由适配器安全投影），不再回落到部署配置值。
            persistState: async (sessionId, state, runtime) => {
              await persistSessionState(db, sessionId, state, {
                modelProvider: runtime?.model?.provider ?? null,
                modelId: runtime?.model?.id ?? null,
              });
            },
          });
          // 分支路由通过该闭包拿到同一个协调器，共享会话级互斥位。
          coordinatorRef = coordinator;
          return coordinator;
        },
      }
      : {}),
    // 生产关闭给在途执行留出配置的宽限期，超时由协调器沿 abort -> interrupted -> dispose 清理。
    shutdownGraceMs,
  });

  // 机器目录与代理路由：远端目录只在此处传入一次，客户端自持启动期快照。
  registerMachinesHttp(app, {
    guard: adminAuth.guard,
    // 代理 WS 每次转发前复检登录态：登出后旧连接两端都会关闭。
    authorize: adminAuth.authorize,
    allowedOrigin,
    machines: remoteMachines,
  });

  // 生产任务队列只在模型运行时可用时创建：没有执行器就没有可调度任务，
  // 路由仍注册但按契约统一 503，避免暴露半可用状态。
  const taskExecutor = coordinatorRef ? createTaskExecutor(coordinatorRef) : undefined;
  taskQueueRef = taskExecutor ? createTaskQueue({ db, machineId, executor: taskExecutor }) : undefined;
  registerTasksHttp(app, {
    db,
    machineId,
    guard: adminAuth.guard,
    allowedOrigin,
    ...(taskQueueRef ? { queue: taskQueueRef } : {}),
  });
  // 工作流与单任务共用同一个队列实例，才能共享并发上限与会话级互斥；
  // 未配置模型时路由仍注册，创建/取消回 503，历史查询保持可用。
  registerWorkflowsHttp(app, {
    db,
    machineId,
    guard: adminAuth.guard,
    allowedOrigin,
    ...(taskQueueRef ? { queue: taskQueueRef } : {}),
  });
  // 统计路由始终注册；无模型时由空来源收敛为 sessions: []，只保留进程采样。
  registerRuntimeStatsHttp(app, {
    db,
    machineId,
    guard: adminAuth.guard,
    runtimeStates: () => (coordinatorRef?.runtimeStates() ?? []).flatMap(({ sessionId, state }) => {
      const projected = RuntimeProjectionSchema.safeParse(toRuntimeProjection(state));
      return projected.success ? [{ sessionId, state: projected.data }] : [];
    }),
  });

  ensureStartupNotShuttingDown();
  await app.listen({ host, port });
  // 监听成功后才开始派发：先前的 queued 任务（含重启恢复）由 start() 立即扫一轮。
  ensureStartupNotShuttingDown();
  taskQueueRef?.start();
}

try {
  startupPromise = start();
  await startupPromise;
} catch (error) {
  // 只有哨兵确认的「因关闭取消的初始化」按正常关闭处理；其它错误仍视为启动失败。
  if (error !== SHUTDOWN_DURING_STARTUP) {
    app.log.error('Pi Workspace setup failed: check administrator credentials, port, origin, data directory and text model config');
    process.exitCode = 1;
  }
  await shutdown();
}
