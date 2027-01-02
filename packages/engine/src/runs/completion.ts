import { deadlineExpired } from '../graph/timers.js';
import { prepareGraphWorker, type GraphWorker } from '../graph/host.js';
import { databaseNow, graphStateId, graphTasks, graphTimers, graphView, saveGraph } from '../graph/persistence.js';
import type { GraphPlan, GraphState } from '../graph/types.js';
import type pg from 'pg';
import type { TaskLease } from '../tasks/index.js';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';
import type { PlanNode, RunView } from './index.js';

export interface TaskCompletion {
  runId: string;
  operationId: string;
  expectedRevision: bigint;
  fencingToken?: string;
  attemptId?: string;
  result: { status: 'completed'; output: unknown } | { status: 'failed'; error: unknown };
}
export interface Occurrence {
  graphNodeId?: string;
  notice?: boolean;
  cancelRequested?: boolean;
  attempt?: number;
  retryPolicy?: import('../graph/types.js').RetryPolicy;
  status: 'ready' | 'done' | 'failed';
  lease?: TaskLease;
  type?: import('../graph/types.js').TaskType;
  readyAt?: string;
  target?: string;
  input: unknown;
  remaining: PlanNode[];
  result?: TaskCompletion['result'];
}
export type CompletionResult = { status: 'committed'; revision: bigint }
  | { status: 'duplicate' | 'stale' | 'not_ready' | 'not_found' };

