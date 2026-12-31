import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';

/** Test-only pool tracking: pg-pool end() can precede client socket closure. */
export function observeTestPool<T extends pg.Pool>(pool: T, onActiveError?: (error: Error) => void): T {
  let closing = false;
  const onError = (error: Error & { code?: string }) => {
    // Fault-injection tests observe live disconnects; teardown stays strict.
    if (!closing && onActiveError) { onActiveError(error); return; }
    if (!closing || error.code !== '57P01') throw error;
  };
  pool.on('error', onError);
  pool.on('connect', client => client.on('error', onError));
  const end = pool.end.bind(pool);
  pool.end = (() => { closing = true; return end(); }) as typeof pool.end;
  return pool;
}

/** Wait for graceful disconnects; force is reserved for abandoned test clients. */
export async function dropTestDatabase(admin: Pick<pg.Client, 'query'>, database: string) {
  const deadline = Date.now() + 10_000;
  while (true) {
    const active = await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname=$1', [database]);
    if (!active.rowCount) {
      await admin.query(`DROP DATABASE IF EXISTS "${database.replaceAll('"', '""')}"`);
      return;
    }
    if (Date.now() >= deadline) break;
    await delay(25);
  }
  await admin.query(`DROP DATABASE IF EXISTS "${database.replaceAll('"', '""')}" WITH (FORCE)`);
}
