import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ModelCatalogSchema } from '@pi-workspace/shared';
import { createModelCatalog, createTextModelRuntime } from '../src/adapters/pi/text-model-config.ts';

/**
 * P4 模型目录投影：离线内置目录、部署配置状态与凭据隔离。
 *
 * 断言来自需求：环境变量全缺仍返回 SDK 内置目录；只有部署配置选中的 provider
 * 标记 credentialConfigured；个人 OPENAI_API_KEY 不影响状态；DTO 不带 baseUrl、
 * headers、cost 或凭据原文。
 */

const PROVIDER = 'openai';
const MODEL = 'gpt-4o';
const MODEL_ENV = ['PI_TEXT_MODEL_PROVIDER', 'PI_TEXT_MODEL_MODEL', 'PI_TEXT_MODEL_API_KEY'];

/** 目录条目的白名单字段；用于排除 SDK 对象被整体展开。 */
const MODEL_KEYS = ['contextWindow', 'id', 'input', 'maxTokens', 'name', 'provider', 'reasoning'];

/** 清空部署模型变量并注入额外环境变量，测试结束后逐项还原。 */
function withEnv(t, extra = {}) {
  const saved = new Map();
  for (const key of [...MODEL_ENV, ...Object.keys(extra)]) saved.set(key, process.env[key]);
  for (const key of MODEL_ENV) delete process.env[key];
  for (const [key, value] of Object.entries(extra)) process.env[key] = value;
  t.onTestFinished(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('no deployment config still serves the built-in catalog offline', async (t) => {
  withEnv(t);

  const catalog = await createModelCatalog();

  assert.deepEqual(ModelCatalogSchema.parse(catalog), catalog);
  assert.equal(catalog.active, null);
  assert.ok(catalog.models.length > 0, '内置目录不应为空');
  assert.ok(catalog.models.some((model) => model.provider === PROVIDER && model.id === MODEL));
  assert.ok(catalog.providers.length > 0);
  assert.ok(catalog.providers.every((provider) => provider.credentialConfigured === false));

  for (const model of catalog.models) {
    assert.deepEqual(Object.keys(model).sort(), MODEL_KEYS);
    assert.equal(typeof model.reasoning, 'boolean');
    assert.ok(Array.isArray(model.input));
  }
  for (const provider of catalog.providers) {
    assert.deepEqual(Object.keys(provider).sort(), ['credentialConfigured', 'id']);
  }

  const text = JSON.stringify(catalog);
  for (const field of ['baseUrl', 'headers', 'apiKey', 'cost']) {
    assert.equal(text.includes(field), false, `目录不得包含 ${field}`);
  }
});

test('reuses the configured runtime and marks only its provider as configured', async (t) => {
  withEnv(t);
  const secret = 'deployer-key-marker-for-model-catalog';
  const runtime = await createTextModelRuntime({
    PI_TEXT_MODEL_PROVIDER: PROVIDER,
    PI_TEXT_MODEL_MODEL: MODEL,
    PI_TEXT_MODEL_API_KEY: secret,
  });
  assert.ok(runtime);

  const catalog = await createModelCatalog(runtime);

  assert.deepEqual(catalog.active, { provider: PROVIDER, id: MODEL });
  assert.equal(catalog.providers.find((provider) => provider.id === PROVIDER)?.credentialConfigured, true);
  const others = catalog.providers.filter((provider) => provider.id !== PROVIDER);
  assert.ok(others.length > 0);
  assert.ok(others.every((provider) => provider.credentialConfigured === false));
  assert.ok(catalog.models.some((model) => model.provider === PROVIDER && model.id === MODEL));
  assert.equal(JSON.stringify(catalog).includes(secret), false, '目录不得回显部署 API Key');
});

test('personal provider environment does not mark any provider as configured', async (t) => {
  const personal = 'personal-openai-key-marker';
  withEnv(t, { OPENAI_API_KEY: personal });

  const catalog = await createModelCatalog();

  assert.equal(catalog.active, null);
  assert.equal(catalog.providers.find((provider) => provider.id === PROVIDER)?.credentialConfigured, false);
  assert.equal(JSON.stringify(catalog).includes(personal), false);
  // 未配置时复用同一离线运行时，重复查询结果稳定。
  assert.deepEqual(await createModelCatalog(), catalog);
});
