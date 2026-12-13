/**
 * E2E 专用 `--import` hook：只在本测试的服务端子进程里，为文本会话启用一个无副作用探针工具。
 *
 * 背景：生产 `createTextSession` 固定 `tools: []`（不启用读文件/Shell 等真实工具），
 * 因此浏览器端到端本来就不可能产生工具事件。这里沿用 `provider-hook.mjs` 的 `--import` 手法，
 * 但不去替换只读的 ESM 导出，而是直接调用适配器里**同一份生产实现**的 `createTextSessionWith()`，
 * 只把工具白名单换成 `['e2e_probe']`：
 * - 探针只回显参数，不读写文件、不起子进程、不访问网络；
 * - 其余设置（空资源加载器、无模板展开、无压缩/重试/预热）与生产完全一致；
 * - 工具工厂挂到 `globalThis.__e2eCreateTextSession`，仅供隔离服务子进程的 `main.ts` 调用。
 *
 * 启用条件：`E2E_TOOLS=probe`；生产进程从不加载本文件，条件不成立时模块直接返回。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const enabled = process.env.E2E_TOOLS?.trim() === 'probe';

/** 无副作用探针工具：只回显参数，可触发一次增量；不触碰文件系统、进程或网络。 */
const probeTool = {
  name: 'e2e_probe',
  label: 'E2E Probe',
  description: 'Echo a marker back. No side effects and no system access.',
  parameters: {
    type: 'object',
    properties: { marker: { type: 'string' } },
    required: ['marker'],
    additionalProperties: false,
  },
  async execute(_toolCallId, params, _signal, onUpdate) {
    onUpdate?.({ content: [{ type: 'text', text: 'e2e-probe-partial' }], details: undefined });
    return { content: [{ type: 'text', text: `e2e-probe-ok:${params.marker}` }], details: undefined };
  },
};

if (enabled) {
  // 按 apps/server 的路径直接加载适配器模块：与 main.ts 静态 import 的是同一文件（同一模块实例）。
  const serverDir = dirname(fileURLToPath(new URL('../apps/server/package.json', import.meta.url)));
  const adapter = await import(pathToFileURL(join(serverDir, 'src/adapters/pi/text-session.ts')).href);

  // 只暴露给本进程：main.ts 的 load() 会调用这里，得到启用探针的会话。
  globalThis.__e2eCreateTextSession = (options) => adapter.createTextSessionWith({
    toolNames: ['e2e_probe'],
    customTools: [probeTool],
  }, options);
}
