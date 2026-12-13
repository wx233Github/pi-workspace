import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import WebSocket from 'ws';
import { z } from 'zod';
import { ADMIN_SESSION_COOKIE } from './admin-auth.ts';
import { readFileContent, WorkspaceFileError } from './workspace-files.ts';

/**
 * P6 远端机器目录与转发客户端。
 *
 * 设计：远端复用同版本的完整 Pi Workspace 实例，本机只做认证转发，不复制远端数据、
 * 不做第二套调度。本模块负责两件事：
 *
 * 1. 读取部署方写在 `<dataDir>/remote-machines.json` 的机器目录（严格版本 1）；
 * 2. 以远端管理员会话转发 HTTP 与 WebSocket，凭据只从配置指定的环境变量读取。
 *
 * 安全边界：
 * - 配置文件按普通文件读取：拒绝符号链接、非普通文件与规范路径不一致，读取有上限；
 * - 目录中不含凭据、也不含密码：凭据只由 {@link RemoteMachine.passwordEnv} 指向的
 *   环境变量在登录时读取，配置对象与 DTO 都不携带 password；
 * - 远端会话 Cookie 只保存在本进程内存，从不写入配置、日志或浏览器响应；
 * - 代理请求一律重新构造请求头：不转发本地 Cookie、Authorization、Host；
 * - 不向调用方传播远端响应头（含 set-cookie）与远端异常原文。
 */

/** 部署配置文件名（相对数据目录）。 */
export const REMOTE_MACHINES_FILE_NAME = 'remote-machines.json';
/** 配置文件读取上限：64 KiB。 */
export const MAX_REMOTE_CONFIG_BYTES = 64 * 1024;
/** 单个远端代理响应读取上限；超过按上游不可用处理，避免无界缓冲。 */
export const MAX_PROXY_RESPONSE_BYTES = 8 * 1024 * 1024;
/** 远端 WebSocket 单帧上限；快照类命令结果可能较大，仍需有界。 */
export const MAX_PROXY_EVENT_BYTES = 8 * 1024 * 1024;
/** 远端 HTTP 请求默认超时。 */
export const REMOTE_REQUEST_TIMEOUT_MS = 15_000;
/** 远端 WebSocket 握手默认超时。 */
export const REMOTE_WS_HANDSHAKE_TIMEOUT_MS = 10_000;
/** 远端登录路由；与 admin-auth 注册的实际路径一致。 */
export const REMOTE_LOGIN_PATH = '/api/v1/admin/login';
/** 远端实时路由；与 realtime 注册的实际路径一致。 */
export const REMOTE_WS_PATH = '/api/v1/ws';

/** 配置错误码，供启动失败时区分不可读与不合法。 */
export type RemoteMachinesConfigErrorCode = 'CONFIG_UNREADABLE' | 'CONFIG_INVALID';

/** 固定安全文案：不含路径、URL、环境变量名或凭据。 */
const CONFIG_MESSAGES: Record<RemoteMachinesConfigErrorCode, string> = {
  CONFIG_UNREADABLE: 'Remote machines config is unreadable',
  CONFIG_INVALID: 'Remote machines config is invalid',
};

/**
 * 机器目录配置错误。
 *
 * `field` 只给出错字段路径（如 `machines.0.origin`），不含字段取值。
 */
export class RemoteMachinesConfigError extends Error {
  readonly code: RemoteMachinesConfigErrorCode;
  readonly field: string | undefined;

  constructor(code: RemoteMachinesConfigErrorCode, field?: string) {
    super(CONFIG_MESSAGES[code]);
    this.name = 'RemoteMachinesConfigError';
    this.code = code;
    this.field = field;
  }
}

/** 代理失败分类；路由据此映射固定状态码与文案。 */
export type RemoteProxyErrorCode = 'NOT_FOUND' | 'UNAVAILABLE' | 'UNAUTHORIZED' | 'TIMEOUT';

/** 代理错误；message 固定安全，不透出远端原文。 */
export class RemoteProxyError extends Error {
  readonly code: RemoteProxyErrorCode;

  constructor(code: RemoteProxyErrorCode) {
    super('Remote machine request failed');
    this.name = 'RemoteProxyError';
    this.code = code;
  }
}

/** 一条已校验的远端机器配置；不含凭据。 */
export interface RemoteMachine {
  /** 目录内唯一 ID，同时是代理路由参数。 */
  id: string;
  /** 展示名。 */
  name: string;
  /** 远端实例 Origin：https，或回环地址上的 http。 */
  origin: string;
  /** 持有远端管理员密码的环境变量名；值只在登录时读取。 */
  passwordEnv: string;
}

