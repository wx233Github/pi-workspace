import assert from 'node:assert/strict';
import { test } from 'vitest';
import Fastify from 'fastify';
import { ADMIN_SESSION_COOKIE, registerAdminAuth } from '../src/admin-auth.ts';

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';

/** 构建带认证路由的独立 Fastify 实例。 */
function buildApp(verify = async (candidate) => candidate === PASSWORD) {
  const app = Fastify({ logger: false });
  const calls = { verified: 0 };
  registerAdminAuth(app, {
    verifyAdminPassword: (candidate) => {
      calls.verified += 1;
      return verify(candidate);
    },
    allowedOrigin: ORIGIN,
  });
  return { app, calls };
}

/** 从响应读取会话 cookie 的 name=value 片段。 */
function sessionCookie(response) {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(value, '响应应设置 cookie');
  return value.split(';')[0];
}

async function login(app, password = PASSWORD) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    headers: { origin: ORIGIN },
    payload: { password },
  });
}

test('跨源或缺失 Origin 的登录被严格拒绝且不校验密码', async (t) => {
  const { app, calls } = buildApp();
  t.onTestFinished(() => app.close());

  const crossOrigin = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    headers: { origin: 'https://evil.example' },
    payload: { password: PASSWORD },
  });
  assert.equal(crossOrigin.statusCode, 403);
  assert.equal(crossOrigin.json().error.code, 'ORIGIN_FORBIDDEN');

  const missingOrigin = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { password: PASSWORD },
  });
  assert.equal(missingOrigin.statusCode, 403);
  assert.equal(missingOrigin.headers['set-cookie'], undefined);
  assert.equal(calls.verified, 0, 'Origin 拒绝时不得触发密码校验');
});

test('正确密码登录成功并下发严格会话 cookie，凭 cookie 通过守卫', async (t) => {
  const { app } = buildApp();
  t.onTestFinished(() => app.close());

  const response = await login(app);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { authenticated: true });

  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? raw[0] : raw;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/, 'HTTPS Origin 下应带 Secure');
  assert.match(cookie, new RegExp(`^${ADMIN_SESSION_COOKIE}=`));

  const probe = await app.inject({
    method: 'GET',
    url: '/api/v1/admin/session',
    headers: { cookie: sessionCookie(response) },
  });
  assert.equal(probe.statusCode, 200);
  assert.deepEqual(probe.json(), { authenticated: true });
});

test('注销后会话撤销，重放旧 cookie 被拒绝', async (t) => {
  const { app } = buildApp();
  t.onTestFinished(() => app.close());

  const response = await login(app);
  const cookie = sessionCookie(response);
  assert.equal(
    (await app.inject({ method: 'GET', url: '/api/v1/admin/session', headers: { cookie } })).statusCode,
    200,
  );

  const logout = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/logout',
    headers: { origin: ORIGIN, cookie },
  });
  assert.equal(logout.statusCode, 200);
  assert.match(logout.headers['set-cookie'], /Max-Age=0/);

  const replay = await app.inject({ method: 'GET', url: '/api/v1/admin/session', headers: { cookie } });
  assert.equal(replay.statusCode, 401, '重放已撤销的 cookie 应被拒绝');
  assert.equal(replay.json().error.code, 'UNAUTHENTICATED');
});

test('错误密码返回 401 且不下发会话', async (t) => {
  const { app } = buildApp();
  t.onTestFinished(() => app.close());

  const response = await login(app, 'wrong-password');
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, 'INVALID_CREDENTIALS');
  assert.equal(response.headers['set-cookie'], undefined);

  const anonymous = await app.inject({ method: 'GET', url: '/api/v1/admin/session' });
  assert.equal(anonymous.statusCode, 401);
});

test('缺少密码字段的请求被 schema 拒绝且不校验密码', async (t) => {
  const { app, calls } = buildApp();
  t.onTestFinished(() => app.close());

  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    headers: { origin: ORIGIN },
    payload: { nope: true },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, 'INVALID_INPUT');
  assert.equal(calls.verified, 0);
});
