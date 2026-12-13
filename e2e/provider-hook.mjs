/**
 * E2E 专用 `--import` hook：把真实 SDK 的模型请求指向本地假 Provider。
 *
 * 只 patch `ModelRuntime.prototype.getModel`：先调用原方法拿到内置目录里的真实模型，
 * 只对「同一 provider + 允许模型名单」返回只改了 baseUrl 的浅拷贝；
 * 其余字段（api、cost、contextWindow 等）全部原样，运行时本身仍是真正的 ModelRuntime。
 *
 * 允许名单：
 * - 未设置 `E2E_PROVIDER_MODEL_IDS` 时，只重定向 `PI_TEXT_MODEL_MODEL` 指定的默认模型（P0 行为不变）；
 * - 设置 `E2E_PROVIDER_MODEL_IDS`（JSON 字符串数组）时，同一 provider 下名单内的模型都可重定向，
 *   其余模型保持内置 baseUrl，不做任何改写。
 *
 * `--import` 模块在入口（apps/server/src/main.ts）之前求值，因此这里的 patch 一定先于
 * main.ts 的 `ModelRuntime.create()` 生效。生产代码不引用本文件；环境变量也只在这里读取。
 */
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const targetBaseUrl = process.env.E2E_PROVIDER_BASE_URL?.trim();
const providerId = process.env.PI_TEXT_MODEL_PROVIDER?.trim();

/** 解析允许重定向的模型名单；显式配置非法时直接失败，不静默退回默认模型。 */
function readAllowedModels() {
  const raw = process.env.E2E_PROVIDER_MODEL_IDS?.trim();
  if (!raw) {
    const fallback = process.env.PI_TEXT_MODEL_MODEL?.trim();
    return fallback ? [fallback] : [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('E2E_PROVIDER_MODEL_IDS 必须是 JSON 字符串数组');
  }
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new Error('E2E_PROVIDER_MODEL_IDS 必须是非空字符串组成的 JSON 数组');
  }
  return parsed;
}

if (targetBaseUrl && providerId) {
  const allowedModels = new Set(readAllowedModels());
  if (allowedModels.size > 0) {
    // 按 apps/server 的 node_modules 定位并 realpath 归一，才能与 main.ts 的静态 import
    // 命中同一个模块实例；否则 patch 到的是另一个副本，对 main.ts 无效。
    const serverDir = dirname(fileURLToPath(new URL('../apps/server/package.json', import.meta.url)));
    const sdkEntry = realpathSync(join(
      realpathSync(join(serverDir, 'node_modules/@earendil-works/pi-coding-agent')),
      'dist/index.js',
    ));
    const { ModelRuntime } = await import(pathToFileURL(sdkEntry).href);

    const original = ModelRuntime.prototype.getModel;

    ModelRuntime.prototype.getModel = function patchedGetModel(provider, model) {
      const found = original.call(this, provider, model);
      if (found === undefined) return found;
      if (provider !== providerId || !allowedModels.has(model) || found.baseUrl === targetBaseUrl) return found;
      return { ...found, baseUrl: targetBaseUrl };
    };
  }
}
