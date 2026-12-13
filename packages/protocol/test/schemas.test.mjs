import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  AgentAbortPayloadSchema,
  AgentSetModelAckDataSchema,
  AgentSetModelPayloadSchema,
  AgentTextPayloadSchema,
  COMMAND_TYPES,
  CommandEnvelopeSchema,
  ContextUsageSchema,
  EventEnvelopeSchema,
  EXTENSION_UI_EVENT_TYPES,
  ExtensionUiNotifySchema,
  ExtensionUiRequestSchema,
  ExtensionUiResponseSchema,
  ExtensionUiSettledSchema,
  MAX_TERMINALS,
  MAX_TERMINALS_PER_WORKSPACE,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TERMINAL_ROWS,
  MAX_EXTENSION_UI_MESSAGE_LENGTH,
  MAX_EXTENSION_UI_OPTIONS,
  MAX_EXTENSION_UI_OPTION_LENGTH,
  MAX_EXTENSION_UI_PREFILL_LENGTH,
  MAX_EXTENSION_UI_TITLE_LENGTH,
  MAX_EXTENSION_UI_VALUE_LENGTH,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  RuntimeSnapshotPayloadSchema,
  RuntimeUpdatedPayloadSchema,
  SessionUsageSchema,
  StreamAckDataSchema,
  StreamPayloadSchema,
  TERMINAL_COMMAND_TYPES,
  TERMINAL_EVENT_TYPES,
  TERMINAL_REPLAY_BYTES,
  TerminalAttachAckDataSchema,
  TerminalAttachPayloadSchema,
  TerminalCloseAckDataSchema,
  TerminalClosePayloadSchema,
  TerminalCommandEnvelopeSchema,
  TerminalCreateAckDataSchema,
  TerminalCreatePayloadSchema,
  TerminalDescriptorSchema,
  TerminalDetachAckDataSchema,
  TerminalDetachPayloadSchema,
  TerminalEventEnvelopeSchema,
  TerminalExitPayloadSchema,
  TerminalGapPayloadSchema,
  TerminalInputAckDataSchema,
  TerminalInputPayloadSchema,
  TerminalListAckDataSchema,
  TerminalListPayloadSchema,
  TerminalOutputPayloadSchema,
  TerminalResizeAckDataSchema,
  TerminalResizePayloadSchema,
  TerminalStatusSchema,
} from '@pi-workspace/protocol';

/** 取 safeParse 失败时的首条 issue 路径。 */
function firstPath(result) {
  assert.equal(result.success, false);
  return result.error.issues[0]?.path ?? [];
}

test('命令信封：严格键与协议版本', () => {
  const base = { protocolVersion: 1, requestId: 'r1', type: 'agent.prompt', sessionId: 's1' };
  assert.equal(CommandEnvelopeSchema.safeParse(base).success, true);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, payload: { text: 'hi' } }).success, true);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, payload: null }).success, true);
  // 额外键必须拒绝，路径为空数组（unrecognized_keys）。
  assert.deepEqual(firstPath(CommandEnvelopeSchema.safeParse({ ...base, extra: 1 })), []);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, protocolVersion: 2 }).success, false);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, protocolVersion: '1' }).success, false);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, requestId: '' }).success, false);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, sessionId: 'a\u0000b' }).success, false);
  // payload 为数组或标量一律拒绝。
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, payload: [] }).success, false);
  assert.equal(CommandEnvelopeSchema.safeParse({ ...base, payload: 'x' }).success, false);
});

test('命令载荷：文本只允许 text，abort 不接受字段，stream 只允许两键', () => {
  assert.equal(AgentTextPayloadSchema.safeParse({ text: 'hi' }).success, true);
  assert.equal(AgentTextPayloadSchema.safeParse({ text: '' }).success, false);
  // 客户端不能借此走私工作目录、模型或凭据。
  assert.equal(AgentTextPayloadSchema.safeParse({ text: 'hi', cwd: '/etc' }).success, false);

  assert.equal(AgentAbortPayloadSchema.safeParse(undefined).success, true);
  assert.equal(AgentAbortPayloadSchema.safeParse(null).success, true);
  assert.equal(AgentAbortPayloadSchema.safeParse({}).success, true);
  assert.equal(AgentAbortPayloadSchema.safeParse({ force: true }).success, false);

  assert.equal(StreamPayloadSchema.safeParse({ lastSequence: 0 }).success, true);
  assert.equal(StreamPayloadSchema.safeParse({ lastSequence: 0, epoch: 'e' }).success, true);
  assert.equal(StreamPayloadSchema.safeParse(undefined).success, true);
  assert.equal(StreamPayloadSchema.safeParse({ lastSequence: -1 }).success, false);
  assert.equal(StreamPayloadSchema.safeParse({ lastSequence: 1.5 }).success, false);
  assert.equal(StreamPayloadSchema.safeParse({ mode: 'live' }).success, false);
});

