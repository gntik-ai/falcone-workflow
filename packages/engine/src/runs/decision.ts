import { invalidApprovalValues } from '../graph/approval-form.js';
import type pg from 'pg';
import type { DefinitionScope } from '../definitions/index.js';
import { transaction } from '../persistence/index.js';
import { prepareGraphWorker, type GraphWorker } from '../graph/host.js';
import { databaseNow, graphStateId, graphTasks, graphTimers, graphView, saveGraph } from '../graph/persistence.js';
import type { GraphPlan, GraphState } from '../graph/types.js';
import { applyTransition } from '../transitions/index.js';
import type { RunView } from './index.js';

/** Scope and actor are verified assertions, never taken from the decision body. */
export async function decideNode(pool: pg.Pool, scope: DefinitionScope, runId: string, nodeId: string, raw: unknown): Promise<{status:number;body:Record<string,unknown>}> {
  const bad = {status:400,body:{reason:'invalid_request'}};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad;
  const r = raw as Record<string,unknown>;
  if (Object.keys(r).some(k => !['idempotencyKey','approved','comment','decidedBy','values'].includes(k)) || typeof r.idempotencyKey !== 'string' || !r.idempotencyKey || r.idempotencyKey.length > 256 || typeof r.approved !== 'boolean' || r.decidedBy !== scope.actorSubject || (r.comment !== undefined && (typeof r.comment !== 'string' || r.comment.includes('\u0000') || Buffer.byteLength(r.comment) > 16384))) return bad;
  let worker: GraphWorker | undefined;
  try { return await transaction(pool,scope,async client => {
    const key = [scope.tenantId,scope.workspaceId,runId];
    const run = (await client.query<{revision:string;state:RunView;plan_hash:string;interpreter_version:string}>('SELECT revision,state,plan_hash,interpreter_version FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE',key)).rows[0];
    const missing = {status:404,body:{reason:'not_found'}};
    if (!run || run.interpreter_version !== 'beta-graph-v1') return missing;
    const plan = (await client.query<{plan:GraphPlan}>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3',[...key.slice(0,2),run.plan_hash])).rows[0]!.plan;
    if (!plan.graph.nodes.some(n => n.id === nodeId)) return missing;
    const prior = (await client.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[...key,graphStateId(runId)])).rows[0]!.state;
    const receiptKey = JSON.stringify([nodeId,r.idempotencyKey]);
    if (prior.decisions && Object.hasOwn(prior.decisions,receiptKey)) return {status:200,body:prior.decisions[receiptKey] as Record<string,unknown>};
    const a = Object.hasOwn(prior.activations,nodeId) ? prior.activations[nodeId] : undefined;
    if (a?.phase === 'approval' && a.done && !a.aborted && a.error === undefined && a.output) {
      const output = a.output as Record<string,unknown>;
      return {status:409,body:{reason:'already_decided',decidedBy:output.decidedBy,decidedAt:output.decidedAt}};
    }
    if (run.state.executionStatus === 'terminal' || !a || a.done || a.phase !== 'approval') return {status:409,body:{reason:'not_waiting'}};
    const node = plan.graph.nodes.find(n => n.id === nodeId)!;
    if (node.type !== 'approval') return {status:409,body:{reason:'not_waiting'}};
    const now = await databaseNow(client);
    // An expired durable deadline wins even before the dispatcher polls it.
    const expired = (a.nextAt !== undefined && now >= a.nextAt) || (prior.runDeadline !== undefined && now >= prior.runDeadline);
    if (!expired) {
      const invalid = invalidApprovalValues(node.form,r.values,r.approved as boolean);
      if (invalid) return {status:422,body:{reason:'invalid_values',...invalid}};
    }
    worker = await prepareGraphWorker();
    const output = {...(node.form ? {values:r.values ?? {}} : {}),approved:r.approved,comment:r.comment ?? null,decidedBy:scope.actorSubject,decidedAt:new Date(now).toISOString()};
    const result = await worker.transition(plan,prior,expired
      ? {kind:'timer',nodeId,operationId:a.operationId!,timerKind:'approval',now}
      : {kind:'completed',nodeId,output,now});
    await worker.close(); // Never hold a worker while waiting for child run locks.
    if (!expired) {
      result.state.decisions ??= {};
      Object.defineProperty(result.state.decisions,receiptKey,{value:output,enumerable:true,writable:true,configurable:true});
      result.events.unshift({kind:'node.decided',nodeId,output});
    }
    await applyTransition(client,scope,{runId,expectedRevision:BigInt(run.revision),state:graphView(runId,result),events:result.events,tasks:graphTasks(result),timers:graphTimers(result),outbox:[],audit:[]},{async append() {}});
    await saveGraph(client,scope,runId,result.state);
    if (expired) {
      const timedOut = result.state.activations[nodeId]!;
      const decision = timedOut.output as Record<string,unknown> | undefined;
      return decision && !timedOut.aborted && timedOut.error === undefined
        ? {status:409,body:{reason:'already_decided',decidedBy:decision.decidedBy,decidedAt:decision.decidedAt}}
        : {status:409,body:{reason:'not_waiting'}};
    }
    return {status:200,body:output};
  }); } finally { await worker?.close(); }
}
