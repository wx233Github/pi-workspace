import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'vitest';
import { createHttpServer } from '../src/http.ts';

test('liveness stays healthy while readiness fails without exposing details', async (t) => {
  let ready = false;
  const app = createHttpServer(async () => {
    if (!ready) throw new Error('/private/credential.json');
  });
  t.onTestFinished(() => app.close());
  assert.equal((await app.inject('/health')).statusCode, 200);
  const unavailable = await app.inject('/ready');
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { status: 'not_ready' });
  ready = true;
  assert.deepEqual((await app.inject('/ready')).json(), { status: 'ready' });
});

test('real HTTP logs redact credentials and hide readiness exceptions', { timeout: 15_000 }, () => {
  const markers = {
    authorization: 'fake-authorization-log-secret',
    cookie: 'fake-cookie-log-secret',
    password: 'fake-admin-password-log-secret',
    readiness: 'fake-readiness-api-key-secret',
    path: '/fake-private/readiness-credentials.json',
  };
  // 子进程捕获生产 logger 的实际输出，独立环境只携带本测试的假凭据。
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    const { createHttpServer } = await import(${JSON.stringify(new URL('../src/http.ts', import.meta.url).href)});
    const { registerAdminAuth } = await import(${JSON.stringify(new URL('../src/admin-auth.ts', import.meta.url).href)});
    const markers = ${JSON.stringify(markers)};
    let ready = true;
    const app = createHttpServer(async () => {
      if (!ready) throw new Error(markers.readiness + ' ' + markers.path);
    });
    // 默认请求序列化器省略 headers；测试路由显式记录它们以验证继承的脱敏配置。
    app.get('/log-probe', {
      logSerializers: {
        req: (request) => ({ method: request.method, url: request.url, headers: request.headers }),
      },
    }, async () => ({ status: 'ok' }));
    registerAdminAuth(app, {
      verifyAdminPassword: async (candidate) => candidate === markers.password,
      allowedOrigin: 'http://127.0.0.1',
    });
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      assert.equal((await fetch(address + '/health')).status, 200);
      const healthy = await fetch(address + '/ready');
      assert.equal(healthy.status, 200);
      assert.deepEqual(await healthy.json(), { status: 'ready' });
      const probe = await fetch(address + '/log-probe', {
        headers: {
          authorization: 'Bearer ' + markers.authorization,
          cookie: 'pi_admin_session=' + markers.cookie,
          'x-log-probe': 'safe-log-control',
        },
      });
      assert.equal(probe.status, 200);
      const login = await fetch(address + '/api/v1/admin/login', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
        body: JSON.stringify({ password: markers.password }),
      });
      assert.equal(login.status, 200);
      assert.deepEqual(await login.json(), { authenticated: true });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const authenticated = await fetch(address + '/api/v1/admin/session', { headers: { cookie } });
      assert.equal(authenticated.status, 200);
      assert.deepEqual(await authenticated.json(), { authenticated: true });
      ready = false;
      const unavailable = await fetch(address + '/ready');
      assert.equal(unavailable.status, 503);
      assert.deepEqual(await unavailable.json(), { status: 'not_ready' });
    } finally {
      await app.close();
    }
  `], { env: {}, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });

  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr);
  const output = child.stdout + child.stderr;
  for (const marker of Object.values(markers)) assert.equal(output.includes(marker), false);
  const logs = child.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(logs.some(({ msg }) => msg.startsWith('Server listening at http://127.0.0.1:')));
  const incoming = logs.filter(({ msg }) => msg === 'incoming request');
  assert.equal(incoming.length, 6);
  assert.equal(logs.filter(({ msg }) => msg === 'request completed').length, 6);
  const probe = incoming.find(({ req }) => req.url === '/log-probe');
  assert.ok(probe);
  assert.equal(probe.req.headers['x-log-probe'], 'safe-log-control');
  assert.equal(probe.req.headers.authorization, '[Redacted]');
  assert.equal(probe.req.headers.cookie, '[Redacted]');
  const warning = logs.find(({ msg }) => msg === 'Readiness check failed');
  assert.ok(warning);
  assert.equal(warning.level, 40);
  assert.ok(logs.some(({ reqId, res }) => reqId === warning.reqId && res?.statusCode === 503));
});