test('事件信封：序号与必填字段', () => {
  const event = {
    protocolVersion: 1,
    eventId: 'e1',
    type: 'message.delta',
    timestamp: 1,
    sequence: 1,
    machineId: 'm1',
    sessionId: 's1',
    payload: { requestId: 'r1', delta: 'x' },
  };
  assert.equal(EventEnvelopeSchema.safeParse(event).success, true);
  assert.equal(EventEnvelopeSchema.safeParse({ ...event, sequence: -1 }).success, false);
  assert.equal(EventEnvelopeSchema.safeParse({ ...event, protocolVersion: 2 }).success, false);
  assert.equal(EventEnvelopeSchema.safeParse({ ...event, unrelated: 1 }).success, false);
});

test('快照控制帧：runtime 缺省保持缺失，未知思考等级拒绝', () => {
  const session = {
    id: 's1',
    workspaceId: 'w1',
    piSessionId: 'pi1',
    title: '',
    status: 'idle',
    modelProvider: null,
    modelId: null,
    createdAt: 1,
    updatedAt: 2,
    lastActiveAt: 3,
  };
  const payload = {
    session,
    state: 'idle',
    epoch: 'e1',
    latestSequence: 0,
    snapshotUrl: '/api/v1/sessions/s1/snapshot',
  };
  const parsed = RuntimeSnapshotPayloadSchema.parse(payload);
  // 缺省不补默认值：客户端据此判定 unknown。
  assert.equal('runtime' in parsed, false);
  assert.equal(
    RuntimeSnapshotPayloadSchema.safeParse({ ...payload, runtime: { thinkingLevel: 'max' } }).success,
    true,
  );
  assert.equal(
    RuntimeSnapshotPayloadSchema.safeParse({ ...payload, runtime: { thinkingLevel: 'ultra' } }).success,
    false,
  );
  // 含 baseUrl 或凭据的投影必须被拒绝（严格键）。
  assert.equal(
    RuntimeSnapshotPayloadSchema.safeParse({
      ...payload,
      runtime: { model: { provider: 'p', id: 'm', baseUrl: 'http://x' } },
    }).success,
    false,
  );
});

test('agent.setModel 载荷：复用 ActiveModelSchema，只接受已配置模型标识', () => {
  assert.equal(AgentSetModelPayloadSchema.safeParse({ provider: 'probe', id: 'probe' }).success, true);
  // 内置目录的模型 ID 可能长于请求 ID 上限，长度必须与 shared 的 200 对齐。
  assert.equal(
    AgentSetModelPayloadSchema.safeParse({ provider: 'probe', id: 'a'.repeat(200) }).success,
    true,
  );
  assert.equal(
    AgentSetModelPayloadSchema.safeParse({ provider: 'probe', id: 'a'.repeat(201) }).success,
    false,
  );
  assert.equal(AgentSetModelPayloadSchema.safeParse({ provider: 'probe' }).success, false);
  assert.equal(AgentSetModelPayloadSchema.safeParse({ id: 'probe' }).success, false);
  assert.equal(AgentSetModelPayloadSchema.safeParse({ provider: '', id: 'probe' }).success, false);
  assert.equal(AgentSetModelPayloadSchema.safeParse(undefined).success, false);
  // 凭据、URL 与路径只能由服务端解析，客户端一律不能夹带。
  for (const extra of [{ apiKey: 'sk-secret' }, { baseUrl: 'http://x' }, { cwd: '/etc' }]) {
    assert.equal(
      AgentSetModelPayloadSchema.safeParse({ provider: 'probe', id: 'probe', ...extra }).success,
      false,
      JSON.stringify(extra),
    );
  }
  assert.equal([...COMMAND_TYPES].includes('agent.setModel'), true);
});

test('agent.setModel 回执与 runtime.updated：严格键且只投影白名单字段', () => {
  const runtime = { model: { provider: 'probe', id: 'm'.repeat(200) }, thinkingLevel: 'max' };
  assert.equal(AgentSetModelAckDataSchema.safeParse({ sessionId: 's1', runtime }).success, true);
  assert.equal(AgentSetModelAckDataSchema.safeParse({ sessionId: 's1', runtime: { thinkingLevel: 'off' } }).success, true);
  assert.equal(AgentSetModelAckDataSchema.safeParse({ sessionId: 's1', runtime, extra: 1 }).success, false);
  assert.equal(AgentSetModelAckDataSchema.safeParse({ runtime }).success, false);
  assert.equal(AgentSetModelAckDataSchema.safeParse({ sessionId: 's1', runtime: { thinkingLevel: 'ultra' } }).success, false);
  // 含凭据、baseUrl 的投影必须被严格键拒绝。
  assert.equal(
    AgentSetModelAckDataSchema.safeParse({
      sessionId: 's1',
      runtime: { model: { provider: 'p', id: 'm', apiKey: 'sk-secret' } },
    }).success,
    false,
  );

  assert.equal(RuntimeUpdatedPayloadSchema.safeParse({ runtime }).success, true);
  assert.equal(RuntimeUpdatedPayloadSchema.safeParse({ runtime: { thinkingLevel: 'high' } }).success, true);
  assert.equal(RuntimeUpdatedPayloadSchema.safeParse({ runtime, requestId: 'r1' }).success, false);
  assert.equal(RuntimeUpdatedPayloadSchema.safeParse({}).success, false);
  assert.equal(RuntimeUpdatedPayloadSchema.safeParse({ runtime: { model: { provider: 'p' } } }).success, false);
});

