import type pg from 'pg';

// Only the shared transaction owner can publish observations. Rollback drops the buffer.
const pending = new WeakMap<pg.PoolClient, (() => void)[]>();
export function beginMetricTransaction(client: pg.PoolClient): void { pending.set(client, []); }
export function afterMetricCommit(client: pg.PoolClient, observe: () => void): void { pending.get(client)?.push(observe); }
export function finishMetricTransaction(client: pg.PoolClient, committed: boolean): void {
  const observations = pending.get(client);
  pending.delete(client);
  if (committed) for (const observe of observations ?? []) {
    try { observe(); } catch { /* Instrumentation cannot change a committed result or log user data. */ }
  }
}
/** Caller restores this checkpoint when rolling back its SQL savepoint. */
export function metricSavepoint(client: pg.PoolClient): () => void {
  const buffer = pending.get(client), length = buffer?.length ?? 0;
  return () => { if (buffer) buffer.length = length; };
}
