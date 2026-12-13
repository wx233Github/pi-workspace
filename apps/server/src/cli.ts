import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  TEXT_MODEL_API_KEY_ENV,
  TEXT_MODEL_MODEL_ENV,
  TEXT_MODEL_PROVIDER_ENV,
} from './adapters/pi/text-model-config.ts';
import { loadAdminPasswordVerifier } from './admin-credentials.ts';
import { backupData, DataMaintenanceError, restoreData } from './data-maintenance.ts';

/**
 * Pi Workspace 运维 CLI。
 *
 * 只提供最小可用命令：`start`（前台启动既有 main）、`init-admin`（复用 main 的
 * `--init-admin`）、`doctor`（部署自检）、`backup` / `restore`（数据目录维护，复用
 * data-maintenance 的锁、staging 与完整性校验）。命令入口与主逻辑分开导出，
 * 便于测试直接调用而不触发真实启动；子进程与探针均在测试中注入或指向临时目录。
 */

const MAIN_PATH = fileURLToPath(new URL('./main.ts', import.meta.url));
const NVMRC_PATH = fileURLToPath(new URL('../../../.nvmrc', import.meta.url));
/** 默认数据目录与 main 一致：锚定项目根，不依赖进程工作目录。 */
const DEFAULT_DATA_DIR = fileURLToPath(new URL('../../../data', import.meta.url));
const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';
const PROBE_TIMEOUT_MS = 1500;

/** 单个自检项的结果状态。 */
export type DoctorStatus = 'ok' | 'warn' | 'fail';

/** 单个自检项。 */
export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

/** doctor 的完整结果；exitCode 为 1 表示存在失败项。 */
export interface DoctorReport {
  checks: DoctorCheck[];
  exitCode: 0 | 1;
}

/** doctor 的可注入选项：环境变量、数据目录、fetch 与超时，便于测试隔离。 */
export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  /** 探针请求实现；默认全局 fetch。测试用本地桩服务，不访问真实服务。 */
  request?: typeof fetch;
  timeoutMs?: number;
}

/** 与 main 相同的规则解析数据目录。 */
function resolveDataDir(env: NodeJS.ProcessEnv): string {
  return env.PI_WORKSPACE_DATA_DIR?.trim() || DEFAULT_DATA_DIR;
}

/** 解析监听端口；非法值与 main 一样视为配置错误。 */
function resolvePort(env: NodeJS.ProcessEnv): number | undefined {
  const raw = (env.PI_WORKSPACE_PORT ?? String(DEFAULT_PORT)).trim();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return undefined;
  return port;
}

/**
 * 把监听地址映射成 HTTP 探针可用的主机字面量。
 *
 * 与 main 的 HostSchema 一致，只接受 IP 字面量（拒绝主机名）；通配地址探测对应回环：
 * `0.0.0.0` → `127.0.0.1`，`::` → `::1`，具体 IP 原样使用。
 *
 * @returns 可探测主机；非法 IP 返回 undefined。
 */
export function resolveProbeHost(host: string): string | undefined {
  if (isIP(host) === 0) return undefined;
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '0:0:0:0:0:0:0:0') return '::1';
  return host;
}

/** IPv6 字面量在 URL 中必须加方括号。 */
function httpBase(host: string, port: number): string {
  return isIP(host) === 6 ? `http://[${host}]:${port}` : `http://${host}:${port}`;
}

/** 读取 .nvmrc 锁定的 Node 版本并与当前运行时比较。 */
async function checkNode(): Promise<DoctorCheck> {
  const actual = process.versions.node;
  try {
    const expected = (await readFile(NVMRC_PATH, 'utf8')).trim();
    return expected === actual
      ? { name: 'Node 版本', status: 'ok', detail: `${actual}（与 .nvmrc 一致）` }
      : { name: 'Node 版本', status: 'warn', detail: `当前 ${actual}，.nvmrc 期望 ${expected}` };
  } catch {
    return { name: 'Node 版本', status: 'warn', detail: `当前 ${actual}，未找到 .nvmrc` };
  }
}

