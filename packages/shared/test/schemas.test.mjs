import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  AdminLoginBodySchema,
  ProjectCreateBodySchema,
  SessionCreateBodySchema,
  SnapshotQuerySchema,
  SnapshotSchema,
  MAX_NAME_LENGTH,
  MAX_COMMIT_PATHS,
  MAX_COMMIT_MESSAGE_LENGTH,
  GitBranchCreatedResultSchema,
  GitBranchNameBodySchema,
  GitCheckoutResultSchema,
  GitCommitBodySchema,
  GitCommitResultSchema,
  MAX_WORKTREE_NAME_LENGTH,
  WorktreeCreateBodySchema,
  WorktreeCreateResultSchema,
  WorktreeListSchema,
  WorktreeParamsSchema,
  WorktreeRemoveResultSchema,
  SessionForkBodySchema,
  SessionForkEntriesResultSchema,
  SessionForkEntrySchema,
  MAX_FORK_ENTRIES,
  MAX_FORK_ENTRY_ID_LENGTH,
  MAX_FORK_PREVIEW_LENGTH,
} from '@pi-workspace/shared';

/** 取 safeParse 失败时的首条 issue 路径，便于断言是哪个字段被拒。 */
function firstPath(result) {
  assert.equal(result.success, false);
  return result.error.issues[0]?.path ?? [];
}

test('登录体：严格键与长度边界', () => {
  assert.equal(AdminLoginBodySchema.safeParse({ password: 'x' }).success, true);
  assert.equal(AdminLoginBodySchema.safeParse({ password: '' }).success, false);
  assert.equal(AdminLoginBodySchema.safeParse({ password: 'a'.repeat(1024) }).success, true);
  assert.equal(AdminLoginBodySchema.safeParse({ password: 'a'.repeat(1025) }).success, false);
  // 额外键必须拒绝：不能靠剥离未知字段放行。
  assert.deepEqual(firstPath(AdminLoginBodySchema.safeParse({ password: 'x', role: 'admin' })), []);
  assert.equal(AdminLoginBodySchema.safeParse({ password: 123 }).success, false);
  assert.equal(AdminLoginBodySchema.safeParse(null).success, false);
});

test('项目登记：authorize 缺失、false 与错型分别落到 authorize 路径', () => {
  const base = { name: 'p', rootPath: '/tmp/p' };
  assert.equal(ProjectCreateBodySchema.safeParse({ ...base, authorize: true }).success, true);
  // 缺失、false、字符串与数字都属于"未给出明确授权"，错误路径统一指向 authorize，
  // 由调用方映射为 403 CONFIRMATION_REQUIRED；这里断言不被误判成 INVALID_INPUT。
  for (const authorize of [undefined, false, 'true', 1]) {
    const parsed = ProjectCreateBodySchema.safeParse({ ...base, authorize });
    assert.deepEqual(firstPath(parsed), ['authorize'], `authorize=${String(authorize)}`);
  }
  // 额外键单独暴露为 unrecognized_keys（path 为空数组），由调用方回 400。
  const extra = ProjectCreateBodySchema.safeParse({ ...base, authorize: true, cwd: '/etc' });
  assert.deepEqual(firstPath(extra), []);
  assert.equal(extra.error.issues[0]?.code, 'unrecognized_keys');
  assert.equal(ProjectCreateBodySchema.safeParse({ ...base, authorize: true, name: '' }).success, false);
  assert.equal(
    ProjectCreateBodySchema.safeParse({ ...base, authorize: true, name: 'n'.repeat(MAX_NAME_LENGTH + 1) }).success,
    false,
  );
});

