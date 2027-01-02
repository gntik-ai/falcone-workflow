import { postgresTotalsReader } from '../metrics/page.js';
import { startTimerLoop } from '../graph/timers.js';
// Alpha engine process: runtime config + signed-identity bootstrap + PostgreSQL readiness.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { createAlphaEngineBootstrap, type AlphaEngineBootstrapOptions } from '../bootstrap.js';
import { loadRuntimeConfig, RuntimeConfigError, type RuntimeConfig } from '../config/index.js';
import type { DatabaseCheck } from '../health/index.js';
import { runtimePool } from '../persistence/index.js';
import { startRuntime } from '../main.js';
import { loadContractValidator } from './validator.js';

/** Tables the runtime role must be able to read once migrations 001-012 are applied. */
export const REQUIRED_RUNTIME_TABLES = ['runs', 'node_occurrences', 'tasks', 'attempts', 'run_events', 'start_idempotency', 'audit_records', 'timers', 'pinned_plans', 'execution_authorities', 'run_control_idempotency', 'workflow_messages', 'message_idempotency', 'message_waits'] as const;

/** Ready only after a real round trip to PostgreSQL as the unprivileged runtime role on a migrated schema. */
export function postgresDatabaseCheck(pool: Pick<pg.Pool, 'query'>): DatabaseCheck {
  return async () => {
    let row: { role_ok: boolean; schema_ok: boolean };
    try {
      const result = await pool.query(`SELECT
        NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb
             OR has_schema_privilege(current_user, 'public', 'CREATE')
             OR has_database_privilege(current_user, current_database(), 'CREATE')) AS role_ok,
        (SELECT bool_and(to_regclass('public.' || t) IS NOT NULL AND has_table_privilege(current_user, 'public.' || t, 'SELECT'))
           FROM unnest($1::text[]) AS t) AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.timers') AND attname='payload' AND NOT attisdropped) AND has_function_privilege(current_user, to_regprocedure('public.due_graph_timer_scopes()'), 'EXECUTE') AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.timers') AND attname='failure_count' AND NOT attisdropped) AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.runs') AND attname='parent_operation_id' AND NOT attisdropped) AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.runs') AND attname='list_state' AND NOT attisdropped) AND has_function_privilege(current_user,to_regprocedure('public.workflow_metrics_totals()'),'EXECUTE') AS schema_ok
        FROM pg_roles r WHERE r.rolname = current_user`, [REQUIRED_RUNTIME_TABLES]);
      row = result.rows[0];
    } catch { return { reachable: false, runtimeRole: false, schemaCompatible: false }; }
    return { reachable: true, runtimeRole: row?.role_ok === true, schemaCompatible: row?.schema_ok === true };
  };
}
export function poolSettings(config: Extract<RuntimeConfig, { role: 'engine' }>) {
  const url = new URL(config.dbRuntimeUrl);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !database) throw new RuntimeConfigError('INVALID_VALUE', 'FW_DB_RUNTIME_URL');
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : 5432, database,
    user: config.dbRuntimeUser.reveal(), password: config.dbRuntimePassword.reveal(), max: config.dbPoolMax };
}
export function readAlphaEngineConfig(path: string | undefined): Omit<AlphaEngineBootstrapOptions, 'valid'> {
  if (!path) throw new Error('ALPHA_CONFIG_REQUIRED');
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('ALPHA_CONFIG_INVALID'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
    !['facadeIdentity,invokeRouteSecret,workerIdentity,workerScope', 'facadeIdentity,hostedWorkerIdentity,invokeRouteSecret,workerIdentity,workerScope'].includes(Object.keys(parsed).sort().join(','))) throw new Error('ALPHA_CONFIG_INVALID');
  return parsed as Omit<AlphaEngineBootstrapOptions, 'valid'>;
}
export async function main(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (env.FW_ROLE !== 'engine') throw new Error('Invalid engine host role');
  const config = loadRuntimeConfig(env);
  if (config.role !== 'engine') throw new Error('Invalid engine host role');
  const options = readAlphaEngineConfig(env.FWA_ENGINE_CONFIG_FILE);
  const valid = await loadContractValidator(env.FWA_CONTRACTS_DIR ?? '/app/contracts');
  const pool = runtimePool(poolSettings(config));
  pool.on('error', () => { /* idle client errors must not crash or log connection details */ });
  const shutdown = new AbortController();
  const engineApi = createAlphaEngineBootstrap(pool, { ...options, valid, signal: shutdown.signal });
  const { server } = startRuntime({ env, engineApi, databaseCheck: postgresDatabaseCheck(pool), metricsRead: postgresTotalsReader(poolSettings(config)) });
  const stopTimers = startTimerLoop(pool, code => console.error(code));
  const stop = () => { shutdown.abort(); server.close(() => { void stopTimers().then(() => pool.end()).finally(() => process.exit(0)); }); setTimeout(() => process.exit(0), config.drainTimeoutMs).unref(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  return { server, pool, stopTimers, shutdown };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof RuntimeConfigError ? error.message : error instanceof Error && /^(ALPHA_CONFIG_\w+|Invalid engine (bootstrap|host role))$/.test(error.message) ? error.message : 'ENGINE_START_FAILED');
    process.exitCode = 1;
  });
}