/** Internal trusted worker boundary. Scope comes from authenticated run lineage. */
export async function completeTask(pool: pg.Pool, scope: VerifiedScope, completion: TaskCompletion): Promise<CompletionResult> {
  if (completion.result.status === 'completed' && Buffer.byteLength(JSON.stringify(completion.result.output) ?? 'null') > 1024 * 1024) completion = { ...completion, result: { status: 'failed', error: { code: 'OUTPUT_TOO_LARGE', reason: 'Task output exceeds 1 MiB', retryable: false } } };
  let worker: GraphWorker | undefined;
  try {
  return await transaction(pool, scope, async client => {
    const key = [scope.tenantId, scope.workspaceId, completion.runId];
    const run = (await client.query<{ revision: string; state: RunView; interpreter_version: string; plan_hash: string }>(
      'SELECT revision,state,interpreter_version,plan_hash FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE', key)).rows[0];
    if (!run) return { status: 'not_found' };
    const graph = run.interpreter_version === 'beta-graph-v1';
    const id = JSON.stringify([completion.runId, completion.operationId]);
    const occurrence = (await client.query<{ state: Occurrence }>(
      'SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, id])).rows[0]?.state;
    if (!occurrence?.notice && ((graph && run.state.executionStatus === 'terminal') || run.state.terminalOutcome === 'cancelled')) return {status:'stale'};
    if (!occurrence?.notice && occurrence?.cancelRequested) return {status:'stale'};
    if (!occurrence?.notice && occurrence?.graphNodeId && await deadlineExpired(client,scope,completion.runId,occurrence.graphNodeId)) return { status: 'stale' };
    if (occurrence?.lease) {
      const valid = await client.query<{ valid: boolean }>('SELECT $1::timestamptz > clock_timestamp() AS valid', [occurrence.lease.until]);
      const attempt = await client.query(`SELECT a.id FROM attempts a JOIN tasks t ON
        (t.tenant_id,t.workspace_id,t.id)=(a.tenant_id,a.workspace_id,a.task_id)
        WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND t.run_id=$3 AND a.task_id=$4 AND a.id=$5
        AND (a.lease_generation=t.lease_generation OR $7::boolean) AND a.lease_generation::text=$6`,
        [...key, id, completion.attemptId ?? null, completion.fencingToken ?? null, occurrence.notice === true]);
      if (attempt.rowCount !== 1) return { status: 'stale' };
      if (completion.fencingToken !== occurrence.lease.token || (!occurrence.notice && !valid.rows[0]!.valid)) return { status: 'stale' };
    } else if (graph || completion.fencingToken !== undefined) return { status: 'stale' };
    if (occurrence?.notice && (occurrence.cancelRequested || run.state.executionStatus === 'terminal' || Date.parse(occurrence.lease!.until) <= await databaseNow(client))) return {status:'duplicate'};
    if (occurrence && occurrence.status !== 'ready') return { status: 'duplicate' };
    if (!graph && BigInt(run.revision) !== completion.expectedRevision) return { status: 'stale' };
    if (!occurrence || run.state.executionStatus === 'terminal') return { status: 'not_ready' };
    if (graph) {
      const plan = (await client.query<{ plan: GraphPlan }>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3', [scope.tenantId, scope.workspaceId, run.plan_hash])).rows[0]!.plan;
      const prior = (await client.query<{ state: GraphState }>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, graphStateId(completion.runId)])).rows[0]!.state;
      worker = await prepareGraphWorker();
      const now = await databaseNow(client);
      const result = await worker.transition(plan, prior, occurrence.notice
        ? {kind:'notice',nodeId:occurrence.graphNodeId!,now,action:{kind:'report',operationId:completion.operationId,now,outcome:completion.result.status,...(completion.result.status === 'failed' ? {retryable:(completion.result.error as {retryable?:boolean} | null)?.retryable === true,ambiguous:(completion.result.error as {ambiguous?:boolean} | null)?.ambiguous === true} : {})}}
        : completion.result.status === 'completed'
        ? { kind: 'completed', nodeId: occurrence.graphNodeId ?? completion.operationId, output: completion.result.output, now }
        : { kind: 'failed', nodeId: occurrence.graphNodeId ?? completion.operationId, error: completion.result.error, now });
      // Persistence may wait for child run locks, whose holders may be waiting for a worker.
      await worker.close();
      let revision = await applyTransition(client, scope, { runId: completion.runId, expectedRevision: BigInt(run.revision), state: graphView(completion.runId, result), events: result.events, tasks: graphTasks(result), timers: graphTimers(result), outbox: [], audit: [] }, { async append() {} });
      await saveGraph(client, scope, completion.runId, result.state);
      if (Object.values(result.state.activations).some(a => a.message)) revision = BigInt((await client.query<{revision:string}>(
        'SELECT revision FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3',key)).rows[0]!.revision);
      await client.query('UPDATE node_occurrences SET state=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, id, JSON.stringify({ ...occurrence, status: completion.result.status === 'completed' ? 'done' : 'failed', ...(occurrence.notice ? {} : {result: completion.result}) })]);
      return { status: 'committed', revision };
    }
    const result = completion.result;
    const next = result.status === 'completed' ? occurrence.remaining[0] : undefined;
    const state: RunView = { ...run.state, executionStatus: next ? 'running' : 'terminal',
      terminalOutcome: next ? 'none' : result.status === 'completed' ? 'succeeded' : 'failed',
      ...(!next ? result.status === 'completed' ? { output: result.output } : { error: result.error } : {}) };
    const revision = await applyTransition(client, scope, {
      runId: completion.runId, expectedRevision: completion.expectedRevision, state,
      events: [{ kind: result.status === 'completed' ? 'task.completed' : 'task.failed', operationId: completion.operationId, ...result }],
      tasks: next ? [{ operationId: next.operationId, occurrence: {
        status: 'ready', ...(next.type === undefined ? {} : { type: next.type }), ...(next.target === undefined ? {} : { target: next.target }), input: next.input?.kind === 'previous_output' && result.status === 'completed'
          ? result.output : next.input?.kind === 'literal' ? next.input.value : null,
        remaining: occurrence.remaining.slice(1),
      } satisfies Occurrence }] : [], timers: [], outbox: [], audit: [],
    }, { async append() {} });
    await client.query('UPDATE node_occurrences SET state=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',
      [...key, id, JSON.stringify({ ...occurrence, status: result.status === 'completed' ? 'done' : 'failed', result })]);
    return { status: 'committed', revision };
  });
  } finally { await worker?.close(); }
}

/** Failure shares the same transactional lease and revision checks as completion. */
export function failTask(pool: pg.Pool, scope: VerifiedScope, completion: Omit<TaskCompletion, 'result'> & { error: unknown }) {
  return completeTask(pool, scope, { ...completion, result: { status: 'failed', error: completion.error } });
}
