import assert from 'node:assert/strict';
import { test } from 'vitest';
import { WorkspaceApi, WorkspaceApiError } from '../src/workspace-api.ts';

/** 构造 JSON 响应。 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 记录调用并交由 handler 产出响应。 */
function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length - 1);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** 最小合法项目帧：补齐 shared ProjectSchema 的必填字段。 */
function project(id = 'p1') {
  return { id, name: 'P', createdAt: 0, updatedAt: 0 };
}

/** 最小合法工作区帧：补齐 shared WorkspaceSchema 的必填字段。 */
function workspace(id = 'w1', projectId = 'p1') {
  return { id, projectId, name: 'main', kind: 'primary', gitBranch: null, createdAt: 0, updatedAt: 0 };
}

/** 最小合法会话帧：补齐 shared SessionSchema 的必填字段。 */
function session(id = 's1', workspaceId = 'w1') {
  return {
    id,
    workspaceId,
    piSessionId: `pi-${id}`,
    title: 'T',
    status: 'idle',
    modelProvider: null,
    modelId: null,
    createdAt: 0,
    updatedAt: 0,
    lastActiveAt: 0,
  };
}

test('同源固定前缀、携带 Cookie，登录密码只进请求体', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/admin/login') return jsonResponse(200, { authenticated: true });
    if (url === '/api/v1/projects') {
      return jsonResponse(200, { projects: [project()] });
    }
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await api.login('s3cret');
  const loginCall = fetchImpl.calls[0];
  assert.equal(loginCall.url, '/api/v1/admin/login');
  assert.equal(loginCall.init.method, 'POST');
  assert.equal(loginCall.init.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(loginCall.init.body), { password: 's3cret' });

  const projects = await api.listProjects();
  assert.deepEqual(projects.map((p) => p.id), ['p1']);
  assert.equal(fetchImpl.calls[1].url, '/api/v1/projects');
  assert.equal(fetchImpl.calls[1].init.credentials, 'same-origin');
});

test('登记项目必须显式授权：未授权在本地拒绝且不发请求', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(201, { project: project(), workspace: workspace() }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await assert.rejects(
    // JS 运行时伪造 false，验证类型之外的本地前置校验
    () => api.createProject({ name: 'P', rootPath: '/tmp/x', authorize: false }),
    (error) => error instanceof WorkspaceApiError
      && error.code === 'CONFIRMATION_REQUIRED'
      && error.status === 0,
  );
  assert.equal(fetchImpl.calls.length, 0, '未授权不得发出请求');

  const result = await api.createProject({
    name: 'P', rootPath: '/tmp/x', authorize: true, workspaceName: 'main',
  });
  assert.deepEqual(result.project, project());
  const call = fetchImpl.calls[0];
  assert.equal(call.url, '/api/v1/projects');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), {
    name: 'P', rootPath: '/tmp/x', authorize: true, workspaceName: 'main',
  });
});

test('项目与 Session 改名使用 PATCH、编码资源 ID 并校验白名单响应', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/projects/p%2F1') return jsonResponse(200, { project: { ...project('p/1'), name: '新项目' } });
    if (url === '/api/v1/sessions/s%2F1') return jsonResponse(200, { session: { ...session('s/1'), title: '新会话' } });
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  assert.equal((await api.renameProject('p/1', '新项目')).name, '新项目');
  assert.equal((await api.renameSession('s/1', '新会话')).title, '新会话');
  assert.deepEqual(fetchImpl.calls.map(({ url, init }) => [url, init.method, JSON.parse(init.body)]), [
    ['/api/v1/projects/p%2F1', 'PATCH', { name: '新项目' }],
    ['/api/v1/sessions/s%2F1', 'PATCH', { title: '新会话' }],
  ]);
});

test('快照分页只拼入已提供的参数', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, {
    session: session(), messages: [], page: { limit: 20, total: 0, before: 50, nextBefore: null },
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await api.getSnapshot('s1', { limit: 20, before: 50 });
  assert.equal(fetchImpl.calls[0].url, '/api/v1/sessions/s1/snapshot?limit=20&before=50');

  await api.getSnapshot('s1');
  assert.equal(fetchImpl.calls[1].url, '/api/v1/sessions/s1/snapshot');
});

test('HTTP 错误安全映射为 WorkspaceApiError，不回显响应体', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url.endsWith('/snapshot')) {
      return jsonResponse(404, {
        error: { code: 'RESOURCE_NOT_FOUND', message: 'Session not found', requestId: 'req-9' },
      });
    }
    // 非 JSON 且含敏感路径，验证不会被回显
    return new Response('<html>secret /root/x</html>', { status: 500 });
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await assert.rejects(() => api.getSnapshot('missing'), (error) => {
    assert.ok(error instanceof WorkspaceApiError);
    assert.equal(error.status, 404);
    assert.equal(error.code, 'RESOURCE_NOT_FOUND');
    assert.equal(error.message, 'Session not found');
    assert.equal(error.requestId, 'req-9');
    return true;
  });

  await assert.rejects(() => api.listProjects(), (error) => {
    assert.equal(error.status, 500);
    assert.equal(error.code, 'HTTP_500');
    assert.equal(error.message, 'Request failed');
    assert.equal(error.message.includes('/root/x'), false, '不得回显原始响应体');
    return true;
  });
});

