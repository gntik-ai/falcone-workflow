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
      { id: 'invoke', type: 'functions.invoke', target: 'res_function', input: { kind: 'literal', value: { x: 1 } } },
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
  assert.deepEqual(first.credential, reference);
  assert.deepEqual(first.input, { x: 1 });
  assert.deepEqual(lineages, [{ ...scope, runId, rootRunId: runId }]);
  await expire(runId);
  const completion = { runId, operationId: 'invoke', expectedRevision: 1n, result: { status: 'completed' as const, output: 42 } };
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: first.fencingToken }), { status: 'stale' });
  assert.equal(await beginTaskInvoke(pool, scope, first), false);
  const second = (await claimTask(pool, scope, options))!;
  assert.equal(BigInt(second.fencingToken), BigInt(first.fencingToken) + 1n);
  assert.equal(second.ambiguous, false);
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: first.fencingToken }), { status: 'stale' });
  assert.deepEqual(await completeTask(pool, scope, completion), { status: 'stale' });
  assert.equal(await beginTaskInvoke(pool, scope, second), true);
  assert.equal(await beginTaskInvoke(pool, scope, second), false);
  assert.deepEqual(await completeTask(pool, scope, { ...completion, fencingToken: second.fencingToken }), { status: 'committed', revision: 2n });
  assert.equal(await claimTask(pool, scope, options), null);
  const ambiguousRun = await start('ambiguous');
  const beforeCrash = (await claimTask(pool, scope, options))!;
  assert.equal(await beginTaskInvoke(pool, scope, beforeCrash), true);
  await expire(ambiguousRun);
  const afterCrash = (await claimTask(pool, scope, options))!;
  assert.equal(afterCrash.ambiguous, true);
  assert.equal(await beginTaskInvoke(pool, scope, afterCrash), false);
  const failure = { runId: ambiguousRun, operationId: 'invoke', expectedRevision: 1n, error: { code: 'AMBIGUOUS_INVOKE' } };
  assert.deepEqual(await failTask(pool, scope, { ...failure, fencingToken: beforeCrash.fencingToken }), { status: 'stale' });
  assert.deepEqual(await failTask(pool, scope, { ...failure, fencingToken: afterCrash.fencingToken }), { status: 'committed', revision: 2n });
  const run = await getRun(pool, scope, ambiguousRun);
  assert.equal(run.status, 200);
  if ('terminalOutcome' in run.body) assert.equal(run.body.terminalOutcome, 'failed');
  const unauthenticated = createTaskApi(pool, { ...options, authenticate: async () => undefined });
  assert.equal((await unauthenticated({ method: 'POST', path: '/worker/claim' }, {})).status, 401);
  const disabled = createTaskApi(pool, { ...options, alpha: false, authenticate: async () => scope });
  assert.deepEqual(await disabled({ method: 'POST', path: '/worker/claim' }, {}), { status: 409, body: { reason: 'migration_blocker' } });
}
