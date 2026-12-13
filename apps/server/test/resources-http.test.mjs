import assert from 'node:assert/strict';
import { test } from 'vitest';
import Fastify from 'fastify';
import { MAX_RESOURCES, ResourceCatalogSchema } from '@pi-workspace/shared';
import { registerAdminAuth } from '../src/admin-auth.ts';
import { registerResourcesHttp } from '../src/resources-http.ts';

/**
 * P4 只读部署资源清单 HTTP 路由：认证、安全摘要与异常收敛。
 *
 * 断言来自需求：未登录 401 且不构建清单、认证后只回 id/kind/title、
 * 空清单为空数组、越界/非法类型/多余敏感字段固定 500 且不回显、
 * 只提供 GET，不存在写入或探测端点。
 */

const ORIGIN = 'https://workspace.example';
const PASSWORD = 'correct horse battery staple';

/** 最小合法清单；用共享 schema 校验，避免测试数据与契约漂移。 */
const INVENTORY = ResourceCatalogSchema.parse({
  resources: [
    { id: 'acceptance-skill', kind: 'skill' },
    { id: 'audit-extension', kind: 'extension' },
    { id: 'docs', kind: 'mcp', title: 'Docs endpoint' },
  ],
}).resources;

/** 认证 + 资源路由；resources 可注入以模拟失败或异常数据。 */
async function setup(t, resources) {
  const app = Fastify({ logger: false });
  const auth = registerAdminAuth(app, {
    verifyAdminPassword: async (candidate) => candidate === PASSWORD,
    allowedOrigin: ORIGIN,
  });
  registerResourcesHttp(app, { guard: auth.guard, resources });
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

function get(app, cookie) {
  return app.inject({ method: 'GET', url: '/api/v1/resources', headers: cookie ? { cookie } : {} });
}

/** 断言响应是固定 500，且不回显任何底层细节。 */
function assertSafe500(response, markers = []) {
  assert.equal(response.statusCode, 500);
  const body = response.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.equal(body.error.message, 'Internal server error');
  const text = JSON.stringify(body);
  for (const marker of ['stack', 'failed with', ...markers]) {
    assert.equal(text.includes(marker), false, `错误响应不得包含 ${marker}`);
  }
}

test('requires an admin session and does not build the inventory', async (t) => {
  let calls = 0;
  const { app } = await setup(t, () => {
    calls += 1;
    return INVENTORY;
  });

  const response = await get(app);
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, 'UNAUTHENTICATED');
  assert.equal(calls, 0, '未认证请求不得构建清单');
});

test('serves the safe inventory to an authenticated admin', async (t) => {
  const { app, cookie } = await setup(t, () => INVENTORY);

  const response = await get(app, cookie);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(Object.keys(response.json()), ['resources']);
  assert.deepEqual(response.json(), { resources: INVENTORY });
  assert.deepEqual(ResourceCatalogSchema.parse(response.json()).resources, INVENTORY);
});

test('serves an empty inventory when nothing is configured', async (t) => {
  const { app, cookie } = await setup(t, async () => []);

  const response = await get(app, cookie);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { resources: [] });
});

test('does not expose resources when the provider fails', async (t) => {
  const secret = 'resource-error-secret-marker';
  for (const resources of [
    () => { throw new Error(`failed with ${secret}`); },
    async () => { throw new Error(`failed with ${secret}`); },
  ]) {
    const { app, cookie } = await setup(t, resources);
    assertSafe500(await get(app, cookie), [secret]);
  }
});

test('rejects entries carrying paths, URLs or connection state with a safe 500', async (t) => {
  const marker = 'resource-extra-field-marker';
  for (const entry of [
    { ...INVENTORY[1], path: `/data/${marker}/extensions/audit.ts` },
    { ...INVENTORY[2], url: `https://${marker}.example/mcp` },
    { ...INVENTORY[2], headers: { authorization: marker } },
    { ...INVENTORY[0], status: 'connected' },
  ]) {
    const { app, cookie } = await setup(t, () => [entry]);
    assertSafe500(await get(app, cookie), [marker, '/data/', '.example']);
  }
});

test('rejects unknown kinds and unbounded inventories with a safe 500', async (t) => {
  const marker = 'resource-invalid-marker';
  const invalid = [
    [{ id: marker, kind: 'terminal' }],
    [{ id: marker, kind: 'skill', title: '' }],
    [{ id: marker, kind: 'skill', title: `bad\u0000title` }],
    Array.from({ length: MAX_RESOURCES + 1 }, (_, index) => ({ id: `${marker}-${index}`, kind: 'skill' })),
  ];

  for (const entries of invalid) {
    const { app, cookie } = await setup(t, () => entries);
    assertSafe500(await get(app, cookie), [marker]);
  }
});

test('stays read-only: no mutation route exists', async (t) => {
  const { app, cookie } = await setup(t, () => INVENTORY);

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await app.inject({
      method,
      url: '/api/v1/resources',
      headers: { cookie, origin: ORIGIN },
      payload: { resources: [] },
    });
    assert.equal(response.statusCode, 404, `${method} 不应命中任何写入端点`);
  }
});