test('上下文与累计用量投影：旧帧兼容、未知值可为 null、占比允许超过 100%，非法维度拒绝', () => {
  // 旧帧（没有 context/usage）必须继续通过，新增字段是可选的。
  assert.equal(
    RuntimeUpdatedPayloadSchema.safeParse({ runtime: { model: { provider: 'p', id: 'm' }, thinkingLevel: 'off' } }).success,
    true,
  );
  assert.equal(
    RuntimeSnapshotPayloadSchema.safeParse({
      session: {
        id: 's1', workspaceId: 'w1', piSessionId: 'pi1', title: '', status: 'idle',
        modelProvider: null, modelId: null, createdAt: 1, updatedAt: 2, lastActiveAt: 3,
      },
      state: 'idle',
      epoch: 'e1',
      latestSequence: 0,
      snapshotUrl: '/api/v1/sessions/s1/snapshot',
      runtime: { usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, costUsd: 0.5 } },
    }).success,
    true,
  );

  // 压缩后的未知上下文：tokens 与 percent 为 null，窗口已知。
  assert.equal(ContextUsageSchema.safeParse({ tokens: null, contextWindow: 8192, percent: null }).success, true);
  // 估算值可超过窗口：percent > 100 合法。
  assert.equal(ContextUsageSchema.safeParse({ tokens: 130000, contextWindow: 128000, percent: 101.6 }).success, true);
  // tokens 允许为 0（新会话实测值），但负数、非整数、0 窗口与额外字段一律拒绝。
  assert.equal(ContextUsageSchema.safeParse({ tokens: 0, contextWindow: 1, percent: 0 }).success, true);
  assert.equal(ContextUsageSchema.safeParse({ tokens: -1, contextWindow: 8192, percent: 0 }).success, false);
  assert.equal(ContextUsageSchema.safeParse({ tokens: 1.5, contextWindow: 8192, percent: 0 }).success, false);
  assert.equal(ContextUsageSchema.safeParse({ tokens: 1, contextWindow: 0, percent: 0 }).success, false);
  assert.equal(
    ContextUsageSchema.safeParse({ tokens: 1, contextWindow: 8192, percent: 0, raw: { secret: 'leak' } }).success,
    false,
  );

  const usage = { input: 1234, output: 567, cacheRead: 8, cacheWrite: 9, total: 1818, costUsd: 0.001234 };
  assert.equal(SessionUsageSchema.safeParse(usage).success, true);
  assert.equal(SessionUsageSchema.safeParse({ ...usage, input: -1 }).success, false);
  assert.equal(SessionUsageSchema.safeParse({ ...usage, output: 1.5 }).success, false);
  assert.equal(SessionUsageSchema.safeParse({ ...usage, costUsd: Number.NaN }).success, false);
  assert.equal(SessionUsageSchema.safeParse({ ...usage, costUsd: -0.1 }).success, false);
  assert.equal(SessionUsageSchema.safeParse({ ...usage, sessionId: 's1' }).success, false);
  assert.equal(SessionUsageSchema.safeParse({ input: 1, output: 2 }).success, false);

  // 引用维度同样严格：usage/context 内部字段非法时整体拒绝。
  assert.equal(
    AgentSetModelAckDataSchema.safeParse({ sessionId: 's1', runtime: { context: { tokens: -1, contextWindow: 1, percent: 0 } } }).success,
    false,
  );
  assert.equal(
    AgentSetModelAckDataSchema.safeParse({ sessionId: 's1', runtime: { context: { tokens: 1, contextWindow: 1, percent: 0 }, usage } }).success,
    true,
  );
});