test('错误体缺 requestId 时仍保留 code 与 message，三者各自独立回退', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(404, {
    error: { code: 'RESOURCE_NOT_FOUND', message: 'Session not found' },
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await assert.rejects(() => api.listProjects(), (error) => {
    assert.equal(error.code, 'RESOURCE_NOT_FOUND', '缺 requestId 不应丢掉 code');
    assert.equal(error.message, 'Session not found', '缺 requestId 不应丢掉 message');
    assert.equal(error.requestId, undefined);
    return true;
  });

  // 只有 code 时，message 回退到通用文案而不是整条丢弃。
  const partialFetch = makeFetch(async () => jsonResponse(403, { error: { code: 'ORIGIN_FORBIDDEN' } }));
  const partialApi = new WorkspaceApi({ fetch: partialFetch });
  await assert.rejects(() => partialApi.listProjects(), (error) => {
    assert.equal(error.code, 'ORIGIN_FORBIDDEN');
    assert.equal(error.message, 'Request failed');
    return true;
  });
});

test('admin session 用 401 表示未登录，并透传 AbortSignal 与编码路径', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/admin/session') {
      return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    if (url.includes('/sessions')) return jsonResponse(200, { sessions: [] });
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  assert.equal(await api.getAdminSession(), false);

  const controller = new AbortController();
  await api.listSessions('ws/1', { signal: controller.signal });
  const call = fetchImpl.calls.at(-1);
  assert.equal(call.url, '/api/v1/workspaces/ws%2F1/sessions');
  assert.equal(call.init.signal, controller.signal);
});

test('默认 fetch 必须以 globalThis 为 receiver 调用（浏览器 Illegal invocation 回归）', async () => {
  const original = globalThis.fetch;
  const seen = [];
  // 模拟浏览器原生 fetch：receiver 不是 Window/globalThis 时抛 Illegal invocation。
  const strictFetch = function strictFetch(url, _init) {
    if (this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    }
    seen.push(String(url));
    if (String(url) === '/api/v1/admin/session') return Promise.resolve(jsonResponse(401, {}));
    if (String(url) === '/api/v1/admin/login') {
      return Promise.resolve(jsonResponse(200, { authenticated: true }));
    }
    throw new Error(`unexpected ${url}`);
  };
  try {
    globalThis.fetch = strictFetch;
    const api = new WorkspaceApi();
    assert.equal(await api.getAdminSession(), false, 'getAdminSession 不得触发 Illegal invocation');
    await api.login('s3cret');
    assert.deepEqual(seen, ['/api/v1/admin/session', '/api/v1/admin/login']);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetch 缺失时仍在构造期安全失败，注入的 fetch 语义保持不变', () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = undefined;
    assert.throws(() => new WorkspaceApi(), /fetch 不可用/);
  } finally {
    globalThis.fetch = original;
  }

  // 注入路径原样使用：不强制绑定 globalThis，普通函数仍能收到自己的 receiver。
  const receiver = { marker: true };
  let called = false;
  const injected = function injected() {
    called = true;
    assert.notEqual(this, globalThis, '注入实现不得被改绑到 globalThis');
    return Promise.resolve(jsonResponse(401, {}));
  };
  const api = new WorkspaceApi({ fetch: injected.bind(receiver) });
  return api.getAdminSession().then((result) => {
    assert.equal(result, false);
    assert.equal(called, true);
  });
});

test('资源响应按 shared schema 解析：形状不符抛 PROTOCOL_ERROR，合法帧原样返回', async () => {
  // 缺必填字段（unix 时间戳、kind）→ 契约错误，且不回显原始响应体
  const badFetch = makeFetch(async () => jsonResponse(200, { projects: [{ id: 'p1', name: 'P' }] }));
  const badApi = new WorkspaceApi({ fetch: badFetch });
  await assert.rejects(() => badApi.listProjects(), (error) => {
    assert.ok(error instanceof WorkspaceApiError);
    assert.equal(error.code, 'PROTOCOL_ERROR');
    assert.equal(error.message, 'Invalid response');
    assert.equal(error.status, 200);
    return true;
  });

  // 多余字段同样被 strict schema 拒绝
  const extraFetch = makeFetch(async () => jsonResponse(200, {
    projects: [{ ...project(), rootPath: '/secret/path' }],
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: extraFetch }).listProjects(), (error) => {
    assert.equal(error.code, 'PROTOCOL_ERROR');
    return true;
  });

  // 合法帧解析后返回 project 子树，不额外包裹
  const okFetch = makeFetch(async (url) => {
    if (url === '/api/v1/projects') return jsonResponse(200, { projects: [project()] });
    if (url.endsWith('/workspaces')) return jsonResponse(200, { workspaces: [workspace()] });
    if (url.endsWith('/sessions')) return jsonResponse(200, { sessions: [session()] });
    throw new Error(`unexpected ${url}`);
  });
  const okApi = new WorkspaceApi({ fetch: okFetch });
  assert.deepEqual(await okApi.listProjects(), [project()]);
  assert.deepEqual(await okApi.listWorkspaces('p1'), [workspace()]);
  assert.deepEqual(await okApi.listSessions('w1'), [session()]);
});

