import { closeApprovalNoticeState } from './approval-notices.js';
import type pg from 'pg';
import type { VerifiedScope } from '../persistence/index.js';
import type { RunView } from '../runs/index.js';
import { applyTransition } from '../transitions/index.js';
import type { GraphResult, GraphState } from './types.js';
/** Interpreter state lives in a separate occurrence, never in the public run state. */
export const graphStateId = (runId: string) => JSON.stringify([runId, null]);
/** Callers release their graph worker first: this waits for child run locks, held by transactions that may need one. */
export async function saveGraph(client: pg.PoolClient, scope: VerifiedScope, runId: string, state: GraphState) {
  for (const activation of Object.values(state.activations)) if (activation.notices && (activation.done || state.status !== 'running')) closeApprovalNoticeState(activation.notices);
  // Children of steps that are no longer live end in this transaction. Their rows are locked before this
  // run's timers are deleted: a finishing child holds its own lock while it wakes the parent's timer.
  await cancelChildren(client, scope, runId, state.status === 'running'
    ? Object.values(state.activations).filter(a => !a.done && a.phase === 'subflow').map(a => a.operationId!) : []);
  await client.query(`INSERT INTO node_occurrences (tenant_id,workspace_id,run_id,id,state) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (tenant_id,workspace_id,id) DO UPDATE SET state=EXCLUDED.state`,
    [scope.tenantId, scope.workspaceId, runId, graphStateId(runId), JSON.stringify(state)]);
  // Preserve legacy map-only fail-fast marking unless run lifecycle controls are active.
  const abortedNodes = Object.values(state.activations).filter(a => a.aborted && (a.mapIndex !== undefined || state.runDeadline !== undefined || state.failureStarted)).map(a => a.id);
  if (abortedNodes.length) await client.query(`UPDATE node_occurrences SET state=state || '{"cancelRequested":true}'::jsonb
    WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND state->>'graphNodeId'=ANY($4::text[]) AND state->>'status'='ready' AND state->>'cancelRequested' IS DISTINCT FROM 'true'`,
    [scope.tenantId, scope.workspaceId, runId, abortedNodes]);
  if (state.abandoned?.length) await client.query(`UPDATE node_occurrences SET state=state || '{"cancelRequested":true}'::jsonb
    WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=ANY($4::text[]) AND state->>'status'='ready'`,
    [scope.tenantId, scope.workspaceId, runId, state.abandoned.map(operationId => JSON.stringify([runId, operationId]))]);
  // A notice never outlives its approval. Keep the lease identity for authenticated late reports.
  const noticeOperations = state.status === 'running' ? Object.values(state.activations).filter(a => !a.done).flatMap(a => a.notices?.closed ? [] : a.notices?.attempts.filter(n => n.status === 'pending').map(n => n.operationId) ?? []) : [];
  if (Object.values(state.activations).some(a => a.notices)) await client.query(`UPDATE node_occurrences SET state=state || '{"cancelRequested":true}'::jsonb
    WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND state->>'notice'='true'
    AND state->>'status'='ready' AND state->>'cancelRequested' IS DISTINCT FROM 'true'
    AND NOT (id=ANY($4::text[]))`, [scope.tenantId,scope.workspaceId,runId,noticeOperations.map(id => JSON.stringify([runId,id]))]);
  // Retire deadlines from completed nodes/attempts, keeping the all-attempt deadline.
  const live = Object.values(state.activations).filter(a => !a.done);
  await client.query(`DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload IS NOT NULL
    AND NOT ((payload->>'kind'='runTimeout' AND $6::boolean) OR (payload->>'kind'='failureTimeout' AND $7::boolean) OR payload->>'operationId'=ANY($4::text[]) OR (payload->>'kind'='scheduleToClose' AND payload->>'operationId'=ANY($5::text[])))`,
    [scope.tenantId, scope.workspaceId, runId, [...live.map(a => a.operationId).filter(Boolean), ...noticeOperations], live.map(a => a.scheduleOperationId).filter(Boolean), state.status === 'running' && !state.failureStarted, state.status === 'running' && !!state.failureStarted]);
}
export function graphView(runId: string, result: GraphResult): RunView {
  const activeTask = Object.values(result.state.activations).some(a => !a.done && a.phase === 'task');
  return { runId, ...result.state.continuation, acceptance: 'accepted', executionStatus: result.state.status === 'running' ? (activeTask ? 'running' : 'waiting') : 'terminal',
    terminalOutcome: result.state.status === 'running' ? 'none' : result.state.status === 'succeeded' ? 'succeeded' : result.state.status === 'cancelled' ? 'cancelled' : 'failed',
    ...(result.state.status === 'succeeded' ? { output: result.state.output } : {}),
    ...(result.state.status === 'failed' && result.state.error ? { error: result.state.error } : {}) };
}
export function graphTasks(result: GraphResult) {
  return result.commands.flatMap(command => command.kind === 'start_task' ? [{ operationId: command.operationId ?? command.nodeId,
    occurrence: { graphNodeId: command.nodeId, status: 'ready', type: command.taskType, target: command.target, input: command.input, remaining: [], ...(command.notice ? {notice:true,attempt:command.attempt} : {}), ...(command.retryPolicy ? { retryPolicy: command.retryPolicy, attempt: command.attempt } : {}) } }] : []);
}