test('终端命令信封：独立作用域，workspaceId 必填且不接受 sessionId', () => {
  const base = { protocolVersion: 1, requestId: 'r1', type: 'terminal.create', workspaceId: 'w1' };
  assert.equal(TerminalCommandEnvelopeSchema.safeParse(base).success, true);
  assert.equal(TerminalCommandEnvelopeSchema.safeParse({ ...base, terminalId: 't1' }).success, true);
  assert.equal(
    TerminalCommandEnvelopeSchema.safeParse({ ...base, payload: { cols: 80, rows: 24 } }).success,
    true,
  );
  // 终端命令不属于 Session 流：sessionId 必须被严格键拒绝。
  assert.deepEqual(firstPath(TerminalCommandEnvelopeSchema.safeParse({ ...base, sessionId: 's1' })), []);
  assert.deepEqual(firstPath(TerminalCommandEnvelopeSchema.safeParse({ ...base, extra: 1 })), []);
  assert.deepEqual(
    firstPath(TerminalCommandEnvelopeSchema.safeParse({ protocolVersion: 1, requestId: 'r1', type: 'terminal.list' })),
    ['workspaceId'],
  );
  assert.equal(TerminalCommandEnvelopeSchema.safeParse({ ...base, protocolVersion: 2 }).success, false);
  assert.equal(TerminalCommandEnvelopeSchema.safeParse({ ...base, workspaceId: 'w\u0000' }).success, false);
  assert.equal(TerminalCommandEnvelopeSchema.safeParse({ ...base, terminalId: '' }).success, false);
  assert.equal(TerminalCommandEnvelopeSchema.safeParse({ ...base, payload: [] }).success, false);
  assert.deepEqual([...TERMINAL_COMMAND_TYPES], [
    'terminal.create',
    'terminal.list',
    'terminal.attach',
    'terminal.input',
    'terminal.resize',
    'terminal.detach',
    'terminal.close',
  ]);
});

test('终端命令载荷：create/attach 可缺省，resize 有上下界，detach/close 不接受字段', () => {
  assert.equal(TerminalCreatePayloadSchema.safeParse(undefined).success, true);
  assert.equal(TerminalCreatePayloadSchema.safeParse(null).success, true);
  assert.equal(TerminalCreatePayloadSchema.safeParse({}).success, true);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: 80, rows: 24 }).success, true);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: MIN_TERMINAL_COLS, rows: MIN_TERMINAL_ROWS }).success, true);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: MAX_TERMINAL_COLS, rows: MAX_TERMINAL_ROWS }).success, true);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: MIN_TERMINAL_COLS - 1 }).success, false);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ rows: MIN_TERMINAL_ROWS - 1 }).success, false);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: MAX_TERMINAL_COLS + 1 }).success, false);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ rows: MAX_TERMINAL_ROWS + 1 }).success, false);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: 80.5 }).success, false);
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cols: '80' }).success, false);
  // 客户端不能借此指定工作目录、shell 或环境变量。
  assert.equal(TerminalCreatePayloadSchema.safeParse({ cwd: '/etc' }).success, false);

  assert.equal(TerminalListPayloadSchema.safeParse(undefined).success, true);
  assert.equal(TerminalListPayloadSchema.safeParse(null).success, true);
  assert.equal(TerminalListPayloadSchema.safeParse({}).success, true);
  assert.equal(TerminalListPayloadSchema.safeParse({ lastSequence: 1 }).success, false);

  assert.equal(TerminalAttachPayloadSchema.safeParse(undefined).success, true);
  assert.equal(TerminalAttachPayloadSchema.safeParse({}).success, true);
  assert.equal(TerminalAttachPayloadSchema.safeParse({ afterSequence: 0 }).success, true);
  assert.equal(TerminalAttachPayloadSchema.safeParse({ afterSequence: -1 }).success, false);
  assert.equal(TerminalAttachPayloadSchema.safeParse({ afterSequence: 1.5 }).success, false);
  assert.equal(TerminalAttachPayloadSchema.safeParse({ lastSequence: 0 }).success, false);

  assert.equal(TerminalInputPayloadSchema.safeParse({ data: 'ls\n' }).success, true);
  assert.equal(TerminalInputPayloadSchema.safeParse({ data: '' }).success, false);
  assert.equal(TerminalInputPayloadSchema.safeParse({ data: 1 }).success, false);
  assert.equal(TerminalInputPayloadSchema.safeParse({ data: 'ls', extra: 1 }).success, false);

  assert.equal(TerminalResizePayloadSchema.safeParse({ cols: 80, rows: 24 }).success, true);
  assert.equal(TerminalResizePayloadSchema.safeParse({ cols: 1, rows: 24 }).success, false);
  assert.equal(TerminalResizePayloadSchema.safeParse({ cols: 80, rows: MAX_TERMINAL_ROWS + 1 }).success, false);
  assert.equal(TerminalResizePayloadSchema.safeParse({ cols: 80 }).success, false);

  assert.equal(TerminalDetachPayloadSchema.safeParse(undefined).success, true);
  assert.equal(TerminalDetachPayloadSchema.safeParse(null).success, true);
  assert.equal(TerminalDetachPayloadSchema.safeParse({}).success, true);
  assert.equal(TerminalDetachPayloadSchema.safeParse({ terminalId: 't1' }).success, false);

  assert.equal(TerminalClosePayloadSchema.safeParse(undefined).success, true);
  assert.equal(TerminalClosePayloadSchema.safeParse(null).success, true);
  assert.equal(TerminalClosePayloadSchema.safeParse({}).success, true);
  assert.equal(TerminalClosePayloadSchema.safeParse({ force: true }).success, false);
});

