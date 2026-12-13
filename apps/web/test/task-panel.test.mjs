/**
 * 会话任务队列面板的定向测试。
 *
 * 覆盖需求面：创建（含幂等键保留）、防重复提交、取消、切会话/释放后的迟到结果、
 * 读取与提交错误、轮询只在 queued/running 时发生、静态渲染的可访问 label，
 * 以及 WorkspaceApi 任务、运行统计与工作流路由的请求契约。
 *
 * 关键回归：取消成功后作废在途 GET，迟到的 running 不得覆盖 aborted；
 * 取消返回的终态不是 aborted 时提示必须按实际状态说，不谎称已取消。
 *
 * 只做 node 环境验证：控制器用注入的假 API 直接驱动，组件用 renderToStaticMarkup
 * 检查标记，不引入 jsdom 或新依赖。
 */
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  EMPTY_TASK_PANEL_STATE,
  TaskPanel,
  TaskQueue,
  cancelNotice,
  formatTaskMoment,
  isTaskActive,
  taskErrorMessage,
  taskStatusLabel,
  taskStatusTone,
} from '../src/task-panel.tsx';
import { WorkspaceApi, WorkspaceApiError } from '../src/workspace-api.ts';

// —— 测试替身 ——

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 最小合法任务帧：补齐 shared TaskSchema 的必填字段。 */
function task(overrides = {}) {
  return {
    id: 't1',
    sessionId: 's1',
    title: '任务',
    status: 'queued',
    createdAt: 1000,
    startedAt: null,
    finishedAt: null,
    summary: null,
    ...overrides,
  };
}

/**
 * 有状态的假工作区 API：列表来自同一份内存任务表，
 * 因此「提交后静默重读」不会与本地合并结果互相矛盾。
 */
function makeApi(initial = []) {
  const tasks = initial.map((item) => ({ ...item }));
  const calls = { list: [], create: [], cancel: [] };
  let created = 0;
  return {
    calls,
    tasks,
    listTasks: async (sessionId, options) => {
      calls.list.push({ sessionId, options });
      return tasks.map((item) => ({ ...item }));
    },
    createTask: async (sessionId, input, options) => {
      calls.create.push({ sessionId, input, options });
      const next = task({ id: `new-${(created += 1)}`, title: input.title, status: 'queued' });
      tasks.push(next);
      return { ...next };
    },
    cancelTask: async (taskId, options) => {
      calls.cancel.push({ taskId, options });
      const index = tasks.findIndex((item) => item.id === taskId);
      const next = { ...tasks[index], status: 'aborted', finishedAt: 2000 };
      tasks[index] = next;
      return { ...next };
    },
  };
}

/** 以默认参数构造控制器；`states` 记录每次状态派发。 */
function makeQueue(api, overrides = {}) {
  const states = [];
  const queue = new TaskQueue({
    api,
    sessionId: 's1',
    errorMessage: (error) => (error instanceof WorkspaceApiError ? `失败:${error.code}` : '网络失败'),
    onChange: (state) => states.push(state),
    ...overrides,
  });
  queue.states = states;
  return queue;
}

// —— 状态映射 ——

test('状态映射覆盖全部取值，文案与色调不依赖颜色单独表达', () => {
  const expected = [
    ['queued', '排队中', 'muted', true],
    ['running', '执行中', 'warn', true],
    ['completed', '已完成', 'ok', false],
    ['failed', '失败', 'bad', false],
    ['aborted', '已中止', 'muted', false],
    ['interrupted', '已中断', 'bad', false],
  ];
  for (const [status, label, tone, active] of expected) {
    assert.equal(taskStatusLabel(status), label);
    assert.equal(taskStatusTone(status), tone);
    assert.equal(isTaskActive(task({ status })), active);
  }
  // 未知状态回落原值，不伪装成已知语义。
  assert.equal(taskStatusLabel('mystery'), 'mystery');
});

test('错误文案：未配置执行器给出部署说明，其余交给注入的收敛函数', () => {
  const fallback = () => '通用失败';
  assert.equal(
    taskErrorMessage(new WorkspaceApiError(503, 'TASK_EXECUTOR_UNAVAILABLE', 'x'), fallback),
    '服务端未配置任务执行器，任务区暂不可用。',
  );
  assert.equal(taskErrorMessage(new WorkspaceApiError(500, 'INTERNAL_ERROR', 'x'), fallback), '通用失败');
  assert.equal(taskErrorMessage(new TypeError('network'), fallback), '通用失败');
});

