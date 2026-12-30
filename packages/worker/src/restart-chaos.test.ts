import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transaction } from '@falcone-workflow/engine';
import { createHash } from 'node:crypto';
import { withRestartHarness, until, invoke, type RestartHarness } from './restart-harness.js';

async function assertLostBegin(h: RestartHarness, runId: string) {
  const lost = h.claims.find(c => c.task.runId === runId);
  assert.ok(lost, 'failed run has a claim');
  const marker = await transaction(h.pool, h.scope, async c => (await c.query(
    'SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2',
    [runId, JSON.stringify([runId, lost.task.operationId])])).rows[0]);
  assert.equal(marker?.state.lease?.invokeStarted, true, 'failed run has a durable begin marker');
  const key = createHash('sha256').update(JSON.stringify([lost.task.tenantId, lost.task.workspaceId, runId, lost.task.operationId])).digest('hex');
  assert.ok((h.calls.get(key) ?? 0) <= 1, 'a begun operation permits at most one outside call');
}

test('RC1 case 7: twenty runs, seeded engine/worker SIGKILL for thirty seconds, real leases', { timeout: 125_000 }, async () => {
  await withRestartHarness(async h => {
    h.callDelayMs = 2500;
    h.holdBegin = true;
    const spec = await h.definition('chaos', invoke(false, 1));
    // Two clients at a time bounds database and interpreter pressure on two CPUs.
    const runs: string[] = [];
    for (let i = 0; i < 20; i += 2) {
      const pair = await Promise.all([i, i + 1].map(n => h.api('/runs', { ...spec, idempotencyKey: `run-${n}` })));
      runs.push(...pair.map(r => r.runId as string));
    }
    await until('both engines serve claims while live', () => new Set(h.claims.filter(c => c.bothEnginesUp).map(c => c.engine)).size === 2);
    h.holdBegin = false;
    await until('two real invocations begun', () => h.calls.size === 2);
    assert.deepEqual([...new Set(h.claims.filter(c => c.bothEnginesUp).map(c => c.engine))].sort(), [0, 1], 'both live engines serve claims before chaos');
    let seed = Number(process.env.FW_RESTART_SEED ?? 479);
    assert.ok(Number.isInteger(seed), 'FW_RESTART_SEED must be an integer');
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
    const endedCount = async () => (await h.control.query("SELECT count(*)::int AS n FROM run_events WHERE payload->>'kind' = 'node.ended' AND payload->>'nodeId' = 'work'")).rows[0].n as number;
    const completedBefore = await endedCount();
    const began = performance.now();
    let interruptions = 0;
    while (performance.now() - began < 30_000) {
      const at = Math.min(30_000, performance.now() - began + 2000 + Math.floor(random() * 3000));
      await until('seeded interruption deadline', () => performance.now() - began >= at, 7000);
      if (performance.now() - began >= 30_000) break;
      const engine = Math.floor(random() * 2), worker = Math.floor(random() * 2);
      await h.kill('engine', engine); await h.kill('worker', worker);
      await h.startEngine(engine); await h.startWorker(worker);
      interruptions++;
    }
    assert.ok(interruptions >= 3);
    assert.ok(await endedCount() > completedBefore, 'steps complete during the interruption window');
    // No UPDATE of lease or timer deadlines in this test. Lost claims must wait
    // for the production sixty-second leases to expire under real wall time.
    for (const runId of runs) {
      const terminal = await until(`chaos run ${runId} terminal`, async () => {
        const r = await h.api(`/runs/${runId}`);
        if (r.terminalOutcome === 'none') return false;
        if (r.terminalOutcome === 'failed') {
          assert.equal(r.error.code, 'LEASE_EXPIRED');
          await assertLostBegin(h, runId);
        } else assert.equal(r.terminalOutcome, 'succeeded');
        return r;
      }, 75_000);
      const events = await h.snapshot(runId);
      const completed = events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'work');
      const failed = events.filter(e => e.payload.kind === 'task.failed' && e.payload.nodeId === 'work');
      assert.equal(completed.length, 1, 'one durable task ending per run');
      assert.equal(failed.length, terminal.terminalOutcome === 'failed' ? 1 : 0, 'exactly one recorded failure for an ambiguous lost call');
      assert.equal(events.filter(e => e.payload.kind === 'node.started' && e.payload.nodeId === 'work').length, 1);
    }
    assert.ok([...h.calls.values()].every(n => n === 1), 'no outside idempotency key is invoked twice');
    assert.equal((await h.control.query('SELECT count(*)::int AS n FROM runs')).rows[0].n, 20);
    assert.ok([...h.engines, ...h.workers].every(p => p && p.exitCode === null && p.signalCode === null));
  });
});

test('RC1 case 7: worker killed after durable begin and before outside call', { timeout: 40_000 }, async () => {
  await withRestartHarness(async h => {
    h.holdBeginResponse = true;
    const { run } = await h.start('begin-before-call', invoke(false, 1));
    const worker = await until('accepted begin held before worker receives it', () => h.acceptedBegins.length ? { index: h.acceptedBegins[0]! } : false);
    const claim = h.claims.find(c => c.task.runId === run.runId)!;
    await h.kill('worker', worker.index);
    assert.equal(h.calls.size, 0);
    await assertLostBegin(h, run.runId);
    h.release();
    await h.expire(claim.task);
    const terminal = await h.end(run.runId, 'failed');
    assert.equal(terminal.error.code, 'LEASE_EXPIRED');
    await assertLostBegin(h, run.runId);
    assert.equal(h.calls.size, 0);
    const events = await h.snapshot(run.runId);
    assert.equal(events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'work').length, 1);
  });
});