/** 最小合法 Git 状态帧：补齐 shared GitStatusSchema 的必填字段。 */
function gitStatus(overrides = {}) {
  return {
    repository: { branch: 'main', headOid: 'a'.repeat(40), detached: false },
    entries: [
      { path: 'src/a.ts', indexStatus: 'M', worktreeStatus: '.', kind: 'changed' },
      { path: 'new/', indexStatus: '?', worktreeStatus: '?', kind: 'untracked' },
    ],
    truncated: false,
    ...overrides,
  };
}

test('Git status 走工作区路由、只发 GET，并返回 status 子树', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/workspaces/ws%2F1/git/status') return jsonResponse(200, { status: gitStatus() });
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const controller = new AbortController();
  const status = await api.getGitStatus('ws/1', { signal: controller.signal });
  assert.equal(status.repository.branch, 'main');
  assert.equal(status.entries.length, 2);
  const call = fetchImpl.calls[0];
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.signal, controller.signal);
  assert.equal(call.init.body, undefined, '只读请求不得带请求体');
});

test('Git diff 编码路径与方向；同一文件暂存与工作区是两份补丁', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, {
    diff: { path: 'src/a b.ts', staged: false, binary: false, truncated: false, patch: '@@ -1 +1 @@\n-a\n+b' },
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const worktree = await api.getGitDiff('w1', { path: 'src/a b.ts' });
  assert.equal(worktree.patch.includes('+b'), true);
  // URLSearchParams 会转义 `/` 与空格；服务端按 query 解码还原成仓库相对路径。
  assert.equal(fetchImpl.calls[0].url, '/api/v1/workspaces/w1/git/diff?path=src%2Fa+b.ts');

  await api.getGitDiff('w1', { path: 'src/a b.ts', staged: true });
  assert.equal(
    fetchImpl.calls[1].url,
    '/api/v1/workspaces/w1/git/diff?path=src%2Fa+b.ts&staged=true',
    '暂存方向必须是显式布尔字符串',
  );
});

test('Git 响应形状不符（多余字段、缺字段）一律 PROTOCOL_ERROR', async () => {
  const extra = makeFetch(async () => jsonResponse(200, {
    status: { ...gitStatus(), absolutePath: '/root/secret' },
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: extra }).getGitStatus('w1'), (error) => {
    assert.ok(error instanceof WorkspaceApiError);
    assert.equal(error.code, 'PROTOCOL_ERROR');
    return true;
  });

  const missing = makeFetch(async () => jsonResponse(200, {
    diff: { path: 'a.ts', staged: false, patch: '' },
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: missing }).getGitDiff('w1', { path: 'a.ts' }), (error) => {
    assert.equal(error.code, 'PROTOCOL_ERROR', '缺 binary/truncated 必须拒绝，不能默认成 false');
    return true;
  });
});

test('Git 路由错误码原样透出，供界面区分「不是仓库」与「路径已变」', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(409, {
    error: { code: 'NOT_A_REPOSITORY', message: 'Workspace is not a Git repository', requestId: 'r1' },
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await assert.rejects(() => api.getGitStatus('w1'), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'NOT_A_REPOSITORY');
    return true;
  });
});

/** 最小合法文件条目。 */
function fileEntry(name, kind = 'file', size = 3) {
  return { name, kind, size };
}

test('文件列举：根目录不带 path，子目录带编码路径', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, {
    entries: [fileEntry('src', 'directory', null), fileEntry('a.ts')],
    truncated: false,
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const root = await api.listFiles('w1', '');
  assert.equal(fetchImpl.calls[0].url, '/api/v1/workspaces/w1/files', '根目录不拼空 path');
  assert.equal(root.entries.length, 2);
  assert.equal(root.entries[0].kind, 'directory');
  assert.equal(root.entries[0].size, null);

  await api.listFiles('w1', 'src/lib');
  assert.equal(fetchImpl.calls[1].url, '/api/v1/workspaces/w1/files?path=src%2Flib');
});