test('终端输入：共享 schema 只校验字符串，UTF-8 字节上限由服务端复核', () => {
  // 单条超过 16 KiB 的命令 schema 仍通过：字符数上限不能代替 Buffer.byteLength。
  const ascii = 'a'.repeat(MAX_TERMINAL_INPUT_BYTES + 1);
  assert.equal(Buffer.byteLength(ascii, 'utf8') > MAX_TERMINAL_INPUT_BYTES, true);
  assert.equal(TerminalInputPayloadSchema.safeParse({ data: ascii }).success, true);
  // 字符数低于上限但字节数超限：同样必须由服务端按字节拒绝。
  const multibyte = '中'.repeat(MAX_TERMINAL_INPUT_BYTES / 2);
  assert.equal(multibyte.length < MAX_TERMINAL_INPUT_BYTES, true);
  assert.equal(Buffer.byteLength(multibyte, 'utf8') > MAX_TERMINAL_INPUT_BYTES, true);
  assert.equal(TerminalInputPayloadSchema.safeParse({ data: multibyte }).success, true);
});

test('终端 descriptor 与命令 ACK：严格键与状态取值', () => {
  const descriptor = {
    terminalId: 't1',
    workspaceId: 'w1',
    createdAt: 1,
    cols: 80,
    rows: 24,
    status: 'running',
    exitCode: null,
    signal: null,
  };
  assert.equal(TerminalDescriptorSchema.safeParse(descriptor).success, true);
  assert.equal(TerminalDescriptorSchema.safeParse({ ...descriptor, status: 'exited', exitCode: 0 }).success, true);
  assert.equal(
    TerminalDescriptorSchema.safeParse({ ...descriptor, status: 'exited', exitCode: null, signal: 'SIGTERM' })
      .success,
    true,
  );
  assert.equal(TerminalDescriptorSchema.safeParse({ ...descriptor, status: 'paused' }).success, false);
  assert.equal(TerminalDescriptorSchema.safeParse({ ...descriptor, cols: MAX_TERMINAL_COLS + 1 }).success, false);
  assert.equal(TerminalDescriptorSchema.safeParse({ ...descriptor, exitCode: '0' }).success, false);
  assert.equal(TerminalDescriptorSchema.safeParse({ ...descriptor, signal: '' }).success, false);
  assert.equal(TerminalDescriptorSchema.safeParse({ ...descriptor, pid: 1234 }).success, false);
  assert.deepEqual([...TerminalStatusSchema.options], ['running', 'exited']);

  assert.equal(TerminalListAckDataSchema.safeParse({ terminals: [descriptor] }).success, true);
  assert.equal(TerminalListAckDataSchema.safeParse({ terminals: [] }).success, true);
  assert.equal(TerminalListAckDataSchema.safeParse({}).success, false);
  assert.equal(TerminalListAckDataSchema.safeParse({ terminals: [descriptor], extra: 1 }).success, false);

  assert.equal(TerminalCreateAckDataSchema.safeParse({ descriptor, latestSequence: 0 }).success, true);
  assert.equal(TerminalCreateAckDataSchema.safeParse({ descriptor, latestSequence: -1 }).success, false);
  assert.equal(TerminalCreateAckDataSchema.safeParse({ descriptor }).success, false);
  assert.equal(TerminalAttachAckDataSchema.safeParse({ descriptor, latestSequence: 0 }).success, true);
  assert.equal(TerminalAttachAckDataSchema.safeParse({ descriptor, latestSequence: 0, mode: 'replay' }).success, false);

  assert.equal(TerminalInputAckDataSchema.safeParse({ terminalId: 't1', bytes: 3 }).success, true);
  assert.equal(TerminalInputAckDataSchema.safeParse({ terminalId: 't1', bytes: -1 }).success, false);
  assert.equal(TerminalInputAckDataSchema.safeParse({ bytes: 3 }).success, false);

  assert.equal(TerminalResizeAckDataSchema.safeParse({ terminalId: 't1', cols: 80, rows: 24 }).success, true);
  assert.equal(TerminalResizeAckDataSchema.safeParse({ terminalId: 't1', cols: 1, rows: 24 }).success, false);

  assert.equal(TerminalDetachAckDataSchema.safeParse({ terminalId: 't1', detached: true }).success, true);
  assert.equal(TerminalDetachAckDataSchema.safeParse({ terminalId: 't1', detached: false }).success, false);

  assert.equal(TerminalCloseAckDataSchema.safeParse({ terminalId: 't1', closed: true }).success, true);
  assert.equal(TerminalCloseAckDataSchema.safeParse({ terminalId: 't1', closed: false }).success, false);
});

