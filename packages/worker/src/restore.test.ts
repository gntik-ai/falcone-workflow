import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimePool, transaction } from '@falcone-workflow/engine';
import { RestartHarness, until, invoke } from './restart-harness.js';
import { postgresClient } from './postgres-client.js';
const exec = promisify(execFile);
const entry = import.meta.resolve('@falcone-workflow/engine');
const { migrate } = await import(new URL('./persistence/migrate.js', entry).href) as typeof import('../../engine/dist/persistence/migrate.js');
async function runClient(program: 'pg_dump' | 'pg_restore', args: string[], major: number, env = process.env, allowTransactionTimeout = false) {
  const executable = await postgresClient(program, major);
  try { return (await exec(executable, args, { env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })).stdout; }
  catch (error) {
    const failure = error as Error & { code?: string | number; stderr?: string };
    // Newer restore clients emit this setting even for archives from PG16.
    // Accept exactly this single error; any other diagnostic still fails restore.
    if (allowTransactionTimeout && failure.code === 1 &&
      /^pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"\nCommand was: SET transaction_timeout = 0;\n+pg_restore: warning: errors ignored on restore: 1$/.test((failure.stderr ?? '').trim())) return '';
    if (failure.code === 'ENOENT') throw new Error(`${program} is missing; install PostgreSQL clients >=16 (tests never skip)`);
    // Never expose connection settings or command arguments in diagnostics.
    const stderr = (failure.stderr ?? '').replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[redacted connection]')
      .replace(/password\s*[=:]\s*[^\s]+/gi, 'password=[redacted]');
    throw new Error(`${program} failed (exit code ${failure.code ?? 'unknown'}): ${stderr.slice(-4000)}`);
  }
}
const tables = async (p: ReturnType<typeof runtimePool>) => (await p.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(r => String(r.tablename));
async function data(p: ReturnType<typeof runtimePool>) {
  const result: Record<string, unknown> = {};
  for (const name of await tables(p)) result[name] = (await p.query(`SELECT to_jsonb(t) AS row FROM public."${name}" t ORDER BY to_jsonb(t)::text`)).rows;
  return result;
}
async function rights(h: RestartHarness) {
  return (await h.control.query(`SELECT c.relname, p.privilege, has_table_privilege($1,c.oid,p.privilege) AS allowed
    FROM pg_class c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(privilege)
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' ORDER BY 1,2`, [h.runtime])).rows;
}

test('RC1 restore: finished history, waiting work, ambiguity, isolation and inspection (a–h)', { timeout: 90_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fw-restore-'));
  const source = new RestartHarness(); const copy = new RestartHarness();
  try {
    await source.init();
    const serverMajor = Math.floor(Number((await source.control.query('SHOW server_version_num')).rows[0].server_version_num) / 10000);
    const client = (program: 'pg_dump' | 'pg_restore', args: string[]) => runClient(program, args, serverMajor);
    const versions: Record<string, number> = {};
    for (const program of ['pg_dump', 'pg_restore'] as const) {
      const version = await client(program, ['--version']);
      versions[program] = Number(version.match(/(\d+)\./)?.[1]);
      assert.ok(versions[program]! >= 16, `${program} >=16 required; never skip`);
    }
    assert.ok(versions.pg_dump! >= serverMajor, `pg_dump major must be >= source server major ${serverMajor}`);
    assert.ok(versions.pg_restore! >= serverMajor, 'pg_restore must not be older than the server');
    const finished = await source.start('finished', invoke()); await source.end(finished.run.runId);
    const failed = await source.start('failed', { apiVersion: 'v1.0', graph: { timeout: 'PT0S', nodes: [{ id: 'pause', type: 'wait', duration: 'P2D' }] } });
    await source.end(failed.run.runId, 'failed');
    const histories = [await source.snapshot(finished.run.runId), await source.snapshot(failed.run.runId)];
    // A real foreign-workspace row must survive the dump, yet remain invisible.
    await source.control.query(`INSERT INTO runs SELECT tenant_id,'foreign-workspace',id,revision,root_id,parent_id,state,plan_hash,interpreter_version,deadline FROM runs WHERE id=$1`, [finished.run.runId]);
    const task = invoke().graph.nodes[0]!;
    const pause = await source.start('pause', { apiVersion: 'v1.0', graph: { nodes: [{ id: 'pause', type: 'wait', duration: 'P2D', next: 'work' }, task] } });
    const approval = await source.start('approval', { apiVersion: 'v1.0', graph: { nodes: [{ id: 'approve', type: 'approval', next: 'work' }, task] } });
    // Gate the third pass after two durable passes, without relying on process timing.
    source.holdBegin = true;
    const loop = await source.start('loop', { apiVersion: 'v1.0', graph: { nodes: [{ id: 'each', type: 'map', collection: '[1,2,3,4]', maxItems: 4, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: { ...task, input: { actionId: 'res_function', params: { item: '${item}' } } } }] } });
    // The completion gate closes before the next begin can reach the engine.
    await until('loop claim', () => source.claims.find(c => c.task.runId === loop.run.runId));
    source.holdAfterCompletions = source.completions + 2;
    source.holdBegin = false;
    await until('two loop passes committed', async () => (await source.snapshot(loop.run.runId)).filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId !== 'each').length >= 2);
    source.holdBegin = true;
    await source.kill('worker', 0); await source.kill('worker', 1);
    const loopBefore = (await source.snapshot(loop.run.runId)).filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId !== 'each').map(e => e.payload.nodeId);
    assert.ok(loopBefore.length >= 2 && loopBefore.length < 4);
    const claimed = await source.start('claimed', invoke(false, 1));
    await source.startWorker(0);
    const reserved = await until('reserved claim', () => source.claims.find(c => c.task.runId === claimed.run.runId));
    await source.kill('worker', 0);
    source.holdAfterCompletions = Infinity;
    source.holdBegin = false; source.holdCalls = true;
    const begun = await source.start('begun', invoke(false));
    await source.startWorker(1);
    const active = await until('begun claim', () => source.claims.find(c => c.task.runId === begun.run.runId));
    const activeKey = createHash('sha256').update(JSON.stringify([active.task.tenantId, active.task.workspaceId, active.task.runId, active.task.operationId])).digest('hex');
    await until('begun outside call', () => source.calls.has(activeKey));
    const queued = await source.start('queued', invoke());
    const timeout = await source.start('timeout', { apiVersion: 'v1.0', graph: { timeout: 'P1D', nodes: [{ id: 'pause', type: 'wait', duration: 'P2D' }] } });
    // Shorten the persisted clocks while holding the run locks, as with test leases.
    const due = Date.now() + 15_000;
    await transaction(source.pool, source.scope, async c => {
      await c.query('SELECT id FROM runs WHERE id=ANY($1) FOR UPDATE', [[pause.run.runId, timeout.run.runId]]);
      await c.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{activations,pause,nextAt}',to_jsonb($2::bigint)) WHERE run_id=$1 AND state ? 'activations'`, [pause.run.runId, due]);
      await c.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{runDeadline}',to_jsonb($2::bigint)) WHERE run_id=$1 AND state ? 'activations'`, [timeout.run.runId, due]);
      await c.query('UPDATE runs SET deadline=to_timestamp($2::double precision/1000) WHERE id=$1', [timeout.run.runId, due]);
      await c.query(`UPDATE timers SET due_at=to_timestamp($2::double precision/1000) WHERE run_id=ANY($1) AND payload->>'kind'=ANY($3)`, [[pause.run.runId, timeout.run.runId], due, ['wait', 'runTimeout']]);
    });
    assert.ok(!source.claims.some(c => c.task.runId === queued.run.runId), 'queued step has no claim at backup');
    const reservedState = (await source.control.query('SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2', [reserved.task.runId, JSON.stringify([reserved.task.runId, reserved.task.operationId])])).rows[0].state;
    assert.equal(reservedState.lease.invokeStarted, false, 'reservation has not begun at backup');
    const backup = join(directory, 'engine.dump');
    await client('pg_dump', ['--format=custom', '--file', backup, '--dbname', source.database]);
    // The source is still live after the snapshot. Its calls never enter copy.calls.
    source.release();
    await source.kill('worker', 0); await source.kill('worker', 1);
    await source.kill('engine', 0); await source.kill('engine', 1);
    const sourceRights = await rights(source);
    await copy.init({ workers: false, restore: async h => {
      // Hide the source owner to reproduce recovery on a cluster without its roles.
      // A NOLOGIN placeholder satisfies policy references retained by --no-acl.
      const savedOwner = `${source.owner}_saved`;
      await source.admin.query(`ALTER ROLE ${source.owner} RENAME TO ${savedOwner}`);
      try {
        await source.admin.query(`CREATE ROLE ${source.owner} NOLOGIN`);
        try {
          await runClient('pg_restore', [...(versions.pg_restore! > serverMajor ? [] : ['--exit-on-error']), '--no-owner', '--no-acl', '--role', h.owner, '--dbname', h.database, backup], serverMajor, process.env, versions.pg_restore! > serverMajor);
          const restored = runtimePool({ max: 2, host: process.env.PGHOST!, port: Number(process.env.PGPORT), database: h.database, user: process.env.PGUSER!, password: process.env.PGPASSWORD! });
          try {
            await restored.query(`ALTER POLICY timer_discovery ON timers TO ${h.owner}`);
            await restored.query(`ALTER POLICY metrics_discovery ON runs TO ${h.owner}`);
            await restored.query(`ALTER POLICY metrics_discovery ON node_occurrences TO ${h.owner}`);
            await restored.query(`ALTER POLICY message_expiry_discovery ON workflow_messages TO ${h.owner}`);
            await restored.query(`ALTER POLICY message_receipt_expiry_discovery ON message_idempotency TO ${h.owner}`);
          }
          finally { await restored.end(); }
        } finally {
          await source.admin.query(`DROP ROLE ${source.owner}`);
        }
      } finally {
        await source.admin.query(`ALTER ROLE ${savedOwner} RENAME TO ${source.owner}`);
      }
      const p = runtimePool({ ...source.installation.settings, host: process.env.PGHOST!, port: Number(process.env.PGPORT), database: h.database, user: process.env.PGUSER!, password: process.env.PGPASSWORD! });
      try {
        await p.query(`ALTER POLICY timer_discovery ON timers TO ${h.owner}`);
        await p.query(`ALTER POLICY metrics_discovery ON runs TO ${h.owner}`);
        await p.query(`ALTER POLICY metrics_discovery ON node_occurrences TO ${h.owner}`);
        await p.query(`ALTER POLICY message_expiry_discovery ON workflow_messages TO ${h.owner}`);
        await p.query(`ALTER POLICY message_receipt_expiry_discovery ON message_idempotency TO ${h.owner}`);
        await p.query(`REVOKE TEMPORARY ON DATABASE ${h.database} FROM PUBLIC`);
        await p.query(`GRANT USAGE ON SCHEMA public TO ${h.runtime}`);
        for (const r of sourceRights.filter(r => r.allowed)) await p.query(`GRANT ${r.privilege} ON TABLE public."${r.relname}" TO ${h.runtime}`);
        await p.query('REVOKE ALL ON FUNCTION public.due_graph_timer_scopes() FROM PUBLIC');
        await p.query(`GRANT EXECUTE ON FUNCTION public.due_graph_timer_scopes() TO ${h.runtime}`);
        await p.query('REVOKE ALL ON FUNCTION public.workflow_metrics_totals() FROM PUBLIC');
        await p.query(`GRANT EXECUTE ON FUNCTION public.workflow_metrics_totals() TO ${h.runtime}`);
        const before = await data(p);
        const schema = async () => (await client('pg_dump', ['--schema-only', '--no-owner', '--no-acl', '--dbname', h.database])).split('\n').filter(l => !l.startsWith('\\') && !l.startsWith('--')).join('\n');
        const beforeSchema = await schema();
        assert.equal(await migrate({ ...source.installation.settings, host: process.env.PGHOST!, port: Number(process.env.PGPORT), database: h.database, user: h.owner, password: h.password }, h.runtime), 0);
        assert.deepEqual(await data(p), before, 'g: migration preserves all restored data');
        assert.equal(await schema(), beforeSchema, 'g: migration preserves schema');
        await delay(Math.max(0, due + 50 - Date.now()));
      } finally { await p.end(); }
    } });
    assert.deepEqual(await rights(copy), sourceRights, 'f: identical table privileges');
    const capabilities = async (h: RestartHarness) => (await h.control.query(`SELECT
      has_schema_privilege($1,'public','USAGE') AS usage,
      has_schema_privilege($1,'public','CREATE') AS schema_create,
      has_database_privilege($1,current_database(),'CREATE') AS db_create,
      has_database_privilege($1,current_database(),'TEMPORARY') AS temporary,
      has_function_privilege($1,'public.due_graph_timer_scopes()','EXECUTE') AS discovery,
      has_function_privilege($1,'public.workflow_metrics_totals()','EXECUTE') AS metrics,
      has_function_privilege('pg_signal_backend','public.workflow_metrics_totals()','EXECUTE') AS unrelated_metrics`, [h.runtime])).rows;
    assert.deepEqual(await capabilities(copy), await capabilities(source), 'f: schema/database/function rights unchanged');
    assert.ok((await copy.pool.query('SELECT public.workflow_metrics_totals() AS totals')).rows[0].totals.waiting, 'restored metrics function can read installation totals');
    for (const [i, run] of [finished, failed].entries()) assert.deepEqual(await copy.snapshot(run.run.runId), histories[i], 'a: history event for event');
    const countBeforeReplay = (await copy.control.query('SELECT count(*) FROM runs')).rows;
    assert.equal((await copy.api('/runs', finished.request)).runId, finished.run.runId, 'e: start key survives');
    assert.deepEqual((await copy.control.query('SELECT count(*) FROM runs')).rows, countBeforeReplay, 'e: no new run');
    await transaction(copy.pool, copy.scope, async c => {
      for (const name of (await tables(copy.control)).filter(n => n !== 'engine_migrations')) {
        const rows = (await c.query(`SELECT tenant_id,workspace_id FROM public."${name}"`)).rows;
        assert.ok(rows.every(r => r.tenant_id === copy.scope.tenantId && r.workspace_id === copy.scope.workspaceId), `f: scope on ${name}`);
      }
      assert.ok((await c.query('SELECT * FROM runs')).rowCount! > 0);
    });
    assert.deepEqual((await copy.control.query('SELECT rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=$1', [copy.runtime])).rows, [{ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false }]);
    await transaction(copy.pool, { ...copy.scope, workspaceId: 'other' }, async c => {
      assert.equal((await c.query('SELECT * FROM runs')).rowCount, 0, 'f: other workspace sees no runs');
    });
    assert.equal((await copy.pool.query('SELECT * FROM runs')).rowCount, 0, 'f: unset scope sees no rows');
    assert.equal((await copy.control.query("SELECT has_schema_privilege($1,'public','CREATE') OR has_database_privilege($1,current_database(),'CREATE,TEMPORARY') AS ddl", [copy.runtime])).rows[0].ddl, false);
    for (const claim of source.claims) await copy.expire(claim.task);

    const ambiguous = await copy.end(begun.run.runId, 'failed');
    assert.equal(ambiguous.error.code, 'LEASE_EXPIRED'); assert.equal(ambiguous.error.ambiguous, true);
    assert.equal((await copy.end(timeout.run.runId, 'failed', 5_000)).error.code, 'RUN_TIMEOUT');
    await until('d: overdue pause ends once without workers', async () => (await copy.snapshot(pause.run.runId)).filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'pause').length === 1, 5_000);
    assert.equal(copy.calls.size, 0, 'h: engine-only inspection makes no outside calls');
    await copy.api(`/runs/${approval.run.runId}/nodes/approve/decision`, { idempotencyKey: 'approve', approved: true, decidedBy: 'test' });
    await copy.startWorker(0); await copy.startWorker(1);
    for (const run of [pause, approval, loop, queued, claimed]) await copy.end(run.run.runId);
    assert.ok(!copy.calls.has(activeKey), 'c: ambiguous operation never called by copy');
    assert.deepEqual(copy.inputs.filter(i => 'item' in i).map(i => i.item).sort(), [1,2,3,4].slice(loopBefore.length), 'b: completed loop passes are not repeated');
    assert.ok([...copy.calls.values()].every(n => n === 1));
    assert.equal((await copy.snapshot(pause.run.runId)).filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'pause').length, 1);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.stack : String(error)}\nSource child output:\n${source.logs.join('').slice(-8000)}\nCopy child output:\n${copy.logs.join('').slice(-8000)}`);
  } finally {
    try { await copy.close(); } finally {
      try { await source.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    }
  }
});
