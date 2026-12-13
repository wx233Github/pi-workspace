/**
 * 顺序工作流面板的定向测试。
 *
 * 覆盖需求面：显式步骤顺序、内容绑定 UUID（失败重试复用、改内容换键、成功后换键）、
 * 防重复提交、取消（含在途 GET 作废）、轮询只在活跃步骤存在时进行、释放后的迟到响应、
 * 错误文案、步骤上限，以及静态渲染的可访问 label。
 *
 * 只做 node 环境验证：控制器用注入的假 API 直接驱动，组件用 renderToStaticMarkup
 * 检查标记，不引入 jsdom 或新依赖。
 */
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_WORKFLOW_STEPS } from '@pi-workspace/shared';
import {
  EMPTY_WORKFLOW_PANEL_STATE,
  WorkflowController,
  WorkflowPanel,
  workflowCancelNotice,
  workflowErrorMessage,
  workflowSummary,
} from '../src/workflow-panel.tsx';
import { WorkspaceApiError } from '../src/workspace-api.ts';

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
    title: '步骤',
    status: 'queued',
    createdAt: 1000,
    startedAt: null,
    finishedAt: null,
    summary: null,
    ...overrides,
  };
}

/** 工作流响应体。 */
function result(tasks, workflowId = 'w1') {
  return { workflowId, tasks };
}

/** 活跃状态集合，与界面轮询判据一致。 */
function isActive(status) {
  return status === 'queued' || status === 'running';
}

/** 构造步骤；默认会话 s1，prompt 按序号生成。 */
function steps(...titles) {
  return titles.map((title, index) => ({ sessionId: 's1', title, prompt: `做事${index + 1}` }));
}

/**
 * 有状态的假工作区 API：创建后任务表来自同一次提交，
 * 因此「创建后轮询」不会与创建结果互相矛盾。
 */
function makeApi() {
  const calls = { create: [], get: [], cancel: [] };
  const api = {
    calls,
    tasks: [],
    createWorkflow: async (body, options) => {
      calls.create.push({ body, options });
      api.tasks = body.steps.map((step, index) =>
        task({
          id: `t${index + 1}`,
          sessionId: step.sessionId,
          title: step.title,
          createdAt: 1000 + index,
        }),
      );
      return result(api.tasks.map((item) => ({ ...item })), body.requestId);
    },
    getWorkflow: async (workflowId, options) => {
      calls.get.push({ workflowId, options });
      return result(api.tasks.map((item) => ({ ...item })), workflowId);
    },
    cancelWorkflow: async (workflowId, options) => {
      calls.cancel.push({ workflowId, options });
      api.tasks = api.tasks.map((item) =>
        isActive(item.status) ? { ...item, status: 'aborted', finishedAt: 2000 } : item,
      );
      return result(api.tasks.map((item) => ({ ...item })), workflowId);
    },
  };
  return api;
}

/** 以默认参数构造控制器；`states` 记录每次状态派发。 */
function makeController(api, overrides = {}) {
  const states = [];
  const controller = new WorkflowController({
    api,
    errorMessage: (error) => (error instanceof WorkspaceApiError ? `失败:${error.code}` : '网络失败'),
    onChange: (state) => states.push(state),
    ...overrides,
  });
  controller.states = states;
  return controller;
}

// —— 纯函数 ——

test('错误文案：未配置执行器给出部署说明，其余交给注入的收敛函数', () => {
  assert.equal(
    workflowErrorMessage(new WorkspaceApiError(503, 'TASK_EXECUTOR_UNAVAILABLE', 'x')),
    '服务端未配置任务执行器，工作流暂不可用。',
  );
  assert.equal(
    workflowErrorMessage(new WorkspaceApiError(500, 'INTERNAL_ERROR', 'x'), () => '通用失败'),
    '通用失败',
  );
  assert.equal(workflowErrorMessage(new TypeError('network'), () => '通用失败'), '通用失败');
  assert.equal(workflowErrorMessage(new WorkspaceApiError(409, 'REQUEST_ID_CONFLICT', 'x')), '请求失败（REQUEST_ID_CONFLICT）。');
});

