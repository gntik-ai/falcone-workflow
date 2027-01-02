import { afterMetricCommit } from '../metrics/commit.js';
import { engineMetrics, metricTaskType } from '../metrics/registry.js';
import { ENGINE_METRICS } from '../metrics/catalogue.js';
import { deadlineExpired } from '../graph/timers.js';
import { duration } from '../graph/duration.js';
import { TASK_LEASE_MS, type TaskType } from '../graph/types.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import type { Occurrence } from '../runs/completion.js';

export interface SecretReference { name: string; key: string }
interface ClaimBase extends VerifiedScope {
  runId: string; rootRunId: string; operationId: string;
  input: unknown; expectedRevision: string; fencingToken: string; attemptId: string; leaseUntil: string;
  credential?: SecretReference; ambiguous: boolean; authorityReference?: string;
}
export type ClaimedTask = ClaimBase & { attempt?: number; nodeId?: string; type: 'functions.invoke'; target: string };
export type HostedClaimedTask = ClaimBase & { type: Exclude<TaskType, 'functions.invoke'>; nodeId: string; attempt: number };
export type WorkerClaim = ClaimedTask | HostedClaimedTask;
export interface ClaimIdentity { runId: string; operationId: string; fencingToken: string; attemptId: string }
export interface TaskLease { token: string; until: string; invokeStarted: boolean }
export function lookupTaskType(type: string, alpha: boolean) {
  return { type, status: type === 'functions.invoke' && alpha ? 'alpha' as const : 'migration_blocker' as const };
}
export interface ClaimOptions {
  alpha: boolean;
  /** Trusted hosted dispatch omits both invoke credential and authority references. */
  omitInvokeReferences?: boolean;
  /** Trusted policy lookup from committed lineage, never from task input. No credential values. */
  credentialForRun(lineage: VerifiedScope & { runId: string; rootRunId: string }): Promise<SecretReference>;
}
export const ALPHA_LEASE_MS = TASK_LEASE_MS['functions.invoke'];

