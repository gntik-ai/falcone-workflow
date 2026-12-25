// Alpha migration entry point: applies migrations 001-008 with the migration role.
// The runtime image/pod never receives these inputs (the runtime loader refuses FW_DB_MIGRATION_*).
import { pathToFileURL } from 'node:url';
import { migrate } from '../persistence/migrate.js';
import type { ConnectionSettings } from '../persistence/index.js';

/** Parse a postgres URL carrying the migration role. Never echoes the input. */
export function migrationSettings(env: Readonly<Record<string, string | undefined>>): { settings: ConnectionSettings; runtimeRole: string } {
  const raw = env.FWA_MIGRATION_URL, runtimeRole = env.FWA_RUNTIME_ROLE;
  if (!raw) throw new Error('MIGRATION_CONFIG: FWA_MIGRATION_URL');
  if (!runtimeRole?.trim()) throw new Error('MIGRATION_CONFIG: FWA_RUNTIME_ROLE');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('MIGRATION_CONFIG: FWA_MIGRATION_URL'); }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !database) throw new Error('MIGRATION_CONFIG: FWA_MIGRATION_URL');
  return { runtimeRole, settings: {
    host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : 5432, database,
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), max: 1 } };
}
/** Returns the number of migrations applied; 0 when the schema is already current. */
export async function runMigrationCli(env: Readonly<Record<string, string | undefined>> = process.env, log: (line: string) => void = console.log): Promise<number> {
  const { settings, runtimeRole } = migrationSettings(env);
  const applied = await migrate(settings, runtimeRole);
  log(JSON.stringify({ event: 'migrations_applied', applied }));
  return applied;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMigrationCli().then(() => { process.exitCode = 0; }, error => {
    // Only a stable message: pg errors may carry connection details.
    console.error(error instanceof Error && /^MIGRATION_CONFIG: |^Migration and runtime roles must differ$|^Persistence roles must/.test(error.message) ? error.message : 'MIGRATION_FAILED');
    process.exitCode = 1;
  });
}