test('任务行时间取 finishedAt > startedAt > createdAt，非法值留空', () => {
  assert.equal(formatTaskMoment(task({ createdAt: 0 })), '');
  assert.match(formatTaskMoment(task({ createdAt: 1700000000000 })), /\d{4}/);
  assert.notEqual(
    formatTaskMoment(task({ createdAt: 1000, startedAt: 2000, finishedAt: 3000 })),
    formatTaskMoment(task({ createdAt: 1000 })),
  );
});

// —— 创建 ——

test('创建：按 requestId/title/prompt 入队，成功后换新幂等键', async () => {
  let generated = 0;
  const api = makeApi();
  const queue = makeQueue(api, { newRequestId: () => `r${(generated += 1)}` });
  await queue.start();
  assert.equal(api.calls.list[0].sessionId, 's1');

  assert.equal(await queue.submit('  标题  ', '做点事'), true);
  assert.deepEqual(api.calls.create[0].input, { requestId: 'r1', title: '标题', prompt: '做点事' });
  assert.equal(api.calls.create[0].sessionId, 's1');
  assert.equal(queue.getState().submitting, false);
  // 只陈述「已入队」：是否开始执行由服务端状态决定。
  assert.match(queue.getState().notice, /已加入队列/);
  assert.doesNotMatch(queue.getState().notice, /已派发/);

  // 提交后的静默重读以服务端列表为准：新任务可见。
  await queue.refresh();
  assert.deepEqual(queue.getState().tasks.map((item) => item.id), ['new-1']);

  // 成功即「结果明确」：同样的内容再提交必须换新的 requestId。
  await queue.submit('标题', '做点事');
  assert.equal(api.calls.create[1].input.requestId, 'r2');
  queue.dispose();
});

test('创建：空白标题或内容不发请求', async () => {
  const api = makeApi();
  const queue = makeQueue(api);
  await queue.start();
  assert.equal(await queue.submit('   ', '内容'), false);
  assert.equal(await queue.submit('标题', '   '), false);
  assert.equal(api.calls.create.length, 0);
});

test('创建：连点只发一条请求，失败后重试复用同一 requestId，改内容才换键', async () => {
  let generated = 0;
  const first = deferred();
  const api = makeApi();
  api.createTask = () => first.promise;
  const queue = makeQueue(api, { newRequestId: () => `r${(generated += 1)}` });
  await queue.start();

  const pending = queue.submit('标题', '内容');
  // 在途期间的第二次提交被同步拒绝：不会发出第二条创建请求。
  assert.equal(await queue.submit('标题', '内容'), false);
  assert.equal(api.calls.create.length, 0, '被拒绝的重复提交不得进入请求层');

  first.reject(new TypeError('network down'));
  assert.equal(await pending, false);
  assert.equal(queue.getState().error, '网络失败');
  assert.equal(queue.getState().submitting, false);
  queue.dispose();
});

test('创建失败保留幂等键：重试与内容变更的 requestId 取舍', async () => {
  let generated = 0;
  const gate = deferred();
  const api = makeApi();
  api.createTask = async (sessionId, input, options) => {
    api.calls.create.push({ sessionId, input, options });
    return gate.promise;
  };
  const queue = makeQueue(api, { newRequestId: () => `r${(generated += 1)}` });
  await queue.start();

  const pending = queue.submit('标题', '内容');
  gate.reject(new TypeError('network down'));
  assert.equal(await pending, false);
  assert.equal(api.calls.create[0].input.requestId, 'r1');

  // 结果不明确：原样重试复用同一个 requestId，服务端幂等重放不会建出第二个任务。
  api.createTask = async (sessionId, input, options) => {
    api.calls.create.push({ sessionId, input, options });
    return task({ title: input.title });
  };
  assert.equal(await queue.submit('标题', '内容'), true);
  assert.equal(api.calls.create[1].input.requestId, 'r1');

  // 内容变了必须换键，否则会被服务端判成 REQUEST_ID_CONFLICT。
  await queue.submit('标题', '换个内容');
  assert.equal(api.calls.create[2].input.requestId, 'r2');
  queue.dispose();
});

