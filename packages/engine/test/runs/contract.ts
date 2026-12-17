import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type pg from 'pg';
import { startRun, getRun, type StartResult, type StartRunRequest } from '../../src/runs/index.js';
import { transaction, type ConnectionSettings } from '../../src/persistence/index.js';
export async function runContract(pool: pg.Pool, settings: ConnectionSettings): Promise<void> {
  const scope = { tenantId: 'a', workspaceId: 'w' };
  const input: StartRunRequest = { flowRef: 'flow', definitionVersion: 'v1', compiledPlanHash: 'published', idempotencyKey: 'start' };
  async function snapshot() {
    return transaction(pool, scope, async c => {
      const result: Record<string, unknown[]> = {};
      for (const table of ['runs','tasks','run_events','audit_records','start_idempotency'])
        result[table] = (await c.query(`SELECT * FROM ${table} ORDER BY 1,2,3,4`)).rows;
      return result;
    });
  }
  async function child(mode: string, request: StartRunRequest): Promise<StartResult | undefined> {
    return new Promise((resolve, reject) => {
      const worker = fork(new URL('./process.js', import.meta.url), [], { stdio: ['ignore','ignore','inherit','ipc'] });
      let result: StartResult | undefined;
      let killed = false;
      const timeout = setTimeout(() => { worker.kill('SIGKILL'); reject(Error('start fixture timed out')); }, 15000);
      worker.on('message', value => {
        if (value === 'kill') { killed = true; worker.kill('SIGKILL'); }
        else result = value as StartResult;
      });
      worker.on('error', reject);
      worker.on('exit', (code, signal) => {
        clearTimeout(timeout);
        if ((killed && signal === 'SIGKILL') || (code === 0 && result)) resolve(result);
        else reject(Error('start fixture failed'));
      });
      worker.send({ settings, input: request, mode });
    });
  }
  const before = await snapshot();
  assert.deepEqual(await startRun(pool, scope, { ...input, compiledPlanHash: 'unknown' }), { status: 422, body: { reason: 'unknown_plan' } });
  assert.deepEqual(await startRun(pool, { tenantId: 'b', workspaceId: 'w' }, input), { status: 422, body: { reason: 'unknown_plan' } });
  assert.deepEqual(await startRun(pool, scope, { ...input, definitionVersion: 'v2' }), { status: 422, body: { reason: 'unsupported_version' } });
  assert.deepEqual(await snapshot(), before);
  await child('before', input);
  assert.deepEqual(await snapshot(), before);
  const started = await startRun(pool, scope, { ...input, tenantId: 'forged', workspaceId: 'forged' } as StartRunRequest);
  assert.equal(started.status, 201);
  if (!('runId' in started.body)) throw Error('missing receipt');
  const runId = started.body.runId;
  const committed = await snapshot();
  for (const table of Object.keys(before)) assert.equal(committed[table]!.length, before[table]!.length + 1, table);
  const run = committed.runs!.find(row => (row as { id: string }).id === runId) as { tenant_id: string; workspace_id: string };
  assert.equal(run.tenant_id, 'a'); assert.equal(run.workspace_id, 'w');
  assert.deepEqual(await startRun(pool, scope, input), { status: 200, body: started.body });
  assert.deepEqual(await startRun(pool, scope, { ...input, labels: { changed: 'yes' } }), { status: 409, body: { reason: 'idempotency_conflict' } });
  assert.deepEqual(await snapshot(), committed);
  assert.deepEqual(await getRun(pool, scope, runId), { status: 200, body: { ...started.body, executionStatus: 'pending', terminalOutcome: 'none' } });
  assert.equal((await getRun(pool, { ...scope, tenantId: 'b' }, runId)).status, 404);
  assert.equal((await getRun(pool, { ...scope, workspaceId: 'other' }, runId)).status, 404);
  const afterInput = { ...input, idempotencyKey: 'after' };
  await child('after', afterInput);
  const after = await snapshot();
  const replay = await startRun(pool, scope, afterInput);
  assert.equal(replay.status, 200);
  assert.deepEqual(await snapshot(), after);
  const raceInput = { ...input, idempotencyKey: 'race' };
  const raced = await Promise.all([child('race', raceInput), child('race', raceInput)]);
  assert.deepEqual(raced.map(r => r?.status).sort(), [200,201]);
  assert.deepEqual(raced[0]!.body, raced[1]!.body);
  const final = await snapshot();
  for (const table of Object.keys(before)) assert.equal(final[table]!.length, after[table]!.length + 1, table);
}