test('会话创建体：无体与 null 均视为未提供标题', () => {
  assert.equal(SessionCreateBodySchema.safeParse(undefined).success, true);
  assert.equal(SessionCreateBodySchema.safeParse(null).success, true);
  assert.equal(SessionCreateBodySchema.safeParse({}).success, true);
  assert.equal(SessionCreateBodySchema.safeParse({ title: 't' }).success, true);
  assert.equal(SessionCreateBodySchema.safeParse({ title: '' }).success, false);
  // 控制字符在标题里必须拒绝，与既有手写校验一致。
  assert.equal(SessionCreateBodySchema.safeParse({ title: 'a\u0000b' }).success, false);
  assert.equal(SessionCreateBodySchema.safeParse({ title: 't', extra: 1 }).success, false);
  assert.equal(SessionCreateBodySchema.safeParse([]).success, false);
});

test('快照分页：默认 50、上限 200、纯数字与未知参数忽略', () => {
  assert.deepEqual(SnapshotQuerySchema.parse({}), { limit: 50 });
  assert.equal(SnapshotQuerySchema.parse({ limit: '1' }).limit, 1);
  assert.equal(SnapshotQuerySchema.parse({ limit: '200' }).limit, 200);
  assert.equal(SnapshotQuerySchema.safeParse({ limit: '201' }).success, false);
  assert.equal(SnapshotQuerySchema.safeParse({ limit: '0' }).success, false);
  assert.equal(SnapshotQuerySchema.safeParse({ limit: 'abc' }).success, false);
  assert.equal(SnapshotQuerySchema.safeParse({ limit: '1.5' }).success, false);
  assert.equal(SnapshotQuerySchema.safeParse({ limit: ['1'] }).success, false);
  assert.equal(SnapshotQuerySchema.safeParse({ before: '-1' }).success, false);
  assert.equal(SnapshotQuerySchema.parse({ before: '7' }).before, 7);
  // 未知查询参数按既有行为忽略。
  assert.deepEqual(SnapshotQuerySchema.parse({ limit: '5', foo: 'bar' }), { limit: 5 });
  // limit 超出范围一律拒绝；before 只要求纯数字，超长数字按 Number 语义保留，
  // 由分页计算收敛，与既有实现保持同一接受集。
  assert.equal(SnapshotQuerySchema.safeParse({ limit: '999999999999999999999' }).success, false);
  assert.equal(SnapshotQuerySchema.safeParse({ before: '999999999999999999999' }).success, true);
});

test('旧数据兼容：可选与可空字段不被默认值改写', () => {
  const session = {
    id: 's1',
    workspaceId: 'w1',
    piSessionId: 'pi1',
    title: '',
    status: 'interrupted',
    modelProvider: null,
    modelId: null,
    createdAt: 1,
    updatedAt: 2,
    lastActiveAt: 3,
  };
  const snapshot = {
    session,
    messages: [{ role: 'user', content: 'x' }, { weird: true }],
    page: { limit: 50, total: 2, before: null, nextBefore: null },
  };
  const parsed = SnapshotSchema.parse(snapshot);
  // 未提供的字段保持缺失，不被填充默认值。
  assert.equal('runtime' in parsed, false);
  // 可空字段保持 null 而不是被替换成空字符串。
  assert.equal(parsed.session.modelProvider, null);
  assert.equal(parsed.session.title, '');
  assert.equal(parsed.page.before, null);
});