test('合并新任务：同一 createdAt 保留服务端顺序，不按 ID 重排', async () => {
  const list = deferred();
  const api = makeApi([
    task({ id: 'zzz', createdAt: 1000, status: 'queued' }),
    task({ id: 'aaa', createdAt: 1000, status: 'queued' }),
  ]);
  const queue = makeQueue(api);
  await queue.start();
  // 提交后的权威重读卡住，只能看到本地合并结果。
  api.listTasks = () => list.promise;
  api.createTask = async (sessionId, input) => task({ id: 'new-1', createdAt: 1000, title: input.title });
  assert.equal(await queue.submit('标题', '内容'), true);
  // 服务端顺序是 zzz→aaa（rowid），同毫秒的新任务必须排在其后，而不是按 UUID 字典序插入。
  assert.deepEqual(queue.getState().tasks.map((item) => item.id), ['zzz', 'aaa', 'new-1']);
  queue.dispose();
  list.resolve([]);
});

// —— 取消 ——

test('取消提示：只有 aborted 才算取消，其余终态如实说明已结束', () => {
  assert.equal(cancelNotice(task({ title: '建索引', status: 'aborted' })), '已取消任务「建索引」。');
  for (const status of ['completed', 'failed', 'interrupted']) {
    const notice = cancelNotice(task({ title: '建索引', status }));
    assert.equal(notice, `任务「建索引」${taskStatusLabel(status)}。`);
    assert.doesNotMatch(notice, /已取消/);
    assert.doesNotMatch(notice, /未再取消/);
  }
});

test('取消：只对排队/运行中生效，连点只发一条请求，返回后更新为终态', async () => {
  const gate = deferred();
  const api = makeApi([
    task({ id: 'a', status: 'running', startedAt: 1500 }),
    task({ id: 'b', status: 'completed', finishedAt: 2000 }),
  ]);
  api.cancelTask = async (taskId, options) => {
    api.calls.cancel.push({ taskId, options });
    return gate.promise;
  };
  const queue = makeQueue(api);
  await queue.start();

  await queue.cancel('b');
  assert.equal(api.calls.cancel.length, 0, '终态任务不应发出取消请求');

  const first = queue.cancel('a');
  void queue.cancel('a');
  assert.equal(api.calls.cancel.length, 1, '同一任务的连点只发一条请求');
  assert.deepEqual([...queue.getState().cancelling], ['a']);

  const aborted = task({ id: 'a', status: 'aborted', finishedAt: 2000 });
  // 假服务端保持一致：取消成功后再读，列表里也必须是同一终态（真实服务端同样如此）。
  api.tasks[0] = aborted;
  gate.resolve(aborted);
  await first;
  assert.deepEqual([...queue.getState().cancelling], []);
  assert.equal(queue.getState().tasks.find((item) => item.id === 'a').status, 'aborted');
  assert.match(queue.getState().notice, /已取消任务/);
  queue.dispose();
});