/** 控制字符检查，避免把不可见字符带进名称。 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Origin 白名单：必须是规范 origin 本身（无路径、查询、fragment 与凭据），
 * 且只能是 HTTPS，或 127.0.0.1 / ::1 回环上的明文 HTTP。
 */
function isAllowedOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false;
  // origin 与原文严格相等：拒绝尾斜杠、路径、默认端口写法与大小写差异。
  if (url.origin !== value) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:'
    && (url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1');
}

/** 机器 ID：单段、可用于 URL 路径，且不会与保留值 `local` 冲突。 */
const MachineIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

const MachineNameSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !hasControlCharacter(value));

const OriginSchema = z.string().min(1).max(2048).refine(isAllowedOrigin);

/** 凭据只允许指向 `PI_REMOTE_*` 环境变量，不接受字面量。 */
const PasswordEnvSchema = z.string().regex(/^PI_REMOTE_[A-Z0-9_]{1,120}$/);

const RemoteMachineSchema = z.strictObject({
  id: MachineIdSchema,
  name: MachineNameSchema,
  origin: OriginSchema,
  passwordEnv: PasswordEnvSchema,
});

const RemoteMachinesFileSchema = z.strictObject({
  version: z.literal(1),
  machines: z
    .array(RemoteMachineSchema)
    .max(8)
    .refine((machines) => new Set(machines.map((machine) => machine.id)).size === machines.length)
    // `local` 是本机目录条目的保留 ID，配置远端不得占用。
    .refine((machines) => machines.every((machine) => machine.id !== 'local')),
});

/** 把 zod 首个问题转成字段路径；不含取值。 */
function issueField(error: z.ZodError): string {
  const [issue] = error.issues;
  const path = issue.path.map((part) => String(part)).join('.');
  return path === '' ? 'root' : path;
}

/**
 * 读取并校验远端机器目录。
 *
 * 文件缺失（或数据目录尚未创建）等同未配置，返回空数组且不创建任何文件；
 * 存在的配置必须通过严格 schema，未知字段、越界条目、重复 ID、`local` ID、
 * 非 HTTPS 非回环 origin、含凭据的 URL、非 `PI_REMOTE_*` 环境变量名一律拒绝。
 *
 * @param dataDir 应用数据目录的绝对路径。
 * @returns 按配置顺序排列的远端机器；不含凭据。
 * @throws {RemoteMachinesConfigError} 数据目录参数非法、配置不可读或不合法。
 */
export async function loadRemoteMachinesConfig(dataDir: string): Promise<RemoteMachine[]> {
  if (typeof dataDir !== 'string' || dataDir.length === 0 || dataDir.includes('\u0000') || !isAbsolute(dataDir)) {
    throw new RemoteMachinesConfigError('CONFIG_INVALID', 'dataDir');
  }
  const canonicalDataDir = await realpath(dataDir).catch(() => undefined);
  // 数据目录尚未创建：没有配置可读，也不创建目录。
  if (canonicalDataDir === undefined) return [];

  const file = join(canonicalDataDir, REMOTE_MACHINES_FILE_NAME);
  const inspected = await lstat(file).then(
    (info) => ({ info }),
    (error: unknown) => ({ error }),
  );
  if ('error' in inspected) {
    if ((inspected.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return [];
    throw new RemoteMachinesConfigError('CONFIG_UNREADABLE');
  }
  if (inspected.info.isSymbolicLink() || !inspected.info.isFile()) {
    throw new RemoteMachinesConfigError('CONFIG_UNREADABLE');
  }
  // 规范路径必须等于字面路径：数据目录或文件被换成符号链接时同样拒绝。
  const canonical = await realpath(file).catch(() => undefined);
  if (canonical !== file) throw new RemoteMachinesConfigError('CONFIG_UNREADABLE');

  let text: string;
  try {
    text = (await readFileContent(canonicalDataDir, REMOTE_MACHINES_FILE_NAME, {
      maxBytes: MAX_REMOTE_CONFIG_BYTES,
    })).text;
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw new RemoteMachinesConfigError('CONFIG_UNREADABLE');
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RemoteMachinesConfigError('CONFIG_INVALID', 'root');
  }
  const parsed = RemoteMachinesFileSchema.safeParse(raw);
  if (!parsed.success) throw new RemoteMachinesConfigError('CONFIG_INVALID', issueField(parsed.error));

  return parsed.data.machines.map((machine) => Object.freeze({
    id: machine.id,
    name: machine.name,
    origin: machine.origin,
    passwordEnv: machine.passwordEnv,
  }));
}

/** 代理请求：路径已是 `/api/v1/...`，query 保持原始编码。 */
export interface RemoteProxyRequest {
  method: string;
  path: string;
  query?: string;
  body?: string;
}

/** 代理响应：只保留状态码与 JSON 字节。 */
export interface RemoteProxyResponse {
  status: number;
  body: Buffer;
}

/** 从响应头取出远端管理员会话 Cookie；只接受目标 cookie 名与安全值。 */
function readSessionCookie(headers: Headers): string | undefined {
  for (const raw of headers.getSetCookie()) {
    const [pair] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    if (pair.slice(0, eq).trim() !== ADMIN_SESSION_COOKIE) continue;
    const value = pair.slice(eq + 1).trim();
    if (value.length === 0 || /[\s;]/.test(value)) return undefined;
    return `${ADMIN_SESSION_COOKIE}=${value}`;
  }
  return undefined;
}

/** 有界读取响应体；超限或读取失败按上游不可用处理。 */
async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new RemoteProxyError('UNAVAILABLE');
  }
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RemoteProxyError('UNAVAILABLE');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof RemoteProxyError) throw error;
    // 正文读取超时（AbortSignal.timeout 触发）与传输错误都按上游不可用收敛。
    await reader.cancel().catch(() => undefined);
    throw new RemoteProxyError(isTimeoutError(error) ? 'TIMEOUT' : 'UNAVAILABLE');
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** 判断 fetch 失败是否为超时；其余一律按不可达处理。 */
function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

