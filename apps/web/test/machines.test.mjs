/**
 * P6 前端接线：机器分流契约。
 *
 * 覆盖：本机旧路径不变、远端业务路径前缀、认证与目录恒本机、机器目录 schema、
 * 三条实时通道地址推导、非法机器 ID 拒绝、切机地址栏清理，以及终端默认地址。
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { WorkspaceApi, WorkspaceApiError, isValidMachineId } from '../src/workspace-api.ts';
import {
  beginMachineSwitch,
  machineSwitchSearch,
  readMachineParam,
  workflowSessionOptions,
} from '../src/app.tsx';
import { defaultTerminalUrl } from '../src/terminal-panel.tsx';

/** 构造 JSON 响应。 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 记录调用并交由 handler 产出响应。 */
function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** 最小合法项目帧。 */
function project(id = 'p1') {
  return { id, name: 'P', createdAt: 0, updatedAt: 0 };
}

/** 最小合法工作区帧。 */
function workspace(id = 'w1', name = 'main') {
  return { id, projectId: 'p1', name, kind: 'primary', gitBranch: null, createdAt: 0, updatedAt: 0 };
}

/** 最小合法会话帧。 */
function session(id, workspaceId, title) {
  return {
    id,
    workspaceId,
    piSessionId: `pi-${id}`,
    title,
    status: 'idle',
    modelProvider: null,
    modelId: null,
    createdAt: 0,
    updatedAt: 0,
    lastActiveAt: 0,
  };
}

test('未指定机器时保持本机旧 API 路径', async () => {
  const fetchImpl = makeFetch(() => jsonResponse(200, { projects: [project()] }));
  const api = new WorkspaceApi({ fetch: fetchImpl });

  assert.equal(api.machineId, 'local');
  await api.listProjects();
  assert.equal(fetchImpl.calls[0].url, '/api/v1/projects');
});

test('指定远端机器时业务请求走代理前缀', async () => {
  const fetchImpl = makeFetch((url) => {
    if (url.startsWith('/api/v1/machines/m2/proxy/projects/p1/workspaces')) {
      return jsonResponse(200, { workspaces: [workspace()] });
    }
    return jsonResponse(200, { projects: [project()] });
  });
  const api = new WorkspaceApi({ fetch: fetchImpl, machineId: 'm2' });

  await api.listProjects();
  await api.listWorkspaces('p1');
  assert.equal(fetchImpl.calls[0].url, '/api/v1/machines/m2/proxy/projects');
  assert.equal(fetchImpl.calls[1].url, '/api/v1/machines/m2/proxy/projects/p1/workspaces');
});

test('认证与机器目录恒走本机，即使实例指向远端机器', async () => {
  const fetchImpl = makeFetch((url) => {
    if (url === '/api/v1/admin/session') return jsonResponse(200, { authenticated: true });
    if (url === '/api/v1/admin/login' || url === '/api/v1/admin/logout') {
      return jsonResponse(200, { authenticated: true });
    }
    if (url === '/api/v1/machines') {
      return jsonResponse(200, { machines: [{ id: 'local', name: '本机', kind: 'local' }] });
    }
    return jsonResponse(500, {});
  });
  const api = new WorkspaceApi({ fetch: fetchImpl, machineId: 'm2' });

  assert.equal(await api.getAdminSession(), true);
  await api.login('pw');
  await api.logout();
  const machines = await api.listMachines();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    '/api/v1/admin/session',
    '/api/v1/admin/login',
    '/api/v1/admin/logout',
    '/api/v1/machines',
  ]);
  assert.deepEqual(machines, [{ id: 'local', name: '本机', kind: 'local' }]);
});

test('机器目录按 MachineListSchema 校验，结构不符即协议错误', async () => {
  const good = new WorkspaceApi({
    fetch: makeFetch(() => jsonResponse(200, { machines: [
      { id: 'local', name: '本机', kind: 'local' },
      { id: 'm2', name: '远端', kind: 'remote' },
    ] })),
  });
  assert.equal((await good.listMachines()).length, 2);

  const bad = new WorkspaceApi({
    // 多出的 origin 字段不属于目录契约，必须被 strictObject 拒绝。
    fetch: makeFetch(() => jsonResponse(200, { machines: [{ id: 'm2', name: '远端', kind: 'remote', origin: 'http://x' }] })),
  });
  await assert.rejects(
    () => bad.listMachines(),
    (error) => error instanceof WorkspaceApiError && error.code === 'PROTOCOL_ERROR',
  );
});

