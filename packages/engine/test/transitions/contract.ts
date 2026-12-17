import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type pg from 'pg';
import { transaction, type ConnectionSettings } from '../../src/persistence/index.js';
import { nonProductionOutboxSimulator } from './outbox-simulator.js';
import { commitTransition, RevisionConflict, type Transition } from '../../src/transitions/index.js';

export async function transitionContract(pool: pg.Pool, settings: ConnectionSettings): Promise<void> {
  const scope = { tenantId: 'a', workspaceId: 'w' };
  await transaction(pool, scope, c => c.query("INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version) VALUES ('a','w','transition','{}','hash','v1')"));
  const change: Transition = { runId: 'transition', expectedRevision: 0n, state: { step: 1 },
    events: [{ kind: 'first' }, { kind: 'second' }], tasks: [{ operationId: 'successor' }],
    timers: [{ id: 'timer', dueAt: new Date() }], outbox: [{ id: 'outbox', payload: {} }], audit: [{ id: 'audit-transition', payload: {} }] };
  async function snapshot() {
    return transaction(pool, scope, async c => {
      const rows: Record<string, unknown[]> = {};
      for (const table of ['runs','run_events','tasks','timers','test_outbox_simulator','audit_records']) {
        rows[table] = (await c.query(`SELECT * FROM ${table} WHERE tenant_id=$1 AND workspace_id=$2 AND ${table === 'runs' ? 'id' : 'run_id'}=$3 ORDER BY 1,2,3,4`, ['a','w','transition'])).rows;
      }
      return rows;
    });
  }
  const before = await snapshot();
  // The adapter runs after event/state/work writes, so this failure must undo them all.
  await assert.rejects(commitTransition(pool, scope, change, { async append(c, s, r, records) {
    await nonProductionOutboxSimulator.append(c,s,r,records); throw Error('injected failure');
  } }), /injected failure/);
  assert.deepEqual(await snapshot(), before);
  const outcomes = await Promise.all([0,1].map(() => new Promise<string>((resolve, reject) => {
    const child = fork(new URL('./race-process.js', import.meta.url), [], { stdio: ['ignore','ignore','inherit','ipc'] });
    let outcome: string;
    child.on('message', value => { outcome = String(value); });
    child.on('error', reject);
    child.on('exit', code => code === 0 && outcome ? resolve(outcome) : reject(Error('race process failed')));
    const { expectedRevision: _revision, timers: _timers, ...serializable } = change;
    child.send({settings,change:serializable});
  })));
  assert.deepEqual(outcomes.sort(), ['committed','conflict']);
  const committed = await snapshot();
  assert.equal((committed.runs![0] as {revision:string}).revision, '1');
  assert.deepEqual((committed.runs![0] as {state:unknown}).state, change.state);
  for (const [table, rows] of Object.entries(committed)) {
    assert.equal(rows.length, table === 'run_events' ? 2 : 1, table);
    for (const row of rows as {tenant_id:string;workspace_id:string}[]) {
      assert.equal(row.tenant_id,'a'); assert.equal(row.workspace_id,'w');
    }
  }
  await assert.rejects(commitTransition(pool, scope, change, nonProductionOutboxSimulator), RevisionConflict);
  assert.deepEqual(await snapshot(), committed);
  const next = { ...change, expectedRevision: 1n, timers: [], outbox: [], audit: [] };
  await assert.rejects(commitTransition(pool, scope, next, nonProductionOutboxSimulator), {code:'23505'});
  assert.deepEqual(await snapshot(), committed);
  // Timer identity is independently unique as well.
  await assert.rejects(commitTransition(pool, scope, {...next,tasks:[],timers:change.timers}, nonProductionOutboxSimulator), {code:'23505'});
  assert.deepEqual(await snapshot(), committed);
  assert.equal(await commitTransition(pool,scope,{...next,tasks:[]},nonProductionOutboxSimulator),2n);
  const final = await snapshot();
  assert.deepEqual((final.run_events as {sequence:string}[]).map(row=>row.sequence), ['1','2','3','4']);
}
