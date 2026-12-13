/**
 * E2E 专用模块：给本测试自己的 Vite 开发服务器插入页面探针。
 *
 * Vite 8 的 ESM 命名空间导出是只读 live binding，无法替换 `createServer`；服务实例的
 * `transformIndexHtml` 是实例自有函数属性（原型上没有），因此只能在实例上包。
 * 实例由父进程的 `await createServer()` 返回，所以本模块提供 `installToolProbe(server)`，
 * 由 spec 在拿到 server 后、`listen()` 之前调用。
 *
 * 探针注入：`window.__e2eToolProbe` 存固定标记（页面据此证明探针已加载）。
 * 页面代码、产品源码与 vite.config 都不改；生产进程从不加载本文件。
 */

/** 固定的唯一标记：服务端据此判断「本进程确实是本次 E2E 启动的」，页面据此证明探针已加载。 */
export const TOOL_PROBE_MARKER = 'pi-workspace-e2e-tool-probe';

/**
 * 在 Vite 服务实例上安装入口页探针注入。
 *
 * @param {object} server `vite.createServer()` 返回的开发服务器实例。
 * @returns {Promise<object>} 同一个实例（便于链式调用）。
 */
export async function installToolProbe(server) {
  if (!server || server.__e2eToolProbe?.installed) return server;
  const originalTransform = server.transformIndexHtml.bind(server);
  const probe = `<script type="module">
window.__e2eToolProbe = ${JSON.stringify(TOOL_PROBE_MARKER)};
</script>`;
  server.transformIndexHtml = async function patchedTransformIndexHtml(url, html, ...rest) {
    const result = await originalTransform(url, html, ...rest);
    if (url !== '/' && url !== '/index.html') return result;
    return typeof result === 'string' ? result.replace('</body>', `${probe}</body>`) : result;
  };
  Object.defineProperty(server, '__e2eToolProbe', { value: { installed: true, marker: TOOL_PROBE_MARKER } });
  return server;
}
