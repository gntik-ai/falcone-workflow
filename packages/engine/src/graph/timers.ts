import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';
import type { Occurrence } from '../runs/completion.js';
import { prepareGraphWorker } from './host.js';
import { databaseNow, graphStateId, graphTasks, graphTimers, graphView, saveGraph } from './persistence.js';
import type { GraphPlan, GraphState, GraphTimer } from './types.js';

/** Lock ordering matches claims/completions: run, then timer. No cross-scope scan. */
export async function fireDueTimer(pool: pg.Pool, scope: VerifiedScope): Promise<boolean> {
  const worker = await prepareGraphWorker();
  try {
    return await transaction(pool, scope, async client => {
      const run = (await client.query<{ id: string; revision: string; plan_hash: string }>(`SELECT r.id,r.revision,r.plan_hash FROM timers t
        JOIN runs r ON (t.tenant_id,t.workspace_id,t.run_id)=(r.tenant_id,r.workspace_id,r.id)
        WHERE t.tenant_id=$1 AND t.workspace_id=$2 AND t.payload IS NOT NULL AND t.due_at<=statement_timestamp()
        AND r.interpreter_version='beta-graph-v1'
        ORDER BY t.due_at,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [scope.tenantId, scope.workspaceId])).rows[0];
      if (!run) return false;
      const key = [scope.tenantId, scope.workspaceId, run.id];
      const row = (await client.query<{ id: string; payload: GraphTimer }>(`SELECT id,payload FROM timers
        WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload IS NOT NULL AND due_at<=statement_timestamp()
        ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`, key)).rows[0];
      if (!row) return false;
      await client.query('DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, row.id]);
      const prior = (await client.query<{state: GraphState}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, graphStateId(run.id)])).rows[0]?.state;
      const timer = row.payload;
      const activation = prior?.activations[timer.nodeId];
      if (!prior || prior.status !== 'running' || !activation || activation.done || timer.operationId !== (timer.kind === 'scheduleToClose' ? activation.scheduleOperationId : activation.operationId)) return true;
      if (!['wait','retry','scheduleToClose'].includes(timer.kind) && activation.phase !== 'task') return true;
      const id = JSON.stringify([run.id, activation.operationId]);
      const occurrence = (await client.query<{state: Occurrence}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,id])).rows[0]?.state;
      const now = await databaseNow(client);
      if (timer.token && (!occurrence?.lease || occurrence.lease.token !== timer.token || occurrence.status !== 'ready')) return true;
      // A renewal moves the same durable row, so expired lease/heartbeat events cannot survive renewal.
      if (timer.kind === 'lease' && occurrence?.lease && Date.parse(occurrence.lease.until) > now) return true;
      const plan = (await client.query<{plan: GraphPlan}>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3', [scope.tenantId,scope.workspaceId,run.plan_hash])).rows[0]!.plan;
      const error = timer.kind === 'lease' ? { code: 'LEASE_EXPIRED', retryable: true, ambiguous: occurrence?.lease?.invokeStarted ?? false }
        : { code: 'TASK_TIMEOUT', timeout: timer.kind, retryable: timer.kind === 'startToClose' };
      const result = await worker.transition(plan, prior, { kind: 'timer', nodeId: timer.nodeId, operationId: timer.operationId, timerKind: timer.kind, now,
        error });
      if (occurrence && !['wait','retry'].includes(timer.kind)) {
        await client.query('UPDATE tasks SET lease_generation=lease_generation+1 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,id]);
        await client.query('UPDATE node_occurrences SET state=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',
          [...key,id,JSON.stringify({...occurrence,status:'failed',result:{status:'failed',error}})]);
      }
      await applyTransition(client, scope, {runId: run.id, expectedRevision: BigInt(run.revision), state: graphView(run.id,result), events: result.events, tasks: graphTasks(result), timers: graphTimers(result), outbox: [], audit: []}, {async append() {}});
      await saveGraph(client,scope,run.id,result.state);
      return true;
    });
  } finally { await worker.close(); }
}

/** Serial bounded batches; overdue rows drain immediately, idle polling never exceeds 1s. */
export function startTimerLoop(pool: pg.Pool, scope: VerifiedScope, onError: () => void = () => {}) {
  let stopped = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> = Promise.resolve();
  const tick = async () => {
    let exhausted = true;
    try { for (let i=0; i<100 && !stopped; i++) if (!await fireDueTimer(pool,scope)) { exhausted = false; break; } }
    catch { exhausted = false; onError(); }
    if (!stopped) pending = setTimeout(() => { active = tick(); }, exhausted ? 0 : 1000);
  };
  active = tick();
  return async () => { stopped = true; clearTimeout(pending); await active; };
}

/** Shared deadline guard for claim, invoke, heartbeat and completion under the run lock. */
export async function deadlineExpired(client: pg.PoolClient, scope: VerifiedScope, runId: string, nodeId: string): Promise<boolean> {
  return (await client.query(`SELECT 1 FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
    AND payload IS NOT NULL AND payload->>'nodeId'=$4 AND payload->>'kind'=ANY($5::text[])
    AND due_at<=clock_timestamp() LIMIT 1`, [scope.tenantId,scope.workspaceId,runId,nodeId,['startToClose','scheduleToClose','heartbeat']])).rowCount !== 0;
}
