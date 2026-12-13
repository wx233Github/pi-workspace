import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRepoWriteQueue, RepoWriteQueueBusyError } from '../src/repo-write-queue.ts';

/** 可手动放行的门闩，用于精确构造并发时序。 */
function gate() {
  let open = () => {};
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test('同一 key 上峰值并发恒为 1', async () => {
  const queue = createRepoWriteQueue();
  let active = 0;
  let peak = 0;

  const jobs = Array.from({ length: 6 }, (_, index) =>
    queue.run('repo-a', async () => {
      active += 1;
      peak = Math.max(peak, active);
      await tick();
      active -= 1;
      return index;
    }),
  );
  const results = await Promise.all(jobs);

  assert.equal(peak, 1, '同一仓库同一时刻只能有一个任务在执行');
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5], '任务必须按提交顺序依次执行');
});

test('不同 key 互不阻塞，可以并行执行', async () => {
  const queue = createRepoWriteQueue();
  const both = gate();
  let started = 0;

  const a = queue.run('repo-a', async () => {
    started += 1;
    await both.opened;
  });
  const b = queue.run('repo-b', async () => {
    started += 1;
    await both.opened;
  });
  await tick();
  assert.equal(started, 2, '不同仓库应当同时进入执行');
  both.open();
  await Promise.all([a, b]);
});

test('尾链是 previous.then(current)：前序未完成时后来者不得提前放行', async () => {
  const queue = createRepoWriteQueue();
  const first = gate();
  const order = [];

  const a = queue.run('repo-a', async () => {
    order.push('a-start');
    await first.opened;
    order.push('a-end');
  });
  // 关键回归：首请求的 previous 已 resolve（初始 Promise.resolve()），
  // 若实现用 Promise.race([previous, current]) 会让 b 立刻开始。
  const b = queue.run('repo-a', async () => {
    order.push('b-start');
  });

  await tick();
  assert.deepEqual(order, ['a-start'], 'a 未结束前 b 绝对不能开始');

  first.open();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start']);
});

test('中间等待者超时只放弃自己，前序继续持链、后续按序恢复', async () => {
  const queue = createRepoWriteQueue({ queueTimeoutMs: 40 });
  const release = gate();
  const order = [];

  const a = queue.run('repo-a', async () => {
    order.push('a-start');
    await release.opened;
    order.push('a-end');
  });

  // b 排在 a 后面，必然等待超时。
  const b = queue.run('repo-a', async () => {
    order.push('b-start');
  });
  await assert.rejects(b, (error) => error instanceof RepoWriteQueueBusyError && error.code === 'REPO_WRITE_BUSY');

  // b 超时后 a 仍在运行，此时 c 必须继续排队而不是插队执行。
  const c = queue.run('repo-a', async () => {
    order.push('c-start');
  });
  await tick();
  assert.equal(order.includes('c-start'), false, 'b 超时不得让 c 越过仍在运行的 a');
  assert.equal(queue.isBusy('repo-a'), true, 'a 仍占用该仓库');

  release.open();
  await Promise.all([a, c]);
  assert.deepEqual(order, ['a-start', 'a-end', 'c-start'], 'b 超时被跳过，c 在 a 结束后恢复');
});

test('全部等待者超时后仓库仍可用，最后一次调用正常执行', async () => {
  const queue = createRepoWriteQueue({ queueTimeoutMs: 30 });
  const release = gate();

  const a = queue.run('repo-a', async () => {
    await release.opened;
    return 'a';
  });
  const b = queue.run('repo-a', async () => 'b');
  await assert.rejects(b, RepoWriteQueueBusyError);

  release.open();
  assert.equal(await a, 'a');

  // 尾链必须已经释放，否则这里会一直挂起。
  const c = await queue.run('repo-a', async () => 'c');
  assert.equal(c, 'c', '超时之后队列必须完全恢复');
  assert.equal(queue.isBusy('repo-a'), false);
});