test('文件读取返回 file 子树，search 带上 q 与可选 limit', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url.startsWith('/api/v1/workspaces/w1/files/content')) {
      return jsonResponse(200, { file: { path: 'src/a.ts', text: 'export {};\n', size: 11 } });
    }
    if (url.startsWith('/api/v1/workspaces/w1/files/search')) {
      return jsonResponse(200, {
        query: 'a',
        hits: [{ path: 'src/a.ts', kind: 'file', size: 11 }],
        truncated: false,
        limitReached: 'none',
        scannedNodes: 3,
        skippedDirectories: 0,
        unreadableDirectories: 0,
      });
    }
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const content = await api.readFile('w1', 'src/a.ts');
  assert.equal(content.file.text, 'export {};\n');
  assert.equal(fetchImpl.calls[0].url, '/api/v1/workspaces/w1/files/content?path=src%2Fa.ts');

  const search = await api.searchFiles('w1', 'a');
  assert.equal(fetchImpl.calls[1].url, '/api/v1/workspaces/w1/files/search?q=a');
  assert.equal(search.limitReached, 'none');

  await api.searchFiles('w1', 'a', { limit: 20 });
  assert.equal(fetchImpl.calls[2].url, '/api/v1/workspaces/w1/files/search?q=a&limit=20');
});

test('文件错误码透传：超限与二进制由服务端判定', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(413, {
    error: { code: 'FILE_TOO_LARGE', message: 'File exceeds the size limit' },
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });
  await assert.rejects(() => api.readFile('w1', 'big.log'), (error) => {
    assert.equal(error.status, 413);
    assert.equal(error.code, 'FILE_TOO_LARGE');
    return true;
  });
});

test('文件响应形状不符时按契约错误拒绝；搜索缺诊断字段同样拒绝', async () => {
  const badListing = makeFetch(async () => jsonResponse(200, {
    entries: [{ name: 'a.ts', kind: 'file', size: 1, absolutePath: '/root/x' }],
    truncated: false,
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: badListing }).listFiles('w1', ''), (error) => {
    assert.equal(error.code, 'PROTOCOL_ERROR');
    return true;
  });

  const badSearch = makeFetch(async () => jsonResponse(200, {
    query: 'a', hits: [], truncated: false,
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: badSearch }).searchFiles('w1', 'a'), (error) => {
    assert.equal(error.code, 'PROTOCOL_ERROR', '缺 limitReached 不能默认成 none');
    return true;
  });
});

/** 最小合法提交结果帧：补齐 shared GitCommitSchema 的必填字段。 */
function gitCommit(overrides = {}) {
  return { oid: 'a'.repeat(40), branch: 'main', summary: 'feat: x', paths: ['src/a.ts'], ...overrides };
}

/** 最小合法工作树帧：补齐 shared WorktreeSchema 的必填字段。 */
function worktree(overrides = {}) {
  return {
    workspaceId: 'w2',
    projectId: 'p1',
    name: 'feat-one',
    branch: 'feat/one',
    kind: 'worktree',
    headOid: 'a'.repeat(40),
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

test('提交走 POST，请求体只含 message 与 paths，返回 commit 子树', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, { commit: gitCommit() }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const controller = new AbortController();
  const commit = await api.createCommit(
    'ws/1',
    { message: 'feat: x', paths: ['src/a.ts', 'b.ts'] },
    { signal: controller.signal },
  );

  assert.deepEqual(commit, gitCommit());
  const call = fetchImpl.calls[0];
  assert.equal(call.url, '/api/v1/workspaces/ws%2F1/git/commits', '资源 ID 必须编码');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.credentials, 'same-origin');
  assert.equal(call.init.signal, controller.signal, '必须透传 AbortSignal');
  assert.deepEqual(JSON.parse(call.init.body), { message: 'feat: x', paths: ['src/a.ts', 'b.ts'] });
});

test('创建分支走 POST 返回 branch 子树；切换分支走 POST 返回 repository', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/workspaces/w1/git/branches') {
      return jsonResponse(201, { branch: { name: 'feat', headOid: 'b'.repeat(40), created: true } });
    }
    if (url === '/api/v1/workspaces/w1/git/checkout') {
      return jsonResponse(200, { repository: { branch: 'feat', headOid: 'b'.repeat(40), detached: false } });
    }
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const created = await api.createBranch('w1', 'feat');
  assert.deepEqual(created, { name: 'feat', headOid: 'b'.repeat(40), created: true });
  assert.equal(created.created, true, '创建分支只表达新建成功');

  const repository = await api.checkoutBranch('w1', 'feat');
  assert.equal(repository.branch, 'feat');
  // 请求体只有 name：客户端无法指定起点或 force。
  assert.deepEqual(fetchImpl.calls.map(({ url, init }) => [url, init.method, JSON.parse(init.body)]), [
    ['/api/v1/workspaces/w1/git/branches', 'POST', { name: 'feat' }],
    ['/api/v1/workspaces/w1/git/checkout', 'POST', { name: 'feat' }],
  ]);
});

