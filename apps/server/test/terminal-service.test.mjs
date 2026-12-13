import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TERMINALS,
  MAX_TERMINALS_PER_WORKSPACE,
  TERMINAL_REPLAY_BYTES,
  TerminalAttachAckDataSchema,
  TerminalDescriptorSchema,
} from '@pi-workspace/protocol';
import { onTestFinished, test } from 'vitest';
import { TerminalError, TerminalService } from '../src/terminal-service.ts';

/** 子进程环境允许列表，与实现约定一致；测试据此判定没有整份继承。 */
const ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'COLORTERM',
  'SystemRoot',
  'WINDIR',
  'USERPROFILE',
  'COMSPEC',
  'PATHEXT',
]);

/** 建立一个真实临时目录作为已授权工作区根，测试结束自动删除。 */
async function tempWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), 'pi-pty-ws-'));
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * 假 PTY：记录 spawn 参数与 write/resize/kill 调用，并允许手动投递 data/exit。
 * 返回值与 node-pty 的 IPty 结构兼容，可直接作为 ptyFactory 的产物。
 */
function createFakeFactory() {
  const spawns = [];

  const factory = (file, args, options) => {
    const dataListeners = new Set();
    const exitListeners = new Set();
    const pty = {
      pid: 10_000 + spawns.length,
      cols: options.cols,
      rows: options.rows,
      file,
      args,
      options,
      written: [],
      resizes: [],
      kills: [],
      onData(listener) {
        dataListeners.add(listener);
        return { dispose: () => dataListeners.delete(listener) };
      },
      onExit(listener) {
        exitListeners.add(listener);
        return { dispose: () => exitListeners.delete(listener) };
      },
      write(data) {
        pty.written.push(data);
      },
      resize(cols, rows) {
        pty.resizes.push([cols, rows]);
        pty.cols = cols;
        pty.rows = rows;
      },
      kill(signal) {
        pty.kills.push(signal ?? null);
      },
      emitData(data) {
        for (const listener of [...dataListeners]) listener(data);
      },
      emitExit(event) {
        for (const listener of [...exitListeners]) listener(event);
      },
      get dataListenerCount() {
        return dataListeners.size;
      },
      get exitListenerCount() {
        return exitListeners.size;
      },
    };
    spawns.push(pty);
    return pty;
  };

  return { factory, spawns };
}

/** 断言同步调用抛出指定错误码的 TerminalError。 */
function throwsCode(fn, code) {
  assert.throws(fn, (error) => error instanceof TerminalError && error.code === code);
}

/** 断言异步调用以指定错误码的 TerminalError 失败。 */
async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => error instanceof TerminalError && error.code === code);
}

/** 轮询等待条件成立；超时即失败，避免真实 PTY 用例静默挂死。 */
async function waitFor(predicate, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

test('create 按服务端配置 spawn，且描述符不泄露 cwd 与 pid', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  process.env.PI_TEST_SECRET = 'sk-test-secret';
  process.env.GIT_DIR = '/root/secret.git';
  onTestFinished(() => {
    delete process.env.PI_TEST_SECRET;
    delete process.env.GIT_DIR;
  });

  const descriptor = await service.create({
    workspaceId: 'ws-1',
    workspaceRoot: root,
    cols: 100,
    rows: 30,
  });

  const [spawn] = spawns;
  assert.equal(spawns.length, 1);
  assert.equal(spawn.file, '/bin/sh');
  assert.deepEqual(spawn.args, []);
  assert.equal(spawn.options.name, 'xterm-256color');
  assert.equal(spawn.options.cols, 100);
  assert.equal(spawn.options.rows, 30);
  assert.equal(spawn.options.handleFlowControl, true);
  assert.equal(spawn.options.cwd, realpathSync(root));
  assert.equal(spawn.options.env.PI_TEST_SECRET, undefined, '不得继承 API key 类环境变量');
  assert.equal(spawn.options.env.GIT_DIR, undefined, '不得继承 GIT_DIR');
  for (const key of Object.keys(spawn.options.env)) {
    assert.ok(ALLOWED_ENV_KEYS.has(key), `环境变量 ${key} 不在允许列表内`);
  }
  if (process.env.PATH !== undefined) assert.equal(spawn.options.env.PATH, process.env.PATH);

  assert.deepEqual(Object.keys(descriptor).sort(), [
    'cols',
    'createdAt',
    'exitCode',
    'rows',
    'signal',
    'status',
    'terminalId',
    'workspaceId',
  ]);
  assert.equal(descriptor.workspaceId, 'ws-1');
  assert.equal(descriptor.status, 'running');
  assert.equal(descriptor.exitCode, null);
  assert.equal(descriptor.signal, null);
  assert.equal(Number.isSafeInteger(descriptor.createdAt), true);
  assert.ok(descriptor.terminalId.length > 0);
  assert.equal(
    TerminalDescriptorSchema.safeParse(descriptor).success,
    true,
    '描述符必须符合共享协议的 TerminalDescriptor',
  );
  const serialized = JSON.stringify(descriptor);
  assert.equal(serialized.includes(root), false, '描述符不得包含绝对路径');
  assert.equal(serialized.includes(String(spawn.pid)), false, '描述符不得包含 pid');
});

