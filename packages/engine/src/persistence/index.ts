import { beginMetricTransaction, finishMetricTransaction } from '../metrics/commit.js';
import { engineMetrics } from '../metrics/registry.js';
import { ENGINE_METRICS } from '../metrics/catalogue.js';
import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';

export interface ConnectionSettings {
  host: string; port: number; database: string; user: string; password: string; max: number;
}
/** Scope must come from the caller's verified authorization context, never workflow input. */
export interface VerifiedScope { tenantId: string; workspaceId: string }
export function runtimePool(settings: ConnectionSettings): pg.Pool { return new pg.Pool(settings); }
export async function transaction<T>(pool: pg.Pool, scope: VerifiedScope | undefined,
  work: (client: pg.PoolClient) => Promise<T>, begin = 'BEGIN',
  operation: 'start' | 'transition' | 'dispatch' | 'lease' = 'transition'): Promise<T> {
  // Graph writers can acquire descendant rows while holding workspace arbitration.
  // Retry the whole rolled-back transaction, whichever side PostgreSQL aborts.
  for (let attempt = 0; ; attempt++) {
    try { return await transactionAttempt(pool, scope, work, begin, operation); }
    catch (error) {
      if (attempt >= 3 || !['40P01', '55P03'].includes((error as {code?: string})?.code ?? '')) throw error;
      await delay(5 * (attempt + 1));
    }
  }
}
async function transactionAttempt<T>(pool: pg.Pool, scope: VerifiedScope | undefined,
  work: (client: pg.PoolClient) => Promise<T>, begin: string,
  operation: 'start' | 'transition' | 'dispatch' | 'lease'): Promise<T> {
  if (!scope?.tenantId || !scope.workspaceId) throw new Error('Verified tenant/workspace scope is required');
  const client = await pool.connect();
  // A backend can disappear between queries while work awaits the interpreter.
  // pg emits an error on checked-out clients as well as rejecting active queries.
  // Keep the transaction failure in its promise instead of crashing the host.
  let connectionError: Error | undefined;
  const disconnected = (error: Error) => { connectionError = error; };
  client.on('error', disconnected);
  beginMetricTransaction(client);
  try {
    await client.query(begin);
    await client.query("SELECT set_config('fw.tenant', $1, true), set_config('fw.workspace', $2, true)", [scope.tenantId, scope.workspaceId]);
    const result = await work(client);
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    finishMetricTransaction(client, true);
    return result;
  } catch (error) {
    finishMetricTransaction(client, false);
    if (['40001', '40P01', '55P03'].includes((error as { code?: string })?.code ?? '')) {
      try { engineMetrics.add(ENGINE_METRICS.databaseContention, { operation }); } catch { /* Best effort only. */ }
    }
    try { await client.query('ROLLBACK'); } catch { /* Preserve the original transaction failure. */ }
    throw error;
  } finally {
    client.release(connectionError);
    client.off('error', disconnected);
  }
}
/** Read-only transaction in which every query sees the same snapshot. It takes no row locks, so writers never wait for it. */
export function readSnapshot<T>(pool: pg.Pool, scope: VerifiedScope, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return transaction(pool, scope, work, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
}