export function graphTimers(result: GraphResult) {
  return result.commands.flatMap(command => command.kind === 'timer' ? [{ id: command.id, dueAt: new Date(command.dueAt), payload: command.payload, metricsTaskType: result.state.activations[command.payload.nodeId]?.task?.taskType }] : []);
}
/** The only clock used by graph transitions in production. */
export async function databaseNow(client: pg.PoolClient): Promise<number> {
  return Number((await client.query<{ now: string }>("SELECT (extract(epoch FROM clock_timestamp())*1000)::text AS now")).rows[0]!.now);
}

export interface LockedRun { revision: string; state: RunView; interpreter_version: string }
/** Terminal cancel of a run whose row the caller has locked, and of every run below it. */
export async function cancelLocked(client: pg.PoolClient, scope: VerifiedScope, runId: string, run: LockedRun, reason?: string): Promise<RunView['terminalOutcome']> {
  const key = [scope.tenantId, scope.workspaceId, runId];
  const state: RunView = { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'cancelled',
    ...(run.state.rerunOf ? { rerunOf: run.state.rerunOf, resumedFrom: run.state.resumedFrom } : {}) };
  const events: unknown[] = [];
  if (run.interpreter_version === 'beta-graph-v1') {
    const graph = (await client.query<{ state: GraphState }>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, graphStateId(runId)])).rows[0]?.state;
    if (graph) {
      for (const activation of Object.values(graph.activations)) if (!activation.done) { activation.done = true; activation.aborted = true; events.push({ kind: 'node.ended', nodeId: activation.id, outcome: 'cancelled' }); }
      graph.status = graph.failureStarted ? 'failed' : 'cancelled';
      if (graph.failureStarted) { state.terminalOutcome = 'failed'; state.error = graph.originalError; }
      await saveGraph(client, scope, runId, graph);
    }
  }
  events.push({ kind: 'run.cancelled', ...(reason === undefined ? {} : { reason }) });
  await applyTransition(client, scope, { runId, expectedRevision: BigInt(run.revision), state, events, tasks: [], timers: [], outbox: [], audit: [] }, { async append() {} });
  // Nothing more is handed out and no timer may fire for this run.
  await client.query('DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3', key);
  return state.terminalOutcome;
}
async function cancelChildren(client: pg.PoolClient, scope: VerifiedScope, runId: string, live: string[]) {
  const children = (await client.query<LockedRun & { id: string }>(`SELECT id,revision,state,interpreter_version FROM runs
    WHERE tenant_id=$1 AND workspace_id=$2 AND parent_id=$3 AND state->>'executionStatus'<>'terminal' AND parent_operation_id<>ALL($4::text[])
    ORDER BY id FOR UPDATE`, [scope.tenantId, scope.workspaceId, runId, live])).rows;
  for (const child of children) await cancelLocked(client, scope, child.id, child, 'PARENT_STOPPED');
}
