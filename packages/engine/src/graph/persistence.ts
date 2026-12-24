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
}
export function graphView(runId: string, result: GraphResult): RunView {
  return { runId, acceptance: 'accepted', executionStatus: result.state.status === 'running' ? 'running' : 'terminal',
    terminalOutcome: result.state.status === 'running' ? 'none' : result.state.status === 'succeeded' ? 'succeeded' : 'failed',
    ...(result.state.status === 'succeeded' ? { output: result.state.output } : {}),
    ...(result.state.error ? { error: result.state.error } : {}) };
}
export function graphTasks(result: GraphResult) {
  return result.commands.flatMap(command => command.kind === 'start_task' ? [{ operationId: command.operationId ?? command.nodeId,
    occurrence: { graphNodeId: command.nodeId, status: 'ready', type: command.taskType, target: command.target, input: command.input, remaining: [] } }] : []);
}
