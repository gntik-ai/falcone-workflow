import { afterMetricCommit } from '../metrics/commit.js';
import { engineMetrics, metricTaskType } from '../metrics/registry.js';
import { ENGINE_METRICS } from '../metrics/catalogue.js';
import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';

export class RevisionConflict extends Error {
  readonly code = 'REVISION_CONFLICT';
  constructor(readonly runId: string, readonly expected: bigint, readonly actual: bigint | undefined) {
    super(`Run ${runId} revision conflict`);
    this.name = 'RevisionConflict';
  }
}
export interface Transition {
  runId: string;
  expectedRevision: bigint;
  state: unknown;
  events: readonly unknown[];
  tasks: readonly { operationId: string; occurrence?: unknown }[];
  timers: readonly { id: string; dueAt: Date; payload?: unknown; metricsTaskType?: string | undefined }[];
  outbox: readonly { id: string; payload: unknown }[];
  audit: readonly { id: string; payload: unknown }[];
}
/** Caller-transaction boundary only; no remote writes or post-commit publication. */
export interface TransactionOutbox {
  append(client: pg.PoolClient, scope: VerifiedScope, runId: string,
    records: Transition['outbox']): Promise<void>;
}
/** Commit the transition using the shared scoped transaction boundary. */
export async function commitTransition(pool: pg.Pool, scope: VerifiedScope, change: Transition,
  outbox: TransactionOutbox): Promise<bigint> {
  return transaction(pool, scope, client => applyTransition(client, scope, change, outbox));
}
/** Apply inside an existing unit of work, including run creation. */
export async function applyTransition(client: pg.PoolClient, scope: VerifiedScope, change: Transition,
  outbox: TransactionOutbox): Promise<bigint> {
    const key = [scope.tenantId, scope.workspaceId, change.runId];
    const run = await client.query<{ revision: string; parent_id: string | null; parent_operation_id: string | null }>(
      'SELECT revision,parent_id,parent_operation_id FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE', key);
    const actual = run.rows[0] ? BigInt(run.rows[0].revision) : undefined;
    if (actual !== change.expectedRevision) throw new RevisionConflict(change.runId, change.expectedRevision, actual);
    const last = await client.query<{ sequence: string }>(
      'SELECT COALESCE(MAX(sequence),0)::text AS sequence FROM run_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3', key);
    let sequence = BigInt(last.rows[0]!.sequence);
    for (const event of change.events) await client.query(
      'INSERT INTO run_events VALUES ($1,$2,$3,$4,$5)', [...key, String(++sequence), JSON.stringify(event)]);
    await client.query(`UPDATE runs SET state=$4, revision=revision+1,
      finished_at=CASE WHEN $4::jsonb->>'executionStatus'='terminal' THEN COALESCE(finished_at,clock_timestamp()) ELSE finished_at END
      WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3`, [...key, JSON.stringify(change.state)]);
    // A finished child wakes its parent's wait in the same commit. Only the timer row is written: the
    // parent run is never locked from below, so parent-to-child locking cannot deadlock against it.
    const { parent_id: parent, parent_operation_id: operation } = run.rows[0]!;
    if (parent && operation && (change.state as { executionStatus?: string }).executionStatus === 'terminal') await client.query(
      'UPDATE timers SET due_at=clock_timestamp() WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',
      [scope.tenantId, scope.workspaceId, parent, JSON.stringify([operation, 'child'])]);
    for (const task of change.tasks) {
      if (task.occurrence !== undefined) await client.query(
        `INSERT INTO node_occurrences (tenant_id,workspace_id,run_id,id,state)
         VALUES ($1,$2,$3,$4,$5::jsonb || jsonb_build_object('readyAt',clock_timestamp()))`,
        [...key, JSON.stringify([change.runId, task.operationId]), JSON.stringify(task.occurrence)]);
      await client.query(
      'INSERT INTO tasks (tenant_id,workspace_id,run_id,id,operation_id) VALUES ($1,$2,$3,$4,$5)',
      [...key, JSON.stringify([change.runId, task.operationId]), task.operationId]);
    }
    for (const timer of change.timers) await client.query(
      'INSERT INTO timers (tenant_id,workspace_id,run_id,id,due_at,payload) VALUES ($1,$2,$3,$4,$5,$6)', [...key, timer.id, timer.dueAt, timer.payload === undefined ? null : JSON.stringify(timer.payload)]);
    await outbox.append(client, scope, change.runId, change.outbox);
    for (const audit of change.audit) await client.query(
      'INSERT INTO audit_records (tenant_id,workspace_id,run_id,id,payload) VALUES ($1,$2,$3,$4,$5)', [...key, audit.id, JSON.stringify(audit.payload)]);
    afterMetricCommit(client, () => {
      engineMetrics.add(ENGINE_METRICS.transitions, { outcome: 'success' });
      for (const timer of change.timers) if ((timer.payload as { kind?: string })?.kind === 'retry')
        engineMetrics.add(ENGINE_METRICS.retries, { task_type: metricTaskType(timer.metricsTaskType) });
      if (change.events.some(event => (event as { kind?: string })?.kind === 'run.started'))
        engineMetrics.add(ENGINE_METRICS.starts, { outcome: 'success' });
    });
    return change.expectedRevision + 1n;
}