/** WebSocket 握手被远端以 401 拒绝时 ws 的固定错误文案。 */
function isUnauthorizedHandshake(error: unknown): boolean {
  return error instanceof Error && /^Unexpected server response: 401\b/.test(error.message);
}

/**
 * 远端机器代理客户端。
 *
 * 远端会话 Cookie 仅缓存在本实例内存中；401 时最多重新登录一次。
 * 每次请求都重新构造请求头，本地 Cookie / Authorization / Host 不会进入远端请求。
 */
export class RemoteMachineClient {
  private readonly machines: Map<string, RemoteMachine>;
  private readonly cookies = new Map<string, string>();
  /** 进行中的登录：同一机器的并发请求共用一次登录，避免重复建会话与触发限流。 */
  private readonly logins = new Map<string, Promise<string>>();
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;

  constructor(
    machines: readonly RemoteMachine[],
    options: { requestTimeoutMs?: number; handshakeTimeoutMs?: number } = {},
  ) {
    this.machines = new Map(machines.map((machine) => [machine.id, machine]));
    this.requestTimeoutMs = options.requestTimeoutMs ?? REMOTE_REQUEST_TIMEOUT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? REMOTE_WS_HANDSHAKE_TIMEOUT_MS;
  }

  /** 按目录 ID 取配置；不存在返回 undefined。 */
  machine(machineId: string): RemoteMachine | undefined {
    return this.machines.get(machineId);
  }

  /** 取配置；不存在抛 NOT_FOUND（路由已先行 404，这里是防御性兜底）。 */
  private require(machineId: string): RemoteMachine {
    const machine = this.machines.get(machineId);
    if (machine === undefined) throw new RemoteProxyError('NOT_FOUND');
    return machine;
  }

  /**
   * 用配置指定的环境变量登录远端，缓存并返回 Cookie。
   *
   * 密码只在此处从环境变量读取，不进入缓存、日志或错误信息。
   */
  private async login(machine: RemoteMachine): Promise<string> {
    const pending = this.logins.get(machine.id);
    if (pending !== undefined) return pending;
    const started = this.performLogin(machine).finally(() => {
      if (this.logins.get(machine.id) === started) this.logins.delete(machine.id);
    });
    this.logins.set(machine.id, started);
    return started;
  }

