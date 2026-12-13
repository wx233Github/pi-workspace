import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'vitest';
import {
  createSessionFile, forkSessionFile, openSessionFile, readForkEntryPoints, SessionFileError,
} from '../src/adapters/pi/session-files.ts';

const MISSING_ID = '01a2640f-c3d2-760e-a97b-f5889454e031';

function workspace(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-session-files-'));
  t.onTestFinished(() => {
    assert.equal(realpathSync(dir), dir);
    rmSync(dir, { recursive: true });
  });
  return { dir, privateDir: join(dir, 'sessions'), cwd: dir };
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SessionFileError, `期望 SessionFileError，实际 ${error?.constructor?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

const user = (text, timestamp = 1) => ({ role: 'user', content: text, timestamp });
const assistant = (text, timestamp = 2) => ({ role: 'assistant', content: text, timestamp });
const toolResult = (text, timestamp = 3) => ({
  role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', isError: false, timestamp,
  content: [{ type: 'text', text }],
});

/** 记录 fork 前源文件的身份与内容，供「源不被修改」断言复用。 */
function snapshotSource(sessionFile) {
  const info = statSync(sessionFile);
  return { bytes: readFileSync(sessionFile), mtimeMs: info.mtimeMs, ino: info.ino, size: info.size };
}

function assertSourceUntouched(sessionFile, before) {
  const info = statSync(sessionFile);
  assert.equal(info.mtimeMs, before.mtimeMs);
  assert.equal(info.ino, before.ino);
  assert.equal(info.size, before.size);
  assert.deepEqual(readFileSync(sessionFile), before.bytes);
}

test('创建会话文件由 SDK 写入头部，并可在新进程恢复', async (t) => {
  const { privateDir, cwd } = workspace(t);

  const created = await createSessionFile({ privateDir, cwd, fileName: 'session.jsonl' });
  assert.equal(basename(created.sessionFile), 'session.jsonl');
  assert.ok(existsSync(created.sessionFile));
  const header = created.manager.getHeader();
  assert.equal(header?.type, 'session');
  assert.equal(header?.id, created.sessionId);
  assert.equal(header?.cwd, cwd);
  assert.match(readFileSync(created.sessionFile, 'utf8'), /"type":"session"/);

  const message = { role: 'user', content: 'recover-probe', timestamp: 1 };
  created.manager.appendMessage(message);

  const adapterUrl = new URL('../src/adapters/pi/session-files.ts', import.meta.url).href;
  const stored = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { openSessionFile } = await import(process.argv[1]);
    const { manager } = await openSessionFile(JSON.parse(process.argv[2]));
    console.log(JSON.stringify(manager.buildSessionContext().messages));
  `, adapterUrl, JSON.stringify({
    privateDir,
    cwd,
    sessionId: created.sessionId,
    sessionFile: created.sessionFile,
  })], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual(JSON.parse(stored), [message]);
});

test('缺失文件被拒绝且不创建替换文件', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const sessionFile = join(privateDir, 'missing.jsonl');
  await createSessionFile({ privateDir, cwd, fileName: 'seed.jsonl' });

  await rejectsWith(openSessionFile({ privateDir, cwd, sessionId: MISSING_ID, sessionFile }), 'MISSING');
  assert.equal(existsSync(sessionFile), false);
});

test('零字节文件被拒绝且保持零字节', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const sessionFile = join(privateDir, 'empty.jsonl');
  await createSessionFile({ privateDir, cwd, fileName: 'seed.jsonl' });
  writeFileSync(sessionFile, '');

  await rejectsWith(openSessionFile({ privateDir, cwd, sessionId: MISSING_ID, sessionFile }), 'EMPTY');
  assert.equal(readFileSync(sessionFile).length, 0);
});

test('会话 ID 或 cwd 不匹配时拒绝且文件不变', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const created = await createSessionFile({ privateDir, cwd });
  const before = readFileSync(created.sessionFile);

  await rejectsWith(openSessionFile({
    privateDir, cwd, sessionId: MISSING_ID, sessionFile: created.sessionFile,
  }), 'IDENTITY_MISMATCH');

  await rejectsWith(openSessionFile({
    privateDir, cwd: join(cwd, 'other'), sessionId: created.sessionId, sessionFile: created.sessionFile,
  }), 'IDENTITY_MISMATCH');

  assert.deepEqual(readFileSync(created.sessionFile), before);
});