test('终端事件：独立信封带 workspaceId 与 terminalId，三种载荷严格', () => {
  const event = {
    protocolVersion: 1,
    eventId: 'e1',
    type: 'terminal.output',
    timestamp: 1,
    sequence: 1,
    machineId: 'm1',
    workspaceId: 'w1',
    terminalId: 't1',
    payload: { data: 'hi' },
  };
  assert.equal(TerminalEventEnvelopeSchema.safeParse(event).success, true);
  assert.equal(TerminalEventEnvelopeSchema.safeParse({ ...event, type: 'terminal.exit' }).success, true);
  assert.deepEqual(
    firstPath(TerminalEventEnvelopeSchema.safeParse({ ...event, terminalId: undefined })),
    ['terminalId'],
  );
  assert.deepEqual(firstPath(TerminalEventEnvelopeSchema.safeParse({ ...event, workspaceId: undefined })), [
    'workspaceId',
  ]);
  assert.equal(TerminalEventEnvelopeSchema.safeParse({ ...event, sessionId: 's1' }).success, false);
  assert.equal(TerminalEventEnvelopeSchema.safeParse({ ...event, sequence: -1 }).success, false);
  assert.equal(TerminalEventEnvelopeSchema.safeParse({ ...event, protocolVersion: 2 }).success, false);
  assert.deepEqual([...TERMINAL_EVENT_TYPES], ['terminal.output', 'terminal.exit', 'terminal.gap']);

  assert.equal(TerminalOutputPayloadSchema.safeParse({ data: 'hi' }).success, true);
  assert.equal(TerminalOutputPayloadSchema.safeParse({ data: '' }).success, false);
  assert.equal(TerminalOutputPayloadSchema.safeParse({ data: 'hi', cursor: 1 }).success, false);

  assert.equal(TerminalExitPayloadSchema.safeParse({ exitCode: 0, signal: null }).success, true);
  assert.equal(TerminalExitPayloadSchema.safeParse({ exitCode: null, signal: 'SIGTERM' }).success, true);
  assert.equal(TerminalExitPayloadSchema.safeParse({ exitCode: '0', signal: null }).success, false);
  assert.equal(TerminalExitPayloadSchema.safeParse({ exitCode: 0 }).success, false);

  assert.equal(TerminalGapPayloadSchema.safeParse({ firstAvailableSequence: 0 }).success, true);
  assert.equal(TerminalGapPayloadSchema.safeParse({ firstAvailableSequence: -1 }).success, false);
  assert.equal(TerminalGapPayloadSchema.safeParse({ firstAvailableSequence: 0, gap: 1 }).success, false);
});

test('终端配额与字节常数', () => {
  assert.equal(MAX_TERMINALS_PER_WORKSPACE, 4);
  assert.equal(MAX_TERMINALS, 32);
  assert.equal(MAX_TERMINAL_INPUT_BYTES, 16 * 1024);
  assert.equal(MAX_TERMINAL_OUTPUT_CHUNK_BYTES, 16 * 1024);
  assert.equal(TERMINAL_REPLAY_BYTES, 256 * 1024);
  assert.equal(MIN_TERMINAL_COLS, 2);
  assert.equal(MIN_TERMINAL_ROWS, 2);
  assert.equal(MAX_TERMINAL_COLS, 500);
  assert.equal(MAX_TERMINAL_ROWS, 300);
});

/** 合法的 UUID v4 固定值，避免每次断言依赖随机数。 */
const UI_REQUEST_ID = '2f1c9f7e-8a4b-4c3d-9e2f-1a0b3c4d5e6f';