test('shell 取服务端 process.env.SHELL，缺省 /bin/sh', async () => {
  const root = await tempWorkspace();
  const originalShell = process.env.SHELL;
  onTestFinished(() => {
    if (originalShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = originalShell;
  });
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory });

  process.env.SHELL = '/bin/fake-shell';
  await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  assert.equal(spawns[0].file, '/bin/fake-shell');

  delete process.env.SHELL;
  await service.create({ workspaceId: 'ws-b', workspaceRoot: root });
  assert.equal(spawns[1].file, '/bin/sh');
});

test('每个 workspace 最多 4 个终端，其他 workspace 不受影响', async () => {
  const root = await tempWorkspace();
  const { factory } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });

  for (let index = 0; index < MAX_TERMINALS_PER_WORKSPACE; index += 1) {
    await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  }
  await rejectsCode(service.create({ workspaceId: 'ws-a', workspaceRoot: root }), 'WORKSPACE_LIMIT');
  assert.equal(service.list('ws-a').length, MAX_TERMINALS_PER_WORKSPACE);

  const other = await service.create({ workspaceId: 'ws-b', workspaceRoot: root });
  assert.equal(other.workspaceId, 'ws-b');

  service.close('ws-a', service.list('ws-a')[0].terminalId);
  await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  assert.equal(service.list('ws-a').length, MAX_TERMINALS_PER_WORKSPACE);
});

test('全局终端总数上限可配置并生效', async () => {
  const root = await tempWorkspace();
  const { factory } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh', maxTerminalsTotal: 2 });

  await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  await service.create({ workspaceId: 'ws-b', workspaceRoot: root });
  await rejectsCode(service.create({ workspaceId: 'ws-c', workspaceRoot: root }), 'GLOBAL_LIMIT');
  assert.equal(MAX_TERMINALS, 32, '协议全局上限为 32');
});

test('终端按 workspaceId 归属，跨 workspace 一律 not found', async () => {
  const root = await tempWorkspace();
  const { factory } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });

  assert.deepEqual(service.list('ws-b'), []);
  throwsCode(() => service.get('ws-b', descriptor.terminalId), 'TERMINAL_NOT_FOUND');
  throwsCode(() => service.write('ws-b', descriptor.terminalId, 'x'), 'TERMINAL_NOT_FOUND');
  throwsCode(() => service.resize('ws-b', descriptor.terminalId, 80, 24), 'TERMINAL_NOT_FOUND');
  throwsCode(() => service.attach('ws-b', descriptor.terminalId, 0, () => {}), 'TERMINAL_NOT_FOUND');
  throwsCode(() => service.close('ws-b', descriptor.terminalId), 'TERMINAL_NOT_FOUND');

  assert.equal(service.get('ws-a', descriptor.terminalId).terminalId, descriptor.terminalId);
  assert.equal(service.list('ws-a').length, 1);
});

test('create 校验工作区根：相对路径、不存在、非目录', async () => {
  const root = await tempWorkspace();
  const { factory } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });

  await rejectsCode(
    service.create({ workspaceId: 'ws-a', workspaceRoot: 'relative/path' }),
    'INVALID_WORKSPACE_ROOT',
  );
  await rejectsCode(
    service.create({ workspaceId: 'ws-a', workspaceRoot: join(root, 'missing') }),
    'WORKSPACE_UNAVAILABLE',
  );
  const file = join(root, 'plain.txt');
  await writeFile(file, 'x');
  await rejectsCode(service.create({ workspaceId: 'ws-a', workspaceRoot: file }), 'WORKSPACE_UNAVAILABLE');
  await rejectsCode(
    service.create({ workspaceId: 'ws-a', workspaceRoot: 42 }),
    'INVALID_WORKSPACE_ROOT',
  );
  await rejectsCode(service.create({ workspaceId: '', workspaceRoot: root }), 'INVALID_WORKSPACE_ID');
});