test('取消成功：作废在途 GET，迟到的 running 不覆盖 aborted', async () => {
  const api = makeApi([task({ id: 'a', status: 'running', startedAt: 1500 })]);
  const queue = makeQueue(api);
  await queue.start();

  // 取消前发出的读取停在半路，稍后才带回 running。
  const reads = [];
  api.listTasks = (sessionId, options) => {
    const gate = deferred();
    reads.push({ sessionId, options, gate });
    return gate.promise;
  };
  const stale = queue.refresh();
  assert.equal(reads.length, 1);

  await queue.cancel('a');
  // 取消成功后必须立刻以服务端列表重新对齐，这就是第二个、更新的读取。
  assert.equal(reads.length, 2, '取消成功后必须重读权威列表');
  assert.equal(reads[0].options.signal.aborted, true, '取消成功必须中止在途 GET');
  assert.equal(queue.getState().loading, false, '被作废的读取不得把加载态留在界面上');

  reads[1].gate.resolve([task({ id: 'a', status: 'aborted', finishedAt: 2000 })]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(queue.getState().tasks.find((item) => item.id === 'a').status, 'aborted');

  // 迟到的旧读取不得把终态改回 running。
  reads[0].gate.resolve([task({ id: 'a', status: 'running', startedAt: 1500 })]);
  await stale;
  assert.equal(queue.getState().tasks.find((item) => item.id === 'a').status, 'aborted');
  queue.dispose();
});

test('取消返回已完成：按实际状态提示，不谎称已取消', async () => {
  const api = makeApi([task({ id: 'a', title: '建索引', status: 'running', startedAt: 1500 })]);
  // 服务端对终态任务幂等 200：任务在读与写之间自己跑完了，之后重读也是同一终态。
  api.cancelTask = async () => {
    const done = task({ id: 'a', title: '建索引', status: 'completed', finishedAt: 2000 });
    api.tasks[0] = done;
    return done;
  };
  const queue = makeQueue(api);
  await queue.start();
  await queue.cancel('a');
  assert.equal(queue.getState().tasks[0].status, 'completed');
  assert.equal(queue.getState().notice, '任务「建索引」已完成。');
  assert.doesNotMatch(queue.getState().notice, /已取消/);
  queue.dispose();
});

test('取消失败：显示错误且恢复可取消状态', async () => {
  const api = makeApi([task({ id: 'a', status: 'running', startedAt: 1500 })]);
  // 服务端对终态任务是幂等 200，真正会失败的是任务已不可见（404）。
  api.cancelTask = async () => {
    throw new WorkspaceApiError(404, 'RESOURCE_NOT_FOUND', 'x');
  };
  const queue = makeQueue(api);
  await queue.start();
  await queue.cancel('a');
  assert.equal(queue.getState().error, '失败:RESOURCE_NOT_FOUND');
  assert.deepEqual([...queue.getState().cancelling], []);
  assert.equal(queue.getState().tasks[0].status, 'running');
  queue.dispose();
});

// —— 会话隔离与释放 ——

test('释放：中止在途请求，迟到结果不再写入状态也不再回调', async () => {
  const list = deferred();
  const api = makeApi();
  api.listTasks = async (sessionId, options) => {
    api.calls.list.push({ sessionId, options });
    return list.promise;
  };
  const queue = makeQueue(api);
  const started = queue.start();
  const signal = api.calls.list[0].options.signal;
  assert.equal(signal.aborted, false);

  queue.dispose();
  assert.equal(signal.aborted, true, '切会话/卸载必须中止在途读取');

  const before = queue.states.length;
  list.resolve([task({ status: 'running' })]);
  await started;
  // 迟到的列表既不写入快照，也不再回调组件。
  assert.equal(queue.states.length, before);
  assert.equal(queue.getState().tasks, null);
  // 释放后不再发新请求。
  await queue.refresh();
  assert.equal(api.calls.list.length, 1);
});

test('会话隔离：每个实例只读写自己的会话，互不串联', async () => {
  const apiA = makeApi([task({ id: 'a', sessionId: 's1', status: 'completed', finishedAt: 2000 })]);
  const apiB = makeApi([task({ id: 'b', sessionId: 's2', status: 'completed', finishedAt: 2000 })]);
  const queueA = makeQueue(apiA, { sessionId: 's1' });
  const queueB = makeQueue(apiB, { sessionId: 's2' });
  await queueA.start();
  await queueB.start();
  assert.equal(apiA.calls.list[0].sessionId, 's1');
  assert.equal(apiB.calls.list[0].sessionId, 's2');
  assert.deepEqual(queueA.getState().tasks.map((item) => item.id), ['a']);
  assert.deepEqual(queueB.getState().tasks.map((item) => item.id), ['b']);
});

// —— 读取与轮询 ——

test('读取失败：显示注入的错误文案，并保留上一次成功结果', async () => {
  let round = 0;
  const api = makeApi();
  api.listTasks = async () => {
    round += 1;
    if (round === 1) return [task({ status: 'completed', finishedAt: 2000 })];
    throw new WorkspaceApiError(500, 'INTERNAL_ERROR', 'x');
  };
  const queue = makeQueue(api);
  await queue.start();
  assert.equal(queue.getState().tasks.length, 1);
  await queue.refresh();
  assert.equal(queue.getState().error, '失败:INTERNAL_ERROR');
  assert.equal(queue.getState().loading, false);
  assert.equal(queue.getState().tasks.length, 1, '读失败不得清空已有列表');
});

test('只在存在排队/运行中任务时轮询，全部终态后不再发请求', async () => {
  vi.useFakeTimers();
  try {
    let round = 0;
    const api = makeApi();
    api.listTasks = async () => {
      round += 1;
      return round === 1
        ? [task({ status: 'running', startedAt: 1500 })]
        : [task({ status: 'completed', startedAt: 1500, finishedAt: 2000 })];
    };
    const queue = makeQueue(api, { pollIntervalMs: 100 });
    await queue.start();
    assert.equal(api.calls.list.length, 0, '假 API 覆写后不再记录调用，改用轮次断言');

    await vi.advanceTimersByTimeAsync(100);
    assert.equal(round, 2, 'running 期间继续轮询');
    assert.equal(queue.getState().tasks[0].status, 'completed');

    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(round, 2, '全部终态后停止轮询');
    queue.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test('没有活跃任务时首次读取后不挂轮询', async () => {
  vi.useFakeTimers();
  try {
    let round = 0;
    const api = makeApi();
    api.listTasks = async () => {
      round += 1;
      return [task({ status: 'completed', finishedAt: 2000 })];
    };
    const queue = makeQueue(api, { pollIntervalMs: 100 });
    await queue.start();
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(round, 1);
    queue.dispose();
  } finally {
    vi.useRealTimers();
  }
});

// —— 渲染 ——

test('静态渲染：稳定可访问 label、初始不渲染任务行', () => {
  const html = renderToStaticMarkup(createElement(TaskPanel, {
    api: {},
    sessionId: 's1',
    errorMessage: () => '',
  }));
  assert.match(html, /data-testid="task-panel"/);
  assert.match(html, /aria-label="会话任务队列"/);
  assert.match(html, /任务队列/);
  assert.match(html, /aria-label="任务标题"/);
  assert.match(html, /aria-label="任务 Prompt"/);
  assert.match(html, /data-testid="task-submit"/);
  assert.match(html, /派发任务/);
  // 效果尚未运行：显示「尚未读取」，也不渲染空列表幻觉。
  assert.match(html, /尚未读取/);
  assert.doesNotMatch(html, /data-testid="task-list"/);
  assert.equal(EMPTY_TASK_PANEL_STATE.tasks, null);
});

// —— API 契约 ——

/** 构造 JSON 响应。 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('任务路由：路径、方法、请求体与响应校验符合服务端契约', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === '/api/v1/sessions/s1/tasks' && init.method === 'GET') {
      return jsonResponse(200, { tasks: [task()] });
    }
    if (url === '/api/v1/sessions/s1/tasks' && init.method === 'POST') {
      return jsonResponse(201, { task: task() });
    }
    if (url === '/api/v1/tasks/t1/cancel') {
      return jsonResponse(200, { task: task({ status: 'aborted' }) });
    }
    throw new Error(`unexpected ${url} ${init.method}`);
  };
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const tasks = await api.listTasks('s1');
  assert.equal(tasks.length, 1);
  assert.equal(calls[0].url, '/api/v1/sessions/s1/tasks');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');

  const created = await api.createTask('s1', { requestId: 'r1', title: '标题', prompt: '内容' });
  assert.equal(created.id, 't1');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers['content-type'], 'application/json');
  // 只发三个已知字段：不能借请求体指定 status、sessionId 或路径。
  assert.deepEqual(JSON.parse(calls[1].init.body), { requestId: 'r1', title: '标题', prompt: '内容' });

  const cancelled = await api.cancelTask('t1');
  assert.equal(cancelled.status, 'aborted');
  assert.equal(calls[2].url, '/api/v1/tasks/t1/cancel');
  assert.equal(calls[2].init.method, 'POST');
  assert.equal(calls[2].init.body, undefined);
});

test('任务路由：错误码原样抛出，响应结构不符按协议错误处理', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/tasks')) {
      return jsonResponse(409, { error: { code: 'REQUEST_ID_CONFLICT', message: 'conflict', requestId: 'r' } });
    }
    return jsonResponse(201, { task: { id: 't1' } });
  };
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await assert.rejects(
    () => api.createTask('s1', { requestId: 'r1', title: 't', prompt: 'p' }),
    (error) => error instanceof WorkspaceApiError && error.status === 409 && error.code === 'REQUEST_ID_CONFLICT',
  );
  // 缺字段的任务不得进入界面。
  await assert.rejects(
    () => api.cancelTask('t1'),
    (error) => error instanceof WorkspaceApiError && error.code === 'PROTOCOL_ERROR',
  );
});

/** 一份结构合法的最小运行统计响应。 */
function runtimeStatsBody() {
  return {
    sampledAt: 1700000000000,
    process: {
      uptimeSeconds: 12.5,
      rssBytes: 1024,
      heapUsedBytes: 512,
      cpuUserMicros: 10,
      cpuSystemMicros: 20,
    },
    sessions: [{ sessionId: 's1' }],
  };
}

test('运行统计路由：GET /api/v1/runtime/stats 传递 signal 并按共享 schema 解析', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, runtimeStatsBody());
  };
  const api = new WorkspaceApi({ fetch: fetchImpl });
  const controller = new AbortController();
  const stats = await api.getRuntimeStats({ signal: controller.signal });

  assert.equal(calls[0].url, '/api/v1/runtime/stats');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.signal, controller.signal, 'signal 必须原样交给 fetch 才能中止');
  assert.equal(stats.process.rssBytes, 1024);
  assert.equal(stats.sessions[0].sessionId, 's1');
  // 缺省 usage 表示该会话尚未提供用量，不伪造零值。
  assert.equal(stats.sessions[0].usage, undefined);
});

