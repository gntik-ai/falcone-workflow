import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRestartHarness, until, invoke } from './restart-harness.js';

for (const phase of ['wait', 'approval', 'loop', 'sub-flow', 'run-timeout'] as const) test(`RC1 case 5: restart both engines at ${phase}`, { timeout: 40_000 }, async () => {
  await withRestartHarness(async h => {
    h.holdCalls = true;
    const task = invoke().graph.nodes[0]!;
    let graph: unknown;
    if (phase === 'wait') graph = { nodes: [{ id: 'pause', type: 'wait', duration: 'PT3S', next: 'work' }, task] };
    if (phase === 'approval') graph = { nodes: [{ id: 'approve', type: 'approval', next: 'work' }, task] };
    if (phase === 'loop') graph = { nodes: [{ id: 'each', type: 'map', collection: '[1,2,3,4]', maxItems: 4, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: { ...task, input: { actionId: 'res_function', params: { item: '${item}' } } } }] };
    if (phase === 'sub-flow') {
      const child = await h.definition('child', invoke());
      graph = { nodes: [{ id: 'child', type: 'sub-flow', ...child }] };
    }
    if (phase === 'run-timeout') graph = { timeout: 'PT3S', nodes: [{ id: 'pause', type: 'wait', duration: 'P2D' }] };
    const { run } = await h.start(phase, { apiVersion: 'v1.0', graph });
    if (phase === 'loop' || phase === 'sub-flow') await until('outside call in progress', () => h.calls.size === 1);
    else assert.equal((await h.api(`/runs/${run.runId}`)).executionStatus, 'waiting');
    await h.kill('engine', 0); await h.kill('engine', 1);
    await h.startEngine(0); await h.startEngine(1);
    if (phase === 'approval') {
      const decision = { idempotencyKey: 'decision', approved: true, decidedBy: 'test' };
      const receipt = await h.api(`/runs/${run.runId}/nodes/approve/decision`, decision);
      assert.deepEqual(await h.api(`/runs/${run.runId}/nodes/approve/decision`, decision), receipt);
    }
    h.release();
    const end = await h.end(run.runId, phase === 'run-timeout' ? 'failed' : 'succeeded');
    const events = await h.snapshot(run.runId);
    if (phase === 'run-timeout') assert.equal(end.error.code, 'RUN_TIMEOUT');
    if (phase === 'wait') assert.equal(events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'pause').length, 1);
    if (phase === 'approval') assert.equal(events.filter(e => e.payload.kind === 'node.decided').length, 1);
    assert.equal(h.calls.size, phase === 'loop' ? 4 : phase === 'run-timeout' ? 0 : 1);
    assert.ok([...h.calls.values()].every(n => n === 1));
    if (phase === 'loop') {
      assert.deepEqual(h.inputs.map(input => input.item).sort(), [1, 2, 3, 4]);
      const items = events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId !== 'each');
      assert.equal(items.length, 4);
      assert.equal(new Set(items.map(e => e.payload.nodeId)).size, 4);
    }
    if (phase === 'sub-flow') {
      const children = await h.control.query('SELECT state FROM runs WHERE parent_id=$1', [run.runId]);
      assert.equal(children.rowCount, 1); assert.equal(children.rows[0].state.terminalOutcome, 'succeeded');
    }
  });
});