test('摘要：创建前显示步骤数，创建后显示完成与活跃进度', () => {
  assert.equal(workflowSummary(null, 3), `3/${MAX_WORKFLOW_STEPS} 步`);
  assert.equal(
    workflowSummary(result([task({ status: 'completed' }), task({ status: 'running' })]), 2),
    '1/2 步完成 · 1 个进行中',
  );
  assert.equal(
    workflowSummary(result([task({ status: 'completed' }), task({ status: 'aborted' })]), 2),
    '1/2 步完成',
  );
});

test('取消提示：活跃、全部完成、本来已失败、已中止分别如实说明', () => {
  assert.match(workflowCancelNotice(result([task({ status: 'running' })])), /仍有 1 个步骤未结束/);
  assert.match(workflowCancelNotice(result([task({ status: 'completed' })])), /已经全部完成/);
  // 幂等取消拿到 failed/interrupted：不能谎称「已取消」。
  for (const status of ['failed', 'interrupted']) {
    assert.equal(workflowCancelNotice(result([task({ status })])), '工作流已结束。');
  }
  const cancelled = workflowCancelNotice(result([task({ status: 'aborted' })]));
  assert.match(cancelled, /已取消/);
  assert.doesNotMatch(cancelled, /全部完成/);
});

// —— 创建 ——

test('校验：空步骤、缺会话/标题/Prompt、超出上限都不发请求', async () => {
  const api = makeApi();
  const controller = makeController(api);

  assert.equal(await controller.submit([]), false);
  assert.equal(controller.getState().error, '至少需要一个步骤。');

  assert.equal(await controller.submit([{ sessionId: '', title: '标题', prompt: '内容' }]), false);
  assert.match(controller.getState().error, /第 1 步还没有选择会话/);

  assert.equal(await controller.submit([{ sessionId: 's1', title: '   ', prompt: '内容' }]), false);
  assert.match(controller.getState().error, /第 1 步缺少标题/);

  assert.equal(await controller.submit([{ sessionId: 's1', title: '标题', prompt: '  ' }]), false);
  assert.match(controller.getState().error, /第 1 步缺少 Prompt/);

  const tooMany = Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, (_, index) => ({
    sessionId: 's1',
    title: `步骤${index + 1}`,
    prompt: '内容',
  }));
  assert.equal(await controller.submit(tooMany), false);
  assert.match(controller.getState().error, new RegExp(`最多 ${MAX_WORKFLOW_STEPS} 个步骤`));

  assert.equal(api.calls.create.length, 0);
  controller.dispose();
});

test('创建：按顺序提交并去掉标题首尾空白，成功后换新幂等键', async () => {
  let generated = 0;
  const api = makeApi();
  const controller = makeController(api, { newRequestId: () => `u${(generated += 1)}` });

  const accepted = await controller.submit([
    { sessionId: 's1', title: '  第一步  ', prompt: '做事一' },
    { sessionId: 's2', title: '第二步', prompt: '做事二' },
  ]);
  assert.equal(accepted, true);
  // 步骤顺序即提交顺序，标题去空白，prompt 原样保留。
  assert.deepEqual(api.calls.create[0].body, {
    requestId: 'u1',
    steps: [
      { sessionId: 's1', title: '第一步', prompt: '做事一' },
      { sessionId: 's2', title: '第二步', prompt: '做事二' },
    ],
  });
  assert.equal(api.calls.create[0].options.signal.aborted, false);
  assert.deepEqual(
    controller.getState().workflow.tasks.map((item) => [item.sessionId, item.title]),
    [['s1', '第一步'], ['s2', '第二步']],
  );
  assert.match(controller.getState().notice, /2 个步骤/);

  // 成功即「结果明确」：同样的内容再提交必须换新的 requestId。
  await controller.submit([{ sessionId: 's1', title: '第一步', prompt: '做事一' }]);
  assert.equal(api.calls.create[1].body.requestId, 'u2');
  controller.dispose();
});

