import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { startRuntime } from '../main.js';
import { validFixtures } from '../config/fixtures.js';
import pg from 'pg';
import { migrate } from '../persistence/migrate.js';
import { transaction } from '../persistence/index.js';
import { clusterApi, withNamespace } from '../persistence/harness.js';
import { dropTestDatabase } from '../persistence/test-cleanup.js';
import { publishDefinition } from '../definitions/index.js';
import { startRun, failTask } from '../runs/index.js';
import { claimTask } from '../tasks/index.js';
import { fireDueTimer } from '../graph/timers.js';
import { applyTransition } from '../transitions/index.js';
import { MetricsPage, postgresTotalsReader } from './page.js';
import { MetricsRegistry, engineMetrics } from './registry.js';
import type { Node } from '../graph/types.js';

// No database skip: the package's own test command must exercise the real boundary.
test('metrics real PostgreSQL: installation totals, RLS, committed counters, cancellation and query plan', { timeout: 90000 }, async t => {
  await withNamespace(clusterApi(), process.env, async () => {
    const suffix = randomBytes(6).toString('hex');
    const owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`, database = `fw_test_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const adminSettings = { host: process.env.PGHOST!, port: Number(process.env.PGPORT), user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE!, max: 2 };
    const admin = new pg.Client(adminSettings); await admin.connect();
    let pool: pg.Pool | undefined, migrationClient: pg.Client | undefined;
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      const settings = { ...adminSettings, database, user: owner, password };
      assert.equal(await migrate(settings, runtime), 11); assert.equal(await migrate(settings, runtime), 0);
      migrationClient = new pg.Client(settings); await migrationClient.connect();
      pool = new pg.Pool({ ...settings, user: runtime }); pool.on('error', () => {});
      const runtimePool = pool;
      const scope = { tenantId: 'metrics-a', workspaceId: 'one', actorSubject: 'test' };
      const read = postgresTotalsReader({ ...settings, user: runtime });
      const totals = () => read(new AbortController().signal);
      const starts = () => Number(/falcone_workflow_starts_total\{outcome="success"\} (\d+)/.exec(engineMetrics.render(0))![1]);
      let lastPlanHash = '';
      let flow = 0;
      const launch = async (nodes: Node[], workspaceId = 'one') => {
        const flowRef = `metrics-${++flow}`, scoped = { ...scope, workspaceId };
        const publication = await publishDefinition(runtimePool, scoped, { flowRef, definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { nodes } } });
        assert('compiledPlanHash' in publication.body);
        lastPlanHash = publication.body.compiledPlanHash;
        const result = await startRun(runtimePool, scoped, { flowRef, definitionVersion: '1', compiledPlanHash: publication.body.compiledPlanHash, idempotencyKey: 'start' });
        assert.equal(result.status, 201); assert('runId' in result.body); return result.body.runId;
      };
      await t.test('only runtime receives EXECUTE; definer has a fixed path and no arguments', async () => {
        const permissions = await pool!.query(`SELECT has_function_privilege($1,'public.workflow_metrics_totals()','EXECUTE') AS runtime,
          has_function_privilege('pg_signal_backend','public.workflow_metrics_totals()','EXECUTE') AS unrelated,
          p.prosecdef,p.pronargs,p.proconfig,
          EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
          FROM pg_proc p WHERE oid='public.workflow_metrics_totals()'::regprocedure`, [runtime]);
        assert.deepEqual(permissions.rows, [{ runtime: true, unrelated: false, prosecdef: true, pronargs: 0, proconfig: ['search_path=pg_catalog'], public: false }]);
      });
      await t.test('both replicas read waits across workspaces without exposing their rows', async () => {
        await launch([{ id: 'a', type: 'wait', duration: 'PT1H' }]);
        await launch([{ id: 'a', type: 'approval' }], 'two');
        const first = new MetricsPage(read, new MetricsRegistry());
        const second = new MetricsPage(postgresTotalsReader({ ...settings, user: runtime }), new MetricsRegistry());
        const bodies = await Promise.all([first.render(), second.render()]);
        for (const body of bodies) {
          assert.match(body, /waiting_runs\{wait_kind="timer"\} 1/);
          assert.match(body, /waiting_runs\{wait_kind="approval"\} 1/);
          assert.match(body, /use max\(\) across engine replicas/);
          assert.ok(!body.includes('metrics-a'));
        }
        await transaction(pool!, scope, async client => {
          assert.equal((await client.query("SELECT count(*)::int AS n FROM runs WHERE workspace_id='two'")).rows[0].n, 0);
          assert.equal((await client.query('SELECT count(*)::int AS n FROM runs')).rows[0].n, 1);
        });
      });
      await t.test('starts, transitions, queue age, running, retries, lease expiries and timer lag move', async () => {
        const startsBefore = starts();
        const before = engineMetrics.render(0);
        const id = await launch([{ id: 'a', type: 'task', taskType: 'http.request', retryPolicy: { maxAttempts: 3, initialInterval: 'PT1H' } }]);
        assert.equal(starts(), startsBefore + 1);
        const replay = await startRun(runtimePool, scope, { flowRef: `metrics-${flow}`, definitionVersion: '1',
          compiledPlanHash: lastPlanHash, idempotencyKey: 'start' });
        assert.equal(replay.status, 200);
        assert.equal(starts(), startsBefore + 1);
        assert.notEqual(engineMetrics.render(0), before);
        assert.match(engineMetrics.render(0), /start_acknowledgement_seconds_count\{outcome="success"\} 4/);
        await transaction(pool!, scope, async client => {
          await client.query("UPDATE node_occurrences SET state=jsonb_set(state,'{readyAt}',to_jsonb(clock_timestamp()-interval '10 seconds')) WHERE run_id=$1 AND state->>'status'='ready'", [id]);
        });
        assert.ok((await totals()).task_types.connector!.queue_age_seconds >= 10);
        const claim = await claimTask(pool!, scope, { alpha: true, omitInvokeReferences: true, async credentialForRun() { throw Error('unused'); } }, ['http.request']);
        assert.ok(claim && claim.type === 'http.request');
        assert.equal((await totals()).task_types.connector!.running, 1);
        assert.equal((await failTask(pool!, scope, { ...claim, expectedRevision: BigInt(claim.expectedRevision), error: { code: 'DOWNSTREAM_BUSY' } })).status, 'committed');
        assert.equal((await totals()).waiting.retry, 1);
        assert.match(engineMetrics.render(0), /retries_total\{task_type="connector"\} 1/);
        await launch([{ id: 'b', type: 'task', taskType: 'http.request', retryPolicy: { maxAttempts: 1 } }]);
        const lease = await claimTask(pool!, scope, { alpha: true, omitInvokeReferences: true, async credentialForRun() { throw Error('unused'); } }, ['http.request']);
        assert.ok(lease);
        await transaction(pool!, scope, async client => {
          await client.query("UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb(clock_timestamp()-interval '5 seconds')) WHERE run_id=$1 AND state->'lease' IS NOT NULL", [lease.runId]);
          await client.query("UPDATE timers SET due_at=clock_timestamp()-interval '5 seconds' WHERE run_id=$1 AND payload->>'kind'='lease'", [lease.runId]);
        });
        assert.ok((await totals()).timer_lag_seconds >= 5);
        assert.equal(await fireDueTimer(pool!, scope), true);
        assert.match(engineMetrics.render(0), /lease_expiries_total\{task_type="connector"\} 1/);
      });
      await t.test('legacy NULL-payload timers do not contribute dispatch lag', async () => {
        const id = await launch([{ id: 'a', type: 'approval' }], 'legacy-timers');
        await transaction(pool!, { ...scope, workspaceId: 'legacy-timers' }, async client => {
          await client.query("INSERT INTO timers (tenant_id,workspace_id,run_id,id,due_at) VALUES ($1,$2,$3,'legacy',clock_timestamp()-interval '1 day')", [scope.tenantId, 'legacy-timers', id]);
        });
        assert.equal(await fireDueTimer(pool!, { ...scope, workspaceId: 'legacy-timers' }), false);
        assert.ok((await totals()).timer_lag_seconds < 60, 'ignored legacy timer must not inflate lag');
      });
      await t.test('sub-flow waits use their own closed wait kind', async () => {
        const before = starts();
        const childScope = { ...scope, workspaceId: 'children' };
        const child = await publishDefinition(pool!, childScope, { flowRef: 'metrics-child', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { nodes: [{ id: 'a', type: 'approval' }] } } });
        assert('compiledPlanHash' in child.body);
        await launch([{ id: 'child', type: 'sub-flow', flowRef: 'metrics-child', definitionVersion: '1', compiledPlanHash: child.body.compiledPlanHash }], childScope.workspaceId);
        assert.equal(starts(), before + 1, 'parent counts before child dispatch');
        assert.equal(await fireDueTimer(pool!, childScope), true);
        assert.equal((await totals()).waiting['sub-flow'], 1);
        assert.equal(starts(), before + 2, 'parent and committed child each count once');
      });
      await t.test('rolled back transitions count nothing and contention has a closed operation', async () => {
        const id = await launch([{ id: 'a', type: 'approval' }]);
        const before = engineMetrics.render(0);
        await assert.rejects(transaction(pool!, scope, async client => {
          await applyTransition(client, scope, { runId: id, expectedRevision: 1n, state: { executionStatus: 'waiting' }, events: [], tasks: [], timers: [], outbox: [], audit: [] }, { async append() {} });
          throw Error('rollback');
        }), /rollback/);
        assert.equal(engineMetrics.render(0), before);
        await assert.rejects(transaction(pool!, scope, async client => {
          await client.query("DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='test contention'; END $$");
        }), { code: '40001' });
        assert.match(engineMetrics.render(0), /database_contention_total\{operation="transition"\} 1/);
        const transitionCount = () => Number(/transitions_total\{outcome="success"\} (\d+)/.exec(engineMetrics.render(0))![1]);
        const committedBefore = transitionCount();
        const change = { runId: id, expectedRevision: 1n, state: { executionStatus: 'waiting' }, events: [], tasks: [], timers: [], outbox: [], audit: [] };
        await assert.rejects(transaction(pool!, scope, async client => {
          await applyTransition(client, scope, change, { async append() {} });
          await client.query("DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='retry'; END $$");
        }), { code: '40001' });
        await transaction(pool!, scope, client => applyTransition(client, scope, change, { async append() {} }));
        assert.equal(transitionCount(), committedBefore + 1);

      });
      await t.test('terminal timer settlement counts its expiry once after savepoint rollback', async () => {
        const settlementScope = { ...scope, workspaceId: 'lease-settlement' };
        await launch([{ id: 'a', type: 'task', taskType: 'http.request', retryPolicy: { maxAttempts: 1 } }], settlementScope.workspaceId);
        const claim = await claimTask(pool!, settlementScope, { alpha: true, omitInvokeReferences: true, async credentialForRun() { throw Error('unused'); } }, ['http.request']);
        assert.ok(claim);
        await transaction(pool!, settlementScope, async client => {
          await client.query("UPDATE node_occurrences SET state=jsonb_set(jsonb_set(state,'{lease,until}',to_jsonb(clock_timestamp()-interval '5 seconds')),'{lease,invokeStarted}','true') WHERE state->'lease' IS NOT NULL");
          await client.query("UPDATE timers SET due_at=clock_timestamp()-interval '5 seconds',failure_count=4 WHERE payload->>'kind'='lease'");
        });
        assert.equal(await fireDueTimer(pool!, settlementScope, () => {}, async () => ({
          async transition() { throw Error('injected interpreter failure'); }, async close() {},
        })), true);
        assert.match(engineMetrics.render(0), /lease_expiries_total\{task_type="connector"\} 2/);
        assert.equal(await fireDueTimer(pool!, settlementScope), false);
        assert.match(engineMetrics.render(0), /lease_expiries_total\{task_type="connector"\} 2/);
      });
      await t.test('50,000 finished runs and 1,000 open tasks: bounded indexed aggregate and redaction', async () => {
        await transaction(pool!, scope, async client => {
          await client.query(`INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version)
            SELECT $1,$2,'finished-'||n,'{"executionStatus":"terminal","terminalOutcome":"succeeded"}','fixture','v1' FROM generate_series(1,50000) n`, [scope.tenantId, scope.workspaceId]);
          await client.query(`INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version)
            SELECT $1,$2,'open-'||n,'{"executionStatus":"running"}','fixture','v1' FROM generate_series(1,1000) n`, [scope.tenantId, scope.workspaceId]);
          await client.query(`INSERT INTO node_occurrences (tenant_id,workspace_id,run_id,id,state)
            SELECT $1,$2,'open-'||n,'fixture-'||n,jsonb_build_object('status','ready','type','private-marker-task','readyAt',clock_timestamp()-interval '1 minute') FROM generate_series(1,1000) n`, [scope.tenantId, scope.workspaceId]);
        });
        await transaction(pool!, scope, async client => {
          await client.query(`INSERT INTO tasks (tenant_id,workspace_id,run_id,id,operation_id)
            SELECT $1,$2,'open-'||n,'fixture-'||n,'fixture' FROM generate_series(1,1000) n`, [scope.tenantId, scope.workspaceId]);
        });
        await migrationClient!.query('ANALYZE public.runs'); await migrationClient!.query('ANALYZE public.node_occurrences');
        const started = performance.now(); const value = await totals();
        assert.ok(performance.now() - started < 200, 'aggregate including connection setup must stay below 200 ms');
        assert.ok(value.task_types.other!.queue_age_seconds >= 60);
        const logs: unknown[][] = [];
        const originalError = console.error;
        console.error = (...args: unknown[]) => { logs.push(args); };
        try {
          for (const [unavailable, metricsRead] of [read, postgresTotalsReader({ ...settings, user: runtime, port: 1 })].entries()) {
            const engine = startRuntime({ env: { ...validFixtures.engine, FW_DB_RUNTIME_USER: runtime, FW_DB_RUNTIME_PASSWORD: password },
              listen: false, metricsRead, log: line => { logs.push([line]); } });
            assert.ok(engine.metricsServer);
            engine.metricsServer.listen(0, '127.0.0.1');
            await once(engine.metricsServer, 'listening');
            try {
              const address = engine.metricsServer.address(); assert.ok(address && typeof address !== 'string');
              const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
              assert.equal(response.status, 200);
              const page = await response.text();
              assert.ok(!page.includes('private-marker-task'));
              assert.ok(page.includes(`database_unavailable{process_role="engine"} ${unavailable}`));
            } finally { await new Promise<void>(resolve => engine.metricsServer!.close(() => resolve())); }
          }
          assert.ok(!JSON.stringify(logs).includes('private-marker-task'));
        } finally { console.error = originalError; }
        const sql = (await migrationClient!.query("SELECT prosrc FROM pg_proc WHERE oid='public.workflow_metrics_totals()'::regprocedure")).rows[0].prosrc as string;
        const plan = await migrationClient!.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ' + sql);
        const planText = plan.rows.map(row => row['QUERY PLAN']).join('\n');
        t.diagnostic(planText);
        assert.match(planText, /metrics_ready_occurrences|Bitmap|Index/);
      });
      await t.test('a read blocked over two seconds is terminated and cached totals age', async () => {
        let now = 0;
        const page = new MetricsPage(read, new MetricsRegistry(), () => now);
        await page.render();
        await migrationClient!.query('BEGIN');
        await migrationClient!.query('LOCK TABLE public.node_occurrences IN ACCESS EXCLUSIVE MODE');
        try {
          now = 15000; const started = performance.now(); const text = await page.render();
          assert.ok(performance.now() - started < 2500);
          assert.match(text, /database_unavailable\{process_role="engine"\} 1/);
          assert.match(text, /metrics_age_seconds 15/);
          now = 20000; assert.match(await page.render(), /metrics_age_seconds 20/);
        } finally { await migrationClient!.query('ROLLBACK'); }
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND query LIKE 'SELECT public.workflow_metrics_totals%' AND state='active'", [database])).rows[0].n, 0);
      });
      await t.test('database connection failure still produces exposition', async () => {
        const body = await new MetricsPage(postgresTotalsReader({ ...settings, user: runtime, port: 1 }), new MetricsRegistry()).render();
        assert.match(body, /database_unavailable\{process_role="engine"\} 1/);
      });
    } finally {
      await pool?.end(); await migrationClient?.end();
      await dropTestDatabase(admin, database);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`); await admin.query(`DROP ROLE IF EXISTS ${owner}`); await admin.end();
    }
  });
});