/** Scope is the authenticated worker's single authorized tenant/workspace. */
export async function claimTask(pool: pg.Pool, scope: VerifiedScope, options: ClaimOptions, taskTypes: TaskType[] = ['functions.invoke']): Promise<WorkerClaim | null> {
  if (!options.alpha) return null;
  return transaction(pool, scope, async client => {
    // All operations lock the run first; a second replica skips runs already being claimed.
    const row = (await client.query<{
      run_id: string; root_id: string; operation_id: string; revision: string; state: Occurrence;
    }>(`SELECT r.id AS run_id, r.root_id, t.operation_id, r.revision, n.state
      FROM runs r JOIN tasks t ON (t.tenant_id,t.workspace_id,t.run_id)=(r.tenant_id,r.workspace_id,r.id)
      JOIN node_occurrences n ON (n.tenant_id,n.workspace_id,n.id)=(t.tenant_id,t.workspace_id,t.id)
      WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND r.state->>'executionStatus'<>'terminal'
      AND n.state->>'status'='ready' AND n.state->>'cancelRequested' IS DISTINCT FROM 'true' AND n.state->>'type'=ANY($3::text[])
      AND ((n.state->'retryPolicy' IS NULL AND n.state->>'notice' IS DISTINCT FROM 'true') OR n.state->'lease' IS NULL)
      AND (n.state->'lease' IS NULL OR (n.state->'lease'->>'until')::timestamptz <= clock_timestamp())
      ORDER BY (n.state->>'readyAt')::timestamptz NULLS FIRST,r.id,t.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [scope.tenantId, scope.workspaceId, taskTypes])).rows[0];
    if (!row) return null;
    // The candidate join may have used a snapshot taken just before another
    // claim released its run lock. Re-read eligibility while holding that lock.
    const current = (await client.query<{ state: Occurrence; revision: string }>(`SELECT n.state,r.revision
      FROM runs r JOIN node_occurrences n ON (n.tenant_id,n.workspace_id,n.run_id)=(r.tenant_id,r.workspace_id,r.id)
      WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND r.id=$3 AND n.id=$4
      AND r.state->>'executionStatus'<>'terminal' AND n.state->>'status'='ready' AND n.state->>'cancelRequested' IS DISTINCT FROM 'true'
      AND ((n.state->'retryPolicy' IS NULL AND n.state->>'notice' IS DISTINCT FROM 'true') OR n.state->'lease' IS NULL)
      AND (n.state->'lease' IS NULL OR (n.state->'lease'->>'until')::timestamptz<=clock_timestamp())`,
      [scope.tenantId, scope.workspaceId, row.run_id, JSON.stringify([row.run_id, row.operation_id])])).rows[0];
    if (!current) return null;
    row.state = current.state; row.revision = current.revision;
    if (row.state.notice && await noticeExpired(client,scope,row.run_id,row.operation_id)) return null;
    if (row.state.graphNodeId && await deadlineExpired(client,scope,row.run_id,row.state.graphNodeId)) return null;
    const authority = options.omitInvokeReferences ? undefined : (await client.query<{ reference: string }>(
      'SELECT reference FROM execution_authorities WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND revoked_at IS NULL',
      [scope.tenantId, scope.workspaceId, row.run_id])).rows[0];
    const rootRunId = row.root_id ?? row.run_id;
    const credential = options.omitInvokeReferences ? undefined : await options.credentialForRun({ ...scope, runId: row.run_id, rootRunId });
    if (!options.omitInvokeReferences && (!credential || !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(credential.name) || !/^[a-zA-Z0-9._-]+$/.test(credential.key))) throw new Error('Invalid lineage credential reference');
    const key = [scope.tenantId, scope.workspaceId, row.run_id, JSON.stringify([row.run_id, row.operation_id])];
    const lease = (await client.query<{ token: string; until: string }>(`UPDATE tasks SET lease_generation=lease_generation+1
      WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4
      RETURNING lease_generation::text AS token, (CASE WHEN $6::boolean THEN (SELECT due_at FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
        AND payload->>'operationId'=$7 AND payload->>'kind'='noticeAttempt') ELSE clock_timestamp()+$5*interval '1 millisecond' END)::text AS until`,
      [...key, TASK_LEASE_MS[row.state.type!], row.state.notice === true, row.operation_id])).rows[0]!;
    if (row.state.lease) afterMetricCommit(client, () => engineMetrics.add(ENGINE_METRICS.leaseExpiry, { task_type: metricTaskType(row.state.type) }));
    const attemptId = randomUUID();
    await client.query('INSERT INTO attempts (tenant_id,workspace_id,id,task_id,lease_generation) VALUES ($1,$2,$3,$4,$5)',
      [scope.tenantId, scope.workspaceId, attemptId, key[3], lease.token]);
    const until = new Date(lease.until).toISOString();
    const ambiguous = row.state.lease?.invokeStarted ?? false;
    await client.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease}',$5::jsonb)
      WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4`, [...key, JSON.stringify({ token: lease.token, until, invokeStarted: ambiguous })]);
    if (row.state.retryPolicy) {
      // Derive the claim instant from the same DB timestamp that established its lease.
      const now = Date.parse(until) - TASK_LEASE_MS[row.state.type!];
      for (const kind of ['startToClose','heartbeat','lease'] as const) {
        const interval = kind === 'lease' ? TASK_LEASE_MS[row.state.type!] : row.state.retryPolicy.timeouts?.[kind] === undefined ? undefined : duration(row.state.retryPolicy.timeouts[kind]);
        if (interval === undefined) continue;
        await client.query(`INSERT INTO timers (tenant_id,workspace_id,run_id,id,due_at,payload) VALUES ($1,$2,$3,$4,$5,$6)`,
          [scope.tenantId,scope.workspaceId,row.run_id,JSON.stringify([row.operation_id,kind]),new Date(kind === 'lease' ? Date.parse(until) : now + interval),JSON.stringify({nodeId: row.state.graphNodeId,operationId:row.operation_id,kind,token:lease.token})]);
      }
    }
    const taskIdentity = row.state.type === 'functions.invoke' ? { type: 'functions.invoke' as const, target: row.state.target! } : { type: row.state.type as Exclude<TaskType, 'functions.invoke'>, nodeId: row.state.graphNodeId ?? row.operation_id, attempt: row.state.attempt ?? Number(lease.token) };
    return { ...scope, ...taskIdentity, runId: row.run_id, rootRunId, operationId: row.operation_id,
      input: row.state.input,
      expectedRevision: row.revision, fencingToken: lease.token, attemptId, leaseUntil: until,
      ...(row.state.retryPolicy ? { attempt: row.state.attempt ?? 1, nodeId: row.state.graphNodeId } : {}),
      ...(credential ? { credential: { name: credential.name, key: credential.key } } : {}), ambiguous,
      ...(authority ? { authorityReference: authority.reference } : {}) };
  }, 'BEGIN', 'dispatch');
}

/** Durable send marker: reclaiming after a crash must not blindly repeat an unknown effect. */
export async function beginTaskInvoke(pool: pg.Pool, scope: VerifiedScope, claim: ClaimIdentity): Promise<boolean> {
  return transaction(pool, scope, async client => {
    const key = [scope.tenantId, scope.workspaceId, claim.runId];
    const run = (await client.query<{ state: { executionStatus: string } }>('SELECT state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE', key)).rows[0];
    if (!run || run.state.executionStatus === 'terminal') return false;
    const occurrence = (await client.query<{state: Occurrence}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,JSON.stringify([claim.runId,claim.operationId])])).rows[0]?.state;
    if (occurrence?.notice && await noticeExpired(client,scope,claim.runId,claim.operationId)) return false;
    if (occurrence?.graphNodeId && await deadlineExpired(client,scope,claim.runId,occurrence.graphNodeId)) return false;
    const result = await client.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease,invokeStarted}','true')
      WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4 AND state->>'status'='ready' AND state->>'cancelRequested' IS DISTINCT FROM 'true'
      AND state->'lease'->>'token'=$5 AND (state->'lease'->>'until')::timestamptz>clock_timestamp()
      AND state->'lease'->>'invokeStarted'='false'
      AND EXISTS (SELECT 1 FROM attempts a JOIN tasks t ON
        (t.tenant_id,t.workspace_id,t.id)=(a.tenant_id,a.workspace_id,a.task_id)
        WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.task_id=$4 AND a.id=$6
        AND a.lease_generation=t.lease_generation AND a.lease_generation::text=$5)`, [...key, JSON.stringify([claim.runId, claim.operationId]), claim.fencingToken, claim.attemptId]);
    return result.rowCount === 1;
  }, 'BEGIN', 'lease');
}

/** Renewal serializes with completion and reclaim and requires the current attempt. */
export async function heartbeatTask(pool: pg.Pool, scope: VerifiedScope, claim: ClaimIdentity) {
  return transaction(pool, scope, async client => {
    const key = [scope.tenantId, scope.workspaceId, claim.runId];
    const current = (await client.query<{ state: { terminalOutcome: string } }>('SELECT state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE', key)).rows[0];
    // A failure handler keeps the run active while earlier lease holders stop.
    const stopped = (await client.query(`SELECT 1 FROM node_occurrences
      WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4 AND state->'lease'->>'token'=$5
      AND ($6::boolean OR state->>'cancelRequested'='true')`,
      [...key,JSON.stringify([claim.runId,claim.operationId]),claim.fencingToken,current?.state.terminalOutcome === 'cancelled'])).rowCount === 1;
    if (stopped || current?.state.terminalOutcome === 'cancelled' || current?.state.terminalOutcome === 'failed')
      return {accepted:false,cancelRequested:stopped};
    const row = (await client.query<{ state: Occurrence }>(`SELECT n.state FROM node_occurrences n
      JOIN runs r ON (r.tenant_id,r.workspace_id,r.id)=(n.tenant_id,n.workspace_id,n.run_id)
      WHERE n.tenant_id=$1 AND n.workspace_id=$2 AND n.run_id=$3 AND n.id=$4
      AND r.state->>'executionStatus'<>'terminal' AND n.state->>'status'='ready' AND n.state->>'cancelRequested' IS DISTINCT FROM 'true'
      AND n.state->'lease'->>'token'=$5 AND (n.state->'lease'->>'until')::timestamptz>clock_timestamp()
      AND EXISTS (SELECT 1 FROM attempts a JOIN tasks t ON
        (t.tenant_id,t.workspace_id,t.id)=(a.tenant_id,a.workspace_id,a.task_id)
        WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.task_id=$4 AND a.id=$6
        AND a.lease_generation=t.lease_generation AND a.lease_generation::text=$5)`,
      [...key, JSON.stringify([claim.runId, claim.operationId]), claim.fencingToken, claim.attemptId])).rows[0];
    if (row?.state.notice) {
      if (await noticeExpired(client,scope,claim.runId,claim.operationId)) return {accepted:false,cancelRequested:true};
      return {accepted:true,leaseUntil:new Date(row.state.lease!.until).toISOString(),cancelRequested:false};
    }
    if (!row || (row.state.graphNodeId && await deadlineExpired(client,scope,claim.runId,row.state.graphNodeId))) return { accepted: false, cancelRequested: false };
    const renewed = (await client.query<{ until: string }>(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',
      to_jsonb(clock_timestamp()+$5*interval '1 millisecond'))
      WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4
      AND (state->'lease'->>'until')::timestamptz>clock_timestamp()
      RETURNING state->'lease'->>'until' AS until`,
      [...key, JSON.stringify([claim.runId, claim.operationId]), TASK_LEASE_MS[row.state.type!]])).rows[0];
    if (!renewed) return { accepted: false, cancelRequested: false };
    if (row.state.retryPolicy) {
      await client.query(`UPDATE timers SET due_at=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
        AND payload->>'operationId'=$4 AND payload->>'kind'='lease' AND payload->>'token'=$6`, [...key,claim.operationId,renewed.until,claim.fencingToken]);
      if (row.state.retryPolicy.timeouts?.heartbeat) await client.query(`UPDATE timers SET due_at=clock_timestamp()+$5*interval '1 millisecond'
        WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload->>'operationId'=$4 AND payload->>'kind'='heartbeat' AND payload->>'token'=$6`,
        [...key,claim.operationId,duration(row.state.retryPolicy.timeouts.heartbeat),claim.fencingToken]);
    }
    return { accepted: true, leaseUntil: new Date(renewed.until).toISOString(), cancelRequested: false };
  }, 'BEGIN', 'lease');
}

/** Notice deadlines cover scheduling and execution together, and cannot be renewed. */
async function noticeExpired(client: pg.PoolClient, scope: VerifiedScope, runId: string, operationId: string) {
  return (await client.query(`SELECT 1 FROM timers t WHERE t.tenant_id=$1 AND t.workspace_id=$2 AND t.run_id=$3
    AND t.payload->>'operationId'=$4 AND t.payload->>'kind'='noticeAttempt' AND t.due_at>clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM timers deadline WHERE deadline.tenant_id=t.tenant_id AND deadline.workspace_id=t.workspace_id AND deadline.run_id=t.run_id
      AND deadline.payload->>'nodeId'=t.payload->>'nodeId' AND deadline.payload->>'kind'='approval' AND deadline.due_at<=clock_timestamp())`,
    [scope.tenantId,scope.workspaceId,runId,operationId])).rowCount !== 1;
}