test('创建：连点只发一条；失败后同内容复用 requestId，改内容才换键', async () => {
  const gate = deferred();
  const api = makeApi();
  const original = api.createWorkflow;
  let fail = true;
  api.createWorkflow = async (body, options) => {
    if (fail) {
      api.calls.create.push({ body, options });
      return gate.promise;
    }
    return original(body, options);
  };
  let generated = 0;
  const controller = makeController(api, { newRequestId: () => `u${(generated += 1)}` });

  const pending = controller.submit(steps('一'));
  // 在途期间的第二次提交被同步拒绝：不会发出第二条创建请求。
  assert.equal(await controller.submit(steps('一')), false);
  assert.equal(api.calls.create.length, 1, '被拒绝的重复提交不得进入请求层');

  gate.reject(new TypeError('network down'));
  assert.equal(await pending, false);
  assert.equal(controller.getState().submitting, false);
  assert.equal(controller.getState().error, '网络失败');
  assert.equal(api.calls.create[0].body.requestId, 'u1');

  // 结果不明确：原样重试复用同一个 requestId，服务端幂等重放不会建出第二个工作流。
  fail = false;
  assert.equal(await controller.submit(steps('一')), true);
  assert.equal(api.calls.create[1].body.requestId, 'u1');

  // 内容变了必须换键，否则会被服务端判成 REQUEST_ID_CONFLICT。
  assert.equal(await controller.submit(steps('二')), true);
  assert.equal(api.calls.create[2].body.requestId, 'u2');
  controller.dispose();
});

// —— 取消 ——

