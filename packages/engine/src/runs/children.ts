import type pg from 'pg';
import type { VerifiedScope } from '../persistence/index.js';
import type { GraphWorker } from '../graph/host.js';
import { MAX_SUB_FLOW_DEPTH, type Activation, type GraphEvent } from '../graph/types.js';
import { createRun, type RunView } from './index.js';

/** How often a waiting parent looks at its child even if the child's wake-up were lost. */
const CHILD_POLL = "clock_timestamp()+interval '1 minute'";
type ChildEvent = Extract<GraphEvent, { kind: 'completed' | 'failed' }>;
const failed = (nodeId: string, childCode: string, childRunId?: string): ChildEvent =>
  ({ kind: 'failed', nodeId, error: { code: 'SUB_FLOW_FAILED', childCode, ...(childRunId ? { childRunId } : {}), retryable: false } });

/**
 * Advance one waiting sub-flow step, under the parent's run lock and its 'child' timer row lock.
 * Creates the child once, keeps waiting, or returns the step's result for the interpreter.
 */
export async function observeChild(pool: pg.Pool, client: pg.PoolClient, scope: VerifiedScope, runId: string, activation: Activation,
  timerId: string, worker: () => Promise<GraphWorker>): Promise<ChildEvent | undefined> {
  const key = [scope.tenantId, scope.workspaceId, runId];
  // Updated in place, never re-inserted: a child finishing now waits on this row and then makes it due.
  const wait = () => client.query(`UPDATE timers SET due_at=${CHILD_POLL}, failure_count=0, retry_at=NULL WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4`, [...key, timerId]);
  const existing = (await client.query<{ id: string; state: RunView }>(
    'SELECT id,state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND parent_id=$3 AND parent_operation_id=$4', [...key, activation.operationId])).rows[0];
  if (existing) {
    const { state } = existing;
    if (state.executionStatus !== 'terminal') { await wait(); return undefined; }
    if (state.terminalOutcome === 'succeeded') {
      const output = state.output ?? null;
      return Buffer.byteLength(JSON.stringify(output)) > 1024 * 1024 ? failed(activation.id, 'OUTPUT_TOO_LARGE', existing.id)
        : { kind: 'completed', nodeId: activation.id, output };
    }
    const code = state.terminalOutcome === 'failed' ? (state.error as { code?: string } | undefined)?.code ?? 'TASK_FAILED' : `CHILD_${state.terminalOutcome.toUpperCase()}`;
    return failed(activation.id, code, existing.id);
  }
  const child = activation.child!;
  const lineage = (await client.query<{ flow_ref: string | null; root_id: string; depth: number }>(`WITH RECURSIVE chain AS (
      SELECT id,parent_id,root_id,flow_ref,0 AS depth FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3
      UNION ALL SELECT r.id,r.parent_id,r.root_id,r.flow_ref,c.depth+1 FROM runs r JOIN chain c ON r.id=c.parent_id
        WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND c.depth<=$4)
    SELECT flow_ref,root_id,depth FROM chain ORDER BY depth`, [...key, MAX_SUB_FLOW_DEPTH])).rows;
  // Publication refuses both; these guard plans whose chain is only visible now.
  if (lineage.some(run => run.flow_ref === child.flowRef)) return failed(activation.id, 'SUB_FLOW_RECURSION');
  if (lineage.length > MAX_SUB_FLOW_DEPTH) return failed(activation.id, 'SUB_FLOW_DEPTH_EXCEEDED');
  const plan = (await client.query<{ interpreter_version: string }>(
    'SELECT interpreter_version FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND hash=$4', [scope.tenantId, scope.workspaceId, child.flowRef, child.compiledPlanHash])).rows[0];
  const graph = plan?.interpreter_version === 'beta-graph-v1';
  if (plan && !graph && Object.keys(child.input).length) return failed(activation.id, 'INVALID_INPUT');
  // Set the wait first: a child that ends inside its own creation makes this timer due again.
  await wait();
  const started = await createRun(pool, scope, {
    idempotencyKey: JSON.stringify([runId, activation.operationId]), flowRef: child.flowRef,
    definitionVersion: child.definitionVersion, compiledPlanHash: child.compiledPlanHash, ...(graph ? { input: child.input } : {}),
  }, undefined, client, {
    parentRunId: runId, rootRunId: lineage[0]!.root_id, operationId: activation.operationId!,
    nodeId: activation.mapIndex === undefined ? activation.id : activation.parent!,
    ...(activation.mapIndex === undefined ? {} : { index: activation.mapIndex }), worker: await worker(),
  });
  if (started.status === 201 || started.status === 200) return undefined;
  return failed(activation.id, (started.body as { reason: string }).reason.toUpperCase());
}