/** 检查系统 Git 是否可用，只回显版本行。 */
async function checkGit(): Promise<DoctorCheck> {
  try {
    const { stdout } = await promisify(execFile)('git', ['--version'], { timeout: 5000 });
    return { name: 'Git', status: 'ok', detail: stdout.trim() };
  } catch {
    return { name: 'Git', status: 'fail', detail: '未找到可执行的 git' };
  }
}

/**
 * 检查 Linux 上 util-linux 的 flock 是否可用。
 *
 * 备份/恢复的跨容器数据锁依赖它；只报告可用性，不回显命令输出。
 * 非 Linux 不需要该锁，不产生这一项。
 */
async function checkFlock(): Promise<DoctorCheck | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    await promisify(execFile)('flock', ['--version'], { timeout: 5000 });
    return { name: 'flock', status: 'ok', detail: 'util-linux flock 可用' };
  } catch {
    return { name: 'flock', status: 'fail', detail: '不可用：备份/恢复的跨容器锁需要 util-linux flock' };
  }
}

/**
 * 检查文本模型配置完整性。
 *
 * 只输出变量名与缺失情况，绝不回显任何取值；`!` 前缀会被 SDK 当作命令执行，必须拒绝。
 */
function checkTextModel(env: NodeJS.ProcessEnv): DoctorCheck {
  const names = [TEXT_MODEL_PROVIDER_ENV, TEXT_MODEL_MODEL_ENV, TEXT_MODEL_API_KEY_ENV];
  const values = names.map((name) => (env[name] ?? '').trim());
  const missing = names.filter((_, index) => values[index] === '');
  if (missing.length === names.length) {
    return {
      name: '文本模型配置',
      status: 'warn',
      detail: `未配置：文本执行禁用，/ready 返回 503（需要 ${names.join('、')}）`,
    };
  }
  if (missing.length > 0) {
    return { name: '文本模型配置', status: 'fail', detail: `缺少 ${missing.join('、')}` };
  }
  if (values[2].startsWith('!')) {
    return { name: '文本模型配置', status: 'fail', detail: `${TEXT_MODEL_API_KEY_ENV} 不能是可执行命令` };
  }
  return { name: '文本模型配置', status: 'ok', detail: 'provider、model、API Key 三项齐全' };
}

/** 复用凭据读取校验器：只做文件权限与记录格式检查，不派生摘要、不回显内容。 */
async function checkAdminCredential(dataDir: string): Promise<DoctorCheck> {
  const path = join(dataDir, 'admin.credentials');
  try {
    await loadAdminPasswordVerifier(path);
    return { name: '管理员凭据', status: 'ok', detail: 'admin.credentials 已初始化且仅本人可读' };
  } catch (error) {
    // 只按错误码分类，不透传错误消息，避免把路径等细节带到输出里。
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? { name: '管理员凭据', status: 'fail', detail: 'admin.credentials 未初始化：先运行 init-admin' }
      : { name: '管理员凭据', status: 'fail', detail: 'admin.credentials 格式或权限不正确' };
  }
}

/** 只接受探针契约内的状态字面量，不输出响应正文。 */
function safeStatus(body: unknown): 'ok' | 'ready' | 'not_ready' | undefined {
  const value = (body as { status?: unknown } | undefined)?.status;
  return value === 'ok' || value === 'ready' || value === 'not_ready' ? value : undefined;
}

