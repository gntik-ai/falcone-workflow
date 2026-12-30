import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpDispatch } from './transport.js';
import { token } from './restart-process.js';
import { withRestartHarness, until, invoke } from './restart-harness.js';

for (const begun of [false, true]) for (const repeatable of begun ? [false, true] : [false]) {
  test(`RC1 cases 1/2: SIGKILL ${begun ? 'begun' : 'reserved maxAttempts=1'} step, repeatable=${repeatable}`, { timeout: 40_000 }, async () => {
    await withRestartHarness(async h => {
      h.holdCalls = begun; h.holdBegin = !begun;
      const { run } = await h.start('kill', invoke(repeatable, begun ? 2 : 1));
      const old = await until('claimed step', () => h.claims.find(c => c.task.runId === run.runId));
      if (begun) await until('outside call begun', () => h.calls.size === 1);
      await h.kill('worker', old.worker);
      await h.expire(old.task);
      if (!begun) h.holdBegin = false;
      else h.release();
      await h.end(run.runId, begun && !repeatable ? 'failed' : 'succeeded');
      assert.equal([...h.calls.values()].reduce((a, b) => a + b, 0), begun && repeatable ? 2 : 1);
      if (!begun) {
        const replacement = h.claims.find(c => c.task.runId === run.runId && c.task.attemptId !== old.task.attemptId);
        assert.ok(replacement); assert.equal(replacement.task.operationId, old.task.operationId); assert.equal(replacement.task.attempt, 1);
      }
      assert.ok([...h.calls.values()].every(n => n === 1), 'each permitted operation key invoked once');
      const beforeRun = await h.api(`/runs/${run.runId}`);
      const before = await h.snapshot(run.runId);
      assert.equal(before.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'work').length, 1, 'one durable step result');
      const dispatch = httpDispatch(`http://127.0.0.1:${h.ports.find(Boolean)}`, async () => token(h.installation, 'worker'));
      assert.deepEqual(await dispatch.complete(old.task, { late: true }), { status: 'stale' });
      assert.deepEqual(await h.snapshot(run.runId), before);
      assert.deepEqual(await h.api(`/runs/${run.runId}`), beforeRun);
    });
  });
}

test('RC1 case 3: accepted start survives engine SIGKILL and replay returns the same run', { timeout: 30_000 }, async () => {
  await withRestartHarness(async h => {
    h.holdCalls = true;
    const spec = await h.definition('start', invoke());
    const request = { ...spec, idempotencyKey: 'stable-start' };
    const run = await h.api('/runs', request, h.ports[0]);
    await h.kill('engine', 0);
    const replay = await h.api('/runs', request);
    assert.equal(replay.runId, run.runId);
    await h.startEngine(0); h.release();
    await h.end(run.runId);
    assert.equal(h.calls.size, 1); assert.deepEqual([...h.calls.values()], [1]);
    assert.equal((await h.control.query('SELECT count(*)::int AS n FROM runs')).rows[0].n, 1);
  });
});