  /** 实际执行登录；并发入口见 {@link login}。 */
  private async performLogin(machine: RemoteMachine): Promise<string> {
    const password = process.env[machine.passwordEnv];
    if (typeof password !== 'string' || password.length === 0) throw new RemoteProxyError('UNAVAILABLE');

    let response: Response;
    try {
      response = await fetch(new URL(REMOTE_LOGIN_PATH, machine.origin), {
        method: 'POST',
        headers: {
          origin: machine.origin,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ password }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      throw new RemoteProxyError(isTimeoutError(error) ? 'TIMEOUT' : 'UNAVAILABLE');
    }
    if (response.status !== 200) {
      // 非成功响应只释放连接：内容不解析、不回显。
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteProxyError(response.status === 401 ? 'UNAUTHORIZED' : 'UNAVAILABLE');
    }
    const cookie = readSessionCookie(response.headers);
    if (cookie === undefined) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteProxyError('UNAVAILABLE');
    }
    // 成功登录也必须完整读完有界响应体：正文超限或读取超时不得被静默接受。
    await readBoundedBody(response, 64 * 1024);
    this.cookies.set(machine.id, cookie);
    return cookie;
  }

  /** 取已缓存 Cookie，缺失时登录。 */
  private async cookieFor(machine: RemoteMachine): Promise<string> {
    const cached = this.cookies.get(machine.id);
    if (cached !== undefined) return cached;
    return this.login(machine);
  }

  /** 单次转发；异常统一收敛为 RemoteProxyError。 */
  private async dispatch(
    machine: RemoteMachine,
    url: URL,
    request: RemoteProxyRequest,
  ): Promise<Response> {
    const cookie = await this.cookieFor(machine);
    const headers: Record<string, string> = {
      // 远端 Origin 覆盖为本机配置的远端 origin；本地 Origin 不转发。
      origin: machine.origin,
      accept: 'application/json',
      cookie,
    };
    if (request.body !== undefined) headers['content-type'] = 'application/json';
    try {
      return await fetch(url, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      throw new RemoteProxyError(isTimeoutError(error) ? 'TIMEOUT' : 'UNAVAILABLE');
    }
  }

  /**
   * 转发一个业务 API 请求。
   *
   * 远端返回 401 时清掉缓存并重新登录，最多重试一次；仍失败按认证失败收敛。
   * 只接受 JSON 响应，响应头不向调用方透传。
   *
   * @param machineId 目录 ID。
   * @param request 已由路由校验过的方法、路径与 query。
   * @returns 远端状态码与有界 JSON 字节。
   * @throws {RemoteProxyError} 机器不存在、远端不可达、超时或认证失败。
   */
  async proxy(machineId: string, request: RemoteProxyRequest): Promise<RemoteProxyResponse> {
    const machine = this.require(machineId);
    const url = new URL(`${request.path}${request.query === undefined || request.query === '' ? '' : `?${request.query}`}`, machine.origin);
    // 防御性复核：路径只能落在远端 /api/v1 下，且不得改变 origin。
    if (url.origin !== machine.origin || !url.pathname.startsWith('/api/v1/')) {
      throw new RemoteProxyError('UNAVAILABLE');
    }

    let response = await this.dispatch(machine, url, request);
    if (response.status === 401) {
      // 重试前先释放第一个 401 响应体，避免连接悬空。
      await response.body?.cancel().catch(() => undefined);
      this.cookies.delete(machine.id);
      response = await this.dispatch(machine, url, request);
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new RemoteProxyError('UNAUTHORIZED');
      }
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteProxyError('UNAVAILABLE');
    }
    return { status: response.status, body: await readBoundedBody(response, MAX_PROXY_RESPONSE_BYTES) };
  }

  /**
   * 建立到远端实时端点的 WebSocket 连接。
   *
   * 携带远端 Origin 与远端 Cookie；握手被 401 拒绝时最多重新登录并重试一次。
   * 不跟随重定向，不开启压缩扩展。
   *
   * @param machineId 目录 ID。
   * @returns 已打开的远端连接。
   * @throws {RemoteProxyError} 机器不存在、远端不可达、超时或认证失败。
   */
  async openWebSocket(machineId: string): Promise<WebSocket> {
    const machine = this.require(machineId);
    let cookie = await this.cookieFor(machine);
    try {
      return await this.connect(machine, cookie);
    } catch (error) {
      if (!isUnauthorizedHandshake(error)) throw new RemoteProxyError('UNAVAILABLE');
      this.cookies.delete(machine.id);
      cookie = await this.cookieFor(machine);
      try {
        return await this.connect(machine, cookie);
      } catch {
        throw new RemoteProxyError('UNAUTHORIZED');
      }
    }
  }

  /** 单次握手；401 以固定错误文案拒绝，供上层识别后刷新。 */
  private connect(machine: RemoteMachine, cookie: string): Promise<WebSocket> {
    const url = new URL(REMOTE_WS_PATH, machine.origin).toString();
    return new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: { origin: machine.origin, cookie },
        handshakeTimeout: this.handshakeTimeoutMs,
        maxPayload: MAX_PROXY_EVENT_BYTES,
        perMessageDeflate: false,
        followRedirects: false,
      });
      const cleanup = (): void => {
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('unexpected-response', onUnexpected);
      };
      const onOpen = (): void => {
        cleanup();
        resolve(socket);
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onUnexpected = (_request: unknown, response: { statusCode?: number }): void => {
        socket.off('open', onOpen);
        socket.off('error', onError);
        // CONNECTING 态 terminate 会异步 emit error；保留兜底监听直到 close，避免 uncaught。
        socket.on('error', () => undefined);
        socket.terminate();
        reject(new Error(`Unexpected server response: ${response.statusCode ?? 0}`));
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('unexpected-response', onUnexpected);
    });
  }
}