test('create 校验 cols/rows 范围与整数，缺省 80x24', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });

  for (const cols of [1, 501, 2.5, '80', Number.NaN]) {
    await rejectsCode(
      service.create({ workspaceId: 'ws-a', workspaceRoot: root, cols }),
      'INVALID_DIMENSIONS',
    );
  }
  for (const rows of [1, 301, 0.5]) {
    await rejectsCode(
      service.create({ workspaceId: 'ws-a', workspaceRoot: root, rows }),
      'INVALID_DIMENSIONS',
    );
  }
  assert.equal(spawns.length, 0, '校验失败时不得 spawn');

  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  assert.equal(descriptor.cols, 80);
  assert.equal(descriptor.rows, 24);
  assert.equal(spawns[0].options.cols, 80);
  assert.equal(spawns[0].options.rows, 24);
});

test('write 拒绝超过 16KiB 的输入与非字符串输入', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });

  throwsCode(
    () => service.write('ws-a', descriptor.terminalId, 'a'.repeat(MAX_TERMINAL_INPUT_BYTES + 1)),
    'INVALID_INPUT',
  );
  throwsCode(
    () => service.write('ws-a', descriptor.terminalId, 'é'.repeat(MAX_TERMINAL_INPUT_BYTES / 2 + 1)),
    'INVALID_INPUT',
  );
  throwsCode(() => service.write('ws-a', descriptor.terminalId, Buffer.from('x')), 'INVALID_INPUT');
  assert.deepEqual(spawns[0].written, [], '非法输入不得写入 PTY');

  assert.equal(service.write('ws-a', descriptor.terminalId, ''), 0, '空输入是 no-op');

  assert.equal(
    service.write('ws-a', descriptor.terminalId, 'é'.repeat(MAX_TERMINAL_INPUT_BYTES / 2)),
    MAX_TERMINAL_INPUT_BYTES,
  );
  assert.deepEqual(spawns[0].written, ['é'.repeat(MAX_TERMINAL_INPUT_BYTES / 2)]);
});

test('resize 校验尺寸并更新描述符；退出后拒绝 write/resize', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });

  const resized = service.resize('ws-a', descriptor.terminalId, 120, 40);
  assert.equal(resized.cols, 120);
  assert.equal(resized.rows, 40);
  assert.deepEqual(spawns[0].resizes, [[120, 40]]);

  throwsCode(() => service.resize('ws-a', descriptor.terminalId, 1, 40), 'INVALID_DIMENSIONS');
  throwsCode(() => service.resize('ws-a', descriptor.terminalId, 120, 301), 'INVALID_DIMENSIONS');
  throwsCode(() => service.resize('ws-a', descriptor.terminalId, 120.5, 40), 'INVALID_DIMENSIONS');
  throwsCode(() => service.resize('ws-a', descriptor.terminalId, '120', 40), 'INVALID_DIMENSIONS');
  throwsCode(() => service.resize('ws-a', descriptor.terminalId, undefined, 40), 'INVALID_DIMENSIONS');
  assert.equal(spawns[0].resizes.length, 1, '非法尺寸不得下发到 PTY');

  spawns[0].emitExit({ exitCode: 0 });
  throwsCode(() => service.write('ws-a', descriptor.terminalId, 'x'), 'TERMINAL_EXITED');
  throwsCode(() => service.resize('ws-a', descriptor.terminalId, 100, 40), 'TERMINAL_EXITED');
});

test('输出按 UTF-8 code point 切成 ≤16KiB 的 chunk，序号单调', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  const events = [];
  service.attach('ws-a', descriptor.terminalId, 0, (event) => events.push(event));

  const text = '😀'.repeat(5000); // 20000 字节，跨多个 chunk 且含代理对
  spawns[0].emitData(text);

  const chunks = events.filter((event) => event.type === 'output');
  assert.ok(chunks.length >= 2, '超过 16KiB 的输出必须被切成多个 chunk');
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk.data) <= MAX_TERMINAL_OUTPUT_CHUNK_BYTES);
    assert.equal([...chunk.data].length * 4, Buffer.byteLength(chunk.data), 'chunk 不得切开 code point');
  }
  assert.equal(chunks.map((chunk) => chunk.data).join(''), text);
  assert.deepEqual(chunks.map((chunk) => chunk.sequence), chunks.map((_, index) => index + 1));
});

