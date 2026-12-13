/**
 * 本地 OpenAI 兼容 Provider：只服务 E2E，绝不访问外网真实模型。
 *
 * 按最后一条 user 文本分流：
 * - `E2E_SLOW:`  -> 慢速分段吐字（每块间隔可调），用于断线重连与取消；
 * - `E2E_FAIL`   -> 500，用于失败分支；
 * - 其余          -> 分三段吐出 `E2E-ECHO <文本>`。
 *
 * 暴露可等待的真实计数（not sleep）：
 * - `calls`：每次请求的完整消息文本（用于“不重发 Prompt”与“注入文本真实到达模型”断言）；
 * - `models`：每次请求 body 里的真实 `model` 字段（缺失为 null），用于证明 SDK 实际用了哪个模型；
 * - `completed`：正常写完 SSE 的次数；
 * - `aborted`：客户端在响应中途断开连接（服务端 Abort）的次数；
 * - `delivered`：每次请求的 assistant 文本流结束前，**实际发出**的全部文本块拼接（已捕获的整轮输入）。
 *
 * 传入 `usage` 时，正常文本回复在 `stop` 之后、`[DONE]` 之前多一个真实 OpenAI 风格的
 * 顶层 usage 尾块（`choices: []`），让 SDK 的 openai-completions parser 真的解析出用量。
 */
import { createServer } from 'node:http';

/** 需要模型真实生成一次工具调用时，User 文本里携带的前缀。 */
export const TOOL_MARK = 'E2E_TOOL_RUN:';
/** 工具回合结束的终态文本标记（测试据此判断整轮已收尾）。 */
export const DONE_MARK = 'E2E-TOOL-DONE';
const TOOL_NAME = 'e2e_probe';
const TOOL_CALL_ID = 'call_e2e_probe_1';
const TOOL_MARKER = 'e2e-marker';

/** 从请求体取最后一条 user 消息的纯文本。 */
function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const { role, content } = messages[i] ?? {};
    if (role !== 'user') continue;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('');
  }
  return '';
}

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: 'e2e', object: 'chat.completion.chunk', created: 1, model: 'e2e',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/**
 * 真实 OpenAI 流式 usage 收尾块：`choices: []`、usage 在顶层。
 *
 * 与 SDK openai-completions parser 的 `chunk.usage` 消费路径同形（parser 在拿不到
 * choice 时仍先解析 usage），因此用量走真实解析，而不是测试里自算。
 */
function usageChunk(usage) {
  return `data: ${JSON.stringify({
    id: 'e2e', object: 'chat.completion.chunk', created: 1, model: 'e2e', choices: [], usage,
  })}\n\n`;
}

/**
 * 单块 tool_call 增量：让真实 SDK 在 assistant 回合里生成一次工具调用。
 *
 * 与真实 OpenAI 兼容服务同形（`delta.tool_calls[{index,id,type,function}]`），
 * 因此走的是 Pi SDK 真实的工具执行路径，而不是测试替身。
 */
function toolCallChunk({ id, name, args }) {
  return `data: ${JSON.stringify({
    id: 'e2e', object: 'chat.completion.chunk', created: 1, model: 'e2e',
    choices: [{
      index: 0,
      delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] },
      finish_reason: null,
    }],
  })}\n\n`;
}

/** 按固定块长切分，模拟真实增量到达。 */
function slices(text, size) {
  const parts = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  return parts.length > 0 ? parts : [''];
}

/**
 * 把一次请求的 OpenAI messages 压成可断言的纯文本。
 *
 * `lastUser` 只取最后一条 user 消息（既有断言语义不变）；
 * `all` 把每条消息按 `role: text` 拼成一行，用于断言「注入文本真的进入了模型输入」
 * 且没有重复（重复提交保护）。
 */
function summarizeMessages(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const parts = messages.map(({ role, content } = {}) => {
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => part?.text ?? '').join('')
        : '';
    return `${typeof role === 'string' ? role : 'unknown'}: ${text}`;
  });
  return { lastUser: lastUserText(body), all: parts.join('\n') };
}