/** 请求探针；不可达或超时返回 undefined，调用方按警告处理。 */
async function probe(
  request: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; statusText?: string } | undefined> {
  try {
    const response = await request(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.json().catch(() => undefined);
    return { status: response.status, statusText: safeStatus(body) };
  } catch {
    return undefined;
  }
}

/** 探测 /health 与 /ready；服务未启动属于常态，记为警告而非失败。 */
async function checkHttp(
  env: NodeJS.ProcessEnv,
  request: typeof fetch,
  timeoutMs: number,
): Promise<DoctorCheck[]> {
  const port = resolvePort(env);
  if (port === undefined) {
    return [{ name: 'HTTP 探针', status: 'fail', detail: 'PI_WORKSPACE_PORT 不是有效端口' }];
  }
  if (port === 0) {
    return [{ name: 'HTTP 探针', status: 'warn', detail: '端口为 0，无法确定监听地址，跳过探测' }];
  }
  const host = resolveProbeHost((env.PI_WORKSPACE_HOST ?? DEFAULT_HOST).trim());
  if (host === undefined) {
    return [{ name: 'HTTP 探针', status: 'fail', detail: 'PI_WORKSPACE_HOST 不是合法 IP 字面量' }];
  }
  const base = httpBase(host, port);
  const health = await probe(request, `${base}/health`, timeoutMs);
  const ready = await probe(request, `${base}/ready`, timeoutMs);
  // IPv6 的显示形式与 URL 一致，便于直接复制访问。
  const unreachable = `${isIP(host) === 6 ? `[${host}]` : host}:${port} 未运行或不可达`;
  return [
    health === undefined
      ? { name: 'HTTP /health', status: 'warn', detail: unreachable }
      : health.status === 200 && health.statusText === 'ok'
        ? { name: 'HTTP /health', status: 'ok', detail: '进程在运行' }
        : { name: 'HTTP /health', status: 'fail', detail: `HTTP ${health.status}` },
    ready === undefined
      ? { name: 'HTTP /ready', status: 'warn', detail: unreachable }
      : ready.status === 200 && ready.statusText === 'ready'
        ? { name: 'HTTP /ready', status: 'ok', detail: 'SQLite 与文本模型运行时均可用' }
        : ready.status === 503 && ready.statusText === 'not_ready'
          ? { name: 'HTTP /ready', status: 'warn', detail: '未就绪：文本模型或 SQLite 不可用' }
          : { name: 'HTTP /ready', status: 'fail', detail: `HTTP ${ready.status}` },
  ];
}

/**
 * 执行部署自检。
 *
 * @param options 环境变量、数据目录、探针实现与超时；默认读取当前进程环境。
 * @returns 各检查项与退出码（存在 fail 项时为 1）。
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveDataDir(env);
  const request = options.request ?? fetch;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const flock = await checkFlock();
  const checks: DoctorCheck[] = [
    await checkNode(),
    await checkGit(),
    ...(flock ? [flock] : []),
    checkTextModel(env),
    await checkAdminCredential(dataDir),
    ...(await checkHttp(env, request, timeoutMs)),
  ];
  return { checks, exitCode: checks.some((check) => check.status === 'fail') ? 1 : 0 };
}

/** 把自检结果格式化为终端文本。 */
export function formatDoctor(report: DoctorReport): string {
  const labels: Record<DoctorStatus, string> = { ok: '[ok]', warn: '[warn]', fail: '[fail]' };
  const count = (status: DoctorStatus): number => report.checks.filter((c) => c.status === status).length;
  return [
    'Pi Workspace doctor',
    ...report.checks.map((check) => `${labels[check.status]} ${check.name}：${check.detail}`),
    `结论：${count('ok')} 项正常，${count('warn')} 项警告，${count('fail')} 项失败`,
  ].join('\n');
}

/** 以子进程复用 main.ts 入口，stdin/stdout 直通，便于交互输入管理员密码。 */
function runMainProcess(args: string[]): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [MAIN_PATH, ...args], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolvePromise(code ?? (signal ? 1 : 0)));
  });
}

/** 数据维护失败时只输出结构化错误码与通用描述，不把文件系统异常直接透出。 */
function reportMaintenanceError(action: string, error: unknown): number {
  const detail = error instanceof DataMaintenanceError ? `${error.code}：${error.message}` : '未知错误';
  console.error(`${action}：${detail}`);
  return 1;
}