test('取消：作废在途 GET，迟到的 running 不覆盖 aborted', async () => {
  const api = makeApi();
  const controller = makeController(api, { newRequestId: () => 'w1' });
  await controller.submit(steps('一', '二'));
  api.tasks = api.tasks.map((item) => ({ ...item, status: 'running', startedAt: 1500 }));

  // 取消前发出的读取停在半路，稍后才带回 running。
  const reads = [];
  api.getWorkflow = (workflowId, options) => {
    const gate = deferred();
    reads.push({ workflowId, options, gate });
    return gate.promise;
  };
  const stale = controller.refresh();
  assert.equal(reads.length, 1);

  await controller.cancel();
  assert.equal(api.calls.cancel.length, 1);
  assert.equal(api.calls.cancel[0].workflowId, 'w1');
  // 取消成功后必须立刻以服务端列表重新对齐，这就是第二个、更新的读取。
  assert.equal(reads.length, 2, '取消成功后必须重读权威列表');
  assert.equal(reads[0].options.signal.aborted, true, '取消成功必须中止在途 GET');
  assert.equal(controller.getState().cancelling, false);

  reads[1].gate.resolve(result([task({ id: 't1', status: 'aborted', finishedAt: 2000 })], 'w1'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.getState().workflow.tasks[0].status, 'aborted');

  // 迟到的旧读取不得把终态改回 running。
  reads[0].gate.resolve(result([task({ id: 't1', status: 'running', startedAt: 1500 })], 'w1'));
  await stale;
  assert.equal(controller.getState().workflow.tasks[0].status, 'aborted');
  controller.dispose();
});

test('取消：没有活跃步骤时不发请求', async () => {
  const api = makeApi();
  api.createWorkflow = async (body) => result([task({ status: 'completed' })], body.requestId);
  const controller = makeController(api);
  await controller.submit(steps('一'));
  await controller.cancel();
  assert.equal(api.calls.cancel.length, 0);
  controller.dispose();
});

test('取消失败：显示错误并恢复可取消状态', async () => {
  const api = makeApi();
  const controller = makeController(api, { newRequestId: () => 'w1' });
  await controller.submit(steps('一'));
  api.cancelWorkflow = async () => {
    throw new WorkspaceApiError(404, 'RESOURCE_NOT_FOUND', 'x');
  };
  await controller.cancel();
  assert.equal(controller.getState().error, '失败:RESOURCE_NOT_FOUND');
  assert.equal(controller.getState().cancelling, false);
  assert.equal(controller.getState().workflow.tasks[0].status, 'queued');
  controller.dispose();
});

test('取消幂等返回失败：按实际状态提示，不谎称已取消', async () => {
  const api = makeApi();
  const controller = makeController(api, { newRequestId: () => 'w1' });
  await controller.submit(steps('一'));

  // 界面看到的还是 queued，但服务端在取消前已把这一步跑成 failed；取消幂等返回真实终态。
  const failed = result([task({ id: 't1', title: '一', status: 'failed', finishedAt: 2000 })], 'w1');
  api.tasks = failed.tasks;
  api.cancelWorkflow = async (workflowId, options) => {
    api.calls.cancel.push({ workflowId, options });
    return failed;
  };

  await controller.cancel();
  assert.equal(api.calls.cancel.length, 1);
  assert.equal(controller.getState().notice, '工作流已结束。');
  assert.doesNotMatch(controller.getState().notice, /已取消/);
  assert.equal(controller.getState().workflow.tasks[0].status, 'failed');
  controller.dispose();
});

// —— 轮询与释放 ——

test('轮询：只在有排队/运行中步骤时进行，全部终态后停止', async () => {
  vi.useFakeTimers();
  try {
    let round = 0;
    const api = makeApi();
    const controller = makeController(api, { pollIntervalMs: 100, newRequestId: () => 'w1' });
    await controller.submit(steps('一', '二'));
    assert.equal(controller.getState().workflow.tasks[0].status, 'queued');

    api.getWorkflow = async (workflowId) => {
      round += 1;
      const status = round === 1 ? 'running' : 'completed';
      return result(api.tasks.map((item) => ({ ...item, status })), workflowId);
    };

    await vi.advanceTimersByTimeAsync(100);
    assert.equal(round, 1, 'queued 期间继续轮询');
    assert.equal(controller.getState().workflow.tasks[0].status, 'running');

    await vi.advanceTimersByTimeAsync(100);
    assert.equal(round, 2);
    assert.equal(controller.getState().workflow.tasks[0].status, 'completed');

    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(round, 2, '全部终态后停止轮询');
    controller.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test('创建即终态：不挂轮询', async () => {
  vi.useFakeTimers();
  try {
    const api = makeApi();
    api.createWorkflow = async (body) => result([task({ status: 'completed' })], body.requestId);
    const controller = makeController(api, { pollIntervalMs: 100 });
    await controller.submit(steps('一'));
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(api.calls.get.length, 0);
    controller.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test('释放：中止在途请求与定时器，迟到结果不再写入也不再回调', async () => {
  vi.useFakeTimers();
  try {
    const api = makeApi();
    const controller = makeController(api, { pollIntervalMs: 100, newRequestId: () => 'w1' });
    await controller.submit(steps('一'));

    const reads = [];
    api.getWorkflow = (workflowId, options) => {
      const gate = deferred();
      reads.push({ workflowId, options, gate });
      return gate.promise;
    };
    const pending = controller.refresh();
    assert.equal(reads[0].options.signal.aborted, false);

    controller.dispose();
    assert.equal(reads[0].options.signal.aborted, true, '卸载必须中止在途读取');

    const before = controller.states.length;
    reads[0].gate.resolve(result([task({ status: 'running' })], 'w1'));
    await pending;
    assert.equal(controller.states.length, before, '释放后不再回调组件');
    assert.equal(controller.getState().workflow.tasks[0].status, 'queued');

    // 定时器已清理：不会再发请求。
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(reads.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('读取失败：保留已有步骤状态并显示注入文案', async () => {
  const api = makeApi();
  const controller = makeController(api, { errorMessage: () => '读取失败' });
  await controller.submit(steps('一'));
  api.getWorkflow = async () => {
    throw new WorkspaceApiError(500, 'INTERNAL_ERROR', 'x');
  };
  await controller.refresh();
  assert.equal(controller.getState().error, '读取失败');
  assert.equal(controller.getState().workflow.tasks.length, 1, '读失败不得清空已有步骤状态');
  controller.dispose();
});

// —— 渲染 ——

test('静态渲染：折叠区默认收起，标题、计数与可访问 label 稳定', () => {
  const html = renderToStaticMarkup(
    createElement(WorkflowPanel, {
      api: {},
      sessionOptions: [{ sessionId: 's1', label: '会话一' }],
    }),
  );
  assert.match(html, /data-testid="workflow-panel"/);
  assert.match(html, /aria-label="顺序工作流"/);
  assert.match(html, /data-testid="workflow-toggle"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /工作流/);
  assert.match(html, new RegExp(`1/${MAX_WORKFLOW_STEPS} 步`));
  // 收起状态不渲染编辑器，也不渲染空状态列表幻觉。
  assert.doesNotMatch(html, /data-testid="workflow-editor"/);
  assert.doesNotMatch(html, /data-testid="workflow-steps"/);
  assert.equal(EMPTY_WORKFLOW_PANEL_STATE.workflow, null);
});