test('提交体：message 非空白、长度上限与控制字符', () => {
  const paths = ['a.txt'];
  assert.equal(GitCommitBodySchema.safeParse({ message: 'fix', paths }).success, true);
  // 整体空白（含只有换行或制表符）按 trim 后为空拒绝。
  for (const message of ['', '   ', '\n', '\t', ' \n\t ']) {
    assert.equal(GitCommitBodySchema.safeParse({ message, paths }).success, false, JSON.stringify(message));
  }
  // 多行说明（主题 + 正文）是常规写法，必须放行。
  assert.equal(GitCommitBodySchema.safeParse({ message: 'line1\nline2', paths }).success, true);
  assert.equal(
    GitCommitBodySchema.safeParse({ message: 'feat: 主题\n\n正文第一段。\n- 列表项一', paths }).success,
    true,
  );
  // Windows 风格 CRLF 换行同样放行：用户常直接粘贴。
  assert.equal(GitCommitBodySchema.safeParse({ message: 'line1\r\nline2', paths }).success, true);
  assert.equal(GitCommitBodySchema.safeParse({ message: 'line1\rline2', paths }).success, true);
  // 长度边界按字符计。
  assert.equal(GitCommitBodySchema.safeParse({ message: 'a'.repeat(MAX_COMMIT_MESSAGE_LENGTH), paths }).success, true);
  assert.equal(GitCommitBodySchema.safeParse({ message: 'a'.repeat(MAX_COMMIT_MESSAGE_LENGTH + 1), paths }).success, false);
  // 换行以外的控制字符仍拒绝：NUL、退格、垂直制表、换页、ESC 与 DEL。
  for (const message of ['bad\u0000', 'bad\u0001', 'bad\b', 'bad\u000b', 'bad\f', 'bad\u001b', 'bad\u007f']) {
    assert.equal(GitCommitBodySchema.safeParse({ message, paths }).success, false, JSON.stringify(message));
  }
  // 错误路径指向 message，便于调用方映射。
  assert.deepEqual(firstPath(GitCommitBodySchema.safeParse({ message: '', paths })), ['message']);
});

test('提交体：paths 非空、上限与仓库相对路径校验', () => {
  const message = 'x';
  assert.equal(GitCommitBodySchema.safeParse({ message, paths: [] }).success, false);
  assert.equal(GitCommitBodySchema.safeParse({ message, paths: ['a.txt', 'b/c.txt'] }).success, true);
  // 上限边界。
  const max = Array.from({ length: MAX_COMMIT_PATHS }, (_, index) => `f${index}.txt`);
  assert.equal(GitCommitBodySchema.safeParse({ message, paths: max }).success, true);
  assert.equal(
    GitCommitBodySchema.safeParse({ message, paths: [...max, 'over.txt'] }).success,
    false,
    '超过 MAX_COMMIT_PATHS 必须拒绝',
  );
  // 与只读 diff 共用同一套路径规则：穿越、绝对路径、空段、短横线开头都拒绝。
  for (const bad of ['../x', '/etc/passwd', 'a//b', 'a/./b', '-p', 'a/../b']) {
    assert.equal(GitCommitBodySchema.safeParse({ message, paths: [bad] }).success, false, bad);
  }
  // 严格键：不能靠额外字段指定作者或 force。
  for (const extra of [{ author: 'x' }, { force: true }, { oid: 'abc' }]) {
    assert.equal(GitCommitBodySchema.safeParse({ message, paths: ['a.txt'], ...extra }).success, false);
  }
  assert.equal(GitCommitBodySchema.safeParse({ message, paths: ['a.txt'], cwd: '/etc' }).success, false);
});

test('分支名请求体：只限长度，非法 ref 交给服务端统一判定', () => {
  assert.equal(GitBranchNameBodySchema.safeParse({ name: 'feature/x' }).success, true);
  assert.equal(GitBranchNameBodySchema.safeParse({ name: 'a'.repeat(MAX_NAME_LENGTH) }).success, true);
  assert.equal(GitBranchNameBodySchema.safeParse({ name: 'a'.repeat(MAX_NAME_LENGTH + 1) }).success, false);
  // 空串不在此处拒绝：所有非法 ref 统一回 INVALID_REF_NAME，客户端不必区分两套错误码。
  assert.equal(GitBranchNameBodySchema.safeParse({ name: '' }).success, true);
  assert.equal(GitBranchNameBodySchema.safeParse({ name: 1 }).success, false);
  assert.equal(GitBranchNameBodySchema.safeParse({ name: 'x', startPoint: 'HEAD' }).success, false);
  assert.equal(GitBranchNameBodySchema.safeParse({ name: 'x', force: true }).success, false);
});

