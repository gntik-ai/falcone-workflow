import { dropTestDatabase, observeTestPool } from '../persistence/test-cleanup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../persistence/migrate.js';
import { transaction, type ConnectionSettings } from '../persistence/index.js';
import { publishDefinition } from '../definitions/index.js';
import { startRun, getRun, completeTask, failTask } from '../runs/index.js';
import { claimTask, beginTaskInvoke, heartbeatTask, type HostedClaimedTask } from '../tasks/index.js';
import { fireDueTimer } from './timers.js';

// Local PostgreSQL only. Missing settings or an unavailable database fail rather
// than turning an unexecuted durability contract into a green check.
test('unstarted expired claims requeue without consuming execution attempts', { timeout: 30_000 }, async t => {
  for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) {
    assert.ok(process.env[name], `Missing database setting ${name}`);
  }
  const settings: ConnectionSettings = {
    host: process.env.PGHOST!, port: Number(process.env.PGPORT),
    user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE!, max: 2,
  };
  const suffix = randomBytes(8).toString('hex');
  const database = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
  const password = randomBytes(24).toString('hex');
  const admin = observeTestPool(new pg.Pool(settings));
  let pool: pg.Pool | undefined;
  try {
    await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
    await migrate({ ...settings, database, user: owner, password }, runtime);
    pool = observeTestPool(new pg.Pool({ ...settings, database, user: runtime, password }));
    const db = pool;
    const scope = { tenantId: 'lease-recovery', workspaceId: 'w', actorSubject: 'test' };
    const claim = async () => {
      const task = await claimTask(db, scope, { alpha: true, omitInvokeReferences: true,
        async credentialForRun() { throw new Error('Hosted claims need no credential'); },
      }, ['http.request']);
      assert.ok(task && task.type === 'http.request');
      return task;
    };
    const complete = (task: HostedClaimedTask) => completeTask(db, scope, {
      ...task, expectedRevision: BigInt(task.expectedRevision), result: { status: 'completed', output: 'ok' },
    });
    const drain = async () => {
      for (let n = 0; n < 20; n++) if (!await fireDueTimer(db, scope)) return;
      assert.fail('Timer recovery did not settle');
    };
    const expire = (task: HostedClaimedTask) => transaction(db, scope, async client => {
      await client.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb('2000-01-01T00:00:00Z'::text))
        WHERE run_id=$1 AND id=$2`, [task.runId, JSON.stringify([task.runId, task.operationId])]);
      await client.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='lease'", [task.runId]);
    });
    for (const maxAttempts of [1, 3]) await t.test(`maxAttempts ${maxAttempts}`, async () => {
      const publication = await publishDefinition(db, scope, {
        flowRef: `lease-${maxAttempts}`, definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { nodes: [
          { id: 'work', type: 'task', taskType: 'http.request', retryPolicy: { maxAttempts, initialInterval: 'PT0S',
            timeouts: { startToClose: 'PT30S', heartbeat: 'PT20S', scheduleToClose: 'PT60S' } } },
        ] } },
      });
      assert.equal(publication.status, 201); assert.ok('compiledPlanHash' in publication.body);
      const started = await startRun(db, scope, { flowRef: `lease-${maxAttempts}`, definitionVersion: '1',
        compiledPlanHash: publication.body.compiledPlanHash, idempotencyKey: 'one' });
      assert.equal(started.status, 201); assert.ok('runId' in started.body);
      let old = await claim();
      // Recovery also preserves an already consumed attempt: it must neither
      // reset the retry budget nor charge another attempt for the reservation.
      if (maxAttempts > 1) {
        assert.equal((await failTask(db, scope, { ...old, expectedRevision: BigInt(old.expectedRevision),
          error: { code: 'DOWNSTREAM_BUSY' } })).status, 'committed');
        await drain(); old = await claim(); assert.equal(old.attempt, 2);
      }
      const deadline = await transaction(db, scope, async client =>
        (await client.query("SELECT due_at FROM timers WHERE run_id=$1 AND payload->>'kind'='scheduleToClose'", [old.runId])).rows);
      const before = await getRun(db, scope, old.runId);
      await expire(old); await drain();
      assert.deepEqual(await getRun(db, scope, old.runId), before);
      assert.equal((await complete(old)).status, 'stale');
      assert.equal(await beginTaskInvoke(db, scope, old), false);
      assert.equal((await heartbeatTask(db, scope, old)).accepted, false);
      await transaction(db, scope, async client => {
        assert.deepEqual((await client.query("SELECT due_at FROM timers WHERE run_id=$1 AND payload->>'kind'='scheduleToClose'", [old.runId])).rows, deadline);
        assert.equal((await client.query("SELECT 1 FROM timers WHERE run_id=$1 AND payload->>'kind' IN ('lease','heartbeat','startToClose')", [old.runId])).rowCount, 0);
      });
      const replacement = await claim();
      assert.equal(replacement.operationId, old.operationId);
      assert.equal(replacement.attempt, old.attempt);
      assert.notEqual(replacement.attemptId, old.attemptId);
      assert.ok(BigInt(replacement.fencingToken) > BigInt(old.fencingToken));
      assert.equal(replacement.ambiguous, false);
      assert.equal((await complete(old)).status, 'stale');
      assert.equal(await beginTaskInvoke(db, scope, replacement), true);
      assert.equal((await complete(replacement)).status, 'committed');
      assert.equal((await complete(old)).status, 'stale');
      const run = await getRun(db, scope, old.runId);
      assert.ok('terminalOutcome' in run.body); assert.equal(run.body.terminalOutcome, 'succeeded');
      await transaction(db, scope, async client => {
        assert.equal((await client.query("SELECT 1 FROM node_occurrences WHERE run_id=$1 AND state->>'status'='done'", [old.runId])).rowCount, 1);
        assert.equal((await client.query('SELECT 1 FROM timers WHERE run_id=$1', [old.runId])).rowCount, 0);
      });
    });
    for (const retryAmbiguous of [false, true]) await t.test(`begun claim, retryAmbiguous ${retryAmbiguous}`, async () => {
      const flowRef = `begun-${retryAmbiguous}`;
      const publication = await publishDefinition(db, scope, { flowRef, definitionVersion: '1',
        definition: { apiVersion: 'v1.0', graph: { nodes: [{ id: 'work', type: 'task', taskType: 'http.request',
          retryPolicy: { maxAttempts: 2, initialInterval: 'PT0S', retryAmbiguous } }] } } });
      assert.equal(publication.status, 201); assert.ok('compiledPlanHash' in publication.body);
      const started = await startRun(db, scope, { flowRef, definitionVersion: '1',
        compiledPlanHash: publication.body.compiledPlanHash, idempotencyKey: 'one' });
      assert.equal(started.status, 201); assert.ok('runId' in started.body);
      const old = await claim();
      assert.equal(await beginTaskInvoke(db, scope, old), true);
      await expire(old); await drain();
      assert.equal((await complete(old)).status, 'stale');
      assert.equal(await beginTaskInvoke(db, scope, old), false);
      assert.equal((await heartbeatTask(db, scope, old)).accepted, false);
      if (retryAmbiguous) {
        const replacement = await claim();
        assert.equal(replacement.attempt, 2);
        assert.notEqual(replacement.operationId, old.operationId);
        assert.equal((await complete(replacement)).status, 'committed');
      } else {
        const next = await claimTask(db, scope, { alpha: true, omitInvokeReferences: true,
          async credentialForRun() { throw new Error('No repeated call allowed'); },
        }, ['http.request']);
        assert.equal(next, null);
      }
      const run = await getRun(db, scope, old.runId);
      assert.ok('terminalOutcome' in run.body);
      assert.equal(run.body.terminalOutcome, retryAmbiguous ? 'succeeded' : 'failed');
      if (!retryAmbiguous) {
        assert.ok('error' in run.body);
        assert.equal((run.body.error as { code: string }).code, 'LEASE_EXPIRED');
      }
    });
  } finally {
    await pool?.end();
    try { await dropTestDatabase(admin, database); }
    finally {
      try { await admin.query(`DROP ROLE IF EXISTS ${runtime}`); }
      finally { try { await admin.query(`DROP ROLE IF EXISTS ${owner}`); } finally { await admin.end(); } }
    }
  }
});
