// Deliberately separate from the runtime entrypoint.
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import type { ConnectionSettings } from './index.js';
export async function migrate(settings: ConnectionSettings, runtimeRole: string): Promise<number> {
  if (settings.user === runtimeRole) throw new Error('Migration and runtime roles must differ');
  const client = new pg.Client(settings);
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(81001)");
    const roles = await client.query('SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = ANY($1)', [[settings.user, runtimeRole]]);
    if (roles.rows.length !== 2 || roles.rows.some(r => r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb)) throw new Error('Persistence roles must be unprivileged');
    const memberships = await client.query('SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname = ANY($1)', [[settings.user, runtimeRole]]);
    if (memberships.rowCount) throw new Error('Persistence roles must not inherit other roles');
    await client.query('SET LOCAL search_path = public, pg_catalog');
    await client.query('CREATE TABLE IF NOT EXISTS public.engine_migrations (version integer PRIMARY KEY)');
    const applied = await client.query('SELECT version FROM public.engine_migrations WHERE version=1');
    let count = 0;
    if (!applied.rowCount) {
      await client.query(await readFile(new URL('../../migrations/001_initial.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/001_initial.sql', import.meta.url), 'utf8')));
      await client.query('REVOKE TEMPORARY ON DATABASE ' + '"' + settings.database.replaceAll('"', '""') + '" FROM PUBLIC');
      const role = '"' + runtimeRole.replaceAll('"', '""') + '"';
      await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON runs, node_occurrences, tasks, attempts, start_idempotency TO ${role}`);
      await client.query(`GRANT SELECT, INSERT ON run_events, audit_records TO ${role}`);
      const privileges = await client.query("SELECT has_schema_privilege($1, 'public', 'CREATE') OR has_database_privilege($1, current_database(), 'CREATE,TEMPORARY') AS ddl", [runtimeRole]);
      if (privileges.rows[0].ddl) throw new Error('Runtime role must have no DDL privileges');
      await client.query('INSERT INTO public.engine_migrations VALUES (1)');
      count++;
    }
    const transitions = await client.query('SELECT version FROM public.engine_migrations WHERE version=2');
    if (!transitions.rowCount) {
      await client.query(await readFile(new URL('../../migrations/002_transitions.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/002_transitions.sql', import.meta.url), 'utf8')));
      const role = '"' + runtimeRole.replaceAll('"', '""') + '"';
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON timers TO ${role}`);
      await client.query('INSERT INTO public.engine_migrations VALUES (2)');
      count++;
    }
    const starts = await client.query('SELECT version FROM public.engine_migrations WHERE version=3');
    if (!starts.rowCount) {
      await client.query(await readFile(new URL('../../migrations/003_run_start.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/003_run_start.sql', import.meta.url), 'utf8')));
      const role = '"' + runtimeRole.replaceAll('"', '""') + '"';
      await client.query(`GRANT SELECT ON pinned_plans TO ${role}`);
      await client.query('INSERT INTO public.engine_migrations VALUES (3)');
      count++;
    }
    const definitions = await client.query('SELECT version FROM public.engine_migrations WHERE version=4');
    if (!definitions.rowCount) {
      await client.query(await readFile(new URL('../../migrations/004_definition_publication.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/004_definition_publication.sql', import.meta.url), 'utf8')));
      const role = '"' + runtimeRole.replaceAll('"', '""') + '"';
      await client.query(`GRANT INSERT ON pinned_plans TO ${role}`);
      await client.query('INSERT INTO public.engine_migrations VALUES (4)');
      count++;
    }
    const authorities = await client.query('SELECT version FROM public.engine_migrations WHERE version=5');
    if (!authorities.rowCount) {
      await client.query(await readFile(new URL('../../migrations/005_execution_authority.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/005_execution_authority.sql', import.meta.url), 'utf8')));
      const role = '"' + runtimeRole.replaceAll('"', '""') + '"';
      await client.query(`GRANT SELECT, INSERT ON execution_authorities TO ${role}`);
      await client.query('INSERT INTO public.engine_migrations VALUES (5)');
      count++;
    }
    const timers = await client.query('SELECT version FROM public.engine_migrations WHERE version=6');
    if (!timers.rowCount) {
      await client.query(await readFile(new URL('../../migrations/006_graph_timers.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/006_graph_timers.sql', import.meta.url), 'utf8')));
      await client.query('INSERT INTO public.engine_migrations VALUES (6)');
      count++;
    }
    if (!(await client.query('SELECT version FROM public.engine_migrations WHERE version=7')).rowCount) {
      await client.query(await readFile(new URL('../../migrations/007_timer_dispatch.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/007_timer_dispatch.sql', import.meta.url), 'utf8')));
      await client.query(`GRANT EXECUTE ON FUNCTION public.due_graph_timer_scopes() TO "${runtimeRole.replaceAll('"', '""')}"`);
      await client.query('INSERT INTO public.engine_migrations VALUES (7)');
      count++;
    }
    const controls = await client.query('SELECT version FROM public.engine_migrations WHERE version=8');
    if (!controls.rowCount) {
      await client.query(await readFile(new URL('../../migrations/008_run_controls.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/008_run_controls.sql', import.meta.url), 'utf8')));
      const role = '"' + runtimeRole.replaceAll('"', '""') + '"';
      await client.query(`GRANT SELECT, INSERT ON run_control_idempotency TO ${role}`);
      await client.query('INSERT INTO public.engine_migrations VALUES (8)');
      count++;
    }
    if (!(await client.query('SELECT version FROM public.engine_migrations WHERE version=9')).rowCount) {
      await client.query(await readFile(new URL('../../migrations/009_sub_flows.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/009_sub_flows.sql', import.meta.url), 'utf8')));
      await client.query('INSERT INTO public.engine_migrations VALUES (9)');
      count++;
    }
    if (!(await client.query('SELECT version FROM public.engine_migrations WHERE version=10')).rowCount) {
      await client.query(await readFile(new URL('../../migrations/010_run_list_indexes.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/010_run_list_indexes.sql', import.meta.url), 'utf8')));
      await client.query('INSERT INTO public.engine_migrations VALUES (10)');
      count++;
    }
    if (!(await client.query('SELECT version FROM public.engine_migrations WHERE version=11')).rowCount) {
      await client.query(await readFile(new URL('../../migrations/011_metrics.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/011_metrics.sql', import.meta.url), 'utf8')));
      await client.query(`GRANT EXECUTE ON FUNCTION public.workflow_metrics_totals() TO "${runtimeRole.replaceAll('"', '""')}"`);
      await client.query('INSERT INTO public.engine_migrations VALUES (11)');
      count++;
    }
    if (!(await client.query('SELECT version FROM public.engine_migrations WHERE version=12')).rowCount) {
      await client.query(await readFile(new URL('../../migrations/012_messages.sql', import.meta.url), 'utf8').catch(() => readFile(new URL('../../../../migrations/012_messages.sql', import.meta.url), 'utf8')));
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_messages, message_idempotency, message_waits TO "${runtimeRole.replaceAll('"', '""')}"`);
      await client.query('INSERT INTO public.engine_migrations VALUES (12)');
      count++;
    }
    await client.query('COMMIT'); return count;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { await client.end(); }
}