test('提交响应：字段完整且严格', () => {
  const body = { commit: { oid: 'a'.repeat(40), branch: 'main', summary: 'msg', paths: ['a.txt'] } };
  assert.equal(GitCommitResultSchema.safeParse(body).success, true);
  // 分离 HEAD 时 branch 为 null。
  assert.equal(
    GitCommitResultSchema.safeParse({ commit: { ...body.commit, branch: null } }).success,
    true,
  );
  // 缺字段与额外字段都拒绝。
  for (const bad of [
    // 缺 oid：必填字段缺失必须拒绝。
    { commit: { branch: 'main', summary: 'msg', paths: ['a.txt'] } },
    { commit: { ...body.commit, extra: 1 } },
    // 外层缺少 commit 键。
    {},
  ]) {
    assert.equal(GitCommitResultSchema.safeParse(bad).success, false);
  }
});

test('创建分支响应：created 必须是字面量 true', () => {
  const body = { branch: { name: 'feature', headOid: 'a'.repeat(40), created: true } };
  assert.equal(GitBranchCreatedResultSchema.safeParse(body).success, true);
  // created 为 false / 字符串 / 缺失都拒绝：该路由只表达「新建成功」。
  for (const created of [false, 'true', 1, undefined]) {
    assert.equal(
      GitBranchCreatedResultSchema.safeParse({ branch: { ...body.branch, created } }).success,
      false,
      String(created),
    );
  }
  assert.equal(GitBranchCreatedResultSchema.safeParse({ branch: { ...body.branch, extra: 1 } }).success, false);
});

test('切换分支响应：repository 与只读 status 同构', () => {
  const ok = { repository: { branch: 'main', headOid: 'a'.repeat(40), detached: false } };
  assert.equal(GitCheckoutResultSchema.safeParse(ok).success, true);
  // 分离 HEAD：branch 为 null、detached 为 true。
  assert.equal(
    GitCheckoutResultSchema.safeParse({ repository: { branch: null, headOid: 'a'.repeat(40), detached: true } }).success,
    true,
  );
  // 空分支名、短 oid、缺 detached 都拒绝：与只读契约共用同一套约束。
  for (const repository of [
    { branch: '', headOid: 'a'.repeat(40), detached: false },
    { branch: 'main', headOid: 'abc', detached: false },
    { branch: 'main', headOid: 'a'.repeat(40) },
  ]) {
    assert.equal(GitCheckoutResultSchema.safeParse({ repository }).success, false);
  }
});

test('创建工作树体：name 可选限长，branch 必填', () => {
  assert.equal(WorktreeCreateBodySchema.safeParse({ branch: 'feat/one' }).success, true);
  assert.equal(WorktreeCreateBodySchema.safeParse({ branch: 'feat/one', name: 'feat-one' }).success, true);
  // name 长度边界按目录名上限。
  assert.equal(
    WorktreeCreateBodySchema.safeParse({ branch: 'b', name: 'a'.repeat(MAX_WORKTREE_NAME_LENGTH) }).success,
    true,
  );
  assert.equal(
    WorktreeCreateBodySchema.safeParse({ branch: 'b', name: 'a'.repeat(MAX_WORKTREE_NAME_LENGTH + 1) }).success,
    false,
  );
  // 空 name 拒绝：省略才表示「由 branch 派生」，空串不是省略。
  assert.equal(WorktreeCreateBodySchema.safeParse({ branch: 'b', name: '' }).success, false);
  // branch 必填且非空；长度上限与显示名一致。
  assert.equal(WorktreeCreateBodySchema.safeParse({}).success, false);
  assert.equal(WorktreeCreateBodySchema.safeParse({ branch: '' }).success, false);
  assert.equal(WorktreeCreateBodySchema.safeParse({ branch: 'a'.repeat(MAX_NAME_LENGTH) }).success, true);
  assert.equal(WorktreeCreateBodySchema.safeParse({ branch: 'a'.repeat(MAX_NAME_LENGTH + 1) }).success, false);
  // 严格键：客户端不能指定起点、路径或 force。
  for (const extra of [{ path: '/etc' }, { force: true }, { startPoint: 'HEAD' }]) {
    assert.equal(WorktreeCreateBodySchema.safeParse({ branch: 'b', ...extra }).success, false);
  }
  assert.equal(WorktreeCreateBodySchema.safeParse(null).success, false);
});

