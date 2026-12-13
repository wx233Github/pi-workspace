import assert from 'node:assert/strict';
import { test } from 'vitest';
import Fastify from 'fastify';
import { ActiveModelResultSchema, ModelCatalogSchema } from '@pi-workspace/shared';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { registerModelsHttp } from '../src/models-http.ts';

/**
 * P4 只读模型 HTTP 路由：认证、目录透传与异常收敛。
 *
 * 断言来自需求：未登录 401、认证后目录可见、active 只回子树、
 * 异常固定 500 且不回显底层错误或凭据。
 */

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';

/** 最小合法目录帧；用共享 schema 校验，避免测试数据与契约漂移。 */
const CATALOG = ModelCatalogSchema.parse({
  models: [{
    provider: 'openai',
    id: 'gpt-4o',
    name: 'GPT-4o',
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 16384,
    input: ['text', 'image'],
  }],
  providers: [
    { id: 'openai', credentialConfigured: true },
    { id: 'anthropic', credentialConfigured: false },
  ],
  active: { provider: 'openai', id: 'gpt-4o' },
});

/** 认证 + 模型路由；catalog 可注入以模拟失败。 */
async function setup(t, catalog) {
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  registerModelsHttp(app, { guard: auth.guard, catalog });
  t.onTestFinished(() => app.close());
  const cookie = await login(app);
  return { app, cookie };
}

async function login(app) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    headers: { origin: ORIGIN },
    payload: { password: PASSWORD },
  });
  assert.equal(response.statusCode, 200);
  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(cookie, '登录应下发会话 cookie');
  return cookie.split(';')[0];
}

function get(app, path, cookie) {
  return app.inject({ method: 'GET', url: path, headers: cookie ? { cookie } : {} });
}

test('requires an admin session on both model routes', async (t) => {
  let calls = 0;
  const { app } = await setup(t, () => {
    calls += 1;
    return CATALOG;
  });

  for (const path of ['/api/v1/models', '/api/v1/models/active']) {
    const response = await get(app, path);
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().error.code, 'UNAUTHENTICATED');
  }
  assert.equal(calls, 0, '未认证请求不得构建目录');
});

test('serves the full catalog to an authenticated admin', async (t) => {
  const { app, cookie } = await setup(t, () => CATALOG);

  const response = await get(app, '/api/v1/models', cookie);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), CATALOG);
  assert.deepEqual(ModelCatalogSchema.parse(response.json()), CATALOG);
});

test('serves only the active model subtree', async (t) => {
  const { app, cookie } = await setup(t, () => CATALOG);

  const response = await get(app, '/api/v1/models/active', cookie);

  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(Object.keys(body), ['active']);
  assert.deepEqual(body, { active: { provider: 'openai', id: 'gpt-4o' } });
  assert.deepEqual(ActiveModelResultSchema.parse(body), body);
});

test('reports a null active model when none is configured', async (t) => {
  const { app, cookie } = await setup(t, () => ({ ...CATALOG, active: null }));

  const catalog = await get(app, '/api/v1/models', cookie);
  assert.equal(catalog.statusCode, 200);
  assert.equal(catalog.json().active, null);

  const active = await get(app, '/api/v1/models/active', cookie);
  assert.equal(active.statusCode, 200);
  assert.deepEqual(active.json(), { active: null });
});

test('turns catalog failures into a fixed 500 without leaking details', async (t) => {
  const secret = 'catalog-error-secret-marker';
  for (const catalog of [
    () => { throw new Error(`failed with ${secret}`); },
    async () => { throw new Error(`failed with ${secret}`); },
  ]) {
    const { app, cookie } = await setup(t, catalog);
    for (const path of ['/api/v1/models', '/api/v1/models/active']) {
      const response = await get(app, path, cookie);
      assert.equal(response.statusCode, 500);
      const body = response.json();
      assert.equal(body.error.code, 'INTERNAL_ERROR');
      assert.equal(body.error.message, 'Internal server error');
      const text = JSON.stringify(body);
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes('failed with'), false);
      assert.equal(text.includes('stack'), false);
    }
  }
});

test('rejects a catalog that carries extra sensitive fields with a safe 500', async (t) => {
  const marker = 'catalog-extra-field-marker';
  const { app, cookie } = await setup(t, () => ({
    ...CATALOG,
    apiKey: marker,
    models: [{ ...CATALOG.models[0], headers: { authorization: marker } }],
  }));

  for (const path of ['/api/v1/models', '/api/v1/models/active']) {
    const response = await get(app, path, cookie);
    assert.equal(response.statusCode, 500);
    const body = response.json();
    assert.equal(body.error.code, 'INTERNAL_ERROR');
    assert.equal(body.error.message, 'Internal server error');
    assert.equal(JSON.stringify(body).includes(marker), false);
  }
});
