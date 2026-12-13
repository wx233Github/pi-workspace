import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { FileWatchError, FileWatchService } from '../src/file-watch.ts';

/**
 * P2 工作区文件变更监听。
 *
 * 断言全部来自需求：
 * - 对外只有工作区级失效通知，不臆造 sessionId，也不承诺 fs.watch 无法可靠区分的增删改；
 * - 工作区外路径（含经符号链接目录的外部改动）不得触发工作区失效；
 * - 根被替换或删除后不静默留在旧 inode 上，必须显式失效并停止监听；
 * - 资源有界（监听器数、订阅者数、事件采样数），关闭与退订彻底清理；
 * - 平台不支持递归监听时显式拒绝，不降级为不安全实现。
 */

/** 断言抛出指定错误码的 FileWatchError。 */
function expectError(code) {
  return (error) => {
    assert.ok(error instanceof FileWatchError, `应抛 FileWatchError，实际 ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

/** 搭建一个已授权 workspace 与一个外部目录（用于逃逸测试）。 */
async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'pi-workspace-watch-'));
  const root = join(base, 'repo');
  const outside = join(base, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  t.onTestFinished(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return { base, root, outside };
}

/** 轮询等待条件成立；超时即失败，避免用固定 sleep 掩盖真实时序。 */
async function waitFor(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待超时');
}

/** 轮询等待一段时间，确认期间没有新的失效通知。 */
async function settle(events, ms = 200) {
  const before = events.length;
  await new Promise((resolve) => setTimeout(resolve, ms));
  assert.equal(events.length, before, `等待期间不应有新通知，实际收到 ${events.length - before} 条`);
}

/** 建一个合并窗口很短的监听服务，测试里不依赖系统时序细节。 */
function makeService(t, extra = {}) {
  const events = [];
  const service = new FileWatchService({
    debounceMs: 30,
    onInvalidate: (event) => events.push(event),
    ...extra,
  });
  t.onTestFinished(async () => { await service.close(); });
  return { service, events };
}

// ── 正常路径 ──────────────────────────────────────────────────────────

test('工作区内写入文件后收到一次工作区级失效通知', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  await writeFile(join(root, 'a.txt'), 'a');
  await waitFor(() => events.length >= 1);

  const event = events[0];
  assert.equal(event.workspaceId, 'ws-1');
  assert.equal(event.reason, 'changed');
  assert.equal(typeof event.revision, 'number');
  assert.ok(event.revision >= 1);
  assert.equal(typeof event.at, 'number');
  // 工作区级失效：不臆造 sessionId，也不携带无法可靠判定的单文件增删改语义。
  assert.equal('sessionId' in event, false);
  assert.equal('path' in event, false);
  assert.equal('kind' in event, false);
  assert.equal('type' in event, false);
});

test('子目录内与新建目录内的变更同样触发失效通知', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  await mkdir(join(root, 'deep', 'nested'), { recursive: true });
  await waitFor(() => events.length >= 1);
  const first = events[0].revision;

  await writeFile(join(root, 'deep', 'nested', 'b.txt'), 'b');
  await waitFor(() => events.some((event) => event.revision > first));
});

test('同一合并窗口内的多次变更只产生一条通知，revision 单调递增', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t, { debounceMs: 120 });
  await service.watch('ws-1', root);

  await writeFile(join(root, '1.txt'), '1');
  await writeFile(join(root, '2.txt'), '2');
  await writeFile(join(root, '3.txt'), '3');
  await waitFor(() => events.length >= 1);
  await settle(events, 250);

  assert.equal(events.length, 1, `合并窗口内应只有一条通知，实际 ${events.length} 条`);
  const revisions = events.map((event) => event.revision);
  assert.deepEqual(revisions, [...revisions].sort((left, right) => left - right));
});

test('同一工作区的多个订阅者共享一次失效通知，互不影响', async (t) => {
  const { root } = await setup(t);
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });
  const first = [];
  const second = [];
  const offFirst = await service.subscribe('ws-1', root, (event) => first.push(event));
  await service.subscribe('ws-1', root, (event) => second.push(event));

  await writeFile(join(root, 'a.txt'), 'a');
  await waitFor(() => first.length >= 1 && second.length >= 1);

  // 退订一个订阅者后，另一个仍能收到。
  offFirst();
  const before = second.length;
  await writeFile(join(root, 'b.txt'), 'b');
  await waitFor(() => second.length > before);
  assert.equal(first.length, 1);
  await settle(first, 150);
});

// ── 无效输入 / 拒绝越界 ────────────────────────────────────────────────

test('拒绝非规范根：相对路径、符号链接根、文件、不存在的目录', async (t) => {
  const { base, root } = await setup(t);
  const { service } = makeService(t);
  const linkRoot = join(base, 'link-root');
  await symlink(root, linkRoot);
  await writeFile(join(base, 'plain.txt'), 'x');

  await assert.rejects(service.watch('ws-rel', 'relative/path'), expectError('INVALID_WORKSPACE_ROOT'));
  await assert.rejects(service.watch('ws-link', linkRoot), expectError('INVALID_WORKSPACE_ROOT'));
  await assert.rejects(service.watch('ws-file', join(base, 'plain.txt')), expectError('INVALID_WORKSPACE_ROOT'));
  await assert.rejects(service.watch('ws-missing', join(base, 'nope')), expectError('INVALID_WORKSPACE_ROOT'));
  await assert.rejects(service.watch('', root), expectError('INVALID_INPUT'));
  await assert.rejects(service.watch('ws-1', ''), expectError('INVALID_WORKSPACE_ROOT'));
});

test('同一 workspaceId 以不同根重复监听被拒绝', async (t) => {
  const { root, base } = await setup(t);
  const other = join(base, 'other');
  await mkdir(other);
  const { service } = makeService(t);
  await service.watch('ws-1', root);

  await assert.rejects(service.watch('ws-1', other), expectError('WORKSPACE_CONFLICT'));
  // 同一根重复调用是幂等的，不额外占用监听资源。
  await service.watch('ws-1', root);
  assert.equal(service.size, 1);
});

test('监听数量超过上限时显式拒绝', async (t) => {
  const { base } = await setup(t);
  const { service } = makeService(t, { maxWatches: 2 });
  for (const name of ['a', 'b', 'c']) await mkdir(join(base, name));
  await service.watch('ws-a', join(base, 'a'));
  await service.watch('ws-b', join(base, 'b'));

  await assert.rejects(service.watch('ws-c', join(base, 'c')), expectError('TOO_MANY_WATCHES'));
  assert.equal(service.size, 2);
});

test('单工作区订阅者超过上限时显式拒绝', async (t) => {
  const { root } = await setup(t);
  const { service } = makeService(t, { maxSubscribersPerWorkspace: 1 });
  const off = await service.subscribe('ws-1', root, () => {});
  await assert.rejects(service.subscribe('ws-1', root, () => {}), expectError('TOO_MANY_SUBSCRIBERS'));
  off();
  // 退订后空出的名额可以复用。
  const offAgain = await service.subscribe('ws-1', root, () => {});
  offAgain();
});

// ── 外部路径 ─────────────────────────────────────────────────────────

test('经工作区内符号链接目录发生的外部改动不触发工作区失效', async (t) => {
  const { root, outside } = await setup(t);
  await symlink(outside, join(root, 'linkdir'));
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  // 先确认监听已就绪：工作区内真实改动可达。
  await writeFile(join(root, 'inside.txt'), 'inside');
  await waitFor(() => events.length >= 1);
  await settle(events, 150);

  // 外部目录的改动（包括外部目录内新建子目录）都不得当作工作区变更。
  await writeFile(join(outside, 'external.txt'), 'external');
  await mkdir(join(outside, 'external-dir'));
  await writeFile(join(outside, 'external-dir', 'deep.txt'), 'deep');
  await settle(events, 400);

  assert.equal(events.length, 1, '外部改动不应产生工作区失效通知');
});

test('指向工作区内部的符号链接目录不会屏蔽真实改动', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'real'), { recursive: true });
  await symlink(join(root, 'real'), join(root, 'alias'));
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  await writeFile(join(root, 'real', 'a.txt'), 'a');
  await waitFor(() => events.length >= 1);
});

// ── 根替换 / 根删除 ───────────────────────────────────────────────────

test('工作区根被替换为同名新目录后，显式失效一次并停止监听', async (t) => {
  const { base, root } = await setup(t);
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  await writeFile(join(root, 'a.txt'), 'a');
  await waitFor(() => events.length >= 1);

  const moved = join(base, 'repo-moved');
  await rename(root, moved);
  await mkdir(root);

  await waitFor(() => events.some((event) => event.reason === 'root-changed'));
  const rootEvent = events.find((event) => event.reason === 'root-changed');
  assert.equal(rootEvent.workspaceId, 'ws-1');
  // 停止监听：原 inode 上的后续改动不再产生通知，避免对已换根的目录继续报变更。
  const countAfterRootChange = events.length;
  await writeFile(join(moved, 'after-move.txt'), 'x');
  await settle(events, 300);
  assert.equal(events.length, countAfterRootChange);
  // 后续真实改动需要接线层重新授权并重新监听。
  assert.equal(service.has('ws-1'), false);
});

test('工作区根被删除后显式失效一次并停止监听', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  await rm(root, { recursive: true, force: true });
  await waitFor(() => events.some((event) => event.reason === 'root-changed'));
  assert.equal(service.has('ws-1'), false);
});

// ── 清理与幂等 ────────────────────────────────────────────────────────

test('退订最后一个订阅者后释放监听，后续改动不再通知', async (t) => {
  const { root } = await setup(t);
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });
  const events = [];
  const off = await service.subscribe('ws-1', root, (event) => events.push(event));

  await writeFile(join(root, 'a.txt'), 'a');
  await waitFor(() => events.length >= 1);
  off();
  assert.equal(service.size, 0);

  const before = events.length;
  await writeFile(join(root, 'b.txt'), 'b');
  await settle(events, 250);
  assert.equal(events.length, before);
  // 退订幂等。
  off();
});

test('close 后停止一切通知、释放监听，且退订函数仍可安全调用', async (t) => {
  const { root } = await setup(t);
  const service = new FileWatchService({ debounceMs: 30 });
  const events = [];
  const off = await service.subscribe('ws-1', root, (event) => events.push(event));
  await service.watch('ws-2', root);

  await service.close();
  assert.equal(service.size, 0);
  off();
  off();
  await service.close();

  await writeFile(join(root, 'a.txt'), 'a');
  await settle(events, 250);
  assert.equal(events.length, 0, 'close 之后不应再有通知');
  await assert.rejects(service.watch('ws-3', root), expectError('SERVICE_CLOSED'));
  await assert.rejects(service.subscribe('ws-3', root, () => {}), expectError('SERVICE_CLOSED'));
});

test('重复退订阅与并发订阅不会泄漏监听器', async (t) => {
  const { root } = await setup(t);
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });
  const offs = [];
  for (let index = 0; index < 5; index += 1) {
    offs.push(await service.subscribe('ws-1', root, () => {}));
  }
  assert.equal(service.size, 1, '同一工作区只应有一个底层监听器');
  for (const off of offs) { off(); off(); }
  assert.equal(service.size, 0);
});

test('订阅者回调抛错不影响其他订阅者与监听本身', async (t) => {
  const { root } = await setup(t);
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });
  const received = [];
  await service.subscribe('ws-1', root, () => { throw new Error('订阅者内部错误'); });
  await service.subscribe('ws-1', root, (event) => received.push(event));

  await writeFile(join(root, 'a.txt'), 'a');
  await waitFor(() => received.length >= 1, 2000);
});

// ── 平台行为 ─────────────────────────────────────────────────────────

test('平台不支持递归监听时显式拒绝，不降级', async (t) => {
  const { root } = await setup(t);
  const unsupported = () => {
    const error = new Error('not supported');
    error.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
    throw error;
  };
  const service = new FileWatchService({ debounceMs: 30, watcherFactory: unsupported });
  t.onTestFinished(async () => { await service.close(); });

  await assert.rejects(service.watch('ws-1', root), expectError('UNSUPPORTED_PLATFORM'));
  assert.equal(service.size, 0, '失败时不得留下半开状态');
  await assert.rejects(service.subscribe('ws-1', root, () => {}), expectError('UNSUPPORTED_PLATFORM'));
});

test('底层 watcher 报错时显式失效并停止监听该工作区', async (t) => {
  const { root } = await setup(t);
  const events = [];
  let emitError;
  /** 只提供 close 与 error 事件的假 watcher；本用例不验证事件分发。 */
  const fakeWatcher = () => {
    const target = new EventEmitter();
    target.close = () => { target.closed = true; };
    return target;
  };
  const service = new FileWatchService({
    debounceMs: 30,
    onInvalidate: (event) => events.push(event),
    watcherFactory: () => {
      const watcher = fakeWatcher();
      emitError = () => watcher.emit('error', Object.assign(new Error('watch failed'), { code: 'EPERM' }));
      return watcher;
    },
  });
  t.onTestFinished(async () => { await service.close(); });
  await service.watch('ws-1', root);

  emitError();
  await waitFor(() => events.some((event) => event.reason === 'watch-error'));
  assert.equal(service.has('ws-1'), false);
});
// ── 内核资源：每目录一个非递归 watcher ─────────────────────────────────

test('启动后新建的目录会被补挂监听，其内部改动仍能通知', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t);
  await service.watch('ws-1', root);

  // 启动时不存在，必须靠运行期重扫描补挂。
  await mkdir(join(root, 'late', 'deeper'), { recursive: true });
  await waitFor(() => events.length >= 1);
  const afterCreate = events.at(-1).revision;

  await writeFile(join(root, 'late', 'deeper', 'x.txt'), 'x');
  await waitFor(() => events.some((event) => event.revision > afterCreate), 4000);
});

test('目录数超过单工作区上限时显式拒绝，不做部分监听', async (t) => {
  const { root } = await setup(t);
  for (const name of ['a', 'b', 'c', 'd']) await mkdir(join(root, name));
  const { service } = makeService(t, { maxDirectoriesPerWorkspace: 3 });

  await assert.rejects(service.watch('ws-1', root), expectError('WORKSPACE_TOO_LARGE'));
  assert.equal(service.size, 0, '超限时不得留下部分监听');
});

test('全部工作区合计目录预算用尽时拒绝新工作区', async (t) => {
  const { base } = await setup(t);
  await mkdir(join(base, 'w1', 'sub'), { recursive: true });
  await mkdir(join(base, 'w2'), { recursive: true });
  // w1 占 2 个目录，w2 需要 1 个，合计预算只有 2。
  const { service } = makeService(t, { maxTotalDirectories: 2 });

  await service.watch('ws-1', join(base, 'w1'));
  await assert.rejects(service.watch('ws-2', join(base, 'w2')), expectError('WORKSPACE_TOO_LARGE'));
  assert.equal(service.size, 1);
});

test('释放工作区后目录预算归还，可再次监听', async (t) => {
  const { base } = await setup(t);
  await mkdir(join(base, 'w1'), { recursive: true });
  await mkdir(join(base, 'w2'), { recursive: true });
  const { service } = makeService(t, { maxTotalDirectories: 1 });

  await service.watch('ws-1', join(base, 'w1'));
  await assert.rejects(service.watch('ws-2', join(base, 'w2')), expectError('WORKSPACE_TOO_LARGE'));
  service.unwatch('ws-1');
  await service.watch('ws-2', join(base, 'w2'));
  assert.equal(service.has('ws-2'), true);
});

test('扫描节点数超限时显式拒绝', async (t) => {
  const { root } = await setup(t);
  for (let index = 0; index < 30; index += 1) {
    await writeFile(join(root, `f${index}.txt`), 'x');
  }
  const { service } = makeService(t, { maxScanNodes: 5 });

  await assert.rejects(service.watch('ws-1', root), expectError('WORKSPACE_TOO_LARGE'));
  assert.equal(service.size, 0);
});

test('扫描时间预算耗尽时显式拒绝', async (t) => {
  const { root } = await setup(t);
  for (let index = 0; index < 200; index += 1) {
    await mkdir(join(root, `d${index}`));
  }
  // 1ms 预算在 201 个目录的遍历中必然用尽。
  const { service } = makeService(t, { scanTimeBudgetMs: 1, debounceMs: 30 });

  await assert.rejects(service.watch('ws-1', root), expectError('WORKSPACE_TOO_LARGE'));
  assert.equal(service.size, 0);
});

test('工作区内目录数在启动后增长到超出上限时停止监听并显式失效', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t, {
    maxDirectoriesPerWorkspace: 3,
    debounceMs: 30,
  });
  await service.watch('ws-1', root);

  // 根目录 1 个 + 新增 5 个 = 6 > 3：重扫描必须拒绝并停止监听。
  for (let index = 0; index < 5; index += 1) {
    await mkdir(join(root, `n${index}`));
  }
  await waitFor(() => events.some((event) => event.reason === 'root-changed'), 4000);
  assert.equal(service.has('ws-1'), false, '超限后必须停止监听，不能保留部分监听');
});

test('符号链接目录不会被登记为监听目标', async (t) => {
  const { root, outside } = await setup(t);
  await symlink(outside, join(root, 'linkdir'));
  const { service, events } = makeService(t);
  // 预算 1 只够根目录本身；若把符号链接目录也算作目录则会超限。
  await service.watch('ws-1', root);

  await writeFile(join(outside, 'external.txt'), 'external');
  await settle(events, 300);
  assert.equal(events.length, 0, '链接目标不在监听范围内，不应产生通知');
});

// ── 并发与生命周期（第 3/5 点回归）─────────────────────────────────────

test('并发订阅同一工作区只建立一个监听，watcher 数等于目录数', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'a'));
  await mkdir(join(root, 'b'));
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });

  // 五个并发请求同时打进来：扫描与挂载是异步的，必须复用同一次启动。
  const results = await Promise.all(
    Array.from({ length: 5 }, () => service.watch('ws-1', root)),
  );
  assert.equal(results.length, 5);
  assert.equal(service.size, 1, '并发订阅只应产生一个条目');

  // 目录数 = 根 + a + b，每个目录一个 watcher，没有重复挂载。
  assert.equal(service['watches'].get('ws-1').watchers.size, 3);
});

test('并发订阅同一 workspaceId 但不同根时冲突', async (t) => {
  const { base, root } = await setup(t);
  const other = join(base, 'other');
  await mkdir(other);
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });

  const settled = await Promise.allSettled([
    service.watch('ws-1', root),
    service.watch('ws-1', other),
  ]);
  const rejected = settled.filter((item) => item.status === 'rejected');
  assert.equal(rejected.length, 1, '两个根竞争同一工作区时必须拒绝其一');
  assert.equal(rejected[0].reason.code, 'WORKSPACE_CONFLICT');
  assert.equal(service.size, 1);
});

test('close 期间进行中的启动不会留下 watcher 或目录预算', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'a'));
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });

  // 启动与 close 并发：close 必须等 pending 收尾，不能让它之后才挂上 watcher。
  const starting = service.watch('ws-1', root).catch(() => undefined);
  await service.close();
  await starting;

  assert.equal(service.size, 0);
  assert.equal(service['totalDirectories'], 0, 'close 后目录预算必须归零');
});

test('重扫描进行中 close 后不再挂 watcher，预算归零', async (t) => {
  const { root } = await setup(t);
  const { service, events } = makeService(t, { debounceMs: 20 });
  await service.watch('ws-1', root);

  // 触发重扫描的同时关闭服务。
  await mkdir(join(root, 'newdir'));
  await service.close();
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(service.size, 0);
  assert.equal(service['totalDirectories'], 0);
  // close 会取消尚未到期的合并定时器：关闭后不再发事件是预期行为。
  const delivered = events.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(events.length, delivered, 'close 之后不应再有通知');
});

// ── 真实入口与失败路径（源码复核补充）─────────────────────────────────

test('并发 subscribe 走同一启动入口，只建立一个条目', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'a'));
  await mkdir(join(root, 'b'));
  const service = new FileWatchService({ debounceMs: 30 });
  t.onTestFinished(async () => { await service.close(); });

  // subscribe 是生产真正的入口：若它绕过 ensureStarted，会各自 start 并互相覆盖。
  const offs = await Promise.all(
    Array.from({ length: 6 }, () => service.subscribe('ws-1', root, () => {})),
  );
  assert.equal(service.size, 1, '并发 subscribe 只应产生一个条目');
  const entry = service['watches'].get('ws-1');
  assert.equal(entry.watchers.size, 3, '每个目录恰好一个 watcher');
  assert.equal(entry.subscribers.size, 6, '六个订阅者都应登记在同一个条目上');
  for (const off of offs) off();
  assert.equal(service.size, 0);
});

test('扫描超限失败时不留下部分 watcher，也不占预算', async (t) => {
  const { root } = await setup(t);
  for (let index = 0; index < 8; index += 1) await mkdir(join(root, `d${index}`));
  const service = new FileWatchService({ debounceMs: 30, maxDirectoriesPerWorkspace: 4 });
  t.onTestFinished(async () => { await service.close(); });

  await assert.rejects(service.watch('ws-1', root), expectError('WORKSPACE_TOO_LARGE'));
  assert.equal(service.size, 0);
  // 中途已挂上的 watcher 必须全部关闭并归还预算，否则后续工作区会被误判超限。
  assert.equal(service['totalDirectories'], 0, '失败路径必须回滚目录预算');
  await service.watch('ws-2', root.endsWith('repo') ? join(root, 'd0') : root);
  assert.equal(service.has('ws-2'), true, '失败后预算应可复用');
});

test('重扫描复用未变目录的 watcher，资源峰值不超过总额', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'keep'));
  // 总额刚好够：根 + keep = 2。
  const service = new FileWatchService({ debounceMs: 20, maxTotalDirectories: 2 });
  t.onTestFinished(async () => { await service.close(); });
  await service.watch('ws-1', root);
  assert.equal(service['totalDirectories'], 2);

  const before = service['watches'].get('ws-1').watchers.get('keep').watcher;
  // 触发重扫：若实现是"先扣旧预算再全量重挂"，峰值会短暂变成 4 而突破总额。
  await writeFile(join(root, 'keep', 'x.txt'), 'x');
  await new Promise((resolve) => setTimeout(resolve, 300));

  const entry = service['watches'].get('ws-1');
  assert.equal(entry.watchers.size, 2, '目录数不变');
  assert.equal(service['totalDirectories'], 2, '预算不得因重扫而膨胀');
  assert.equal(entry.watchers.get('keep').watcher, before, '未变化的目录应复用原 watcher');
});

test('重扫描遇到新目录超限时停止监听并归还预算', async (t) => {
  const { root } = await setup(t);
  const service = new FileWatchService({ debounceMs: 20, maxTotalDirectories: 2 });
  t.onTestFinished(async () => { await service.close(); });
  const events = [];
  const off = await service.subscribe('ws-1', root, (event) => events.push(event));

  await mkdir(join(root, 'a'));
  await mkdir(join(root, 'b'));
  await waitFor(() => events.some((event) => event.reason === 'root-changed'), 4000);
  assert.equal(service.has('ws-1'), false);
  assert.equal(service['totalDirectories'], 0, '停止监听后预算必须归零');
  off();
});

test('同名目录被删除后重建（inode 变化）时换 watcher，新目录改动仍能通知', async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, 'sub'));
  const { service, events } = makeService(t, { debounceMs: 30 });
  await service.watch('ws-1', root);

  const before = service['watches'].get('ws-1').watchers.get('sub');

  // 删除后重建同名目录：inode 一定变化，旧 watcher 监听的是已被移除的 inode。
  await rm(join(root, 'sub'), { recursive: true, force: true });
  await mkdir(join(root, 'sub'));
  await waitFor(() => events.length >= 1, 4000);
  // 等重扫完成换表。
  await new Promise((resolve) => setTimeout(resolve, 300));

  const after = service['watches'].get('ws-1').watchers.get('sub');
  // 实测：ext4 删除后立刻重建会复用同一 inode 号，因此不能用 identity 是否变化判断。
  // 判定依据是"是否换了 watcher"以及"新目录的改动能否收到"。
  assert.equal(typeof after.identity, 'string');
  assert.notEqual(after.watcher, before.watcher, '目录条目被 rename 后不得复用旧 watcher');

  // 关键：新目录里的改动必须能通知，否则说明还在监听已删除的旧 inode。
  const countBefore = events.length;
  await writeFile(join(root, 'sub', 'fresh.txt'), 'fresh');
  await waitFor(() => events.length > countBefore, 4000);
});

test('一个工作区超限失败后，已活跃工作区的预算不被多扣', async (t) => {
  const { base } = await setup(t);
  await mkdir(join(base, 'active'), { recursive: true });
  for (let index = 0; index < 6; index += 1) await mkdir(join(base, 'big', `d${index}`), { recursive: true });
  // 总额 3：active 占 1，big 需要 7 个，必然失败。
  const service = new FileWatchService({ debounceMs: 30, maxTotalDirectories: 3 });
  t.onTestFinished(async () => { await service.close(); });

  await service.watch('ws-active', join(base, 'active'));
  assert.equal(service['totalDirectories'], 1);

  await assert.rejects(service.watch('ws-big', join(base, 'big')), expectError('WORKSPACE_TOO_LARGE'));
  // 失败方必须完整回滚，活跃工作区的额度不能被它扣走。
  assert.equal(service['totalDirectories'], 1, '失败清理不得影响其他工作区的预算');
  assert.equal(service.has('ws-active'), true);
});

test('重扫中途超限失败时，其他活跃工作区的预算仍准确', async (t) => {
  const { base } = await setup(t);
  // 两个工作区各 2 个目录（根 + sub），总额 4 正好占满。
  for (const name of ['a', 'b']) await mkdir(join(base, name, 'sub'), { recursive: true });
  const service = new FileWatchService({ debounceMs: 20, maxTotalDirectories: 4 });
  t.onTestFinished(async () => { await service.close(); });

  const eventsA = [];
  await service.watch('ws-a', join(base, 'a'));
  await service.subscribe('ws-a', join(base, 'a'), (event) => eventsA.push(event));
  await service.watch('ws-b', join(base, 'b'));
  assert.equal(service['totalDirectories'], 4, '两个工作区应占满总额');

  // a/sub 删除后重建：rescan 需要换 watcher（+1），此时旧 watcher 仍记账 → 必然超限。
  await rm(join(base, 'a', 'sub'), { recursive: true, force: true });
  await mkdir(join(base, 'a', 'sub'));
  await waitFor(() => eventsA.some((event) => event.reason === 'root-changed'), 5000);

  // a 因超限停止监听并归还其全部额度；b 的额度必须原样保留。
  assert.equal(service.has('ws-a'), false, 'a 应因超限停止监听');
  assert.equal(service.has('ws-b'), true, 'b 不应被牵连');
  assert.equal(service['totalDirectories'], 2, '剩余额度必须恰好等于 b 的真实占用');

  // b 仍能正常工作：其内部改动照样通知。
  const eventsB = [];
  await service.subscribe('ws-b', join(base, 'b'), (event) => eventsB.push(event));
  await writeFile(join(base, 'b', 'sub', 'x.txt'), 'x');
  await waitFor(() => eventsB.length >= 1, 4000);
});
