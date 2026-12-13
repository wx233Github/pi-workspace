/**
 * 按仓库串行化写操作的共享队列。
 *
 * git-write（提交/分支）与 worktree（创建/删除）会在同一个仓库上并发执行写命令，
 * 争抢 index.lock 与 worktree 元数据锁。两边必须使用同一个队列实例才能互斥，
 * 因此这里只提供工厂，由调用方注入同一实例（main.ts 接线时创建一份即可）。
 */

/** 排队等待超时时抛出的错误；调用方统一映射为 HTTP 429。 */
export class RepoWriteQueueBusyError extends Error {
  /** 固定错误码，供路由层与客户端识别「仓库正忙」而非普通冲突。 */
  readonly code = 'REPO_WRITE_BUSY';

  constructor() {
    super('Repository is busy with another write operation');
    this.name = 'RepoWriteQueueBusyError';
  }
}

export type RepoWriteQueueOptions = {
  /** 排队等待上限；超时抛 RepoWriteQueueBusyError。默认 60 秒。 */
  queueTimeoutMs?: number;
};

export type RepoWriteQueue = {
  /**
   * 在 key 的独占窗口内执行 fn。
   *
   * 同一 key 上的调用严格串行（前一个结束前，后一个不会开始）；不同 key 互不影响。
   * 排队超过 queueTimeoutMs 抛 RepoWriteQueueBusyError，且不占用该 key 的后续执行。
   *
   * @param key 互斥键，通常是仓库的绝对 repoRoot。
   * @param fn 在独占窗口内执行的任务。
   * @returns fn 的返回值。
   * @throws RepoWriteQueueBusyError 排队超时。
   */
  run: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  /** 当前是否有任务在该 key 上执行（测试与诊断用）。 */
  isBusy: (key: string) => boolean;
  /** 该 key 上排队的等待者数量（测试与诊断用）。 */
  pendingCount: (key: string) => number;
};

/**
 * 创建一个仓库写队列。
 *
 * 并发模型：每个 key 维护一条「尾链」tail，代表该仓库上所有已受理操作的完成信号。
 * 新请求必须等 tail 结束后才开始，从而保证同一仓库同一时刻最多一个任务在执行。
 *
 * 尾链的推进方式是关键：每次进入时先把自己这一格（gate）接到队尾，等到前一格
 * 被唤醒后才执行 fn。某个等待者超时只放弃自己这次等待：它不会立刻放行队尾，
 * 而是等前序任务真正结束后再释放自己那一格，因此后续请求仍然排在运行中的任务之后。
 */
export function createRepoWriteQueue(options: RepoWriteQueueOptions = {}): RepoWriteQueue {
  const queueTimeoutMs = options.queueTimeoutMs ?? 60_000;

  /** 每个 key 的队尾：代表该仓库已受理的全部操作何时完成。 */
  const tails = new Map<string, Promise<void>>();
  /** 每个 key 上仍在排队的等待者数量，仅用于诊断与测试。 */
  const pending = new Map<string, number>();
  /** 正在执行任务的 key 集合，用于 isBusy。 */
  const running = new Set<string>();

  /**
   * 起一个「到点就 resolve 的标记」，用于判断等待是否超时。
   *
   * 到点只翻转标记而不抛错：是否超时由调用方在竞速结束后用 `fired()` 判定，
   * 这样「超时」这件事只有一个判断来源，不会因竞速双方同时 settle 而歧义。
   */
  function startTimeout(): { expired: Promise<void>; fired: () => boolean; clear: () => void } {
    let timer: NodeJS.Timeout | undefined;
    let fired = false;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        fired = true;
        resolve();
      }, queueTimeoutMs);
      // 排队超时不应单独让进程存活。
      timer.unref();
    });
    return { expired, fired: () => fired, clear: () => { if (timer) clearTimeout(timer); } };
  }

  function run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();

    // 自己这一格的唤醒开关与完成信号。
    let wake: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      wake = resolve;
    });

    // 队尾推进为「前一个完成后，再等我这一格」。
    // 这是互斥的核心：后来的请求等待的是这条链，因此必须等我们结束才能开始。
    // 绝不能用 Promise.race([previous, mine]) 作为队尾——previous 已完成时会立刻放行。
    const chain = previous.then(() => mine);
    tails.set(key, chain);
    // 入队即加一；离开「等待状态」时减一——包括开始执行、排队超时与异常三条路径。
    // 该计数表示「还在排队等待的请求数」，不包含正在执行的那个（那是 isBusy）。
    pending.set(key, (pending.get(key) ?? 0) + 1);
    let waiting = true;
    /** 退出等待状态；幂等，保证任何路径下只减一次。 */
    const stopWaiting = (): void => {
      if (!waiting) return;
      waiting = false;
      const remaining = (pending.get(key) ?? 1) - 1;
      if (remaining <= 0) pending.delete(key);
      else pending.set(key, remaining);
    };

    const timeout = startTimeout();

    /** 等前序结束 → 占用 → 执行 → 清理；任何一步失败都向外抛出。 */
    const task = async (): Promise<T> => {
      try {
        // 等前面所有操作结束；超时只放弃自己这次等待。
        await Promise.race([previous, timeout.expired]);
        if (timeout.fired()) throw new RepoWriteQueueBusyError();
        // 已获得执行权：不再是等待者。
        stopWaiting();
        running.add(key);
        try {
          return await fn();
        } finally {
          running.delete(key);
        }
      } finally {
        timeout.clear();
        // 兜底：抢先失败（超时、异常）时仍未退出等待状态，这里补一次；幂等不会重复减。
        stopWaiting();
        // 只释放自己这一格，且必须等前序真正结束之后再释放：
        // 若超时者立刻 wake()，排在它后面的请求会因为「previous = 这条链」而提前放行，
        // 从而越过仍在运行的前序任务，互斥失效。这里让释放动作挂在 previous 之后。
        previous.then(() => {
          wake();
          // 队尾若仍是我们接上的那条链（其后没有新请求），清掉映射避免无限增长。
          if (tails.get(key) === chain) tails.delete(key);
        });
      }
    };

    const result = task();
    // 调用方可能晚一步才挂上处理（如 HTTP 层在别处 await）。这里预先为返回的 Promise
    // 挂一个处理器，使排队超时的拒绝不会在调用方接管前变成进程级 unhandledRejection；
    // 调用方拿到的仍是同一个拒绝结果。
    result.catch(() => {});
    return result;
  }

  return {
    run,
    isBusy: (key) => running.has(key),
    pendingCount: (key) => pending.get(key) ?? 0,
  };
}