test('非法头部被拒绝且文件不变', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const sessionFile = join(privateDir, 'garbage.jsonl');
  await createSessionFile({ privateDir, cwd, fileName: 'seed.jsonl' });
  writeFileSync(sessionFile, 'not-json\n');
  const before = readFileSync(sessionFile);

  await rejectsWith(openSessionFile({ privateDir, cwd, sessionId: MISSING_ID, sessionFile }), 'INVALID');
  assert.deepEqual(readFileSync(sessionFile), before);
});

test('符号链接与越界路径被拒绝', async (t) => {
  const { dir, privateDir, cwd } = workspace(t);
  const created = await createSessionFile({ privateDir, cwd, fileName: 'real.jsonl' });
  const before = readFileSync(created.sessionFile);

  const link = join(privateDir, 'link.jsonl');
  symlinkSync(created.sessionFile, link);
  await rejectsWith(openSessionFile({
    privateDir, cwd, sessionId: created.sessionId, sessionFile: link,
  }), 'NOT_REGULAR');

  const outside = join(dir, 'outside.jsonl');
  writeFileSync(outside, before);
  await rejectsWith(openSessionFile({
    privateDir, cwd, sessionId: created.sessionId, sessionFile: outside,
  }), 'INVALID_OPTIONS');

  await rejectsWith(openSessionFile({
    privateDir, cwd, sessionId: created.sessionId,
    sessionFile: join(privateDir, '..', 'escape.jsonl'),
  }), 'INVALID_OPTIONS');

  assert.deepEqual(readFileSync(created.sessionFile), before);
});

test('重复创建同名文件被拒绝且原文件不变', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const created = await createSessionFile({ privateDir, cwd, fileName: 'fixed.jsonl' });
  const before = readFileSync(created.sessionFile);

  await rejectsWith(createSessionFile({ privateDir, cwd, fileName: 'fixed.jsonl' }), 'ALREADY_EXISTS');
  assert.deepEqual(readFileSync(created.sessionFile), before);
});

test('头部字段类型不符时被 schema 拒绝且文件不变', async (t) => {
  const { privateDir, cwd } = workspace(t);
  // 用 SDK 正常写入一条合法头部，再整行替换成「type 合法但 cwd 不是字符串」的头部。
  const created = await createSessionFile({ privateDir, cwd, fileName: 'typed.jsonl' });
  const bad = join(privateDir, 'typed.jsonl');
  writeFileSync(bad, `${JSON.stringify({ type: 'session', id: created.sessionId, cwd: 42 })}\n`);
  const before = readFileSync(bad);

  await rejectsWith(openSessionFile({
    privateDir, cwd, sessionId: created.sessionId, sessionFile: bad,
  }), 'INVALID');
  assert.deepEqual(readFileSync(bad), before);
});

test('整会话 fork 产生独立新会话，源文件与源 manager 均不变', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const { manager } = await createSessionFile({ privateDir, cwd, fileName: 'source.jsonl' });
  manager.appendMessage(user('第一问'));
  manager.appendMessage(assistant('第一答'));
  manager.appendMessage(toolResult('工具输出'));
  manager.appendMessage(user('第二问'));
  const sourceFile = manager.getSessionFile();
  const sourceId = manager.getSessionId();
  const before = snapshotSource(sourceFile);

  const source = await openSessionFile({ privateDir, cwd, sessionId: sourceId, sessionFile: sourceFile });
  const managerState = {
    sessionId: source.manager.getSessionId(),
    sessionFile: source.manager.getSessionFile(),
    leafId: source.manager.getLeafId(),
    entryCount: source.manager.getEntryCount(),
  };

  const forked = await forkSessionFile({ privateDir, cwd, sessionId: sourceId, sessionFile: sourceFile });

  assert.notEqual(forked.sessionId, sourceId);
  assert.notEqual(forked.sessionFile, sourceFile);
  assert.equal(dirname(forked.sessionFile), realpathSync(privateDir));
  assert.match(basename(forked.sessionFile), /\.jsonl$/);
  assert.equal(statSync(forked.sessionFile).mode & 0o777, 0o600);
  const header = forked.manager.getHeader();
  assert.equal(header?.type, 'session');
  assert.equal(header?.id, forked.sessionId);
  assert.equal(header?.cwd, cwd);
  assert.equal(header?.parentSession, sourceFile);
  assert.deepEqual(
    forked.manager.buildSessionContext().messages,
    source.manager.buildSessionContext().messages,
  );

  assertSourceUntouched(sourceFile, before);
  assert.deepEqual({
    sessionId: source.manager.getSessionId(),
    sessionFile: source.manager.getSessionFile(),
    leafId: source.manager.getLeafId(),
    entryCount: source.manager.getEntryCount(),
  }, managerState);
  // staging 目录必须在成功后清理干净，私有目录里只剩源文件与 fork 结果。
  assert.deepEqual(readdirSync(privateDir).filter((name) => name.startsWith('.fork-')), []);
});

