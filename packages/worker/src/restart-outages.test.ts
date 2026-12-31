import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { transaction } from '@falcone-workflow/engine';
import { withRestartHarness, until, invoke } from './restart-harness.js';

// The specified ten-second outages use a monotonic deadline condition, not a
// sleep to guess when a process has claimed or committed work.
const outageElapsed = (start: number) => until('ten-second outage elapsed', () => performance.now() - start >= 10_000, 12_000);

test('RC1 case 4: both engines absent for ten seconds while the worker answers', { timeout: 45_000 }, async () => {
  await withRestartHarness(async h => {
    h.holdCalls = true;
    const { run } = await h.start('engines-away', invoke());
    await until('invocation in progress', () => h.calls.size === 1);
    const workerPids = h.workers.map(p => p!.pid);
    await h.kill('engine', 0); await h.kill('engine', 1);
    h.release(); // The outside answer arrives while no engine can accept it.
    const began = performance.now(); await outageElapsed(began);
    await h.startEngine(0); await h.startEngine(1);
    await h.end(run.runId);
    const events = await h.snapshot(run.runId);
    assert.equal(events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'work').length, 1);
    assert.deepEqual([...h.calls.values()], [1]);
    assert.deepEqual(h.workers.map(p => p!.pid), workerPids);
    assert.ok(h.workers.every(p => p && p.exitCode === null && p.signalCode === null));
  });
});

for (const mode of ['terminate-backends', 'tcp-cut'] as const) test(`RC1 case 6: ${mode}, no process restarted`, { timeout: 60_000 }, async () => {
  await withRestartHarness(async h => {
    h.holdCalls = true;
    const { run } = await h.start(mode, invoke());
    await until('invocation in progress', () => h.calls.size === 1);
    const pids = [...h.engines, ...h.workers].map(p => p!.pid);
    if (mode === 'terminate-backends') {
      const killed = await h.control.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND usename=$2', [h.database, h.runtime]);
      assert.ok(killed.rowCount! > 0);
    } else {
      h.disconnect(); const began = performance.now();
      await outageElapsed(began); h.cut = false;
    }
    await until('database reconnected through engine', async () => { try { return await h.api(`/runs/${run.runId}`); } catch { return false; } });
    h.release(); await h.end(run.runId);
    assert.deepEqual([...h.engines, ...h.workers].map(p => p!.pid), pids);
    assert.ok([...h.engines, ...h.workers].every(p => p && p.exitCode === null && p.signalCode === null));
    assert.deepEqual([...h.calls.values()], [1]);
    const events = await h.snapshot(run.runId);
    assert.equal(events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'work').length, 1);
  });
});

test('RC1 case 6: disconnected idle client is observed and the pool recovers', { timeout: 30_000 }, async () => {
  await withRestartHarness(async h => {
    const pid = (await h.pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const disconnected = once(h.pool, 'error');
    await h.control.query('SELECT pg_terminate_backend($1)', [pid]);
    const [error] = await disconnected;
    assert.equal(error.code, '57P01');
    assert.ok(h.logs.some(log => log.includes(error.stack)));
    assert.equal((await h.pool.query('SELECT 1 AS n')).rows[0].n, 1);
  });
});

// Hold a checked-out client between queries, the window that used to emit an
// unhandled pg Client error and kill the entire engine process.
test('RC1 case 6: disconnected checked-out transaction rejects and the pool recovers', { timeout: 30_000 }, async () => {
  await withRestartHarness(async h => {
    await assert.rejects(transaction(h.pool, h.scope, async client => {
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const disconnected = once(client, 'error');
      await h.control.query('SELECT pg_terminate_backend($1)', [pid]);
      await disconnected;
      return 'must not commit';
    }));
    assert.equal(await transaction(h.pool, h.scope, async client => (await client.query('SELECT 1 AS n')).rows[0].n), 1);
  });
});