test('扩展 UI 请求：四种方法判别式、严格键与字段边界', () => {
  const select = {
    type: 'extension_ui_request',
    requestId: UI_REQUEST_ID,
    method: 'select',
    title: 'Pick one',
    options: ['a', 'b'],
  };
  const confirm = {
    type: 'extension_ui_request',
    requestId: UI_REQUEST_ID,
    method: 'confirm',
    title: 'Continue?',
    message: 'line1\nline2\tend',
  };
  const input = {
    type: 'extension_ui_request',
    requestId: UI_REQUEST_ID,
    method: 'input',
    title: 'Name',
    placeholder: 'type here',
  };
  const editor = {
    type: 'extension_ui_request',
    requestId: UI_REQUEST_ID,
    method: 'editor',
    title: 'Edit',
    prefill: 'a\nb\tc',
  };
  for (const request of [select, confirm, input, editor]) {
    assert.equal(ExtensionUiRequestSchema.safeParse(request).success, true, request.method);
    assert.equal(
      ExtensionUiRequestSchema.safeParse({ ...request, extra: 1 }).success,
      false,
      `unknown key: ${request.method}`,
    );
  }

  // 判别式必须与 type、字段集合同时成立。
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, method: 'notify' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, type: 'extension_ui_notify' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...confirm, options: ['a'] }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, message: 'x' }).success, false);
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ type: 'extension_ui_request', requestId: UI_REQUEST_ID, method: 'confirm', title: 'x' })
      .success,
    false,
  );
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, requestId: 'not-a-uuid' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, requestId: '' }).success, false);

  // 单行字段拒绝控制字符（含换行与制表符）；多行字段保留 \n 与 \t。
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, title: 'a\u0000b' }).success, false);
  // C1 同样拒绝；非控制字符（NBSP）保留。
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, title: 'a\u009fb' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, title: 'a\u00a0b' }).success, true);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, title: 'a\nb' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...input, placeholder: 'a\tb' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...confirm, message: 'a\u0007b' }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...editor, prefill: 'a\u0000b' }).success, false);

  // 边界：标题、消息、选项、prefill。
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...select, title: 't'.repeat(MAX_EXTENSION_UI_TITLE_LENGTH) }).success,
    true,
  );
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...select, title: 't'.repeat(MAX_EXTENSION_UI_TITLE_LENGTH + 1) }).success,
    false,
  );
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...confirm, message: 'm'.repeat(MAX_EXTENSION_UI_MESSAGE_LENGTH) }).success,
    true,
  );
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...confirm, message: 'm'.repeat(MAX_EXTENSION_UI_MESSAGE_LENGTH + 1) }).success,
    false,
  );
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...select, options: ['o'.repeat(MAX_EXTENSION_UI_OPTION_LENGTH)] }).success,
    true,
  );
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...select, options: ['o'.repeat(MAX_EXTENSION_UI_OPTION_LENGTH + 1)] }).success,
    false,
  );
  const maxOptions = Array.from({ length: MAX_EXTENSION_UI_OPTIONS }, (_, index) => `o${index}`);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, options: maxOptions }).success, true);
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...select, options: [...maxOptions, 'extra'] }).success,
    false,
  );
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, options: [] }).success, false);
  assert.equal(ExtensionUiRequestSchema.safeParse({ ...select, options: 'a' }).success, false);
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...editor, prefill: 'p'.repeat(MAX_EXTENSION_UI_PREFILL_LENGTH) }).success,
    true,
  );
  assert.equal(
    ExtensionUiRequestSchema.safeParse({ ...editor, prefill: 'p'.repeat(MAX_EXTENSION_UI_PREFILL_LENGTH + 1) }).success,
    false,
  );
});

test('扩展 UI 通知与结束：类型白名单、结束原因与严格键', () => {
  const notify = {
    type: 'extension_ui_notify',
    requestId: UI_REQUEST_ID,
    method: 'notify',
    message: 'multi\nline\ttext',
    notifyType: 'info',
  };
  assert.equal(ExtensionUiNotifySchema.safeParse(notify).success, true);
  for (const notifyType of ['warning', 'error']) {
    assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, notifyType }).success, true, notifyType);
  }
  assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, notifyType: 'debug' }).success, false);
  assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, method: 'select' }).success, false);
  assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, extra: 1 }).success, false);
  assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, requestId: 'bad' }).success, false);
  assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, message: 'a\u0000b' }).success, false);
  assert.equal(ExtensionUiNotifySchema.safeParse({ ...notify, message: 'm'.repeat(4001) }).success, false);

  const settled = {
    type: 'extension_ui_settled',
    requestId: UI_REQUEST_ID,
    method: 'select',
    reason: 'answered',
  };
  assert.equal(ExtensionUiSettledSchema.safeParse(settled).success, true);
  for (const method of ['select', 'confirm', 'input', 'editor']) {
    for (const reason of ['answered', 'cancelled', 'timeout', 'closed', 'superseded']) {
      assert.equal(ExtensionUiSettledSchema.safeParse({ ...settled, method, reason }).success, true, `${method}/${reason}`);
    }
  }
  assert.equal(ExtensionUiSettledSchema.safeParse({ ...settled, method: 'notify' }).success, false);
  assert.equal(ExtensionUiSettledSchema.safeParse({ ...settled, reason: 'rejected' }).success, false);
  assert.equal(ExtensionUiSettledSchema.safeParse({ ...settled, value: 'leak' }).success, false);
  assert.equal(ExtensionUiSettledSchema.safeParse({ ...settled, requestId: 'bad' }).success, false);
});

