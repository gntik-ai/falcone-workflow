import { expireMessageInbox, lockMessageWorkspace } from '../runs/message-inbox.js';
import { duration } from './duration.js';
import { afterMetricCommit, metricSavepoint } from '../metrics/commit.js';
import { engineMetrics, metricTaskType } from '../metrics/registry.js';
import { ENGINE_METRICS } from '../metrics/catalogue.js';
import type pg from 'pg';
import { observeChild } from '../runs/children.js';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';
import type { Occurrence } from '../runs/completion.js';
import { prepareGraphWorker } from './host.js';
import { databaseNow, graphStateId, graphTasks, graphTimers, graphView, saveGraph } from './persistence.js';
import { settleFailure } from './failure.js';
import type { GraphPlan, GraphState, GraphTimer, GraphResult } from './types.js';

/** Only connection loss and transaction contention can bypass a durable timer try. */
function transientDatabaseFailure(error: unknown): boolean {
  const code = (error as {code?: string} | null)?.code;
  return typeof code === 'string' && (code.startsWith('08') ||
    ['40001','40P01','55P03','57P01','57P02','57P03','ECONNRESET','ECONNREFUSED','EPIPE','ETIMEDOUT'].includes(code));
}

/** Lock ordering matches claims/completions: run, then timer. No cross-scope scan. */
export async function fireDueTimer(pool: pg.Pool, scope: VerifiedScope, onError: (code: string) => void = () => {}, prepare = prepareGraphWorker): Promise<boolean> {
  let worker: Awaited<ReturnType<typeof prepareGraphWorker>> | undefined;
  let notification: string | undefined;
  const resetWorker = async () => { await worker?.close(); worker = undefined; };
  try {
    const fired = await transaction(pool, scope, async client => {
      // A rolled-back attempt may have released its worker before persistence.
      // Worker leases and notifications belong to this attempt, not its retry.
      await resetWorker();
      notification = undefined;
      const run = (await client.query<{ id: string; revision: string; plan_hash: string }>(`SELECT r.id,r.revision,r.plan_hash FROM timers t
        JOIN runs r ON (t.tenant_id,t.workspace_id,t.run_id)=(r.tenant_id,r.workspace_id,r.id)
        WHERE t.tenant_id=$1 AND t.workspace_id=$2 AND t.payload IS NOT NULL AND t.due_at<=statement_timestamp() AND (t.retry_at IS NULL OR t.retry_at<=statement_timestamp())
        AND r.interpreter_version='beta-graph-v1'
        ORDER BY t.due_at,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [scope.tenantId, scope.workspaceId])).rows[0];
      if (!run) return false;
      const key = [scope.tenantId, scope.workspaceId, run.id];
      const row = (await client.query<{ id: string; payload: GraphTimer; failure_count: number }>(`SELECT id,payload,failure_count FROM timers
        WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload IS NOT NULL AND due_at<=statement_timestamp() AND (retry_at IS NULL OR retry_at<=statement_timestamp())
        ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`, key)).rows[0];
      if (!row) return false;
      await client.query('SAVEPOINT timer_transition');
      const discardTransitionMetrics = metricSavepoint(client);
      let acquiringWorker = false;
      try {
        const drop = () => client.query('DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, row.id]);
        // A child wait survives its own firing until the step has a result, so no wake-up is lost.
        const childWait = row.payload.kind === 'child';
        if (!childWait) await drop();
        const prior = (await client.query<{state: GraphState}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, graphStateId(run.id)])).rows[0]?.state;
        const timer = row.payload;
        const activation = prior?.activations[timer.nodeId];
        const global = timer.kind === 'runTimeout' || timer.kind === 'failureTimeout';
        if (global && (!prior || prior.status !== 'running' || (timer.kind === 'runTimeout' ? prior.failureStarted : !prior.failureStarted))) return true;
        if (!global && (!prior || prior.status !== 'running' || !activation || activation.done || (timer.kind === 'noticeAttempt' ? !activation.notices?.attempts.some(n => n.operationId === timer.operationId && n.status === 'pending') : timer.operationId !== (timer.kind === 'scheduleToClose' ? activation.scheduleOperationId : activation.operationId)))) {
          if (childWait) await drop();
          return true;
        }
        const acquire = async () => {
          if (!worker) { acquiringWorker = true; worker = await prepare(); acquiringWorker = false; }
          return worker;
        };
        const commit = async (result: GraphResult) => {
          await worker?.close(); // Never hold a worker while waiting for child run locks.
          await applyTransition(client, scope, {runId: run.id, expectedRevision: BigInt(run.revision), state: graphView(run.id,result), events: result.events, tasks: graphTasks(result), timers: graphTimers(result), outbox: [], audit: []}, {async append() {}});
          await saveGraph(client,scope,run.id,result.state);
        };
        const loadPlan = async () => (await client.query<{plan: GraphPlan}>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3', [scope.tenantId,scope.workspaceId,run.plan_hash])).rows[0]!.plan;
        if (childWait) {
          const now = await databaseNow(client);
          // An expired run admits no child and takes no child result: its own timer settles it.
          if (prior!.runDeadline !== undefined && now >= prior!.runDeadline) {
            await client.query("UPDATE timers SET due_at=clock_timestamp()+interval '1 minute' WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4", [...key, row.id]);
            return true;
          }
          const event = await observeChild(pool, client, scope, run.id, activation!, row.id, acquire);
          if (event) {
            const result = await (await acquire()).transition(await loadPlan(), prior, {...event, now});
            await drop();
            await commit(result);
          }
          return true;
        }
        if (!global && !['notice','noticeAttempt','approval','message','wait','retry','scheduleToClose'].includes(timer.kind) && activation?.phase !== 'task') return true;
        const id = JSON.stringify([run.id, timer.kind === 'noticeAttempt' ? timer.operationId : activation?.operationId]);
        const occurrence = global ? undefined : (await client.query<{state: Occurrence}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,id])).rows[0]?.state;
        const now = await databaseNow(client);
        if (timer.token && (!occurrence?.lease || occurrence.lease.token !== timer.token || occurrence.status !== 'ready')) return true;
        // A renewal moves the same durable row, so expired lease/heartbeat events cannot survive renewal.
        if (timer.kind === 'lease' && occurrence?.lease && Date.parse(occurrence.lease.until) > now) return true;
        if (timer.kind === 'lease') afterMetricCommit(client, () => engineMetrics.add(ENGINE_METRICS.leaseExpiry, { task_type: metricTaskType(occurrence?.type) }));
        if (timer.kind === 'lease' && occurrence?.lease?.invokeStarted === false) {
          // A claim reserves execution; only the durable begin marker admits an
          // outside effect. Losing an unstarted reservation must not exhaust the
          // execution retry budget (including maxAttempts: 1).
          await client.query('UPDATE tasks SET lease_generation=lease_generation+1 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,id]);
          await client.query("UPDATE node_occurrences SET state=state-'lease' WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4", [...key,id]);
          await client.query(`DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
            AND payload->>'operationId'=$4 AND payload->>'kind' IN ('lease','heartbeat','startToClose')`, [...key,timer.operationId]);
          return true;
        }
        const plan = await loadPlan();
        const error = timer.kind === 'noticeAttempt' ? {code:'NOTICE_TIMEOUT',ambiguous:occurrence?.lease?.invokeStarted ?? false} : timer.kind === 'lease' ? { code: 'LEASE_EXPIRED', retryable: true, ambiguous: occurrence?.lease?.invokeStarted ?? false }
          : { code: 'TASK_TIMEOUT', timeout: timer.kind, retryable: timer.kind === 'startToClose' };
        const result = await (await acquire()).transition(plan, prior, { kind: 'timer', nodeId: timer.nodeId, operationId: timer.operationId, timerKind: timer.kind, now,
          error });
        if (occurrence && !['notice','wait','retry'].includes(timer.kind)) {
          await client.query('UPDATE tasks SET lease_generation=lease_generation+1 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,id]);
          await client.query('UPDATE node_occurrences SET state=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',
            [...key,id,JSON.stringify({...occurrence,status:'failed',result:{status:'failed',error}})]);
        }
        await commit(result);
        return true;
      } catch (error) {
        // Acquisition has not started a transition. All other timer failures count,
        // including worker crashes/timeouts and permanent result persistence errors.
        if (acquiringWorker || transientDatabaseFailure(error)) throw error;
        await client.query('ROLLBACK TO SAVEPOINT timer_transition');
        discardTransitionMetrics();
        const failures = row.failure_count + 1;
        let gaveUp = false;
        if (failures >= 5 && (row.payload.kind === 'notice' || row.payload.kind === 'noticeAttempt')) {
          // Notice infrastructure failure must never enter the run failure handler.
          const prior = (await client.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[...key,graphStateId(run.id)])).rows[0]?.state;
          const activation = prior?.activations[row.payload.nodeId];
          const notice = activation?.notices;
          await client.query('DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[...key,row.id]);
          if (prior && notice) {
            const attempt = notice.attempts.find(a => a.operationId === row.payload.operationId && a.status === 'pending');
            if (attempt) { attempt.status = 'failed'; delete attempt.input; }
            if (row.payload.kind === 'notice') { notice.remindersSent++; delete notice.nextReminderAt; }
            const result: GraphResult = {state:prior,commands:[],events:[{kind:'notice.failed',nodeId:row.payload.nodeId,number:attempt?.metadata.number ?? notice.remindersSent,noticeKind:attempt?.metadata.kind ?? 'reminder',code:'NOTICE_FAILED'}]};
            if (row.payload.kind === 'notice') {
              const plan = (await client.query<{plan:GraphPlan}>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3',[scope.tenantId,scope.workspaceId,run.plan_hash])).rows[0]!.plan;
              const node = plan.graph.nodes.find(n=>n.id===row.payload.nodeId);
              if (node?.type === 'approval' && node.notices?.repeatEvery && notice.remindersSent < (node.notices.maxReminders ?? 1)) {
                const next = Math.ceil(await databaseNow(client) + duration(node.notices.repeatEvery));
                if (next < (notice.timeoutAt ?? Infinity)) {
                  notice.nextReminderAt = next;
                  result.commands.push({kind:'timer',id:row.id,dueAt:next,payload:row.payload});
                }
              }
            }
            await worker?.close();
            await applyTransition(client,scope,{runId:run.id,expectedRevision:BigInt(run.revision),state:graphView(run.id,result),events:result.events,tasks:[],timers:graphTimers(result),outbox:[],audit:[]},{async append() {}});
            await saveGraph(client,scope,run.id,prior);
          }
          notification = 'NOTICE_FAILED'; return true;
        }

        if (failures >= 5) {
          await client.query('SAVEPOINT timer_settlement');
          const discardSettlementMetrics = metricSavepoint(client);
          try {
            const prior = (await client.query<{state: GraphState}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key,graphStateId(run.id)])).rows[0]?.state;
            let result: GraphResult;
            try {
              if (!prior) throw new Error('missing state');
              result = settleFailure({state:prior,commands:[],events:[{kind:'task.failed',nodeId:row.payload.nodeId,error:{code:'TIMER_TRANSITION_FAILED'}}]},'TIMER_TRANSITION_FAILED',row.payload.nodeId);
              graphView(run.id,result);
            } catch {
              // Last resort: do not depend on any fields of malformed stored state.
              result = settleFailure({state:{status:'running',input:{},nodes:{},activations:{}},commands:[],events:[]},'TIMER_TRANSITION_FAILED',row.payload.nodeId);
              result.events.push({kind:'task.failed',nodeId:row.payload.nodeId,error:{code:'TIMER_TRANSITION_FAILED'}});
            }
            const plan = (await client.query<{plan:GraphPlan}>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3',[scope.tenantId,scope.workspaceId,run.plan_hash])).rows[0]?.plan;
            if (plan?.graph?.onFailure && !result.state.failureStarted) {
              await worker?.close(); worker = await prepare();
              const events = result.events;
              result = await worker.transition(plan,result.state,{kind:'timer',nodeId:row.payload.nodeId,operationId:row.payload.operationId,timerKind:row.payload.kind,now:await databaseNow(client)});
              result.events.unshift(...events);
            }
            // A failed try may still hold the worker it took, even without a failure handler.
            await worker?.close();
            await applyTransition(client,scope,{runId:run.id,expectedRevision:BigInt(run.revision),state:graphView(run.id,result),events:result.events,tasks:graphTasks(result),timers:graphTimers(result),outbox:[],audit:[]},{async append() {}});
            await saveGraph(client,scope,run.id,result.state);
            await client.query('DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[...key,row.id]);
            await client.query('UPDATE tasks SET lease_generation=lease_generation+1 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3',key);
            if (row.payload.kind === 'lease') afterMetricCommit(client, () => engineMetrics.add(ENGINE_METRICS.leaseExpiry, {
              task_type: metricTaskType(prior?.activations?.[row.payload.nodeId]?.task?.taskType),
            }));
            gaveUp = true;
          } catch {
            await client.query('ROLLBACK TO SAVEPOINT timer_settlement');
            discardSettlementMetrics();
          }
        }
        if (!gaveUp) {
          await client.query(`UPDATE timers SET failure_count=$5, retry_at=clock_timestamp()+($6 * interval '1 second')
            WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4`, [...key,row.id,failures,2 ** Math.min(failures, 10)]);
        }
        notification = gaveUp ? 'TIMER_TRANSITION_FAILED' : 'TIMER_TRANSITION_DEFERRED';
        return true;
      }
    });
    if (notification) onError(notification);
    return fired;
  } finally { await worker?.close(); }
}

/** Each discovered workspace receives a bounded turn. Discovery exposes only scope identifiers. */
export function startTimerLoop(pool: pg.Pool, onError?: (code: string) => void): () => Promise<void>;
/** @deprecated Compatibility with #456 only: the scope is ignored; the loop serves all workspaces. */
export function startTimerLoop(pool: pg.Pool, scope: VerifiedScope, onError?: (code: string) => void): () => Promise<void>;
export function startTimerLoop(pool: pg.Pool, scopeOrError?: VerifiedScope | ((code: string) => void), legacyError?: (code: string) => void) {
  const onError = typeof scopeOrError === 'function' ? scopeOrError : legacyError ?? (() => {});
  let stopped = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> = Promise.resolve();
  const tick = async () => {
    let fullTurn = false;
    try {
      const scopes = (await pool.query<{tenant_id:string;workspace_id:string}>('SELECT * FROM public.due_graph_timer_scopes() ORDER BY tenant_id,workspace_id')).rows;
      for (const row of scopes) {
        if (stopped) break;
        try {
          const scope = {tenantId:row.tenant_id,workspaceId:row.workspace_id};
          await transaction(pool, scope, async client => {
            await lockMessageWorkspace(client, scope);
            await expireMessageInbox(client, scope);
          });
          for (let i=0;i<10 && !stopped;i++) {
            if (!await fireDueTimer(pool,{tenantId:row.tenant_id,workspaceId:row.workspace_id},onError)) break;
            if (i === 9) fullTurn = true;
          }
        } catch { onError('TIMER_LOOP_FAILED'); }
      }
    } catch { onError('TIMER_LOOP_FAILED'); }
    if (!stopped) pending = setTimeout(() => { active = tick(); }, fullTurn ? 0 : 1000);
  };
  active = tick();
  return async () => { stopped = true; clearTimeout(pending); await active; };
}

/** Shared deadline guard for claim, invoke, heartbeat and completion under the run lock. */
export async function deadlineExpired(client: pg.PoolClient, scope: VerifiedScope, runId: string, nodeId: string): Promise<boolean> {
  return (await client.query(`SELECT 1 FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
    AND payload IS NOT NULL AND ((payload->>'nodeId'=$4 AND payload->>'kind'=ANY($5::text[])) OR payload->>'kind' IN ('runTimeout','failureTimeout'))
    AND due_at<=clock_timestamp() LIMIT 1`, [scope.tenantId,scope.workspaceId,runId,nodeId,['startToClose','scheduleToClose','heartbeat']])).rowCount !== 0;
}