/**
 * 备份数据目录到目标目录；数据源沿用 PI_WORKSPACE_DATA_DIR 或默认 data 目录。
 *
 * 锁、staging 与完整性校验都由 data-maintenance 负责，CLI 只做参数与输出。
 */
async function runBackup(sourceDir: string, targetDir: string): Promise<number> {
  const target = resolve(targetDir);
  try {
    const manifest = await backupData(sourceDir, target);
    console.log(`备份完成：${manifest.entries.length} 个条目，清单时间 ${manifest.createdAt}`);
    console.log(`目标目录：${target}`);
    return 0;
  } catch (error) {
    return reportMaintenanceError('备份失败', error);
  }
}

/** 从备份目录恢复到全新的数据目录；目标必须不存在。 */
async function runRestore(backupDir: string, newDataDir: string): Promise<number> {
  const target = resolve(newDataDir);
  try {
    const manifest = await restoreData(resolve(backupDir), target);
    console.log(`恢复完成：${manifest.entries.length} 个条目，清单时间 ${manifest.createdAt}`);
    console.log(`新数据目录：${target}`);
    return 0;
  } catch (error) {
    return reportMaintenanceError('恢复失败', error);
  }
}

const USAGE = `用法：cli <命令>

  start              前台启动服务（等价于直接运行 main.ts）
  init-admin         初始化管理员凭据（密码从标准输入读取，不回显）
  doctor             检查 Node、Git、文本模型配置、管理员凭据与 HTTP 探针
  backup <targetDir> 备份数据目录（源为 PI_WORKSPACE_DATA_DIR 或默认 data）
  restore <backupDir> <newDataDir>
                     从备份恢复到全新的数据目录
  help               显示本帮助
`;

/** 校验参数个数；个数不符时输出用法并返回退出码 2，避免误操作被静默忽略。 */
function expectArgs(command: string, args: string[], count: number): number | undefined {
  if (args.length === count) return undefined;
  const expected = count === 0 ? `${command} 不接受额外参数` : `${command} 需要 ${count} 个参数`;
  console.error(`${expected}（收到 ${args.length} 个）\n\n${USAGE}`);
  return 2;
}

/**
 * CLI 主函数：解析命令并返回退出码。
 *
 * @param argv 不含 node 与脚本路径的参数列表。
 */
export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case 'start': {
      const invalid = expectArgs('start', args, 0);
      if (invalid !== undefined) return invalid;
      // 直接在本进程加载 main.ts：信号处理、退出码与直接运行完全一致。
      // Node 的 exitCode setter 接受数字字符串，这里统一规范化为 number 返回。
      await import('./main.ts');
      return Number(process.exitCode ?? 0);
    }
    case 'init-admin': {
      const invalid = expectArgs('init-admin', args, 0);
      if (invalid !== undefined) return invalid;
      // main.ts 用 argv[2] 判定 --init-admin，因此必须由子进程带上真实参数。
      return runMainProcess(['--init-admin']);
    }
    case 'doctor': {
      const invalid = expectArgs('doctor', args, 0);
      if (invalid !== undefined) return invalid;
      const report = await runDoctor();
      console.log(formatDoctor(report));
      return report.exitCode;
    }
    case 'backup': {
      const invalid = expectArgs('backup', args, 1);
      if (invalid !== undefined) return invalid;
      return runBackup(resolveDataDir(process.env), args[0]);
    }
    case 'restore': {
      const invalid = expectArgs('restore', args, 2);
      if (invalid !== undefined) return invalid;
      return runRestore(args[0], args[1]);
    }
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return 0;
    case undefined:
      console.error(USAGE);
      return 2;
    default:
      console.error(`未知命令：${command}\n\n${USAGE}`);
      return 2;
  }
}

/** 仅在直接执行本文件时运行，import 本模块不产生副作用。 */
const isDirectRun = process.argv[1] !== undefined
  && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error('CLI 执行失败');
      process.exitCode = 1;
    },
  );
}
