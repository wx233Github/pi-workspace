import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'vitest';
import {
  createTextModelRuntime,
  parseTextModelConfig,
  TextModelConfigError,
} from '../src/adapters/pi/text-model-config.ts';
import { createSessionFile } from '../src/adapters/pi/session-files.ts';
import { createTextSession, subscribeTextEvents } from '../src/adapters/pi/text-session.ts';

const PROVIDER = 'openai';
const MODEL = 'gpt-4o';
const API_KEY = 'sk-deployer-literal-key';

function env(overrides = {}) {
  return {
    PI_TEXT_MODEL_PROVIDER: PROVIDER,
    PI_TEXT_MODEL_MODEL: MODEL,
    PI_TEXT_MODEL_API_KEY: API_KEY,
    ...overrides,
  };
}

test('all three absent disables the component without reading personal settings', async (t) => {
  const keys = ['PI_TEXT_MODEL_PROVIDER', 'PI_TEXT_MODEL_MODEL', 'PI_TEXT_MODEL_API_KEY', 'OPENAI_API_KEY'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.OPENAI_API_KEY = 'personal-personal-key';
  t.onTestFinished(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  assert.equal(parseTextModelConfig({}), undefined);
  assert.equal(await createTextModelRuntime({}), undefined);
});

test('selects a built-in model offline and resolves the literal deployer key over personal env', async (t) => {
  process.env.OPENAI_API_KEY = 'personal-personal-key';
  t.onTestFinished(() => delete process.env.OPENAI_API_KEY);

  const created = await createTextModelRuntime(env());
  assert.ok(created);
  assert.equal(created.model.provider, PROVIDER);
  assert.equal(created.model.id, MODEL);

  const auth = await created.modelRuntime.getAuth(PROVIDER);
  assert.equal(auth?.source, 'stored credential');
  assert.equal(auth?.auth.apiKey, API_KEY);
});

test('deployer key reaches only the provider authorization header during a persisted SDK turn', { timeout: 10_000 }, async (t) => {
  const secret = '{{SECRET_sdk_request_probe}}';
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let authorization = '';
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
    authorization = new Headers(init?.headers).get('authorization') ?? '';
    return new Response(
      'data: {"id":"probe","object":"chat.completion.chunk","created":1,"model":"gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n'
      + 'data: {"id":"probe","object":"chat.completion.chunk","created":1,"model":"gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
      + 'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const root = mkdtempSync(join(tmpdir(), 'pi-secret-lifecycle-'));
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  });

  const created = await createTextModelRuntime(env({ PI_TEXT_MODEL_API_KEY: secret }));
  assert.ok(created);
  const opened = await createSessionFile({ privateDir: join(root, 'sessions'), cwd: root });
  const session = await createTextSession({
    cwd: root,
    modelRuntime: created.modelRuntime,
    model: created.model,
    sessionManager: opened.manager,
  });
  t.onTestFinished(() => session.dispose());
  const events = [];
  const unsubscribe = subscribeTextEvents(session, (event) => events.push(event));
  t.onTestFinished(unsubscribe);

  await session.prompt('say hello');

  assert.match(authorization, new RegExp(`^Bearer ${secret}$`));
  assert.equal(requestUrl.includes(secret), false);
  assert.equal(JSON.stringify(events).includes(secret), false);
  const files = readdirSync(root, { recursive: true });
  assert.deepEqual(files.sort(), ['sessions', `sessions/${basename(opened.sessionFile)}`].sort());
  assert.equal(readFileSync(opened.sessionFile, 'utf8').includes(secret), false);
});

test('a literal key is never shell-executed or env-interpolated', async (t) => {
  const interpolation = 'interpolated-should-not-appear';
  process.env.PI_TEXT_MODEL_TEST_SECRET = interpolation;
  t.onTestFinished(() => delete process.env.PI_TEXT_MODEL_TEST_SECRET);

  const literal = 'sk-$PI_TEXT_MODEL_TEST_SECRET-!echo-not-run';
  const created = await createTextModelRuntime(env({ PI_TEXT_MODEL_API_KEY: literal }));
  assert.ok(created);
  const auth = await created.modelRuntime.getAuth(PROVIDER);
  assert.equal(auth?.auth.apiKey, literal);
  assert.equal(auth?.auth.apiKey.includes(interpolation), false);
});

test('partial config rejects with a safe error', () => {
  assert.throws(
    () => parseTextModelConfig({ PI_TEXT_MODEL_PROVIDER: PROVIDER }),
    (error) => error instanceof TextModelConfigError && error.code === 'INCOMPLETE',
  );
  assert.throws(
    () => parseTextModelConfig({ PI_TEXT_MODEL_PROVIDER: PROVIDER, PI_TEXT_MODEL_MODEL: MODEL }),
    (error) => error instanceof TextModelConfigError && error.code === 'INCOMPLETE',
  );
});

test('executable command syntax in the key is rejected without echoing the key', () => {
  const secret = 'pwned-secret-token';
  assert.throws(
    () => parseTextModelConfig(env({ PI_TEXT_MODEL_API_KEY: `!echo ${secret}` })),
    (error) => {
      assert.ok(error instanceof TextModelConfigError);
      assert.equal(error.code, 'EXECUTABLE_API_KEY');
      assert.equal(JSON.stringify({ message: error.message, stack: error.stack }).includes(secret), false);
      return true;
    },
  );
});

test('an unknown model rejects safely without a default fallback', async () => {
  await assert.rejects(
    () => createTextModelRuntime(env({ PI_TEXT_MODEL_MODEL: 'no-such-model' })),
    (error) => {
      assert.ok(error instanceof TextModelConfigError);
      assert.equal(error.code, 'UNKNOWN_MODEL');
      assert.equal(error.message.includes(API_KEY), false);
      return true;
    },
  );
});

test('config errors never leak the API key', () => {
  for (const bad of [
    `!${API_KEY}`,
  ]) {
    assert.throws(
      () => parseTextModelConfig(env({ PI_TEXT_MODEL_API_KEY: bad })),
      (error) => {
        assert.equal(JSON.stringify({ message: error.message, stack: error.stack }).includes(API_KEY), false);
        return true;
      },
    );
  }
});
