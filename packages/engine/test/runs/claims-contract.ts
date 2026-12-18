import assert from 'node:assert/strict';
import type pg from 'pg';
import { publishDefinition } from '../../src/definitions/index.js';
import { startRun, completeTask, failTask, getRun } from '../../src/runs/index.js';
import { beginTaskInvoke, claimTask, lookupTaskType, type ClaimOptions } from '../../src/tasks/index.js';
import { createTaskApi } from '../../src/tasks/api.js';
import { transaction } from '../../src/persistence/index.js';

export async function claimsContract(pool: pg.Pool): Promise<void> {
  const scope = { tenantId: 'claims', workspaceId: 'workspace' };
  const reference = { name: 'invoke-service', key: 'token' };
  const lineages: unknown[] = [];
  const options: ClaimOptions = { alpha: true, async credentialForRun(lineage) { lineages.push(lineage); return reference; } };
  const published = await publishDefinition(pool, { ...scope, actorSubject: 'test' }, {
    flowRef: 'claim-flow', definitionVersion: '1', definition: { apiVersion: 'v1.0', sequence: [
      { id: 'invoke', type: 'functions.invoke', target: 'res_function', input: { kind: 'literal', value: { x: 1, attemptId: 'workflow-selected' } } },
    ] },
  });
  assert.equal(published.status, 201);
  if (!('compiledPlanHash' in published.body)) throw Error('missing publication');
  const hash = published.body.compiledPlanHash;
  async function start(key: string) {
    const result = await startRun(pool, scope, { flowRef: 'claim-flow', definitionVersion: '1', compiledPlanHash: hash, idempotencyKey: key });
    if (!('runId' in result.body)) throw Error('missing run');
    return result.body.runId;
  }
  async function expire(runId: string) {
    await transaction(pool, scope, c => c.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE run_id=$1`, [runId]));
  }
  const runId = await start('fencing');
  assert.equal(lookupTaskType('functions.invoke', false).status, 'migration_blocker');
  assert.equal(await claimTask(pool, scope, { ...options, alpha: false }), null);
  assert.deepEqual(lineages, []);
  assert.equal(await claimTask(pool, { ...scope, tenantId: 'another' }, options), null);
  assert.equal(await claimTask(pool, { ...scope, workspaceId: 'another' }, options), null);
  const race = await Promise.all([claimTask(pool, scope, options), claimTask(pool, scope, options)]);
  assert.equal(race.filter(Boolean).length, 1);
  const first = race.find(Boolean)!;
  assert.equal(first.runId, runId);
  assert.notEqual(first.attemptId, 'workflow-selected');
  assert.deepEqual(first.credential, reference);
  assert.deepEqual(first.input, { x: 1, attemptId: 'workflow-selected' });
  assert.deepEqual(lineages, [{ ...scope, runId, rootRunId: runId }]);
  const attempts = () => transaction(pool, scope, async c => (await c.query(
    'SELECT * FROM attempts WHERE task_id=$1 ORDER BY lease_generation', [JSON.stringify([runId, 'invoke'])])).rows);
  const original = await attempts();
  assert.equal(original.length, 1);
  assert.equal(original[0]!.id, first.attemptId);
  assert.equal(original[0]!.lease_generation, first.fencingToken);
  for (const other of [{ ...scope, tenantId: 'other' }, { ...scope, workspaceId: 'other' }]) {
    await transaction(pool, other, async c => {
      assert.equal((await c.query('SELECT * FROM attempts WHERE id=$1', [first.attemptId])).rowCount, 0);
      assert.equal((await c.query('UPDATE attempts SET lease_generation=99 WHERE id=$1', [first.attemptId])).rowCount, 0);
    });
    await assert.rejects(transaction(pool, other, c => c.query(
      'INSERT INTO attempts VALUES ($1,$2,$3,$4,1)',
      [scope.tenantId, scope.workspaceId, 'forbidden', original[0]!.task_id])), { code: '42501' });
  }
  assert.equal((await pool.query('SELECT * FROM attempts')).rowCount, 0);
  await assert.rejects(pool.query('INSERT INTO attempts VALUES ($1,$2,$3,$4,1)',
    [scope.tenantId, scope.workspaceId, 'absent', original[0]!.task_id]), { code: '42501' });
  await expire(runId);
  const completion = { runId, operationId: 'invoke', expectedRevision: 1n, result: { status: 'completed' as const, output: 42 } };
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: first.fencingToken, attemptId: first.attemptId }), { status: 'stale' });
  assert.equal(await beginTaskInvoke(pool, scope, first), false);
  const second = (await claimTask(pool, scope, options))!;
  assert.equal(BigInt(second.fencingToken), BigInt(first.fencingToken) + 1n);
  assert.equal(second.ambiguous, false);
  assert.notEqual(second.attemptId, first.attemptId);
  assert.deepEqual((await attempts())[0], original[0]);
  assert.equal((await attempts()).length, 2);
  // Snapshot every affected record, rather than only testing the returned denial.
  const snapshot = () => transaction(pool, scope, async c => {
    const rows = [];
    for (const table of ['runs', 'tasks', 'node_occurrences', 'attempts', 'run_events'])
      rows.push((await c.query(`SELECT * FROM ${table} ORDER BY 1,2,3`)).rows);
    return rows;
  });
  const foreignRun = await start('foreign-attempt');
  const foreign = (await claimTask(pool, scope, options))!;
  assert.equal(foreign.runId, foreignRun);
  const unchanged = await snapshot();
  for (const attemptId of [undefined, 'unknown', foreign.attemptId, first.attemptId]) {
    const identity = { runId, operationId: 'invoke', expectedRevision: 1n, fencingToken: second.fencingToken, ...(attemptId === undefined ? {} : { attemptId }) };
    assert.deepEqual(await completeTask(pool, scope, { ...identity, result: { status: 'completed', output: 9 } }), { status: 'stale' });
    assert.deepEqual(await failTask(pool, scope, { ...identity, error: 'failure' }), { status: 'stale' });
    assert.deepEqual(await snapshot(), unchanged);
  }
  await failTask(pool, scope, { ...foreign, expectedRevision: 1n, error: 'test cleanup' });
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: first.fencingToken, attemptId: first.attemptId }), { status: 'stale' });
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: first.fencingToken, attemptId: second.attemptId }), { status: 'stale' });
  assert.deepEqual(await completeTask(pool, scope, completion), { status: 'stale' });
  assert.equal(await beginTaskInvoke(pool, scope, second), true);
  assert.equal(await beginTaskInvoke(pool, scope, second), false);
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: second.fencingToken, attemptId: second.attemptId }), { status: 'committed', revision: 2n });
  assert.equal(await claimTask(pool, scope, options), null);
  const ambiguousRun = await start('ambiguous');
  const beforeCrash = (await claimTask(pool, scope, options))!;
  assert.equal(await beginTaskInvoke(pool, scope, beforeCrash), true);
  await expire(ambiguousRun);
  const afterCrash = (await claimTask(pool, scope, options))!;
  assert.equal(afterCrash.ambiguous, true);
  assert.equal(await beginTaskInvoke(pool, scope, afterCrash), false);
  const failure = { runId: ambiguousRun, operationId: 'invoke', expectedRevision: 1n, error: { code: 'AMBIGUOUS_INVOKE' } };
  assert.deepEqual(await failTask(pool, scope, { ...failure, fencingToken: beforeCrash.fencingToken, attemptId: beforeCrash.attemptId }), { status: 'stale' });
  assert.deepEqual(await failTask(pool, scope, { ...failure, fencingToken: afterCrash.fencingToken, attemptId: afterCrash.attemptId }), { status: 'committed', revision: 2n });
  const run = await getRun(pool, scope, ambiguousRun);
  assert.equal(run.status, 200);
  if ('terminalOutcome' in run.body) assert.equal(run.body.terminalOutcome, 'failed');
  const unauthenticated = createTaskApi(pool, { ...options, authenticate: async () => undefined });
  assert.equal((await unauthenticated({ method: 'POST', path: '/worker/claim' }, {})).status, 401);
  const disabled = createTaskApi(pool, { ...options, alpha: false, authenticate: async () => scope });
  assert.deepEqual(await disabled({ method: 'POST', path: '/worker/claim' }, {}), { status: 409, body: { reason: 'migration_blocker' } });
  const rollbackRun = await start('rollback');
  // Inject at COMMIT, after the attempt insert and lease update have executed.
  const intercepted = (rollback: boolean) => new Proxy(pool, {
    get(target, property) {
      if (property !== 'connect') return Reflect.get(target, property, target);
      return async () => {
        const client = await pool.connect();
        return new Proxy(client, {
          get(c, prop) {
            if (prop !== 'query') {
              const value = Reflect.get(c, prop, c);
              return typeof value === 'function' ? value.bind(c) : value;
            }
            return async (...args: unknown[]) => {
              if (args[0] === 'COMMIT' && rollback) throw new Error('injected rollback');
              const result = await (c.query as (...a: unknown[]) => Promise<unknown>)(...args);
              if (args[0] === 'COMMIT' && !rollback) {
                // A separate runtime connection observes the committed attempt
                // while claimTask has not yet returned its response.
                await transaction(pool, scope, async observer => {
                  const rows = (await observer.query(
                    'SELECT a.* FROM attempts a JOIN tasks t ON (t.tenant_id,t.workspace_id,t.id)=(a.tenant_id,a.workspace_id,a.task_id) WHERE t.run_id=$1',
                    [rollbackRun])).rows;
                  assert.equal(rows.length, 1);
                });
              }
              return result;
            };
          },
        });
      };
    },
  });
  await assert.rejects(claimTask(intercepted(true), scope, options), /injected rollback/);
  await transaction(pool, scope, async c => {
    assert.equal((await c.query('SELECT lease_generation FROM tasks WHERE run_id=$1', [rollbackRun])).rows[0]!.lease_generation, '0');
    assert.equal((await c.query('SELECT * FROM attempts WHERE task_id=$1', [JSON.stringify([rollbackRun, 'invoke'])])).rowCount, 0);
  });
  const api = createTaskApi(intercepted(false), { ...options, authenticate: async () => scope });
  const claimed = await api({ method: 'POST', path: '/worker/claim', body: { attemptId: 'worker-selected' } }, {});
  assert.equal(claimed.status, 200);
  assert.notEqual((claimed.body as { attemptId: string }).attemptId, 'worker-selected');

}