test('切换分支可为分离 HEAD：branch 为 null、detached 为 true', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, {
    repository: { branch: null, headOid: 'c'.repeat(40), detached: true },
  }));
  const repository = await new WorkspaceApi({ fetch: fetchImpl }).checkoutBranch('w1', 'feat');
  assert.equal(repository.branch, null);
  assert.equal(repository.detached, true);
});

test('Worktree 列表走项目路由返回 worktrees 数组，无主工作区时为空', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, { worktrees: [] }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const list = await api.listWorktrees('p/1');
  assert.deepEqual(list, []);
  assert.equal(fetchImpl.calls[0].url, '/api/v1/projects/p%2F1/worktrees');
  assert.equal(fetchImpl.calls[0].init.method, 'GET');
  assert.equal(fetchImpl.calls[0].init.body, undefined, '只读请求不得带请求体');

  // 有项时返回 worktree 子树原样。
  const withItem = makeFetch(async () => jsonResponse(200, { worktrees: [worktree()] }));
  assert.deepEqual(await new WorkspaceApi({ fetch: withItem }).listWorktrees('p1'), [worktree()]);
});

test('创建工作树：name 省略时请求体不含该键，提供时原样带上', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(201, { worktree: worktree() }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await api.createWorktree('w1', { branch: 'feat/one' });
  assert.equal(fetchImpl.calls[0].url, '/api/v1/workspaces/w1/worktrees');
  assert.equal(fetchImpl.calls[0].init.method, 'POST');
  assert.deepEqual(
    JSON.parse(fetchImpl.calls[0].init.body),
    { branch: 'feat/one' },
    '未提供 name 时不得发送 null 或空串，由服务端从分支派生',
  );

  await api.createWorktree('w1', { branch: 'feat/one', name: 'feat-one' });
  assert.deepEqual(JSON.parse(fetchImpl.calls[1].init.body), { branch: 'feat/one', name: 'feat-one' });
});

test('删除工作树走 DELETE，编码两个 ID 且不带请求体', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, { removed: true }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  assert.equal(await api.removeWorktree('w/1', 't/2'), true);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, '/api/v1/workspaces/w%2F1/worktrees/t%2F2');
  assert.equal(call.init.method, 'DELETE');
  assert.equal(call.init.body, undefined);
  assert.equal(call.init.credentials, 'same-origin');
});

test('删除返回 removed=false 时原样透出，不当作失败', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, { removed: false }));
  assert.equal(await new WorkspaceApi({ fetch: fetchImpl }).removeWorktree('w1', 't1'), false);
});

test('写操作错误码原样透出，供界面区分冲突类型', async () => {
  const cases = [
    ['/git/commits', () => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(409, {
      error: { code: 'GIT_CONFLICT', message: 'Git commit was rejected (pre-commit hook or no changes)', requestId: 'r1' },
    })) }).createCommit('w1', { message: 'm', paths: ['a.ts'] }), 'GIT_CONFLICT'],
    ['/git/branches', () => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(400, {
      error: { code: 'INVALID_REF_NAME', message: 'Invalid branch name' },
    })) }).createBranch('w1', 'bad..name'), 'INVALID_REF_NAME'],
    ['/worktrees', () => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(409, {
      error: { code: 'WORKTREE_DIRTY', message: 'Worktree has uncommitted changes' },
    })) }).removeWorktree('w1', 't1'), 'WORKTREE_DIRTY'],
  ];
  for (const [label, run, code] of cases) {
    await assert.rejects(run, (error) => {
      assert.ok(error instanceof WorkspaceApiError, label);
      assert.equal(error.code, code, label);
      assert.ok(error.status >= 400, label);
      return true;
    });
  }
});

test('写操作与工作树响应形状不符一律 PROTOCOL_ERROR', async () => {
  const bads = [
    // 缺 paths
    [() => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(200, {
      commit: { oid: 'a', branch: 'main', summary: 'm' },
    })) }).createCommit('w1', { message: 'm', paths: ['a.ts'] })],
    // created 不是字面量 true
    [() => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(201, {
      branch: { name: 'x', headOid: 'b', created: false },
    })) }).createBranch('w1', 'x')],
    // worktree 带本机路径字段（strict）
    [() => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(200, {
      worktrees: [{ ...worktree(), path: '/root/secret' }],
    })) }).listWorktrees('p1')],
    // kind 冒充 primary
    [() => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(200, {
      worktree: { ...worktree(), kind: 'primary' },
    })) }).createWorktree('w1', { branch: 'feat' })],
    // removed 缺失
    [() => new WorkspaceApi({ fetch: makeFetch(async () => jsonResponse(200, {})) }).removeWorktree('w1', 't1')],
  ];
  for (const [run] of bads) {
    await assert.rejects(run, (error) => {
      assert.ok(error instanceof WorkspaceApiError);
      assert.equal(error.code, 'PROTOCOL_ERROR');
      assert.equal(error.message, 'Invalid response');
      return true;
    });
  }
});

