import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type pg from 'pg';
import { transaction } from './index.js';
import { afterMetricCommit } from '../metrics/commit.js';

const scope = {tenantId:'tenant',workspaceId:'workspace'};
function connection() {
  const queries: string[] = [];
  let releases = 0;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) { queries.push(sql); return {rows:[]}; },
    release() { releases++; },
  });
  return {pool:{async connect() { return client; }} as unknown as pg.Pool,queries,releases:() => releases};
}

test('transaction retries deadlocks and unavailable locks after rollback, observing only the commit', async () => {
  for (const code of ['40P01','55P03']) {
    const db = connection();
    let attempts = 0, committed = 0;
    assert.equal(await transaction(db.pool,scope,async client => {
      afterMetricCommit(client,() => { committed++; });
      if (++attempts === 1) throw Object.assign(new Error('contention'),{code});
      return 'done';
    }), 'done');
    assert.equal(attempts,2);
    assert.equal(committed,1);
    assert.equal(db.releases(),2);
    assert.deepEqual(db.queries.filter(q => ['BEGIN','COMMIT','ROLLBACK'].includes(q)),['BEGIN','ROLLBACK','BEGIN','COMMIT']);
  }
});

test('transaction retries are bounded and unrelated failures are not retried', async () => {
  for (const [code,expectedAttempts] of [['40P01',4],['55P03',4],['23514',1]] as const) {
    const db = connection();
    let attempts = 0;
    const error = Object.assign(new Error('failure'),{code});
    await assert.rejects(transaction(db.pool,scope,async () => { attempts++; throw error; }),e => e === error);
    assert.equal(attempts,expectedAttempts);
    assert.equal(db.releases(),expectedAttempts);
    assert.equal(db.queries.filter(q => q === 'ROLLBACK').length,expectedAttempts);
  }
});
