import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SessionRuntime } from '../src/session-runtime.ts';

test('detaching an observer does not cancel a run; explicit abort does', async () => {
  const gate = Promise.withResolvers();
  let aborts = 0;
  const runtime = new SessionRuntime({
    prompt: () => gate.promise,
    abort: async () => { aborts++; gate.resolve(); },
  });
  const observed = [];
  const detach = runtime.subscribe((state) => { observed.push(state); });
  const run = runtime.prompt('first');
  detach();
  await assert.rejects(runtime.prompt('second'), /already running/);
  assert.equal(aborts, 0);
  assert.equal(runtime.state, 'running');
  await runtime.abort();
  await run;
  assert.equal(aborts, 1);
  assert.equal(runtime.state, 'idle');
  assert.deepEqual(observed, ['running']);
});

test('a rejected prompt releases the session for a subsequent run', async () => {
  let calls = 0;
  const runtime = new SessionRuntime({
    prompt: async () => { if (++calls === 1) throw new Error('provider failed'); },
    abort: async () => {},
  });
  await assert.rejects(runtime.prompt('first'), /provider failed/);
  await runtime.prompt('second');
  assert.equal(calls, 2);
});

test('closing rejects new prompts and waits for the active request to exit', async () => {
  const exited = Promise.withResolvers();
  const stop = Promise.withResolvers();
  const runtime = new SessionRuntime({
    prompt: () => exited.promise,
    abort: async () => { stop.resolve(); },
  });
  const run = runtime.prompt('active');
  const close = runtime.close();
  await stop.promise;
  await assert.rejects(runtime.prompt('late'), /closing/);
  assert.equal(runtime.state, 'running');
  exited.resolve();
  await Promise.all([close, run]);
  assert.equal(runtime.state, 'idle');
});