test('写操作同样遵守 URL 编码与 signal 取消', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(201, {
    worktree: worktree(),
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });
  const controller = new AbortController();
  await api.createWorktree('w/1', { branch: 'feat' }, { signal: controller.signal });
  assert.equal(fetchImpl.calls[0].url, '/api/v1/workspaces/w%2F1/worktrees');
  assert.equal(fetchImpl.calls[0].init.signal, controller.signal);
});

/** 最小合法模型条目：补齐 shared 模型目录 schema 的必填字段。 */
function modelEntry(overrides = {}) {
  return {
    provider: 'openai',
    id: 'gpt-4o',
    name: 'GPT-4o',
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 16384,
    input: ['text', 'image'],
    ...overrides,
  };
}

/** 最小合法模型目录帧：providers 只表达凭据是否配置，绝不带凭据原文。 */
function modelCatalog(overrides = {}) {
  return {
    models: [modelEntry()],
    providers: [{ id: 'openai', credentialConfigured: true }],
    active: { provider: 'openai', id: 'gpt-4o' },
    ...overrides,
  };
}

test('模型目录：GET /models 与 /models/active，只读、编解码由 shared schema 兜底并透传 signal', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/models') return jsonResponse(200, modelCatalog());
    if (url === '/api/v1/models/active') return jsonResponse(200, { active: { provider: 'openai', id: 'gpt-4o' } });
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const controller = new AbortController();
  const catalog = await api.getModelCatalog({ signal: controller.signal });
  assert.deepEqual(catalog, modelCatalog());

  const [catalogCall] = fetchImpl.calls;
  assert.equal(catalogCall.url, '/api/v1/models', '模型目录是全局资源，不带工作区前缀');
  assert.equal(catalogCall.init.method, 'GET');
  assert.equal(catalogCall.init.credentials, 'same-origin');
  assert.equal(catalogCall.init.body, undefined, '只读请求不得带请求体');
  assert.equal(catalogCall.init.signal, controller.signal);

  const active = await api.getActiveModel({ signal: controller.signal });
  assert.deepEqual(active, { provider: 'openai', id: 'gpt-4o' }, '返回 active 子树而不是整帧');
  const activeCall = fetchImpl.calls[1];
  assert.equal(activeCall.url, '/api/v1/models/active');
  assert.equal(activeCall.init.method, 'GET');
  assert.equal(activeCall.init.body, undefined);
  assert.equal(activeCall.init.signal, controller.signal);
});

test('模型未配置时 active 为 null：目录与 active 都原样返回，不伪造默认模型', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/models') return jsonResponse(200, modelCatalog({ active: null }));
    if (url === '/api/v1/models/active') return jsonResponse(200, { active: null });
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });

  const catalog = await api.getModelCatalog();
  assert.equal(catalog.active, null, '未配置文本模型时 active 必须是 null');
  assert.equal(await api.getActiveModel(), null);
});

test('模型响应含未知字段（凭据原文、本机路径）或缺字段一律 PROTOCOL_ERROR，且不回显敏感值', async () => {
  const secret = 'sk-leak-marker-not-a-real-key';
  const badBodies = [
    // 凭据原文不得出现在目录条目里
    modelCatalog({ models: [modelEntry({ apiKey: secret })] }),
    // providers 只允许 credentialConfigured，附带凭证字段必须拒绝
    modelCatalog({ providers: [{ id: 'openai', credentialConfigured: true, credential: secret }] }),
    // 缺 contextWindow，不能默认成 0
    modelCatalog({
      models: [{
        provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', reasoning: false, maxTokens: 16384, input: ['text'],
      }],
    }),
    // active 缺少 id
    modelCatalog({ active: { provider: 'openai' } }),
  ];
  for (const body of badBodies) {
    const fetchImpl = makeFetch(async () => jsonResponse(200, body));
    await assert.rejects(() => new WorkspaceApi({ fetch: fetchImpl }).getModelCatalog(), (error) => {
      assert.ok(error instanceof WorkspaceApiError);
      assert.equal(error.code, 'PROTOCOL_ERROR');
      assert.equal(error.message, 'Invalid response');
      assert.equal((error.message + String(error.detail)).includes(secret), false, '不得回显响应体内容');
      return true;
    });
  }

  const badActive = makeFetch(async () => jsonResponse(200, { active: { provider: 'openai', id: 'gpt-4o', key: secret } }));
  await assert.rejects(() => new WorkspaceApi({ fetch: badActive }).getActiveModel(), (error) => {
    assert.equal(error.code, 'PROTOCOL_ERROR');
    assert.equal(error.message.includes(secret), false);
    return true;
  });
});

