import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AdminLoginBodySchema } from '@pi-workspace/shared';

/** 管理员会话 cookie 名。 */
export const ADMIN_SESSION_COOKIE = 'pi_admin_session';

export type AdminAuthOptions = {
  /** 校验候选密码是否为已配置的管理员密码；凭据初始化由调用方负责。 */
  verifyAdminPassword: (candidate: string) => Promise<boolean>;
  /** 已规范化的外部 Origin（如 https://example.com），请求 Origin 需严格相等。 */
  allowedOrigin: string;
  /** 注入时钟，默认 Date.now，便于测试到期/撤销。 */
  now?: () => number;
  /** 会话有效期，默认 30 分钟。 */
  sessionTtlMs?: number;
  /** 单个来源的登录尝试上限，默认 5 次。 */
  maxLoginAttempts?: number;
  /** 登录尝试计数窗口，默认 15 分钟。 */
  loginWindowMs?: number;
};

/** 可复用的认证守卫。 */
export type AdminAuthGuard = {
  /** 请求是否携带有效会话。 */
  authorize: (request: FastifyRequest) => boolean;
  /** 可直接作为路由 preHandler 使用的守卫；无效会话回 401。 */
  guard: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

/** 安全错误响应，格式对齐 docs/API_SPEC.md，不含密钥或内部路径。 */
function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

/** 从 Cookie 头取指定名值；无则 undefined。 */
function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return undefined;
}

/** 序列化会话 cookie：HttpOnly、SameSite=Strict，HTTPS 下追加 Secure。 */
function serializeCookie(name: string, value: string, maxAgeSec: number, secure: boolean): string {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** 会话令牌仅存 SHA-256 摘要，避免内存中出现明文。 */
function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * 注册管理员认证路由（login/logout/session）并返回可复用守卫。
 * 生产凭据初始化与存储另做；本模块只在内存保存会话摘要与登录尝试计数。
 */
export function registerAdminAuth(app: FastifyInstance, options: AdminAuthOptions): AdminAuthGuard {
  const now = options.now ?? Date.now;
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 60 * 1000;
  const maxLoginAttempts = options.maxLoginAttempts ?? 5;
  const loginWindowMs = options.loginWindowMs ?? 15 * 60 * 1000;

  let secureCookie: boolean;
  try {
    secureCookie = new URL(options.allowedOrigin).protocol === 'https:';
  } catch {
    throw new Error('allowedOrigin 必须是合法 Origin');
  }

  /** 会话摘要 -> 到期时间戳。 */
  const sessions = new Map<string, number>();
  /** 来源 IP -> {计数, 窗口重置时间}。 */
  const attempts = new Map<string, { count: number; resetAt: number }>();

  function originAllowed(request: FastifyRequest): boolean {
    return request.headers.origin === options.allowedOrigin;
  }

  /** 返回当前请求有效会话的摘要键；过期即删除并视为无效。 */
  function currentSessionKey(request: FastifyRequest): string | undefined {
    const token = readCookie(request.headers.cookie, ADMIN_SESSION_COOKIE);
    if (!token) return undefined;
    const key = digestToken(token);
    const expiresAt = sessions.get(key);
    if (expiresAt === undefined) return undefined;
    if (now() >= expiresAt) {
      sessions.delete(key);
      return undefined;
    }
    return key;
  }

  function authorize(request: FastifyRequest): boolean {
    return currentSessionKey(request) !== undefined;
  }

  /** 记录一次登录尝试；超限返回 false。窗口过期自动重置。 */
  function takeAttempt(ip: string): boolean {
    const t = now();
    const record = attempts.get(ip);
    if (!record || t >= record.resetAt) {
      attempts.set(ip, { count: 1, resetAt: t + loginWindowMs });
      return true;
    }
    if (record.count >= maxLoginAttempts) return false;
    record.count += 1;
    return true;
  }

  // ponytail: 进程内按 IP 计数，高基数场景需换共享存储；这里仅在超过阈值时惰性清理过期项。
  function pruneAttempts(): void {
    if (attempts.size < 1024) return;
    const t = now();
    for (const [ip, record] of attempts) {
      if (t >= record.resetAt) attempts.delete(ip);
    }
  }

  const guard: AdminAuthGuard['guard'] = async (request, reply) => {
    if (!authorize(request)) {
      sendError(reply, request, 401, 'UNAUTHENTICATED', 'Authentication required');
    }
  };

  app.post(
    '/api/v1/admin/login',
    async (request, reply) => {
      if (!originAllowed(request)) {
        return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
      }
      // 共享 schema 做运行时校验；失败只回固定安全文案，不透出 Zod issue 细节。
      const parsed = AdminLoginBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return sendError(reply, request, 400, 'INVALID_INPUT', 'Invalid request body');
      }

      pruneAttempts();
      if (!takeAttempt(request.ip)) {
        return sendError(reply, request, 429, 'TOO_MANY_ATTEMPTS', 'Too many login attempts');
      }

      if (!(await options.verifyAdminPassword(parsed.data.password))) {
        return sendError(reply, request, 401, 'INVALID_CREDENTIALS', 'Invalid credentials');
      }

      attempts.delete(request.ip);
      const token = randomBytes(32).toString('base64url');
      sessions.set(digestToken(token), now() + sessionTtlMs);
      reply.header(
        'set-cookie',
        serializeCookie(ADMIN_SESSION_COOKIE, token, Math.floor(sessionTtlMs / 1000), secureCookie),
      );
      return reply.code(200).send({ authenticated: true });
    },
  );

  app.post('/api/v1/admin/logout', async (request, reply) => {
    if (!originAllowed(request)) {
      return sendError(reply, request, 403, 'ORIGIN_FORBIDDEN', 'Origin not allowed');
    }
    const key = currentSessionKey(request);
    if (key) sessions.delete(key);
    reply.header('set-cookie', serializeCookie(ADMIN_SESSION_COOKIE, '', 0, secureCookie));
    return reply.code(200).send({ authenticated: false });
  });

  app.get('/api/v1/admin/session', { preHandler: guard }, async () => ({ authenticated: true }));

  return { authorize, guard };
}
