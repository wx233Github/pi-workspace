import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import WebSocket, { type RawData } from 'ws';
import {
  CommandEnvelopeSchema,
  CommandResultSchema,
  EventEnvelopeSchema,
  MAX_COMMAND_BYTES,
  TerminalCommandEnvelopeSchema,
  TerminalEventEnvelopeSchema,
  WorkspaceCommandEnvelopeSchema,
} from '@pi-workspace/protocol';
import {
  LOCAL_MACHINE_SUMMARY,
  MachineListSchema,
  MachineParamsSchema,
  type MachineSummary,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import {
  MAX_PROXY_EVENT_BYTES,
  RemoteMachineClient,
  RemoteProxyError,
  type RemoteMachine,
} from './remote-machines.ts';

/**
 * P6 机器目录与远端转发 HTTP/WS 路由。
 *
 * - `GET /api/v1/machines`：本地管理员守卫下的只读目录，只含本机与配置远端，
 *   不探测远端，因此不宣称任何在线状态；
 * - `/api/v1/machines/:machineId/proxy/*`：把白名单内的现有业务 API 转发到远端；
 * - `/api/v1/machines/:machineId/proxy/ws`：把实时连接透传到远端 `/api/v1/ws`。
 *
 * 代理只做认证转发：本地会话、Origin 与 CSRF 校验仍在本机执行，远端仍执行自己的
 * 权限与路径检查。本地 Cookie / Authorization / Host 不进入远端请求，远端
 * set-cookie 不回浏览器，任何远端异常只映射为固定安全文案。
 */

/** 本机写操作允许的 Origin，与其余写路由同一口径。 */
const PROXY_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const;

/**
 * 允许转发的业务 API 首段。
 *
 * 明确不包含 `auth`、`admin`、`machines`、`ws`：认证、机器目录与实时升级不得经代理，
 * 否则会把远端凭据入口或第二跳代理暴露给浏览器。
 */
const ALLOWED_FIRST_SEGMENTS = new Set([
  'projects',
  'workspaces',
  'sessions',
  'tasks',
  'workflows',
  'models',
  'resources',
  'runtime',
]);

/** 单段路径字符集：只允许不透明令牌与固定字面量。 */
const PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;
/** 代理路径与查询的长度上限，避免构造超长上游请求。 */
const MAX_PROXY_PATH_LENGTH = 2048;
/**
 * query 上限对齐 Node 默认 maxHeaderSize（16384）：请求行计入头部大小，
 * 超过该长度的请求在传输层就会被拒绝，因此这里不会额外缩小正常输入范围。
 * files API 的 workspace 相对路径最长 4096 字符，经 URLSearchParams 编码后
 * （含中文等多字节字符）仍落在该上限内。
 */
const MAX_PROXY_QUERY_LENGTH = 16 * 1024;
/** 本机连接允许积压的未发送字节；超过视为慢客户端并断开。 */
const MAX_BUFFERED_BYTES = 1 << 20; // 1 MiB
/** 远端握手完成前允许暂存的本机命令条数（单条上限 64 KiB，故总量有界）。 */
const MAX_PENDING_MESSAGES = 64;
/** WebSocket.OPEN 数值；避免为类型引入额外运行时依赖。 */
const WS_OPEN = 1;
/** 应用级关闭码：本地会话失效。 */
const CLOSE_UNAUTHORIZED = 4401;
/** 应用级关闭码：机器不存在。 */
const CLOSE_NOT_FOUND = 4404;
/** 关闭码：协议/上游错误。 */
const CLOSE_PROTOCOL_ERROR = 1002;
/** 关闭码：不支持的帧类型。 */
const CLOSE_UNSUPPORTED_DATA = 1003;
/** 关闭码：慢消费者背压。 */
const CLOSE_SLOW_CONSUMER = 1013;
/** 关闭码：上游不可用。 */
const CLOSE_UPSTREAM = 1011;

/** 机器目录路由依赖。 */
export interface MachinesHttpOptions {
  /** 本地管理员会话守卫。 */
  guard: AdminAuthGuard['guard'];
  /** 本地会话只读校验；WebSocket 每次转发前复检，logout 后旧连接立即失效。 */
  authorize: AdminAuthGuard['authorize'];
  /** 本机允许的 Origin；写操作必须精确匹配。 */
  allowedOrigin: string;
  /** 部署配置的远端机器；本机条目由本模块固定补齐。 */
  machines: readonly RemoteMachine[];
  /** 远端请求超时，默认由客户端决定；测试可注入更短值。 */
  requestTimeoutMs?: number;
}

/** 与其余路由一致的安全错误响应。 */
function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

/** 目录条目：本机固定在前，其后是配置远端；不含 origin 或凭据。 */
function toCatalog(machines: readonly RemoteMachine[]): MachineSummary[] {
  return [
    LOCAL_MACHINE_SUMMARY,
    ...machines.map((machine) => ({ id: machine.id, name: machine.name, kind: 'remote' as const })),
  ];
}

/** 代理失败到 HTTP 的固定映射；不携带任何远端原文。 */
function proxyErrorResponse(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof RemoteProxyError) {
    switch (error.code) {
      case 'NOT_FOUND':
        return { status: 404, code: 'MACHINE_NOT_FOUND', message: 'Machine not found' };
      case 'UNAUTHORIZED':
        return { status: 502, code: 'UPSTREAM_UNAUTHORIZED', message: 'Remote authentication failed' };
      case 'TIMEOUT':
        return { status: 504, code: 'UPSTREAM_TIMEOUT', message: 'Remote machine timed out' };
      default:
        return { status: 502, code: 'UPSTREAM_UNAVAILABLE', message: 'Remote machine is unavailable' };
    }
  }
  return { status: 502, code: 'UPSTREAM_UNAVAILABLE', message: 'Remote machine is unavailable' };
}