test('模型路由 401 原样透出：未登录不得静默回落到空目录', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(401, {
    error: { code: 'UNAUTHENTICATED', message: 'Authentication required', requestId: 'm1' },
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  await assert.rejects(() => api.getModelCatalog(), (error) => {
    assert.ok(error instanceof WorkspaceApiError);
    assert.equal(error.status, 401);
    assert.equal(error.code, 'UNAUTHENTICATED');
    assert.equal(error.requestId, 'm1');
    return true;
  });
  await assert.rejects(() => api.getActiveModel(), (error) => {
    assert.equal(error.status, 401);
    return true;
  });
});

/** 最小合法部署资源摘要：只有 id/kind/可选 title，不含路径、端点或连接状态。 */
function resource(overrides = {}) {
  return { id: 'deploy.echo', kind: 'skill', ...overrides };
}

test('部署资源清单：GET /resources，只读、同源 Cookie 并透传 signal', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(200, {
    resources: [
      resource(),
      resource({ id: 'deploy.extension', kind: 'extension', title: '示例扩展' }),
      resource({ id: 'deploy.mcp', kind: 'mcp' }),
    ],
  }));
  const api = new WorkspaceApi({ fetch: fetchImpl });
  const controller = new AbortController();

  const catalog = await api.getResources({ signal: controller.signal });
  assert.deepEqual(catalog.resources.map((entry) => entry.kind), ['skill', 'extension', 'mcp']);
  assert.equal(catalog.resources[1].title, '示例扩展');

  const [call] = fetchImpl.calls;
  assert.equal(call.url, '/api/v1/resources', '资源清单是全局资源，不带工作区前缀');
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.credentials, 'same-origin');
  assert.equal(call.init.body, undefined, '只读请求不得带请求体');
  assert.equal(call.init.signal, controller.signal);
});

test('部署资源清单允许空数组，严格拒绝路径、端点与连接状态字段', async () => {
  const secret = '{{SECRET_7f1c9d2e}}';
  const empty = makeFetch(async () => jsonResponse(200, { resources: [] }));
  assert.deepEqual(await new WorkspaceApi({ fetch: empty }).getResources(), { resources: [] });

  const badBodies = [
    // 文件路径不得出现在摘要里
    { resources: [resource({ path: secret })] },
    // MCP 端点 URL 与连接状态同样不得进入清单
    { resources: [resource({ id: 'deploy.mcp', kind: 'mcp', url: secret })] },
    { resources: [resource({ id: 'deploy.mcp', kind: 'mcp', connected: true })] },
    // 未知类型不能放行
    { resources: [resource({ kind: 'provider' })] },
    // 缺 resources 字段
    { items: [] },
  ];
  for (const body of badBodies) {
    const fetchImpl = makeFetch(async () => jsonResponse(200, body));
    await assert.rejects(() => new WorkspaceApi({ fetch: fetchImpl }).getResources(), (error) => {
      assert.ok(error instanceof WorkspaceApiError);
      assert.equal(error.code, 'PROTOCOL_ERROR');
      assert.equal(error.message, 'Invalid response');
      assert.equal((error.message + String(error.detail)).includes(secret), false, '不得回显响应体内容');
      return true;
    });
  }
});

test('部署资源路由 401 原样透出：未登录不得静默回落到空清单', async () => {
  const fetchImpl = makeFetch(async () => jsonResponse(401, {
    error: { code: 'UNAUTHENTICATED', message: 'Authentication required', requestId: 'r1' },
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: fetchImpl }).getResources(), (error) => {
    assert.ok(error instanceof WorkspaceApiError);
    assert.equal(error.status, 401);
    assert.equal(error.code, 'UNAUTHENTICATED');
    assert.equal(error.requestId, 'r1');
    return true;
  });
});

/** 最小合法分支条目：补齐 shared SessionForkEntrySchema 的必填字段。 */
function forkEntry(overrides = {}) {
  return { entryId: 'e1', role: 'user', preview: '你好', timestamp: 1_700_000_000_000, ...overrides };
}

test('分支条目：GET 当前会话的 fork-entries，编码 ID、透传 signal 并解析空列表', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url === '/api/v1/sessions/s%2F1/fork-entries') {
      return jsonResponse(200, { entries: [forkEntry()] });
    }
    if (url === '/api/v1/sessions/s1/fork-entries') return jsonResponse(200, { entries: [] });
    throw new Error(`unexpected ${url}`);
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });
  const controller = new AbortController();

  const entries = await api.listForkEntries('s/1', { signal: controller.signal });
  assert.deepEqual(entries, [forkEntry()]);

  const [call] = fetchImpl.calls;
  assert.equal(call.url, '/api/v1/sessions/s%2F1/fork-entries');
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.credentials, 'same-origin');
  assert.equal(call.init.body, undefined, '只读请求不得带请求体');
  assert.equal(call.init.signal, controller.signal);

  assert.deepEqual(await api.listForkEntries('s1'), [], '空会话返回空数组，不伪造条目');
});

