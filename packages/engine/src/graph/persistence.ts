import type pg from 'pg';
import type { VerifiedScope } from '../persistence/index.js';
import type { RunView } from '../runs/index.js';
import type { GraphResult, GraphState } from './types.js';
/** Interpreter state lives in a separate occurrence, never in the public run state. */
export const graphStateId = (runId: string) => JSON.stringify([runId, null]);
export async function saveGraph(client: pg.PoolClient, scope: VerifiedScope, runId: string, state: GraphState) {
  await client.query(`INSERT INTO node_occurrences (tenant_id,workspace_id,run_id,id,state) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (tenant_id,workspace_id,id) DO UPDATE SET state=EXCLUDED.state`,
    [scope.tenantId, scope.workspaceId, runId, graphStateId(runId), JSON.stringify(state)]);
  // Preserve legacy map-only fail-fast marking unless run lifecycle controls are active.
  const abortedNodes = Object.values(state.activations).filter(a => a.aborted && (a.mapIndex !== undefined || state.runDeadline !== undefined || state.failureStarted)).map(a => a.id);
  if (abortedNodes.length) await client.query(`UPDATE node_occurrences SET state=state || '{"cancelRequested":true}'::jsonb
    WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND state->>'graphNodeId'=ANY($4::text[]) AND state->>'status'='ready'`,
    [scope.tenantId, scope.workspaceId, runId, abortedNodes]);
  // Retire deadlines from completed nodes/attempts, keeping the all-attempt deadline.
  const live = Object.values(state.activations).filter(a => !a.done);
  await client.query(`DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload IS NOT NULL
    AND NOT ((payload->>'kind'='runTimeout' AND $6::boolean) OR (payload->>'kind'='failureTimeout' AND $7::boolean) OR payload->>'operationId'=ANY($4::text[]) OR (payload->>'kind'='scheduleToClose' AND payload->>'operationId'=ANY($5::text[])))`,
    [scope.tenantId, scope.workspaceId, runId, live.map(a => a.operationId).filter(Boolean), live.map(a => a.scheduleOperationId).filter(Boolean), state.status === 'running' && !state.failureStarted, state.status === 'running' && !!state.failureStarted]);
}
export function graphView(runId: string, result: GraphResult): RunView {
  const activeTask = Object.values(result.state.activations).some(a => !a.done && a.phase === 'task');
  return { runId, acceptance: 'accepted', executionStatus: result.state.status === 'running' ? (activeTask ? 'running' : 'waiting') : 'terminal',
    terminalOutcome: result.state.status === 'running' ? 'none' : result.state.status === 'succeeded' ? 'succeeded' : result.state.status === 'cancelled' ? 'cancelled' : 'failed',
    ...(result.state.status === 'succeeded' ? { output: result.state.output } : {}),
    ...(result.state.status === 'failed' && result.state.error ? { error: result.state.error } : {}) };
}
export function graphTasks(result: GraphResult) {
  return result.commands.flatMap(command => command.kind === 'start_task' ? [{ operationId: command.operationId ?? command.nodeId,
    occurrence: { graphNodeId: command.nodeId, status: 'ready', type: command.taskType, target: command.target, input: command.input, remaining: [], ...(command.retryPolicy ? { retryPolicy: command.retryPolicy, attempt: command.attempt } : {}) } }] : []);
}

export function graphTimers(result: GraphResult) {
  return result.commands.flatMap(command => command.kind === 'timer' ? [{ id: command.id, dueAt: new Date(command.dueAt), payload: command.payload }] : []);
}
/** The only clock used by graph transitions in production. */
export async function databaseNow(client: pg.PoolClient): Promise<number> {
  return Number((await client.query<{ now: string }>("SELECT (extract(epoch FROM clock_timestamp())*1000)::text AS now")).rows[0]!.now);
}
