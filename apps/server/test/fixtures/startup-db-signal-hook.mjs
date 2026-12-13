import { createClient } from '@libsql/client';

// 测试隔离模块（仅由 startup.test.mjs 通过 --import 在子进程加载，生产不引用）。
// 在真实 main 启动到 ensureLocalMachine 查询 machines 表这一 DB await 时注入 SIGTERM，
// 用于验证 shutdown 会先等待启动流程（含在途 DB 查询）收敛再关闭数据库连接，避免 use-after-close。
const probe = createClient({ url: 'file::memory:' });
const proto = Object.getPrototypeOf(probe);
const originalExecute = proto.execute;
let signaled = false;

function sqlOf(args) {
  const first = args[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object' && typeof first.sql === 'string') return first.sql;
  return '';
}

proto.execute = async function patchedExecute(...args) {
  // 只命中 ensureLocalMachine 的 `select ... from machines`，迁移等其余语句不触发。
  if (!signaled && /select[\s\S]*from\s+[`"]?machines\b/i.test(sqlOf(args))) {
    signaled = true;
    process.kill(process.pid, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return originalExecute.apply(this, args);
};

probe.close();
