/**
 * 会话分支入口的纯逻辑测试。
 *
 * 只覆盖不依赖 DOM 的部分：条目选项文案的角色/时间/预览组合，以及错误码到可执行
 * 中文提示的映射（不透传服务端原文）。列表获取、创建、切换与代际隔离由浏览器 E2E 验收。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { forkEntryLabel, forkErrorMessage } from '../src/app.tsx';
import { WorkspaceApiError } from '../src/workspace-api.ts';

test('分支条目选项：角色在前，时间与预览按序展示，时间缺失时省略', () => {
  const timestamp = Date.UTC(2026, 0, 2, 3, 4, 5);
  const label = forkEntryLabel({ entryId: 'e1', role: 'user', preview: '请检查登录流程', timestamp });
  assert.equal(
    label,
    `用户 · ${new Date(timestamp).toLocaleString('zh-CN', { hour12: false })} · 请检查登录流程`,
  );
  assert.equal(
    forkEntryLabel({ entryId: 'e2', role: 'assistant', preview: '已修复', timestamp: 0 }),
    '助手 · 已修复',
  );
});

test('分支错误码映射为可执行的中文提示，未知码不透传服务端原文', () => {
  const error = (code, status = 409) => new WorkspaceApiError(status, code, 'server says secret');

  assert.equal(forkErrorMessage(error('SESSION_BUSY')), '会话正在处理请求，稍后重试。');
  assert.equal(
    forkErrorMessage(error('WORKSPACE_PATH_CHANGED')),
    '工作区目录已被移动或替换，需要重新登记授权。',
  );
  assert.equal(forkErrorMessage(error('SESSION_FILE_INVALID')), '会话文件不可用，无法创建分支。');
  assert.equal(
    forkErrorMessage(error('ENTRY_NOT_FOUND', 404)),
    '所选条目已不在会话中，请刷新列表后重试。',
  );
  assert.equal(forkErrorMessage(error('INVALID_ENTRY', 400)), '所选条目无效，请重新选择。');
  assert.equal(forkErrorMessage(error('INVALID_INPUT', 400)), '分支请求不合法，请重新选择条目。');
  assert.equal(forkErrorMessage(error('SERVICE_CLOSED', 503)), '服务端正在关闭，分支未创建。');
  assert.equal(forkErrorMessage(error('RESOURCE_NOT_FOUND', 404)), '会话不存在或已删除。');
  assert.equal(
    forkErrorMessage(error('ORIGIN_FORBIDDEN', 403)),
    '请求来源不被允许，请刷新页面后重试。',
  );

  const unknown = forkErrorMessage(error('SOMETHING_ELSE'));
  assert.equal(unknown, '请求失败（SOMETHING_ELSE）。');
  assert.equal(unknown.includes('secret'), false, '不得回显服务端错误原文');
  assert.equal(
    forkErrorMessage(new Error('server says secret')),
    '请求失败，请检查服务是否在运行。',
  );
});