test('工作树视图：kind 字面量、branch 可空串、headOid 可 null', () => {
  const item = {
    workspaceId: 'w1',
    projectId: 'p1',
    name: 'feat-one',
    branch: 'feat/one',
    kind: 'worktree',
    headOid: 'a'.repeat(40),
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [item] }).success, true);
  // 历史行没有分支时服务端透传空串，契约必须接受，否则整条列表不可展示。
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [{ ...item, branch: '' }] }).success, true);
  // 目录已被手工 prune 时 headOid 为 null。
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [{ ...item, headOid: null }] }).success, true);
  // 两者同时出现：被 prune 的历史行既无分支记录也无 HEAD，必须整条可解析。
  assert.equal(
    WorktreeListSchema.safeParse({ worktrees: [{ ...item, branch: '', headOid: null }] }).success,
    true,
  );
  // 空列表是合法结果（项目没有主工作区或尚未建树）。
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [] }).success, true);
  // kind 只能是 worktree，不能冒充 primary。
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [{ ...item, kind: 'primary' }] }).success, false);
  // 多余字段与缺字段都拒绝。
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [{ ...item, path: '/root/x' }] }).success, false);
  const { headOid, ...withoutHead } = item;
  assert.equal(WorktreeListSchema.safeParse({ worktrees: [withoutHead] }).success, false);
  assert.ok(headOid);
});

test('创建工作树响应体为单个 worktree，删除响应体为 removed', () => {
  const item = {
    workspaceId: 'w1',
    projectId: 'p1',
    name: 'feat-one',
    branch: 'feat/one',
    kind: 'worktree',
    headOid: null,
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(WorktreeCreateResultSchema.safeParse({ worktree: item }).success, true);
  // 创建响应不能是数组形状。
  assert.equal(WorktreeCreateResultSchema.safeParse({ worktrees: [item] }).success, false);
  assert.equal(WorktreeCreateResultSchema.safeParse({}).success, false);

  assert.equal(WorktreeRemoveResultSchema.safeParse({ removed: true }).success, true);
  assert.equal(WorktreeRemoveResultSchema.safeParse({ removed: false }).success, true);
  assert.equal(WorktreeRemoveResultSchema.safeParse({}).success, false);
  assert.equal(WorktreeRemoveResultSchema.safeParse({ removed: 'true' }).success, false);
});

test('工作树参数：两个 ID 都必填且限长', () => {
  assert.equal(WorktreeParamsSchema.safeParse({ workspaceId: 'w1', worktreeId: 't1' }).success, true);
  assert.equal(WorktreeParamsSchema.safeParse({ workspaceId: 'w1' }).success, false);
  assert.equal(WorktreeParamsSchema.safeParse({ worktreeId: 't1' }).success, false);
  assert.equal(WorktreeParamsSchema.safeParse({ workspaceId: 'a'.repeat(65), worktreeId: 't1' }).success, false);
  assert.equal(WorktreeParamsSchema.safeParse({ workspaceId: 'w1', worktreeId: 't1', extra: 1 }).success, false);
});

test('分支入口：预览与 ID 限长、角色枚举、时间戳非负、严格键', () => {
  const entry = {
    entryId: '01a2640f-c3d2-760e-a97b-f5889454e031',
    role: 'user',
    preview: 'p'.repeat(MAX_FORK_PREVIEW_LENGTH),
    timestamp: 1,
  };
  assert.equal(SessionForkEntrySchema.safeParse(entry).success, true);
  assert.equal(
    SessionForkEntrySchema.safeParse({ ...entry, entryId: 'a'.repeat(MAX_FORK_ENTRY_ID_LENGTH) }).success,
    true,
  );
  // 不假定 8 位十六进制：普通不透明字符串同样接受。
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, entryId: 'entry with space' }).success, true);
  assert.equal(
    SessionForkEntrySchema.safeParse({ ...entry, entryId: 'a'.repeat(MAX_FORK_ENTRY_ID_LENGTH + 1) }).success,
    false,
  );
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, entryId: '' }).success, false);
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, entryId: 'bad\u0000id' }).success, false);
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, preview: 'p'.repeat(MAX_FORK_PREVIEW_LENGTH + 1) }).success, false);
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, role: 'system' }).success, false);
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, timestamp: -1 }).success, false);
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, timestamp: '1' }).success, false);
  // 额外键（如工具参数、路径）必须拒绝，避免内部字段外泄。
  assert.equal(SessionForkEntrySchema.safeParse({ ...entry, path: '/etc/passwd' }).success, false);
});