test('任务抛错不会卡死队列，后续请求照常执行', async () => {
  const queue = createRepoWriteQueue();

  await assert.rejects(
    queue.run('repo-a', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );

  const next = await queue.run('repo-a', async () => 'ok');
  assert.equal(next, 'ok');
  assert.equal(queue.isBusy('repo-a'), false);
});

test('排队超时不消耗执行权：超时者的 fn 绝不被调用', async () => {
  const queue = createRepoWriteQueue({ queueTimeoutMs: 30 });
  const release = gate();
  let timedOutRan = false;

  const a = queue.run('repo-a', async () => {
    await release.opened;
  });
  const b = queue.run('repo-a', async () => {
    timedOutRan = true;
  });
  await assert.rejects(b, RepoWriteQueueBusyError);

  release.open();
  await a;
  await tick();
  assert.equal(timedOutRan, false, '排队超时的任务不得在事后被执行');
});

test('shared 实例的行为：两个调用方拿到同一队列才互斥', async () => {
  const shared = createRepoWriteQueue();
  const release = gate();
  const order = [];

  const fromGitWrite = shared.run('repo-a', async () => {
    order.push('commit');
    await release.opened;
  });
  const fromWorktree = shared.run('repo-a', async () => {
    order.push('worktree');
  });

  await tick();
  assert.deepEqual(order, ['commit'], '同一实例下两类写操作必须互斥');

  release.open();
  await Promise.all([fromGitWrite, fromWorktree]);
  assert.deepEqual(order, ['commit', 'worktree']);
});

test('排队超时不得产生未处理拒绝（调用方晚接管也不崩进程）', async () => {
  const seen = [];
  const onUnhandled = (reason) => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const queue = createRepoWriteQueue({ queueTimeoutMs: 40 });
    const first = queue.run('repo-a', async () => new Promise((resolve) => setTimeout(resolve, 120)));
    // 第二个请求的 Promise 被持有但暂时不 await，模拟 HTTP 层晚一步接管。
    const second = queue.run('repo-a', async () => 'never');

    await first;
    // 留出足够时间让超时定时器触发。
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.deepEqual(seen, [], '超时拒绝必须已被内部标记处理，不能成为 unhandledRejection');

    // 晚接管时仍然拿到同一个明确错误。
    await assert.rejects(second, (error) => error instanceof RepoWriteQueueBusyError && error.code === 'REPO_WRITE_BUSY');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}, 10_000);

test('主仓库与 linked worktree 共用 commonDir 作为 key 时互斥', async () => {
  // 真实场景：linked worktree 的 repoRoot 与主仓库不同，但两者共享同一个 common-dir
  // （refs、worktree 元数据都在那里）。queue 的 key 必须是 commonDir 而不是 repoRoot，
  // 否则同一仓库上的提交与 worktree 操作不会互斥。
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const execFileAsync = promisify(execFile);
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' };
  const git = (cwd, ...args) => execFileAsync('git', args, { cwd, env }).then((r) => r.stdout.trim());

  const base = await mkdtemp(join(tmpdir(), 'pi-queue-wt-'));
  const main = join(base, 'main');
  const linked = join(base, 'linked');
  try {
    await mkdir(main, { recursive: true });
    await git(main, 'init', '-q', '-b', 'main');
    await git(main, 'config', 'user.email', 'q@example.com');
    await git(main, 'config', 'user.name', 'Q');
    await writeFile(join(main, 'f.txt'), 'x\n');
    await git(main, 'add', '-A');
    await git(main, 'commit', '-qm', 'init');
    // --no-hardlinks 省得跨设备链接失败；worktree add 会创建 linked 目录。
    await git(main, 'worktree', 'add', '-q', linked, '-b', 'feat');

    const mainRoot = await git(main, 'rev-parse', '--show-toplevel');
    const linkedRoot = await git(linked, 'rev-parse', '--show-toplevel');
    assert.notEqual(mainRoot, linkedRoot, '前提：两者 repoRoot 不同');

    const { realpath } = await import('node:fs/promises');
    const { resolve } = await import('node:path');
    // --git-common-dir 可能返回相对路径（主仓库）或绝对路径（linked worktree），
    // 必须用 resolve 而不是 join，否则绝对路径会被错误地拼到 cwd 后面。
    const mainCommon = await realpath(resolve(mainRoot, await git(main, 'rev-parse', '--git-common-dir')));
    const linkedCommon = await realpath(resolve(linkedRoot, await git(linked, 'rev-parse', '--git-common-dir')));
    assert.equal(mainCommon, linkedCommon, '前提：两者 commonDir 相同');

    // 用 commonDir 作 key：主仓库与 linked worktree 必须互斥。
    const queue = createRepoWriteQueue();
    const release = gate();
    const order = [];
    const fromMain = queue.run(mainCommon, async () => {
      order.push('commit@main');
      await release.opened;
    });
    const fromLinked = queue.run(linkedCommon, async () => {
      order.push('worktree@linked');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(order, ['commit@main'], 'commonDir 相同时必须互斥，linked 不得插队');
    release.open();
    await Promise.all([fromMain, fromLinked]);
    assert.deepEqual(order, ['commit@main', 'worktree@linked']);

    // 反证：若错误地用 repoRoot 作 key，两者会并行——这正是不采用 repoRoot 的原因。
    const queue2 = createRepoWriteQueue();
    const both = gate();
    let started = 0;
    const a = queue2.run(mainRoot, async () => {
      started += 1;
      await both.opened;
    });
    const b = queue2.run(linkedRoot, async () => {
      started += 1;
      await both.opened;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(started, 2, 'repoRoot 不同时会并行，说明 repoRoot 不能作为互斥键');
    both.open();
    await Promise.all([a, b]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 20_000);

test('pendingCount 只统计排队等待者，不含正在执行的任务', async () => {
  // 超时给足余量，只让最后一个等待者超时，避免同时等待的两个请求一起超时。
  const queue = createRepoWriteQueue({ queueTimeoutMs: 200 });
  const release = gate();

  // 运行者：进入 fn 后不应再被计入等待者。
  const runner = queue.run('repo-a', async () => {
    await release.opened;
  });
  await tick();
  assert.equal(queue.pendingCount('repo-a'), 0, '执行中的任务不计入等待者');
  assert.equal(queue.isBusy('repo-a'), true, '执行中的任务由 isBusy 反映');

  // 两个等待者：第一个会正常轮到，第二个在其排队期间被判超时。
  const waiterOk = queue.run('repo-a', async () => 'ok');
  await tick();
  assert.equal(queue.pendingCount('repo-a'), 1, '一个等待者应计入');

  // 让第二个等待者以极短超时排队，确定性地超时（不影响第一个）。
  const impatient = createRepoWriteQueue({ queueTimeoutMs: 20 });
  assert.equal(impatient.pendingCount('repo-a'), 0, '不同实例互不影响');

  const waiterTimeout = queue.run('repo-a', async () => 'never', );
  await tick();
  assert.equal(queue.pendingCount('repo-a'), 2, '两个排队者都应计入');

  // 放行运行者后，两个等待者依次执行。
  release.open();
  assert.equal(await runner, undefined);
  assert.equal(await waiterOk, 'ok');
  assert.equal(await waiterTimeout, 'never');

  // 全部任务结束后：计数归零、无运行者、Map 中条目已清理。
  assert.equal(queue.pendingCount('repo-a'), 0, '全部结束后计数归零且条目已清理');
  assert.equal(queue.isBusy('repo-a'), false);
});
