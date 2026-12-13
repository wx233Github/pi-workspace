/**
 * 请求换代器（纯逻辑，无 DOM）。
 *
 * 每个 key 维护「最新一次操作」的编号：`begin` 自增并使该 key 之前的在途结果作废，
 * 响应回来时用 `isCurrent(key, token)` 判断自己是否仍是最新一次操作。
 *
 * 用途（同一机制覆盖三类竞态，不在每个回调里散写 if）：
 * - 资源列表：旧 listSessions 响应不得覆盖更新后的写入；
 * - 会话历史：切换连接或收到快照时作废在途的刷新/分页请求；
 * - 新建写入：先发起的列表请求不得覆盖后完成的创建结果。
 *
 * 约定：列表读取在**请求发出时** `begin`，直接写入在**写入前** `begin`，
 * 因此「后发生的写」总是覆盖「先发出的读」。
 */
export type KeyedSequence = {
  /** 取该 key 的新编号，并让此前所有在途结果失效。 */
  begin: (key: string) => number;
  /** 读取当前编号，不影响正在进行的操作。 */
  current: (key: string) => number;
  /** 判断给定编号是否仍是该 key 的最新一次操作。 */
  isCurrent: (key: string, token: number) => boolean;
};

/** 创建一个换代器实例。 */
export function createKeyedSequence(): KeyedSequence {
  const current = new Map<string, number>();
  let counter = 0;
  return {
    begin(key) {
      counter += 1;
      current.set(key, counter);
      return counter;
    },
    current(key) {
      return current.get(key) ?? 0;
    },
    isCurrent(key, token) {
      return (current.get(key) ?? 0) === token;
    },
  };
}