test('指定 entryId 只复制该消息及其祖先路径，源文件不变', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const { manager } = await createSessionFile({ privateDir, cwd, fileName: 'branch-source.jsonl' });
  const firstQuestion = manager.appendMessage(user('问一', 1));
  const firstAnswer = manager.appendMessage(assistant('答一', 2));
  manager.appendMessage(user('问二', 3));
  manager.appendMessage(assistant('答二', 4));
  const sourceFile = manager.getSessionFile();
  const sourceId = manager.getSessionId();
  const before = snapshotSource(sourceFile);

  const forked = await forkSessionFile({
    privateDir, cwd, sessionId: sourceId, sessionFile: sourceFile, entryId: firstAnswer,
  });

  assert.notEqual(forked.sessionId, sourceId);
  assert.equal(dirname(forked.sessionFile), realpathSync(privateDir));
  assert.equal(statSync(forked.sessionFile).mode & 0o777, 0o600);
  assert.equal(forked.manager.getHeader()?.parentSession, sourceFile);
  assert.deepEqual(
    forked.manager.buildSessionContext().messages.map((message) => `${message.role}:${message.content}`),
    ['user:问一', 'assistant:答一'],
  );
  assert.deepEqual(forked.manager.getBranch().map((entry) => entry.id), [firstQuestion, firstAnswer]);

  assertSourceUntouched(sourceFile, before);
  // 源文件仍可完整列出 4 条入口，说明 createBranchedSession 未改写源会话。
  const points = await readForkEntryPoints({ privateDir, cwd, sessionId: sourceId, sessionFile: sourceFile });
  assert.deepEqual(points.map((point) => point.preview), ['问一', '答一', '问二', '答二']);
});

test('空源（仅头部）整会话 fork 也落盘为合法会话', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const created = await createSessionFile({ privateDir, cwd, fileName: 'empty-source.jsonl' });

  const forked = await forkSessionFile({
    privateDir, cwd, sessionId: created.sessionId, sessionFile: created.sessionFile,
  });

  assert.notEqual(forked.sessionId, created.sessionId);
  assert.ok(existsSync(forked.sessionFile));
  const lines = readFileSync(forked.sessionFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const header = JSON.parse(lines[0]);
  assert.equal(header.type, 'session');
  assert.equal(header.id, forked.sessionId);
  assert.equal(header.cwd, cwd);
  assert.equal(statSync(forked.sessionFile).mode & 0o777, 0o600);
  assert.deepEqual(forked.manager.buildSessionContext().messages, []);

  const reopened = await openSessionFile({
    privateDir, cwd, sessionId: forked.sessionId, sessionFile: forked.sessionFile,
  });
  assert.equal(reopened.manager.getEntryCount(), 0);
});

test('分支入口点只含 user/assistant 文本预览，不含工具结果与原对象', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const { manager } = await createSessionFile({ privateDir, cwd, fileName: 'points.jsonl' });
  const withImage = manager.appendMessage({
    role: 'user',
    content: [
      { type: 'text', text: '  多\n行\t文本  ' },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } },
    ],
    timestamp: 10,
  });
  manager.appendMessage(toolResult('秘密工具输出', 11));
  const answer = manager.appendMessage(assistant('答', 12));
  const longText = 'x'.repeat(500);
  const long = manager.appendMessage(user(longText, 13));
  // 纯空白消息没有可展示文本，不能作为 fork 入口。
  const blank = manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '  \n ' }], timestamp: 14 });

  const options = { privateDir, cwd, sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() };
  const points = await readForkEntryPoints(options);

  assert.deepEqual(points.map((point) => point.entryId), [withImage, answer, long]);
  assert.deepEqual(points.map((point) => point.role), ['user', 'assistant', 'user']);
  assert.equal(points[0].preview, '多 行 文本');
  assert.equal(points[0].timestamp, 10);
  assert.deepEqual(Object.keys(points[0]).sort(), ['entryId', 'preview', 'role', 'timestamp']);
  assert.equal(points[2].preview, longText.slice(0, 200));
  assert.equal(points[2].preview.length, 200);
  await rejectsWith(forkSessionFile({ ...options, entryId: blank }), 'INVALID_ENTRY');
});

