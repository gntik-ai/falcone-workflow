import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { runMigrationCli, migrationSettings } from './migrate-cli.js';
import { postgresDatabaseCheck, readAlphaEngineConfig } from './host.js';
import { readiness } from '../health/index.js';
import { loadRuntimeConfig } from '../config/index.js';
import { validFixtures } from '../config/fixtures.js';

const admin = () => { for (const n of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) if (!process.env[n]) throw new Error(`Missing ${n}`); return { host: process.env.PGHOST!, port: Number(process.env.PGPORT), user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE! }; };
const url = (user: string, password: string, database: string, a = admin()) => `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${a.host}:${a.port}/${database}`;

test('migration settings fail closed without echoing input', () => {
  assert.throws(() => migrationSettings({}), /FWA_MIGRATION_URL/);
  assert.throws(() => migrationSettings({ FWA_MIGRATION_URL: 'postgres://u:secret-value@h/db' }), /FWA_RUNTIME_ROLE/);
  assert.throws(() => migrationSettings({ FWA_MIGRATION_URL: 'not a url secret-value', FWA_RUNTIME_ROLE: 'r' }), (e: Error) => !e.message.includes('secret-value'));
  assert.throws(() => migrationSettings({ FWA_MIGRATION_URL: 'http://u:p@h/db', FWA_RUNTIME_ROLE: 'r' }), /FWA_MIGRATION_URL/);
});
test('alpha engine config must carry exactly the trust settings', () => {
  assert.throws(() => readAlphaEngineConfig(undefined), /ALPHA_CONFIG_REQUIRED/);
  assert.throws(() => readAlphaEngineConfig('/nonexistent/file'), /ALPHA_CONFIG_INVALID/);
});
test('migration entry point is idempotent, refuses the runtime role, and readiness follows PostgreSQL', async () => {
  const a = admin(), suffix = randomBytes(6).toString('hex');
  const db = `fw_alpha_${suffix}`, owner = `fw_am_${suffix}`, runtime = `fw_ar_${suffix}`, password = randomBytes(18).toString('hex');
  const client = new pg.Client(a); await client.connect();
  const logs: string[] = [];
  let pool: pg.Pool | undefined;
  try {
    for (const role of [owner, runtime]) await client.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await client.query(`CREATE DATABASE ${db} OWNER ${owner}`);
    const env = { FWA_MIGRATION_URL: url(owner, password, db), FWA_RUNTIME_ROLE: runtime };
    pool = new pg.Pool({ ...a, database: db, user: runtime, password, max: 2 });
    // Before migration: PostgreSQL is reachable but the schema is not compatible.
    const before = await postgresDatabaseCheck(pool)();
    assert.deepEqual(before, { reachable: true, runtimeRole: true, schemaCompatible: false });
    assert.equal(await runMigrationCli(env, l => logs.push(l)), 12);
    const dump = async () => {
      const c = new pg.Client({ ...a, database: db }); await c.connect();
      try { return JSON.stringify([(await c.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,2")).rows,
        (await c.query("SELECT version FROM engine_migrations ORDER BY 1")).rows, (await c.query("SELECT tablename, policyname FROM pg_policies ORDER BY 1,2")).rows,
        (await c.query("SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' ORDER BY 1,2,3")).rows]); } finally { await c.end(); }
    };
    // Removing only migration 007's discovery object must make a 006-era schema unready.
    const migrationClient = new pg.Client({...a,database:db,user:owner,password});
    await migrationClient.connect();
    try {
      await migrationClient.query('ALTER FUNCTION public.due_graph_timer_scopes() RENAME TO hidden_timer_scopes');
      assert.equal((await postgresDatabaseCheck(pool)()).schemaCompatible,false);
      await migrationClient.query('ALTER FUNCTION public.hidden_timer_scopes() RENAME TO due_graph_timer_scopes');
      await migrationClient.query('ALTER FUNCTION public.workflow_metrics_totals() RENAME TO hidden_metrics_totals');
      assert.equal((await postgresDatabaseCheck(pool)()).schemaCompatible, false);
      await migrationClient.query('ALTER FUNCTION public.hidden_metrics_totals() RENAME TO workflow_metrics_totals');
      // Migration 010's projections are required by the list query.
      await migrationClient.query('ALTER TABLE public.runs RENAME COLUMN list_state TO hidden_list_status');
      assert.equal((await postgresDatabaseCheck(pool)()).schemaCompatible, false);
      await migrationClient.query('ALTER TABLE public.runs RENAME COLUMN hidden_list_status TO list_state');
      for (const table of ['workflow_messages','message_idempotency','message_waits']) {
        await migrationClient.query(`ALTER TABLE public.${table} RENAME TO hidden_message_table`);
        assert.equal((await postgresDatabaseCheck(pool)()).schemaCompatible,false);
        await migrationClient.query(`ALTER TABLE public.hidden_message_table RENAME TO ${table}`);
      }
      // Likewise without migration 008's table: a 007-era schema is unready.
      await migrationClient.query('ALTER TABLE public.run_control_idempotency RENAME TO hidden_run_control');
      assert.equal((await postgresDatabaseCheck(pool)()).schemaCompatible,false);
      await migrationClient.query('ALTER TABLE public.hidden_run_control RENAME TO run_control_idempotency');
    } finally { await migrationClient.end(); }
    const first = await dump();
    assert.equal(await runMigrationCli(env, l => logs.push(l)), 0);
    assert.equal(await dump(), first);
    assert.deepEqual(await postgresDatabaseCheck(pool)(), { reachable: true, runtimeRole: true, schemaCompatible: true });
    // The runtime role cannot run migrations.
    await assert.rejects(runMigrationCli({ ...env, FWA_MIGRATION_URL: url(runtime, password, db) }, () => {}), /must differ/);
    assert.equal(await runMigrationCli(env, () => {}), 0);
    const config = loadRuntimeConfig({ ...validFixtures.engine, FW_DB_RUNTIME_USER: 'x', FW_DB_RUNTIME_PASSWORD: 'x' }, undefined, () => {});
    assert.equal((await readiness(config, postgresDatabaseCheck(pool))).ready, true);
    assert(logs.every(l => !l.includes(password)));
  } finally {
    await pool?.end().catch(() => {});
    await client.query(`DROP DATABASE IF EXISTS ${db}`).catch(() => {});
    for (const role of [owner, runtime]) await client.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    await client.end();
  }
});
test('readiness is false when PostgreSQL is unreachable', async () => {
  const pool = new pg.Pool({ host: '127.0.0.1', port: 1, user: 'x', password: 'x', database: 'x', connectionTimeoutMillis: 500 });
  try {
    assert.deepEqual(await postgresDatabaseCheck(pool)(), { reachable: false, runtimeRole: false, schemaCompatible: false });
    assert.equal((await readiness(loadRuntimeConfig({ ...validFixtures.engine, FW_DB_RUNTIME_USER: 'x', FW_DB_RUNTIME_PASSWORD: 'x' }, undefined, () => {}), postgresDatabaseCheck(pool))).reason, 'database_unavailable');
  } finally { await pool.end(); }
});
