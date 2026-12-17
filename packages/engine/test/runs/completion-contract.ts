import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type pg from 'pg';
import { completeTask, startRun } from '../../src/runs/index.js';
import { transaction, type ConnectionSettings } from '../../src/persistence/index.js';

export async function completionContract(pool: pg.Pool, settings: ConnectionSettings): Promise<void> {
  const scope = { tenantId: 'a', workspaceId: 'w' };
  async function start(key: string) {
    const result = await startRun(pool, scope, { flowRef: 'sequence', definitionVersion: 'v1', compiledPlanHash: 'sequence', idempotencyKey: key });
    assert.equal(result.status, 201);
    if (!('runId' in result.body)) throw Error('missing run');
    return result.body.runId;
  }
  async function snapshot(runId: string) {
    return transaction(pool, scope, async c => ({
      run: (await c.query('SELECT revision,state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId, scope.workspaceId, runId])).rows[0],
      events: (await c.query('SELECT payload FROM run_events WHERE run_id=$1 ORDER BY sequence', [runId])).rows.map(r => r.payload),
      tasks: (await c.query('SELECT operation_id FROM tasks WHERE run_id=$1 ORDER BY operation_id', [runId])).rows.map(r => r.operation_id),
      occurrences: (await c.query("SELECT state FROM node_occurrences WHERE run_id=$1 ORDER BY jsonb_array_length(state->'remaining') DESC", [runId])).rows.map(r => r.state),
    }));
  }
  const runId = await start('success');
  const first = { runId, operationId: 'one', expectedRevision: 1n, result: { status: 'completed' as const, output: { value: 42 } } };
  const initial = await snapshot(runId);
  assert.deepEqual(await completeTask(pool, scope, { ...first, expectedRevision: 0n }), { status: 'stale' });
  assert.deepEqual(await completeTask(pool, { ...scope, workspaceId: 'other' }, first), { status: 'not_found' });
  assert.deepEqual(await snapshot(runId), initial);
  // Kill after COMMIT, then resume in a fresh process/pool using only durable data.
  await new Promise<void>((resolve, reject) => {
    const child = fork(new URL('./completion-process.js', import.meta.url), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('completion child timed out')); }, 15000);
    child.on('message', () => child.kill('SIGKILL'));
    child.on('error', reject);
    child.on('exit', (_code, signal) => { clearTimeout(timer); signal === 'SIGKILL' ? resolve() : reject(Error('completion child failed')); });
    child.send({ settings, completion: { ...first, expectedRevision: '1' } });
  });
  const committed = await snapshot(runId);
  assert.equal(committed.run.revision, '2');
  assert.deepEqual(committed.occurrences[1].input, { value: 42 });
  assert.deepEqual(await completeTask(pool, scope, first), { status: 'duplicate' });
  assert.deepEqual(await snapshot(runId), committed);
  const restarted = new (pool.constructor as typeof pg.Pool)(settings);
  try {
    const second = { runId, operationId: 'two', expectedRevision: 2n, result: { status: 'completed' as const, output: 'second' } };
    assert.deepEqual(await completeTask(restarted, scope, { ...second, expectedRevision: 1n }), { status: 'stale' });
    assert.deepEqual(await snapshot(runId), committed);
    const race = await Promise.all([completeTask(restarted, scope, second), completeTask(pool, scope, second)]);
    assert.deepEqual(race.map(r => r.status).sort(), ['committed', 'duplicate']);
    assert.deepEqual((await snapshot(runId)).occurrences[2].input, 'literal');
    assert.deepEqual(await completeTask(restarted, scope, { runId, operationId: 'three', expectedRevision: 3n, result: { status: 'completed', output: 'final' } }), { status: 'committed', revision: 4n });
  } finally { await restarted.end(); }
  const final = await snapshot(runId);
  assert.equal(final.run.state.terminalOutcome, 'succeeded');
  assert.equal(final.run.state.output, 'final');
  assert.equal(final.run.revision, '4');
  assert.deepEqual(final.events.map(e => e.kind), ['run.started', 'task.completed', 'task.completed', 'task.completed']);
  assert.deepEqual(final.events.slice(1).map(e => e.operationId), ['one', 'two', 'three']);
  assert.deepEqual(final.occurrences.map(o => o.status), ['done', 'done', 'done']);
  const failed = await start('failure');
  await completeTask(pool, scope, { ...first, runId: failed });
  const error = { code: 'connector_failed', message: 'failed second task' };
  await completeTask(pool, scope, { runId: failed, operationId: 'two', expectedRevision: 2n, result: { status: 'failed', error } });
  const failure = await snapshot(failed);
  assert.equal(failure.run.state.terminalOutcome, 'failed');
  assert.deepEqual(failure.run.state.error, error);
  assert.deepEqual(failure.events[2], { kind: 'task.failed', operationId: 'two', status: 'failed', error });
  assert.deepEqual(failure.tasks, ['one', 'two']);
  assert.deepEqual(failure.occurrences.map(o => o.status), ['done', 'failed']);
}
