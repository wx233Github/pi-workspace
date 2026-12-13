import { ModelRuntime } from '@earendil-works/pi-coding-agent';

// 测试隔离模块（仅由 startup.test.mjs 通过 --import 在子进程加载，生产不引用）。
// 在真实 main 启动到「创建文本模型运行时」调用 ModelRuntime.create 时注入一次 SIGTERM，
// 并等待一个短延迟，稳定复现「初始化 await 期间收到关闭信号」的竞态窗口。
const originalCreate = ModelRuntime.create;
let signaled = false;

ModelRuntime.create = async function patchedCreate(...args) {
  if (!signaled) {
    signaled = true;
    process.kill(process.pid, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return originalCreate.apply(this, args);
};