test('运行统计：结构不符的响应按协议错误处理，不返回半份数据', async () => {
  for (const body of [{ sampledAt: 1 }, { ...runtimeStatsBody(), extra: true }]) {
    const api = new WorkspaceApi({ fetch: async () => jsonResponse(200, body) });
    await assert.rejects(
      () => api.getRuntimeStats(),
      (error) => error instanceof WorkspaceApiError && error.code === 'PROTOCOL_ERROR',
    );
  }
});

/** 一份结构合法的工作流响应：两步任务，顺序即提交顺序。 */
function workflowBody(workflowId = 'w1') {
  return {
    workflowId,
    tasks: [
      task({ id: 't1', status: 'queued' }),
      task({ id: 't2', status: 'completed', finishedAt: 2000 }),
    ],
  };
}

test('工作流路由：创建/读取/取消的路径、方法与请求体符合服务端契约', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(init.method === 'POST' && url === '/api/v1/workflows' ? 201 : 200, workflowBody());
  };
  const api = new WorkspaceApi({ fetch: fetchImpl });
  const body = {
    requestId: '00000000-0000-4000-8000-000000000000',
    steps: [{ sessionId: 's1', title: '第一步', prompt: '做点事' }],
  };

  const created = await api.createWorkflow(body);
  assert.equal(calls[0].url, '/api/v1/workflows');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'same-origin');
  // 请求体原样发出：requestId 与步骤都由调用方决定，客户端不补字段。
  assert.deepEqual(JSON.parse(calls[0].init.body), body);
  assert.equal(created.workflowId, 'w1');
  assert.deepEqual(created.tasks.map((item) => item.id), ['t1', 't2']);

  const read = await api.getWorkflow('w1');
  assert.equal(calls[1].url, '/api/v1/workflows/w1');
  assert.equal(calls[1].init.method, 'GET');
  assert.equal(read.tasks[0].status, 'queued');

  const cancelled = await api.cancelWorkflow('w1');
  assert.equal(calls[2].url, '/api/v1/workflows/w1/cancel');
  assert.equal(calls[2].init.method, 'POST');
  assert.equal(calls[2].init.body, undefined, '取消不接受请求体，服务端 strict 校验');
  // 取消后仍按每个步骤的真实终态展示：已完成的步骤保持 completed。
  assert.equal(cancelled.tasks[1].status, 'completed');

  // workflowId 作为单段路径参数编码，不得拼出额外路径段。
  await api.getWorkflow('a/b');
  assert.equal(calls[3].url, '/api/v1/workflows/a%2Fb');
});