test('扩展 UI 响应：按方法区分值形状，取消用 null，confirm 用布尔', () => {
  const base = { type: 'extension_ui_response', requestId: UI_REQUEST_ID };
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'select', value: 'a' }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'select', value: null }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'select', value: 1 }).success, false);
  assert.equal(
    ExtensionUiResponseSchema.safeParse({ ...base, method: 'select', value: 'o'.repeat(MAX_EXTENSION_UI_OPTION_LENGTH + 1) })
      .success,
    false,
  );
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'select', value: 'a\nb' }).success, false);

  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'confirm', confirmed: true }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'confirm', confirmed: false }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'confirm', confirmed: 'true' }).success, false);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'confirm', value: null }).success, false);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'confirm' }).success, false);

  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'input', value: 'hi' }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'input', value: null }).success, true);
  assert.equal(
    ExtensionUiResponseSchema.safeParse({ ...base, method: 'input', value: 'v'.repeat(MAX_EXTENSION_UI_VALUE_LENGTH) }).success,
    true,
  );
  assert.equal(
    ExtensionUiResponseSchema.safeParse({ ...base, method: 'input', value: 'v'.repeat(MAX_EXTENSION_UI_VALUE_LENGTH + 1) })
      .success,
    false,
  );
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'input', value: 'a\u0000b' }).success, false);

  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'editor', value: 'a\nb\tc' }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'editor', value: null }).success, true);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'editor', value: 'a\u0007b' }).success, false);
  assert.equal(
    ExtensionUiResponseSchema.safeParse({ ...base, method: 'editor', value: 'v'.repeat(MAX_EXTENSION_UI_VALUE_LENGTH + 1) })
      .success,
    false,
  );

  // 响应不允许夹带额外字段，也不接受非交互方法。
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'select', value: 'a', extra: 1 }).success, false);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, method: 'notify', message: 'x' }).success, false);
  assert.equal(ExtensionUiResponseSchema.safeParse({ ...base, requestId: 'bad', method: 'input', value: null }).success, false);
});

test('流订阅确认：扩展 UI 快照可选，旧服务端缺省仍通过', () => {
  const ack = { sessionId: 's1', mode: 'live', epoch: 'e1', latestSequence: 0 };
  assert.equal(StreamAckDataSchema.safeParse(ack).success, true);
  // 旧服务端不带 extensionUi：缺省不补 null，客户端保持 unknown。
  assert.equal('extensionUi' in StreamAckDataSchema.parse(ack), false);
  assert.equal(StreamAckDataSchema.safeParse({ ...ack, extensionUi: null }).success, true);
  assert.equal(
    StreamAckDataSchema.safeParse({
      ...ack,
      extensionUi: {
        type: 'extension_ui_request',
        requestId: UI_REQUEST_ID,
        method: 'confirm',
        title: 'Continue?',
        message: 'ok',
      },
    }).success,
    true,
  );
  assert.equal(
    StreamAckDataSchema.safeParse({
      ...ack,
      extensionUi: { type: 'extension_ui_request', requestId: 'bad', method: 'input', title: 'x', placeholder: '' },
    }).success,
    false,
  );
  // notify 与 settled 不是待答请求，不能出现在快照位。
  assert.equal(
    StreamAckDataSchema.safeParse({
      ...ack,
      extensionUi: { type: 'extension_ui_notify', requestId: UI_REQUEST_ID, method: 'notify', message: 'x', notifyType: 'info' },
    }).success,
    false,
  );
  assert.equal(StreamAckDataSchema.safeParse({ ...ack, extra: 1 }).success, false);
  assert.equal(StreamAckDataSchema.safeParse({ ...ack, extensionUi: { ...ack, extra: 1 } }).success, false);
});

test('扩展 UI 常量与事件、命令名', () => {
  assert.equal(MAX_EXTENSION_UI_TITLE_LENGTH, 200);
  assert.equal(MAX_EXTENSION_UI_MESSAGE_LENGTH, 4000);
  assert.equal(MAX_EXTENSION_UI_OPTION_LENGTH, 200);
  assert.equal(MAX_EXTENSION_UI_OPTIONS, 50);
  assert.equal(MAX_EXTENSION_UI_PREFILL_LENGTH, 16000);
  assert.equal(MAX_EXTENSION_UI_VALUE_LENGTH, 16000);
  assert.deepEqual([...EXTENSION_UI_EVENT_TYPES], [
    'extension.uiRequest',
    'extension.uiNotify',
    'extension.uiSettled',
  ]);
  assert.equal([...COMMAND_TYPES].includes('extension.uiRespond'), true);
});