test('分支条目：响应必须严格符合共享 schema，否则 PROTOCOL_ERROR 且不回显响应体', async () => {
  const secret = 'fork-response-secret';
  const badBodies = [
    // 角色越界
    { entries: [{ ...forkEntry(), role: 'system' }] },
    // 预览超过 200 字符
    { entries: [{ ...forkEntry(), preview: 'x'.repeat(201) }] },
    // 时间不允许负数
    { entries: [{ ...forkEntry(), timestamp: -1 }] },
    // 空 entryId
    { entries: [{ ...forkEntry(), entryId: '' }] },
    // 未知字段（可能夹带服务端内部信息）
    { entries: [{ ...forkEntry(), extra: secret }] },
    // 超过 200 条上限
    { entries: Array.from({ length: 201 }, (_, index) => forkEntry({ entryId: `e${index}` })) },
    // 帧级未知字段
    { entries: [], extra: secret },
    // 缺 entries
    {},
  ];
  for (const body of badBodies) {
    const fetchImpl = makeFetch(async () => jsonResponse(200, body));
    await assert.rejects(
      () => new WorkspaceApi({ fetch: fetchImpl }).listForkEntries('s1'),
      (error) => {
        assert.ok(error instanceof WorkspaceApiError);
        assert.equal(error.code, 'PROTOCOL_ERROR');
        assert.equal(error.message, 'Invalid response');
        assert.equal(error.message.includes(secret), false, '不得回显响应体内容');
        return true;
      },
    );
  }
});

test('创建分支：POST 可选严格体、URL 编码、透传 signal，错误码原样透出', async () => {
  const fetchImpl = makeFetch(async (url, init) => {
    if (url !== '/api/v1/sessions/s%2F1/fork') throw new Error(`unexpected ${url}`);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    if (body?.entryId === 'missing') {
      return jsonResponse(404, {
        error: { code: 'ENTRY_NOT_FOUND', message: 'Entry not found', requestId: 'r1' },
      });
    }
    if (body?.entryId === 'busy') {
      return jsonResponse(409, {
        error: { code: 'SESSION_BUSY', message: 'Session busy', requestId: 'r2' },
      });
    }
    return jsonResponse(201, { session: session('s-fork'), state: 'idle' });
  });
  const api = new WorkspaceApi({ fetch: fetchImpl });
  const controller = new AbortController();

  const created = await api.forkSession('s/1', {}, { signal: controller.signal });
  assert.deepEqual(created, { session: session('s-fork'), state: 'idle' });
  const [wholeCall] = fetchImpl.calls;
  assert.equal(wholeCall.init.method, 'POST');
  assert.equal(wholeCall.init.credentials, 'same-origin');
  assert.equal(wholeCall.init.body, undefined, '不指定条目时不得凭空构造请求体');
  assert.equal(wholeCall.init.signal, controller.signal);

  await api.forkSession('s/1', { entryId: 'e1', title: '分支会话' });
  const entryCall = fetchImpl.calls[1];
  assert.deepEqual(JSON.parse(entryCall.init.body), { entryId: 'e1', title: '分支会话' });
  assert.equal(entryCall.init.headers['content-type'], 'application/json');

  await assert.rejects(() => api.forkSession('s/1', { entryId: 'missing' }), (error) => {
    assert.ok(error instanceof WorkspaceApiError);
    assert.equal(error.status, 404);
    assert.equal(error.code, 'ENTRY_NOT_FOUND');
    assert.equal(error.requestId, 'r1');
    return true;
  });
  await assert.rejects(() => api.forkSession('s/1', { entryId: 'busy' }), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'SESSION_BUSY');
    return true;
  });
});

test('创建分支：响应必须是 {session,state} 严格形状，401 原样透出', async () => {
  const badBodies = [
    // 缺 state
    { session: session('s-fork') },
    // session 带未知字段
    { session: { ...session('s-fork'), path: '/root/secret' }, state: 'idle' },
    // state 为空串
    { session: session('s-fork'), state: '' },
  ];
  for (const body of badBodies) {
    const fetchImpl = makeFetch(async () => jsonResponse(201, body));
    await assert.rejects(
      () => new WorkspaceApi({ fetch: fetchImpl }).forkSession('s1'),
      (error) => {
        assert.ok(error instanceof WorkspaceApiError);
        assert.equal(error.code, 'PROTOCOL_ERROR');
        return true;
      },
    );
  }

  const unauthorized = makeFetch(async () => jsonResponse(401, {
    error: { code: 'UNAUTHENTICATED', message: 'Authentication required', requestId: 'a1' },
  }));
  await assert.rejects(() => new WorkspaceApi({ fetch: unauthorized }).forkSession('s1'), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, 'UNAUTHENTICATED');
    return true;
  });
});