/**
 * 上游 4xx/5xx 只保留安全形态的 error.code。
 *
 * message、detail、requestId 等字段一律不回到浏览器：远端错误正文可能含内部信息。
 */
function readUpstreamErrorCode(body: Buffer): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return 'UPSTREAM_ERROR';
  }
  const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UPSTREAM_ERROR';
}

/** 路由参数只取 machineId；通配参数 `*` 不参与校验。 */
function readMachineId(request: FastifyRequest): string | undefined {
  const params = request.params as { machineId?: unknown } | undefined;
  const parsed = MachineParamsSchema.safeParse({ machineId: params?.machineId });
  return parsed.success ? parsed.data.machineId : undefined;
}

/**
 * 校验并归一化代理目标路径。
 *
 * 只接受 `/api/v1/machines/<id>/proxy/<业务路径>` 形式：拒绝任意 URL、`..`、`.`、
 * 双斜杠、反斜杠、百分号编码（避免解码差异绕过）与白名单外的首段。
 * query 原样转发（远端仍按自己的校验处理），但拒绝 fragment、反斜杠与控制字符。
 */
function parseProxyTarget(
  rawUrl: string,
  machineId: string,
): { ok: true; path: string; query: string } | { ok: false; status: number; code: string; message: string } {
  const prefix = '/api/v1/machines/';
  if (!rawUrl.startsWith(prefix)) {
    return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
  }
  const idStart = prefix.length;
  const proxyAt = rawUrl.indexOf('/proxy/', idStart);
  if (proxyAt === -1) {
    return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
  }
  // 原始 ID 必须与路由参数完全一致：编码形式不同即拒绝，避免路径解析差异。
  if (rawUrl.slice(idStart, proxyAt) !== machineId) {
    return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
  }

  const rest = rawUrl.slice(proxyAt + '/proxy/'.length);
  const queryAt = rest.indexOf('?');
  const rawPath = queryAt === -1 ? rest : rest.slice(0, queryAt);
  const query = queryAt === -1 ? '' : rest.slice(queryAt + 1);

  if (rawPath.length === 0 || rawPath.length > MAX_PROXY_PATH_LENGTH) {
    return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
  }
  if (query.length > MAX_PROXY_QUERY_LENGTH || query.includes('#') || query.includes('\\')) {
    return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
  }
  for (const character of query) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
    }
  }

  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || !PATH_SEGMENT.test(segment)) {
      return { ok: false, status: 400, code: 'INVALID_PROXY_PATH', message: 'Invalid proxy path' };
    }
  }
  if (!ALLOWED_FIRST_SEGMENTS.has(segments[0])) {
    return { ok: false, status: 403, code: 'PROXY_PATH_FORBIDDEN', message: 'Proxy path is not allowed' };
  }
  return { ok: true, path: `/api/v1/${segments.join('/')}`, query };
}

/** 从 ws 帧读取 UTF-8 文本；二进制帧返回 undefined。 */
function readFrameText(data: RawData): string | undefined {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return undefined;
}

/** 本机命令信封：三种作用域任一种通过即视为合法。 */
function parseCommandEnvelope(raw: unknown): { ok: true } | { ok: false; requestId: string } {
  const requestId = typeof (raw as { requestId?: unknown } | null)?.requestId === 'string'
    ? ((raw as { requestId: string }).requestId)
    : '';
  const valid = CommandEnvelopeSchema.safeParse(raw).success
    || WorkspaceCommandEnvelopeSchema.safeParse(raw).success
    || TerminalCommandEnvelopeSchema.safeParse(raw).success;
  return valid ? { ok: true } : { ok: false, requestId };
}