test('分支入口列表：上限 200 且严格键', () => {
  const entry = { entryId: 'e1', role: 'assistant', preview: 'ok', timestamp: 2 };
  assert.equal(SessionForkEntriesResultSchema.safeParse({ entries: [] }).success, true);
  assert.equal(
    SessionForkEntriesResultSchema.safeParse({ entries: Array(MAX_FORK_ENTRIES).fill(entry) }).success,
    true,
  );
  assert.equal(
    SessionForkEntriesResultSchema.safeParse({ entries: Array(MAX_FORK_ENTRIES + 1).fill(entry) }).success,
    false,
  );
  assert.equal(SessionForkEntriesResultSchema.safeParse({}).success, false);
  assert.equal(SessionForkEntriesResultSchema.safeParse({ entries: [], total: 0 }).success, false);
});

test('分支请求体：无体与空对象合法，entryId 不透明限长，title 复用创建规则', () => {
  assert.equal(SessionForkBodySchema.safeParse(undefined).success, true);
  assert.equal(SessionForkBodySchema.safeParse(null).success, true);
  assert.equal(SessionForkBodySchema.safeParse({}).success, true);
  assert.equal(
    SessionForkBodySchema.safeParse({ entryId: '01a2640f-c3d2-760e-a97b-f5889454e031', title: '分支' }).success,
    true,
  );
  // entryId 空串、超长与控制字符一律拒绝。
  assert.equal(SessionForkBodySchema.safeParse({ entryId: '' }).success, false);
  assert.equal(
    SessionForkBodySchema.safeParse({ entryId: 'a'.repeat(MAX_FORK_ENTRY_ID_LENGTH + 1) }).success,
    false,
  );
  assert.equal(SessionForkBodySchema.safeParse({ entryId: 'bad\u0000id' }).success, false);
  assert.equal(SessionForkBodySchema.safeParse({ entryId: 123 }).success, false);
  // title 复用改名约束：先 trim 再校验非空、限长、无控制字符。
  assert.deepEqual(SessionForkBodySchema.parse({ title: '  分支名  ' }), { title: '分支名' });
  assert.equal(SessionForkBodySchema.safeParse({ title: '   ' }).success, false);
  assert.equal(SessionForkBodySchema.safeParse({ title: '' }).success, false);
  assert.equal(SessionForkBodySchema.safeParse({ title: 'a'.repeat(201) }).success, false);
  assert.equal(SessionForkBodySchema.safeParse({ title: 'bad\u0000title' }).success, false);
  assert.equal(SessionForkBodySchema.safeParse({ entryId: 'e1', extra: true }).success, false);
  assert.equal(SessionForkBodySchema.safeParse([]).success, false);
});
