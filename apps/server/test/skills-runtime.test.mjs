import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { createTextSession } from '../src/adapters/pi/text-session.ts';

/**
 * P4 Skills 运行时：只用真实 SDK + 本地假 Provider 验证应用自有技能根的效果。
 *
 * 断言全部来自需求：显式 skillsDir 存在且含有效技能时才启用；技能进入真实系统提示；
 * 模型能通过运行时注册的 read 工具读到技能文件；不发现 workspace/.pi 或个人目录技能；
 * 经符号链接逃出技能根的条目被跳过；未配置或空技能根时不产生任何工具与提示变化。
 */

function temporaryDirectory(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'pi-workspace-skills-'));
  t.onTestFinished(() => {
    assert.equal(dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true });
  });
  return dir;
}

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** 单块 tool_call 增量：让真实 SDK 在 assistant 消息里生成一个工具调用。 */
function toolCallChunk({ id, name, args }) {
  return `data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{
      index: 0,
      delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] },
      finish_reason: null,
    }],
  })}\n\n`;
}

async function readBody(req) {
  let body = '';
  for await (const part of req) body += part;
  return body;
}

/** 起一个本地 SSE 模型服务，返回隔离的模型运行时与选中模型。 */
async function startProbeModel(t, handler) {
  const dir = temporaryDirectory(t);
  const server = createServer(handler);
  t.onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const authPath = join(dir, 'auth.json');
  const modelsPath = join(dir, 'models.json');
  writeFileSync(authPath, '{}');
  writeFileSync(modelsPath, JSON.stringify({ providers: { probe: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    api: 'openai-completions', apiKey: 'test-placeholder',
    models: [{ id: 'probe', name: 'Probe', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
  } } }));
  const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
  const model = modelRuntime.getModel('probe', 'probe');
  assert.ok(model);
  return { dir, modelRuntime, model };
}

/** 收集一次 provider 请求里 system 消息的文本。 */
function systemText(request) {
  return (request.messages ?? [])
    .filter(({ role }) => role === 'system')
    .map(({ content }) => (typeof content === 'string'
      ? content
      : content.filter((block) => block.type === 'text').map((block) => block.text).join('')))
    .join('\n');
}

/** 收集一次 provider 请求里工具结果的文本。 */
function toolResultTexts(request) {
  return (request.messages ?? [])
    .filter(({ role }) => role === 'tool')
    .map(({ content }) => (typeof content === 'string'
      ? content
      : content.filter((block) => block.type === 'text').map((block) => block.text).join('')));
}

/** 声明给模型的工具名列表。 */
function declaredToolNames(request) {
  return (request.tools ?? []).map((tool) => tool.function?.name);
}

/** 写入一个技能目录：SKILL.md 带 frontmatter，正文用给定标记便于断言真实读取结果。 */
function writeSkill(skillsDir, name, body) {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} test skill\n---\n\n${body}\n`);
  return dir;
}

/** 应用自有技能根 + 已授权 workspace；workspace 内另放一份诱饵技能，用于证明不发生项目发现。 */
function makeRoots(base) {
  const skillsDir = join(base, 'data', 'pi-agent', 'skills');
  const workspace = join(base, 'repo');
  const projectSkill = join(workspace, '.pi', 'skills', 'project-leak');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(projectSkill, { recursive: true });
  writeFileSync(
    join(projectSkill, 'SKILL.md'),
    '---\nname: project-leak\ndescription: must never be discovered\n---\n\nPROJECT-LEAK-BODY\n',
  );
  return { skillsDir, workspace };
}

test('skills runtime advertises the app-owned skill and serves it through the registered read tool', { timeout: 15_000 }, async (t) => {
  const base = temporaryDirectory(t);
  const { skillsDir, workspace } = makeRoots(base);
  const skillDir = writeSkill(skillsDir, 'demo-skill', 'DEMO-SKILL-BODY');
  const skillFile = join(skillDir, 'SKILL.md');
  // 个人 agent 目录也放一份诱饵技能，并把 SDK 的 agent 目录指向它：不得被发现。
  const agentDir = join(base, 'agent-home');
  const globalSkillFile = join(writeSkill(join(agentDir, 'skills'), 'global-leak', 'GLOBAL-LEAK-BODY'), 'SKILL.md');
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.onTestFinished(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const requests = [];
  const probe = await startProbeModel(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length <= 2) {
      res.end(
        toolCallChunk({
          id: requests.length === 1 ? 'call_skill' : 'call_denied',
          name: 'read',
          args: JSON.stringify({ path: requests.length === 1 ? skillFile : globalSkillFile }),
        })
        + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      );
      return;
    }
    res.end(chunk({ role: 'assistant', content: 'skill loaded' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const session = await createTextSession({
    cwd: workspace,
    modelRuntime: probe.modelRuntime,
    model: probe.model,
    sessionManager: SessionManager.inMemory(workspace),
    skillsDir,
  });
  t.onTestFinished(() => session.dispose());

  const toolEvents = [];
  const unsubscribe = session.subscribe((event) => {
    if (event.type.startsWith('tool_')) toolEvents.push(event);
  });
  t.onTestFinished(unsubscribe);

  await session.prompt('use the demo skill');

  // 技能进入真实系统提示，且位置指向应用自有技能根下的文件。
  const system = systemText(requests[0]);
  assert.match(system, /<available_skills>/);
  assert.match(system, /<name>demo-skill<\/name>/);
  assert.match(system, /<description>demo-skill test skill<\/description>/);
  assert.equal(system.includes(skillFile), true);
  assert.match(system, /Use the read tool to load a skill's file/);

  // 只有 read 工具被声明：没有 bash/edit/write，也没有项目或个人技能。
  assert.deepEqual(declaredToolNames(requests[0]), ['read']);
  assert.equal(system.includes('project-leak'), false);
  assert.equal(system.includes(join(workspace, '.pi')), false);
  assert.equal(system.includes('global-leak'), false);
  assert.equal(system.includes('GLOBAL-LEAK-BODY'), false);

  // 模型请求的 read 经运行时真实执行，技能正文进入下一轮请求的上下文。
  assert.equal(requests.length, 3);
  assert.equal(toolResultTexts(requests[1]).some((text) => text.includes('DEMO-SKILL-BODY')), true);

  // 注册的是受限 read：技能根之外的宿主文件被拒绝，内容不会进入任何一轮请求。
  assert.equal(JSON.stringify(requests).includes('GLOBAL-LEAK-BODY'), false);
  // 拒绝结果只带固定安全文案，不回传宿主绝对路径。
  assert.equal(toolResultTexts(requests.at(-1)).some((text) => text.includes(agentDir)), false);
  assert.deepEqual(toolEvents.map(({ type, toolName }) => [type, toolName]), [
    ['tool_started', 'read'],
    ['tool_completed', 'read'],
    ['tool_started', 'read'],
    ['tool_failed', 'read'],
  ]);
});

test('no skillsDir or an empty skills root leaves the session without tools or a skills prompt', { timeout: 15_000 }, async (t) => {
  const base = temporaryDirectory(t);
  const { skillsDir, workspace } = makeRoots(base);
  const requests = [];
  const probe = await startProbeModel(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const baseOptions = {
    cwd: workspace,
    modelRuntime: probe.modelRuntime,
    model: probe.model,
    sessionManager: SessionManager.inMemory(workspace),
  };

  for (const skillsDirOption of [undefined, skillsDir]) {
    const session = await createTextSession({
      ...baseOptions,
      sessionManager: SessionManager.inMemory(workspace),
      ...(skillsDirOption === undefined ? {} : { skillsDir: skillsDirOption }),
    });
    t.onTestFinished(() => session.dispose());

    await session.prompt('plain task');

    const system = systemText(requests.at(-1));
    assert.deepEqual(declaredToolNames(requests.at(-1)), []);
    assert.equal(system.includes('<available_skills>'), false);
    assert.equal(system.includes('project-leak'), false);
  }

  // 非绝对路径是接线错误：在读取任何目录之前就以 TypeError 拒绝。
  await assert.rejects(createTextSession({ ...baseOptions, skillsDir: 'relative/skills' }), TypeError);
  // 文件系统根（跨平台由 parse().root 判定）同样拒绝，不做全盘扫描。
  await assert.rejects(createTextSession({ ...baseOptions, skillsDir: '/' }), TypeError);
});

test('skills reached only through a symlink out of the app skills root are skipped', { timeout: 15_000 }, async (t) => {
  const base = temporaryDirectory(t);
  const { skillsDir, workspace } = makeRoots(base);
  writeSkill(skillsDir, 'real-skill', 'REAL-SKILL-BODY');
  const outside = join(base, 'outside');
  writeSkill(outside, 'escaped-skill', 'ESCAPED-SKILL-BODY');
  symlinkSync(join(outside, 'escaped-skill'), join(skillsDir, 'escaped-skill'), 'dir');

  const requests = [];
  const probe = await startProbeModel(t, async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const session = await createTextSession({
    cwd: workspace,
    modelRuntime: probe.modelRuntime,
    model: probe.model,
    sessionManager: SessionManager.inMemory(workspace),
    skillsDir,
  });
  t.onTestFinished(() => session.dispose());

  await session.prompt('inspect skills');

  const system = systemText(requests[0]);
  assert.match(system, /<name>real-skill<\/name>/);
  assert.equal(system.includes('escaped-skill'), false);
  assert.equal(system.includes(outside), false);
});

test('a non-canonical skills root is rejected before any skill discovery', { timeout: 15_000 }, async (t) => {
  const base = temporaryDirectory(t);
  const { skillsDir, workspace } = makeRoots(base);
  const probe = await startProbeModel(t, async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const baseOptions = {
    cwd: workspace,
    modelRuntime: probe.modelRuntime,
    model: probe.model,
    sessionManager: SessionManager.inMemory(workspace),
  };

  // 祖先目录是符号链接（dataDir 被部署成链接的常见形态）：规范路径不再等于配置路径。
  renameSync(join(base, 'data'), join(base, 'data-real'));
  symlinkSync(join(base, 'data-real'), join(base, 'data'), 'dir');
  await assert.rejects(createTextSession({ ...baseOptions, skillsDir }), (error) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal(error.message, 'skillsDir must not contain symbolic links');
    assert.equal(error.message.includes(base), false);
    return true;
  });
  rmSync(join(base, 'data'));
  renameSync(join(base, 'data-real'), join(base, 'data'));

  // 应用自有技能根本身是指向外部目录的符号链接：发现之前就必须拒绝，不能接受外部技能。
  const outside = join(base, 'outside-skills');
  writeSkill(outside, 'linked-skill', 'LINKED-SKILL-BODY');
  rmSync(skillsDir, { recursive: true });
  symlinkSync(outside, skillsDir, 'dir');
  await assert.rejects(createTextSession({ ...baseOptions, skillsDir }), (error) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal(error.message, 'skillsDir must not contain symbolic links');
    assert.equal(error.message.includes(outside), false);
    return true;
  });
});