test('attach 从 afterSequence 之后回放，并原子接收后续输出', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });

  const first = [];
  const attached = service.attach('ws-a', descriptor.terminalId, 0, (event) => first.push(event));
  assert.equal(
    TerminalAttachAckDataSchema.safeParse({
      descriptor: attached.descriptor,
      latestSequence: attached.latest,
    }).success,
    true,
    'attach 结果必须能直接组装成 terminal.attach 回执',
  );
  assert.deepEqual(attached.replay, []);
  assert.equal(attached.truncated, false);
  assert.equal(attached.gap, null);
  assert.equal(attached.latest, 0);
  assert.equal(attached.descriptor.terminalId, descriptor.terminalId);

  spawns[0].emitData('a');
  spawns[0].emitData('b');

  const second = [];
  const resumed = service.attach('ws-a', descriptor.terminalId, 1, (event) => second.push(event));
  assert.deepEqual(resumed.replay, [{ sequence: 2, data: 'b' }]);
  assert.equal(resumed.truncated, false);
  assert.equal(resumed.latest, 2);

  spawns[0].emitData('c');
  assert.deepEqual(
    first.map((event) => event.sequence),
    [1, 2, 3],
  );
  assert.deepEqual(
    second.map((event) => event.sequence),
    [3],
  );

  for (const bad of [-1, 1.5, '0', Number.NaN]) {
    throwsCode(() => service.attach('ws-a', descriptor.terminalId, bad, () => {}), 'INVALID_SEQUENCE');
  }
  throwsCode(() => service.attach('ws-a', descriptor.terminalId, 0, 'not-a-function'), 'INVALID_LISTENER');
});

test('保留窗口 256KiB，超窗 attach 标记 truncated 并返回全部保留 chunk', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });

  const payload = 'a'.repeat(MAX_TERMINAL_OUTPUT_CHUNK_BYTES);
  const totalChunks = 20;
  for (let index = 0; index < totalChunks; index += 1) spawns[0].emitData(payload);

  const events = [];
  const attached = service.attach('ws-a', descriptor.terminalId, 0, (event) => events.push(event));
  const retainedChunks = Math.floor(TERMINAL_REPLAY_BYTES / MAX_TERMINAL_OUTPUT_CHUNK_BYTES);
  assert.equal(attached.truncated, true, '请求窗口已被覆盖时必须标记 truncated');
  assert.deepEqual(attached.gap, {
    firstAvailableSequence: totalChunks - retainedChunks + 1,
  });
  assert.equal(attached.latest, totalChunks);
  assert.equal(attached.replay.length, retainedChunks);
  assert.equal(
    attached.replay.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.data), 0),
    TERMINAL_REPLAY_BYTES,
  );
  assert.equal(attached.replay[0].sequence, totalChunks - retainedChunks + 1);
  assert.equal(attached.replay.at(-1).sequence, totalChunks);

  const exact = service.attach(
    'ws-a',
    descriptor.terminalId,
    attached.replay[0].sequence - 1,
    () => {},
  );
  assert.equal(exact.truncated, false);
  assert.equal(exact.gap, null);
  assert.equal(exact.replay.length, retainedChunks);

  const ahead = service.attach('ws-a', descriptor.terminalId, totalChunks + 5, () => {});
  assert.equal(ahead.truncated, true, '游标超前于服务端时同样要求客户端重建');
  assert.deepEqual(ahead.gap, { firstAvailableSequence: totalChunks - retainedChunks + 1 });
});

test('进程退出发出 exit 事件并保留回放，直到显式 close', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  const events = [];
  service.attach('ws-a', descriptor.terminalId, 0, (event) => events.push(event));
  spawns[0].emitData('bye');

  spawns[0].emitExit({ exitCode: 3, signal: 15 });

  assert.deepEqual(events.at(-1), {
    type: 'exit',
    sequence: 2,
    exitCode: 3,
    signal: 'SIGTERM',
  });
  const afterExit = service.get('ws-a', descriptor.terminalId);
  assert.equal(afterExit.status, 'exited');
  assert.equal(afterExit.exitCode, 3);
  assert.equal(afterExit.signal, 'SIGTERM');
  assert.equal(service.list('ws-a').length, 1, '退出后仍保留回放，直到显式 close');

  const late = service.attach('ws-a', descriptor.terminalId, 0, () => {});
  assert.equal(late.descriptor.status, 'exited');
  assert.equal(late.latest, 2);
  assert.deepEqual(late.replay, [{ sequence: 1, data: 'bye' }]);

  service.close('ws-a', descriptor.terminalId);
  assert.deepEqual(service.list('ws-a'), []);
});