/**
 * 启动假 Provider。
 *
 * @param {object} [options]
 * @param {number} [options.slowDelayMs] 慢速分段每块间隔
 * @param {number} [options.chunkDelayMs] 普通分段每块间隔
 * @param {{ prompt_tokens: number, completion_tokens: number, total_tokens: number } | null} [options.usage]
 *   传入后每次正常文本回复附带该 usage 尾块；默认 null 时响应内容与语义完全不变
 * @returns {Promise<{
 *   url: string,
 *   state: {
 *     calls: string[],
 *     models: (string | null)[],
 *     all: string[],
 *     delivered: string[],
 *     completed: number,
 *     aborted: number,
 *   },
 *   waitFor: (predicate: (state) => boolean, timeoutMs?: number) => Promise<void>,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startFakeProvider({ slowDelayMs = 250, chunkDelayMs = 120, usage = null } = {}) {
  // usage 直接拼进 SSE：形状不对会让 SDK 静默丢用量，所以在启动时立刻失败。
  if (usage !== null) {
    const fields = ['prompt_tokens', 'completion_tokens', 'total_tokens'];
    if (
      typeof usage !== 'object'
      || fields.some((field) => !Number.isInteger(usage[field]) || usage[field] < 0)
    ) {
      throw new Error('usage 必须是含 prompt_tokens/completion_tokens/total_tokens 的非负整数对象');
    }
  }
  /** 可观察的运行时状态；waitFor 基于它做真实事件等待，不用固定 sleep 推断。 */
  const state = {
    calls: [], models: [], all: [], delivered: [], completed: 0, aborted: 0, gated: 0,
    /** 每次请求收到的工具白名单（证明 E2E 隔离配置确实启用了探针工具）。 */
    tools: [],
    /** 还需要模型先发起工具调用的轮次数；每次发起后自减。 */
    toolRuns: 0,
    /** 实际发出的工具调用（供断言）。 */
    toolCalls: [],
  };
  /**
   * 显式门控：关闭后，每个响应在发下一块前都要等 release()。
   * 用「测试主动放行」代替长文本 + sleep，运行时长完全由测试控制。
   */
  let gateOpen = true;
  let gateWaiters = [];
  const waitGate = () => {
    if (gateOpen) return Promise.resolve();
    state.gated += 1;
    notify();
    return new Promise((resolve) => gateWaiters.push(resolve));
  };
  /** 状态变化时的唤醒器，waitFor 用它们等待而不是轮询。 */
  const waiters = new Set();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const openResponses = new Set();

  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"not found"}}');
      return;
    }

    let raw = '';
    for await (const part of req) raw += part;
    let body;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"invalid json"}}');
      return;
    }

    const { lastUser: text, all } = summarizeMessages(body);
    state.calls.push(text);
    // 直接读真实请求体里的 model：SDK 实际用了哪个模型，只认 Provider 收到的字段。
    state.models.push(typeof body?.model === 'string' && body.model.length > 0 ? body.model : null);
    state.all.push(all);
    state.tools.push(Array.isArray(body?.tools) ? body.tools.map((tool) => tool?.function?.name).filter(Boolean) : []);
    openResponses.add(res);
    notify();

    /** 客户端提前断开（服务端 Abort）时计一次 aborted；正常写完走 completed。 */
    let finished = false;
    res.on('close', () => {
      openResponses.delete(res);
      if (!finished) {
        state.aborted += 1;
        notify();
      }
    });

    if (text.includes('E2E_FAIL')) {
      finished = true;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"e2e forced failure"}}');
      state.completed += 1;
      notify();
      return;
    }

    // 本字段表示「本轮已发出的 assistant 文本」；断开时停在已发出的位置，可用来判断被截断。
    state.delivered.push('');
    const deliveredIndex = state.delivered.length - 1;

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    // 本轮带工具轮次：首个请求回一次真实 OpenAI 风格 tool_calls，SDK 执行工具后发第二次请求，
    // 第二次（结束位置是 tool 消息）回自然语言终态。所有字段与真实服务同形，走 SDK 真实执行链路。
    const trailing = Array.isArray(body?.messages) ? body.messages.at(-1) : undefined;
    const afterToolResult = trailing?.role === 'tool';
    const wantsTool = !afterToolResult && state.toolRuns > 0 && text.includes(TOOL_MARK);
    if (wantsTool) {
      state.toolRuns -= 1;
      state.toolCalls.push({ id: TOOL_CALL_ID, name: TOOL_NAME });
      state.completed += 1;
      notify();
      finished = true;
      res.end(
        toolCallChunk({ id: TOOL_CALL_ID, name: TOOL_NAME, args: JSON.stringify({ marker: TOOL_MARKER }) })
        + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      );
      return;
    }
    if (afterToolResult) {
      // 响应头已在上面写过，这里只补内容。
      const done = `${DONE_MARK} tool finished`;
      state.delivered[deliveredIndex] += done;
      finished = true;
      res.end(chunk({ role: 'assistant', content: done }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
      state.completed += 1;
      notify();
      return;
    }

    const slow = text.includes('E2E_SLOW:');
    const reply = slow ? `E2E-SLOW ${text.split('E2E_SLOW:').at(-1)}` : `E2E-ECHO ${text}`;
    const size = slow ? 4 : 6;
    // 普通回复也按真实到达节奏分块（默认 120ms/块），让“先部分后完整”在 DOM 上真的可观察。
    const delayMs = slow ? slowDelayMs : chunkDelayMs;

    res.write(chunk({ role: 'assistant', content: '' }));
    for (const part of slices(reply, size)) {
      if (res.destroyed) return;
      // 门控关闭时停在这里，等测试显式放行；放行前不发下一块。
      await waitGate();
      if (res.destroyed) return;
      res.write(chunk({ content: part }));
      state.delivered[deliveredIndex] += part;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (res.destroyed) return;
    finished = true;
    // usage 尾块与真实 OpenAI 同形：stop 之后再补 choices 为空的 usage，最后才 [DONE]。
    res.end(chunk({}, 'stop') + (usage === null ? '' : usageChunk(usage)) + 'data: [DONE]\n\n');
    state.completed += 1;
    notify();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    state,
    /** 关闭门控：已在途的响应发完当前块后暂停，后续每次发块前都要等 release()。 */
    closeGate() {
      gateOpen = false;
    },
    /** 放行所有停在门控上的分块；门控保持打开。 */
    openGate() {
      gateOpen = true;
      const waiters = gateWaiters;
      gateWaiters = [];
      for (const resolve of waiters) resolve();
      notify();
    },
    /** 等待某个真实计数条件成立；超时抛出带当前状态的安全错误。 */
    waitFor(predicate, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (!predicate(state)) return;
          cleanup();
          resolve();
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`等待 Provider 条件超时：${JSON.stringify({
            calls: state.calls.length, completed: state.completed, aborted: state.aborted,
          })}`));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    async close() {
      for (const res of openResponses) res.destroy();
      await new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
