import type pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import { completeMessageWait, databaseNow, graphStateId, saveGraph } from '../graph/persistence.js';
import type { GraphState } from '../graph/types.js';
import { acceptMessageInbox, type MessageAcceptance } from './message-inbox.js';
import type { CheckedMessage } from './message-request.js';

/** Workspace arbitration precedes matching. NOWAIT avoids blocking on the
 * receiving run: timers/cancel/completion own that row before arbitration.
 * Delivery can also cancel descendants; the shared transaction wrapper retries
 * deadlocks for either graph writer, including recursive persistence/cancel.
 * Do not SKIP LOCKED: that would deliver to a younger wait. */
export async function postMessage(pool: pg.Pool, scope: VerifiedScope, checked: CheckedMessage): Promise<MessageAcceptance |
  {status:503;body:{reason:'message_busy'};retryAfter:number}> {
  for (let attempt=0;attempt<8;attempt++) {
    try {
      return await transaction(pool,scope,client => acceptMessageInbox(client,scope,checked,async () => {
        const r = checked.request;
        for (;;) {
          const run = (await client.query<{id:string;revision:string;plan_hash:string;node_id:string;operation_id:string}>(`SELECT r.id,r.revision,r.plan_hash,w.node_id,w.operation_id
            FROM message_waits w JOIN runs r ON (r.tenant_id,r.workspace_id,r.id)=(w.tenant_id,w.workspace_id,w.run_id)
            WHERE w.tenant_id=$1 AND w.workspace_id=$2 AND w.message=$3 AND w.key=$4
              AND ($5::text IS NULL OR w.flow_ref=$5) AND w.deadline>clock_timestamp()
              AND r.state->>'executionStatus'<>'terminal'
            ORDER BY w.started_at,w.run_id,w.operation_id LIMIT 1 FOR UPDATE OF r NOWAIT`,
          [scope.tenantId,scope.workspaceId,r.message,r.key,r.flowRef ?? null])).rows[0];
          if (!run) return undefined;
          const prior = (await client.query<{state:GraphState}>(
            'SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',
            [scope.tenantId,scope.workspaceId,run.id,graphStateId(run.id)])).rows[0]?.state;
          const now = await databaseNow(client);
          const a = prior?.activations[run.node_id];
          if (!prior || prior.status !== 'running' || !a || a.done || a.phase !== 'message' || a.operationId !== run.operation_id ||
            now >= a.nextAt! || (prior.runDeadline !== undefined && now >= prior.runDeadline)) {
            // A run deadline can expire before its timer is dispatched. Such an
            // index entry must not hide a younger, still-live receiver.
            await client.query('DELETE FROM message_waits WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND operation_id=$4',
              [scope.tenantId,scope.workspaceId,run.id,run.operation_id]);
            continue;
          }
          const result = await completeMessageWait(client,scope,run.id,run.plan_hash,BigInt(run.revision),prior,run.node_id,
            {payload:r.payload,receivedAt:new Date(now).toISOString()},now);
          await saveGraph(client,scope,run.id,result.state);
          return run.id;
        }
      }));
    } catch (error) {
      if (!['55P03','40P01','40001'].includes((error as {code?:string})?.code ?? '')) throw error;
      if (attempt<7) await delay(5*(attempt+1));
    }
  }
  return {status:503,body:{reason:'message_busy'},retryAfter:1};
}