/** 远端消息：事件信封、终端事件信封或命令结果；其余一律视为协议违规。 */
function isForwardableEvent(raw: unknown): boolean {
  return EventEnvelopeSchema.safeParse(raw).success
    || TerminalEventEnvelopeSchema.safeParse(raw).success
    || CommandResultSchema.safeParse(raw).success;
}

/** 本机命令错误回执；结构与实时协议一致，不含内部信息。 */
function sendCommandError(socket: WebSocket, requestId: string, code: string, message: string): void {
  if (socket.readyState !== WS_OPEN) return;
  socket.send(JSON.stringify({ requestId, ok: false, error: { code, message, retryable: false } }));
}

/**
 * 注册机器目录与代理路由。
 *
 * 先注册 WS 路由再注册 HTTP 通配路由，避免 `/proxy/ws` 被通配路由吞掉。
 *
 * @param app Fastify 实例（调用方需先加载 @fastify/websocket）。
 * @param options 守卫、Origin 与远端目录。
 */
export function registerMachinesHttp(app: FastifyInstance, options: MachinesHttpOptions): void {
  const client = new RemoteMachineClient(options.machines, {
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
  });

  app.get('/api/v1/machines', { preHandler: options.guard }, async (request, reply) => {
    try {
      return MachineListSchema.parse({ machines: toCatalog(options.machines) });
    } catch {
      request.log.error('Machine catalog query failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  });

  app.get('/api/v1/machines/:machineId/proxy/ws', {
    websocket: true,
    preValidation: async (request, reply) => {
      if (request.headers.origin !== options.allowedOrigin) {
        return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
      }
      // 直接查会话而不是复用 guard：guard 已发响应时再写 404 会二次发送。
      if (!options.authorize(request)) {
        return sendError(reply, request, 401, 'UNAUTHENTICATED', 'Authentication required');
      }
      const machineId = readMachineId(request);
      if (machineId === undefined || client.machine(machineId) === undefined) {
        return sendError(reply, request, 404, 'MACHINE_NOT_FOUND', 'Machine not found');
      }
    },
  }, (socket, request) => {
    void proxySocket(socket, request);
  });

  /**
   * 把本机连接与远端连接桥接起来。
   *
   * 只关两条 socket，不向远端发送 abort 或任何生命周期命令：远端 Agent 的存活
   * 由远端自己的运行时管理，与本机浏览器断线无关。
   */
  async function proxySocket(local: WebSocket, request: FastifyRequest): Promise<void> {
    const machineId = readMachineId(request);
    if (machineId === undefined) {
      local.close(CLOSE_NOT_FOUND);
      return;
    }

    let closed = false;
    /** 远端连接在握手完成后写入；未写入时命令进入有界队列。 */
    const link: { remote?: WebSocket } = {};
    /** 远端握手期间暂存的本机命令；有界且保序，握手完成后按序冲刷。 */
    const pending: string[] = [];

    const closeBoth = (code: number): void => {
      if (closed) return;
      closed = true;
      try {
        local.close(code);
      } catch {
        // 已关闭。
      }
      const remote = link.remote;
      if (remote !== undefined) {
        try {
          remote.close(1000);
        } catch {
          // 已关闭。
        }
      }
    };

    /** 握手完成后使用；未完成时命令只入队，不丢也不越序。 */
    const forward = (text: string): void => {
      const remote = link.remote;
      if (closed || remote === undefined || remote.readyState !== WS_OPEN) return;
      if (!options.authorize(request)) {
        closeBoth(CLOSE_UNAUTHORIZED);
        return;
      }
      if (remote.bufferedAmount > MAX_BUFFERED_BYTES) {
        closeBoth(CLOSE_SLOW_CONSUMER);
        return;
      }
      remote.send(text);
    };

    // 必须在 await 远端握手前同步绑定：浏览器 onopen 后立刻发的 subscribe 不能丢，
    // 握手中断开也必须在本地立即收敛，避免遗留远端 socket。
    local.on('message', (data: RawData, isBinary: boolean) => {
      if (closed) return;
      if (isBinary) {
        closeBoth(CLOSE_UNSUPPORTED_DATA);
        return;
      }
      const text = readFrameText(data);
      if (text === undefined) {
        closeBoth(CLOSE_UNSUPPORTED_DATA);
        return;
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_COMMAND_BYTES) {
        sendCommandError(local, '', 'MESSAGE_TOO_LARGE', 'Command is too large');
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        sendCommandError(local, '', 'INVALID_COMMAND', 'Invalid command envelope');
        return;
      }
      const envelope = parseCommandEnvelope(raw);
      if (!envelope.ok) {
        sendCommandError(local, envelope.requestId, 'INVALID_COMMAND', 'Invalid command envelope');
        return;
      }
      // 每次转发前复检登录态：本机 logout 后旧连接不得继续控制远端。
      if (!options.authorize(request)) {
        closeBoth(CLOSE_UNAUTHORIZED);
        return;
      }
      if (link.remote === undefined) {
        if (pending.length >= MAX_PENDING_MESSAGES) {
          closeBoth(CLOSE_SLOW_CONSUMER);
          return;
        }
        pending.push(text);
        return;
      }
      forward(text);
    });

    local.on('close', () => closeBoth(1000));
    local.on('error', () => closeBoth(CLOSE_PROTOCOL_ERROR));

    let opened: WebSocket | undefined;
    try {
      opened = await client.openWebSocket(machineId);
    } catch {
      closeBoth(CLOSE_UPSTREAM);
      return;
    }
    // 握手期间本地已断开或登录态已失效：收掉远端连接，不再建立转发。
    if (closed || opened === undefined || local.readyState !== WS_OPEN) {
      try {
        opened?.close(1000);
      } catch {
        // 已关闭。
      }
      return;
    }
    link.remote = opened;
    const remoteSocket = opened;
    // 防御性兜底：本地在等待握手期间已断开时，不再保留远端连接。
    if (closed) {
      try {
        remoteSocket.close(1000);
      } catch {
        // 已关闭。
      }
      return;
    }

    remoteSocket.on('message', (data: RawData, isBinary: boolean) => {
      if (closed) return;
      if (isBinary) {
        closeBoth(CLOSE_UPSTREAM);
        return;
      }
      const text = readFrameText(data);
      if (text === undefined || Buffer.byteLength(text, 'utf8') > MAX_PROXY_EVENT_BYTES) {
        closeBoth(CLOSE_UPSTREAM);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        closeBoth(CLOSE_UPSTREAM);
        return;
      }
      if (!isForwardableEvent(raw)) {
        closeBoth(CLOSE_UPSTREAM);
        return;
      }
      if (local.readyState !== WS_OPEN) return;
      if (local.bufferedAmount > MAX_BUFFERED_BYTES) {
        closeBoth(CLOSE_SLOW_CONSUMER);
        return;
      }
      if (!options.authorize(request)) {
        closeBoth(CLOSE_UNAUTHORIZED);
        return;
      }
      local.send(text);
    });

    remoteSocket.on('close', () => closeBoth(CLOSE_UPSTREAM));
    remoteSocket.on('error', () => closeBoth(CLOSE_UPSTREAM));

    // 保序冲刷握手期间暂存的命令；不等待远端 ACK 才处理下一条。
    for (const text of pending.splice(0)) forward(text);
  }

  /**
   * 业务 API 代理。
   *
   * 写操作先校验本地 Origin（CSRF），再以远端 Origin 覆盖；只转发 JSON 请求体，
   * 只回 JSON 响应体与 content-type，其余响应头（含 set-cookie）一律丢弃。
   */
  const proxyHandler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    const machineId = readMachineId(request);
    if (machineId === undefined || client.machine(machineId) === undefined) {
      return sendError(reply, request, 404, 'MACHINE_NOT_FOUND', 'Machine not found');
    }
    const method = request.method.toUpperCase();
    if (method !== 'GET' && request.headers.origin !== options.allowedOrigin) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }

    const target = parseProxyTarget(request.raw.url ?? '', machineId);
    if (!target.ok) return sendError(reply, request, target.status, target.code, target.message);

    let body: string | undefined;
    if (method !== 'GET') {
      const contentType = (request.headers['content-type'] ?? '').toLowerCase();
      if (request.body !== undefined && request.body !== null) {
        if (!contentType.startsWith('application/json')) {
          return sendError(reply, request, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Only JSON request bodies are supported');
        }
        body = JSON.stringify(request.body);
      }
    }

    try {
      const response = await client.proxy(machineId, {
        method,
        path: target.path,
        ...(target.query === '' ? {} : { query: target.query }),
        ...(body === undefined ? {} : { body }),
      });
      // 上游业务错误只保留安全 code，正文与文案固定，避免把远端内部信息带给浏览器。
      if (response.status >= 400) {
        return sendError(reply, request, response.status, readUpstreamErrorCode(response.body), 'Remote request failed');
      }
      reply.header('content-type', 'application/json');
      return reply.code(response.status).send(response.body);
    } catch (error) {
      const mapped = proxyErrorResponse(error);
      // 固定日志：不写远端异常原文、URL 或凭据。
      request.log.error('Remote machine proxy failed');
      return sendError(reply, request, mapped.status, mapped.code, mapped.message);
    }
  };

  app.route({
    method: [...PROXY_METHODS],
    url: '/api/v1/machines/:machineId/proxy/*',
    preHandler: options.guard,
    handler: proxyHandler,
  });
}
