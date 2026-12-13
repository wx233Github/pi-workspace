import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  MAX_ID_LENGTH,
  MAX_NAME_LENGTH,
  MAX_TASK_PROMPT_LENGTH,
  MAX_TASK_REQUEST_ID_LENGTH,
  SessionTaskListSchema,
  TaskCancelBodySchema,
  TaskCancelResultSchema,
  TaskCreateBodySchema,
  TaskCreateResultSchema,
  TaskListQuerySchema,
  TaskParamsSchema,
  TaskSchema,
  TaskStatusSchema,
} from '@pi-workspace/shared';

/** 一条合法的任务 DTO，供各断言按需覆盖字段。 */
const TASK = {
  id: 'task-1',
  sessionId: 'session-1',
  title: '修复登录',
  status: 'queued',
  createdAt: 1_700_000_000_000,
  startedAt: null,
  finishedAt: null,
  summary: null,
};

/** 取 safeParse 失败时的首条 issue 路径，便于断言是哪个字段被拒。 */
function firstPath(result) {
  assert.equal(result.success, false);
  return result.error.issues[0]?.path ?? [];
}

test('任务 DTO：白名单字段、时间戳为毫秒 number、拒绝 prompt 与路径', () => {
  assert.equal(TaskSchema.safeParse(TASK).success, true);
  assert.equal(TaskSchema.safeParse({ ...TASK, startedAt: 1, finishedAt: 2, summary: '完成' }).success, true);
  // 终态字段可为 null，不能缺省。
  assert.equal(TaskSchema.safeParse({ ...TASK, summary: undefined }).success, false);
  // prompt / requestId / 路径绝不能出现在 DTO 中。
  for (const extra of [{ prompt: 'x' }, { requestId: 'r' }, { path: '/etc' }]) {
    const parsed = TaskSchema.safeParse({ ...TASK, ...extra });
    assert.deepEqual(firstPath(parsed), [], `额外字段 ${Object.keys(extra)[0]} 应被拒绝`);
  }
  // 时间戳是 number，不是 ISO 字符串。
  assert.equal(TaskSchema.safeParse({ ...TASK, createdAt: '2026-01-01T00:00:00Z' }).success, false);
  assert.equal(TaskSchema.safeParse({ ...TASK, createdAt: -1 }).success, false);
});

test('任务状态枚举：只有六个已定义状态', () => {
  const expected = ['queued', 'running', 'completed', 'failed', 'aborted', 'interrupted'];
  for (const status of expected) {
    assert.equal(TaskStatusSchema.safeParse(status).success, true, status);
  }
  for (const status of ['succeeded', 'cancelled', 'done', '', null]) {
    assert.equal(TaskStatusSchema.safeParse(status).success, false, String(status));
  }
});

test('任务创建体：严格三字段、requestId 有界、title 复用名称上限、prompt 有界', () => {
  const valid = { requestId: 'req-1', title: '任务', prompt: '做点事' };
  assert.equal(TaskCreateBodySchema.safeParse(valid).success, true);
  // 额外字段一律拒绝，不能靠剥离未知键放行。
  assert.deepEqual(firstPath(TaskCreateBodySchema.safeParse({ ...valid, cwd: '/tmp' })), []);
  assert.equal(TaskCreateBodySchema.safeParse({ ...valid, cwd: '/tmp' }).error.issues[0]?.code, 'unrecognized_keys');
  // requestId 必须非空、无控制字符、不超上限。
  for (const requestId of ['', 'a'.repeat(MAX_TASK_REQUEST_ID_LENGTH + 1), 'bad\nid', 1, undefined]) {
    assert.equal(TaskCreateBodySchema.safeParse({ ...valid, requestId }).success, false, String(requestId));
  }
  assert.equal(
    TaskCreateBodySchema.safeParse({ ...valid, requestId: 'a'.repeat(MAX_TASK_REQUEST_ID_LENGTH) }).success,
    true,
  );
  // title 与改名共用同一约束：trim 后非空。
  for (const title of ['', '   ', 'a'.repeat(MAX_NAME_LENGTH + 1)]) {
    assert.equal(TaskCreateBodySchema.safeParse({ ...valid, title }).success, false, title);
  }
  assert.equal(TaskCreateBodySchema.safeParse({ ...valid, title: 'a'.repeat(MAX_NAME_LENGTH) }).success, true);
  // prompt 非空且有上限。
  for (const prompt of ['', 'a'.repeat(MAX_TASK_PROMPT_LENGTH + 1), 123, undefined]) {
    assert.equal(TaskCreateBodySchema.safeParse({ ...valid, prompt }).success, false, String(prompt));
  }
  assert.equal(TaskCreateBodySchema.safeParse({ ...valid, prompt: 'a'.repeat(MAX_TASK_PROMPT_LENGTH) }).success, true);
});

test('任务响应包装：列表、创建结果与取消结果同形', () => {
  assert.equal(SessionTaskListSchema.safeParse({ tasks: [TASK] }).success, true);
  assert.equal(SessionTaskListSchema.safeParse({ tasks: [TASK], total: 1 }).success, false);
  assert.equal(TaskCreateResultSchema.safeParse({ task: TASK }).success, true);
  assert.equal(TaskCancelResultSchema.safeParse({ task: { ...TASK, status: 'aborted' } }).success, true);
  assert.equal(TaskCancelResultSchema.safeParse({ task: TASK, deduped: true }).success, false);
});

test('任务路由参数：taskId 非空且不超上限', () => {
  assert.equal(TaskParamsSchema.safeParse({ taskId: 't1' }).success, true);
  assert.equal(TaskParamsSchema.safeParse({ taskId: '' }).success, false);
  assert.equal(TaskParamsSchema.safeParse({ taskId: 'a'.repeat(MAX_ID_LENGTH + 1) }).success, false);
  assert.equal(TaskParamsSchema.safeParse({ taskId: 't1', sessionId: 's1' }).success, false);
});

test('任务列表分页与取消体：limit 有界，取消不接受任何字段', () => {
  assert.equal(TaskListQuerySchema.safeParse({}).data.limit, 100);
  assert.equal(TaskListQuerySchema.safeParse({ limit: '1' }).data.limit, 1);
  assert.equal(TaskListQuerySchema.safeParse({ limit: '200' }).success, true);
  for (const limit of ['0', '201', '-1', '1.5', 'abc']) {
    assert.equal(TaskListQuerySchema.safeParse({ limit }).success, false, limit);
  }
  // 未知查询参数按既有分页行为忽略。
  assert.equal(TaskListQuerySchema.safeParse({ limit: '10', page: '2' }).success, true);

  assert.equal(TaskCancelBodySchema.safeParse(undefined).success, true);
  assert.equal(TaskCancelBodySchema.safeParse(null).success, true);
  assert.equal(TaskCancelBodySchema.safeParse({}).success, true);
  assert.equal(TaskCancelBodySchema.safeParse({ reason: 'x' }).success, false);
});