test('分支入口点按当前分支从旧到新，超限只取最近 200 项', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const { manager } = await createSessionFile({ privateDir, cwd, fileName: 'many.jsonl' });
  const ids = [];
  for (let index = 0; index < 205; index += 1) {
    ids.push(manager.appendMessage(user(`m${index}`, index)));
  }

  const options = { privateDir, cwd, sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() };
  const points = await readForkEntryPoints(options);

  assert.equal(points.length, 200);
  assert.equal(points[0].entryId, ids[5]);
  assert.equal(points.at(-1).entryId, ids.at(-1));
  assert.equal(points[0].preview, 'm5');
  assert.equal(points.at(-1).preview, 'm204');

  // 窗口外的首条仍可用合法 entryId 直接 fork（不受列表截断影响）。
  const forked = await forkSessionFile({ ...options, entryId: ids[0] });
  assert.deepEqual(forked.manager.buildSessionContext().messages.map((message) => message.content), ['m0']);
});

test('不在当前分支的入口按不存在处理，列表只含当前分支', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const { manager } = await createSessionFile({ privateDir, cwd, fileName: 'off-branch.jsonl' });
  const first = manager.appendMessage(user('首问', 1));
  const abandoned = manager.appendMessage(assistant('废弃回答', 2));
  manager.appendMessage(user('废弃追问', 3));
  manager.branch(first);
  const current = manager.appendMessage(user('新分支', 4));
  const options = { privateDir, cwd, sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() };
  const before = readdirSync(privateDir).sort();

  const points = await readForkEntryPoints(options);
  assert.deepEqual(points.map((point) => point.entryId), [first, current]);
  assert.deepEqual(points.map((point) => point.preview), ['首问', '新分支']);

  await rejectsWith(forkSessionFile({ ...options, entryId: abandoned }), 'ENTRY_NOT_FOUND');
  assert.deepEqual(readdirSync(privateDir).sort(), before);
});

test('无效或不存在的 entryId 被拒绝且不产生新文件', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const { manager } = await createSessionFile({ privateDir, cwd, fileName: 'reject.jsonl' });
  manager.appendMessage(user('问', 1));
  const toolEntry = manager.appendMessage(toolResult('工具输出', 2));
  manager.appendMessage(assistant('答', 3));
  const options = { privateDir, cwd, sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() };
  const before = readdirSync(privateDir).sort();

  await rejectsWith(forkSessionFile({ ...options, entryId: '' }), 'INVALID_ENTRY');
  await rejectsWith(forkSessionFile({ ...options, entryId: 42 }), 'INVALID_ENTRY');
  await rejectsWith(forkSessionFile({ ...options, entryId: 'x'.repeat(201) }), 'INVALID_ENTRY');
  await rejectsWith(forkSessionFile({ ...options, entryId: 'bad\u0000id' }), 'INVALID_ENTRY');
  await rejectsWith(forkSessionFile({ ...options, entryId: 'does-not-exist' }), 'ENTRY_NOT_FOUND');
  await rejectsWith(forkSessionFile({ ...options, entryId: toolEntry }), 'INVALID_ENTRY');

  assert.deepEqual(readdirSync(privateDir).sort(), before);
  assert.deepEqual(readdirSync(privateDir).filter((name) => name.startsWith('.fork-')), []);
});

test('源会话身份不匹配或缺失时拒绝 fork 且不产生新文件', async (t) => {
  const { privateDir, cwd } = workspace(t);
  const created = await createSessionFile({ privateDir, cwd, fileName: 'identity.jsonl' });
  created.manager.appendMessage(user('问', 1));
  const before = readdirSync(privateDir).sort();
  const source = { privateDir, cwd, sessionId: created.sessionId, sessionFile: created.sessionFile };

  await rejectsWith(forkSessionFile({ ...source, sessionId: MISSING_ID }), 'IDENTITY_MISMATCH');
  await rejectsWith(forkSessionFile({ ...source, cwd: join(cwd, 'other') }), 'IDENTITY_MISMATCH');
  await rejectsWith(forkSessionFile({ ...source, sessionFile: join(privateDir, 'missing.jsonl') }), 'MISSING');

  assert.deepEqual(readdirSync(privateDir).sort(), before);
});