test('显式 close 结束 PTY、解除订阅并拒绝重复 close', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  const events = [];
  service.attach('ws-a', descriptor.terminalId, 0, (event) => events.push(event));

  service.close('ws-a', descriptor.terminalId);

  assert.equal(spawns[0].kills.length, 1, 'close 必须结束 PTY 进程');
  assert.deepEqual(events.at(-1), {
    type: 'exit',
    sequence: 1,
    exitCode: null,
    signal: null,
  });
  assert.equal(spawns[0].dataListenerCount, 0);
  assert.deepEqual(service.list('ws-a'), []);
  throwsCode(() => service.get('ws-a', descriptor.terminalId), 'TERMINAL_NOT_FOUND');
  throwsCode(() => service.close('ws-a', descriptor.terminalId), 'TERMINAL_NOT_FOUND');
});

test('浏览器断开只 unsubscribe，不结束 PTY', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({ ptyFactory: factory, shell: '/bin/sh' });
  const descriptor = await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  const events = [];
  const attached = service.attach('ws-a', descriptor.terminalId, 0, (event) => events.push(event));

  attached.unsubscribe();
  attached.unsubscribe(); // 重复退订必须幂等
  spawns[0].emitData('after-unsubscribe');

  assert.deepEqual(events, [], '退订后不再收到事件');
  assert.equal(service.get('ws-a', descriptor.terminalId).status, 'running');
  assert.deepEqual(spawns[0].kills, [], '断线不得结束 PTY');

  service.write('ws-a', descriptor.terminalId, 'still-alive');
  assert.deepEqual(spawns[0].written, ['still-alive']);
});

test('closeAll 有界收敛、可重入，关闭后拒绝新建', async () => {
  const root = await tempWorkspace();
  const { factory, spawns } = createFakeFactory();
  const service = new TerminalService({
    ptyFactory: factory,
    shell: '/bin/sh',
    closeTimeoutMs: 20,
  });
  await service.create({ workspaceId: 'ws-a', workspaceRoot: root });
  await service.create({ workspaceId: 'ws-b', workspaceRoot: root });

  const startedAt = Date.now();
  const first = service.closeAll();
  const second = service.closeAll();
  assert.equal(first, second, 'closeAll 重入复用同一过程');
  await first;
  assert.ok(Date.now() - startedAt < 1000, 'closeAll 必须在有界时间内收敛');
  assert.equal(spawns.every((spawn) => spawn.kills.length === 1), true, '每个终端都被结束');
  assert.deepEqual(service.list('ws-a'), []);
  assert.deepEqual(service.list('ws-b'), []);

  await service.closeAll();
  assert.equal(spawns.reduce((sum, spawn) => sum + spawn.kills.length, 0), 2);

  await rejectsCode(service.create({ workspaceId: 'ws-a', workspaceRoot: root }), 'SERVICE_CLOSED');
});

test('真实 PTY：创建、写入、resize、关闭（Linux）', { timeout: 20_000 }, async () => {
  const root = await tempWorkspace();
  const { spawn } = await import('node-pty');
  const spawned = [];
  const service = new TerminalService({
    shell: '/bin/sh',
    ptyFactory: (file, args, options) => {
      const process = spawn(file, args, options);
      spawned.push(process);
      return process;
    },
  });

  try {
    const descriptor = await service.create({
      workspaceId: 'ws-real',
      workspaceRoot: root,
      cols: 80,
      rows: 24,
    });
    let output = '';
    const events = [];
    service.attach('ws-real', descriptor.terminalId, 0, (event) => {
      events.push(event);
      if (event.type === 'output') output += event.data;
    });

    service.write('ws-real', descriptor.terminalId, 'pwd; printf "READY-%s\\n" "$((6*7))"\n');
    await waitFor(() => output.includes('READY-42'), `真实 PTY 未输出 READY：${output}`);
    assert.ok(output.includes(realpathSync(root)), 'PTY 必须在已授权的工作区根中运行');

    service.write('ws-real', descriptor.terminalId, 'printf "SECOND-%s\\n" done\n');
    await waitFor(() => output.includes('SECOND-done'), `真实 PTY 未输出 SECOND：${output}`);

    const resized = service.resize('ws-real', descriptor.terminalId, 100, 40);
    assert.equal(resized.cols, 100);
    assert.equal(spawned[0].cols, 100);
    assert.equal(spawned[0].rows, 40);

    service.close('ws-real', descriptor.terminalId);
    await waitFor(
      () => events.some((event) => event.type === 'exit'),
      '真实 PTY 关闭后未收到 exit 事件',
    );

    const pid = spawned[0].pid;
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 'close 后 PTY 子进程仍然存活');
    throwsCode(() => service.get('ws-real', descriptor.terminalId), 'TERMINAL_NOT_FOUND');
  } finally {
    await service.closeAll();
  }
});