test('实时通道地址：本机同源、远端代理，且 http/https 正确映射', () => {
  const local = new WorkspaceApi();
  assert.equal(local.getWebSocketUrl('http://127.0.0.1:5173'), 'ws://127.0.0.1:5173/api/v1/ws');
  assert.equal(local.getWebSocketUrl('https://pi.example.com'), 'wss://pi.example.com/api/v1/ws');

  const remote = new WorkspaceApi({ machineId: 'm2' });
  assert.equal(remote.getWebSocketUrl('http://127.0.0.1:5173'), 'ws://127.0.0.1:5173/api/v1/machines/m2/proxy/ws');
  assert.equal(remote.getWebSocketUrl('https://pi.example.com'), 'wss://pi.example.com/api/v1/machines/m2/proxy/ws');
});

test('终端默认地址保持旧行为：本机同源 ws/wss', () => {
  assert.equal(defaultTerminalUrl('http://127.0.0.1:5173'), 'ws://127.0.0.1:5173/api/v1/ws');
  assert.equal(defaultTerminalUrl('https://pi.example.com'), 'wss://pi.example.com/api/v1/ws');
});

test('非法机器 ID 一律拒绝，不参与路径拼接', () => {
  // 后半段是「encodeURIComponent 不会改写、但服务端字符集不接受」的字符：
  // 只靠编码前后相等判断会把它们放过去。
  const badIds = [
    '', 'a b', 'a/b', 'a?b', 'a%2Fb', '..', '.', 'a\nb', 'x'.repeat(65),
    "a!b", "a'b", 'a*b', 'a(b)', 'a+b', 'a=b', 'a;b', 'a@b', 'a:b', 'a&b', 'a#b', '-a', '.a', 'a b!',
  ];
  for (const bad of badIds) {
    assert.equal(isValidMachineId(bad), false, `应拒绝 ${JSON.stringify(bad)}`);
    assert.throws(() => new WorkspaceApi({ machineId: bad }), RangeError);
  }
  for (const good of ['local', 'm2', 'vps-1', 'a..b', 'A_1.2']) {
    assert.equal(isValidMachineId(good), true, `应接受 ${good}`);
    assert.doesNotThrow(() => new WorkspaceApi({ machineId: good }));
  }
});

test('切机顺序：先失效再切换，非法或同值不动作', () => {
  // 顺序即契约：失效（递增代际并中止在途读取）必须发生在地址栏改写之前，
  // 否则旧实例的异步续段可能把刚写入的新机器参数覆盖回旧会话。
  const order = [];
  const proceed = beginMachineSwitch('local', 'm2', () => order.push('invalidate'));
  if (proceed) order.push('select');
  assert.equal(proceed, true);
  assert.deepEqual(order, ['invalidate', 'select']);

  // 非法 ID 与同值都不得触发失效，也不得继续切换。
  const untouched = [];
  assert.equal(beginMachineSwitch('local', 'a!b', () => untouched.push('invalidate')), false);
  assert.equal(beginMachineSwitch('m2', 'm2', () => untouched.push('invalidate')), false);
  assert.deepEqual(untouched, []);
});

test('机器参数读取与切机查询串：非法回落本机、清会话、保留其它参数', () => {
  assert.equal(readMachineParam(''), 'local');
  assert.equal(readMachineParam('?machine=m2'), 'm2');
  // 非法机器 ID 不进入界面状态，直接回落本机。
  assert.equal(readMachineParam('?machine=a%2Fb'), 'local');
  assert.equal(readMachineParam('?machine=a!b'), 'local');
  assert.equal(readMachineParam('?session=s1'), 'local');

  // 切到远端：清掉 session，保留无关参数，写入 machine。
  assert.equal(machineSwitchSearch('?session=s1&foo=bar', 'm2'), '?foo=bar&machine=m2');
  // 回到本机：移除 machine 参数，与旧链接一致。
  assert.equal(machineSwitchSearch('?foo=bar&machine=m2&session=s1', 'local'), '?foo=bar');
  // 无剩余参数时不留下裸 `?`。
  assert.equal(machineSwitchSearch('?session=s1', 'm2'), '?machine=m2');
});

test('工作流会话选项：按工作区顺序展开，label 为「工作区 / 会话」，缺失缓存不伪造', () => {
  const workspaces = [workspace('w1', 'main'), workspace('w2', 'wt-feature'), workspace('w3', 'wt-empty')];
  const sessions = {
    w1: [session('s1', 'w1', '修登录'), session('s2', 'w1', '写文档')],
    w2: [session('s3', 'w2', '重构')],
  };
  assert.deepEqual(workflowSessionOptions(workspaces, sessions), [
    { sessionId: 's1', label: 'main / 修登录' },
    { sessionId: 's2', label: 'main / 写文档' },
    { sessionId: 's3', label: 'wt-feature / 重构' },
  ]);
  // 空项目不产生任何选项，组件自行显示空状态。
  assert.deepEqual(workflowSessionOptions([], sessions), []);
});
