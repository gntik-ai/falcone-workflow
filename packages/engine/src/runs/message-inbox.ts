import { afterMetricCommit } from '../metrics/commit.js';
import { engineMetrics } from '../metrics/registry.js';
import { ENGINE_METRICS } from '../metrics/catalogue.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { VerifiedScope } from '../persistence/index.js';
import type { CheckedMessage } from './message-request.js';

export const MAX_KEPT_MESSAGES = 1000;
export const MAX_KEPT_MESSAGE_BYTES = 50 * 1024 * 1024;
export interface MessageReceipt { messageId: string; delivered: boolean; runId?: string }
export type MessageAcceptance = {status:202;body:MessageReceipt} |
  {status:409;body:{reason:'idempotency_conflict'}} |
  {status:429;body:{reason:'message_capacity'};retryAfter:number};

/** All message matching/start/acceptance transactions must take this lock before
 * looking for a counterpart. Delivery must use NOWAIT for run locks and retry
 * the transaction on contention, since graph writers hold their run first. It closes the empty-inbox/empty-wait race across replicas.
 * Tenant and workspace are both part of the lock domain; no request value is logged.
 */
export async function lockMessageWorkspace(client: pg.PoolClient, scope: VerifiedScope): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 497))',[JSON.stringify([scope.tenantId,scope.workspaceId])]);
}

/** Use in a scoped transaction under lockMessageWorkspace. Cleanup uses only the
 * database clock, including when there are no open runs in the workspace.
 */
export async function expireMessageInbox(client: pg.PoolClient, scope: VerifiedScope): Promise<number> {
  const key = [scope.tenantId,scope.workspaceId];
  const expired = await client.query('DELETE FROM workflow_messages WHERE tenant_id=$1 AND workspace_id=$2 AND expires_at<=clock_timestamp()',key);
  await client.query('DELETE FROM message_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND expires_at<=clock_timestamp()',key);
  const count = expired.rowCount ?? 0;
  if (count) afterMetricCommit(client, () => engineMetrics.add(ENGINE_METRICS.messagesExpired, {}, count));
  return count;
}

/** Internal storage primitive, not an API handler. Delivery must happen in this
 * same transaction before calling this with its winning run id. A refusal stores
 * no receipt, so the caller may reuse its key after capacity becomes available.
 */
export async function acceptMessageInbox(client: pg.PoolClient, scope: VerifiedScope, checked: CheckedMessage,
  deliver: (messageId: string) => Promise<string | undefined>): Promise<MessageAcceptance> {
  await lockMessageWorkspace(client,scope);
  const key = [scope.tenantId,scope.workspaceId];
  await expireMessageInbox(client,scope);
  const prior = (await client.query<{body_hash:string;answer:MessageReceipt}>(
    'SELECT body_hash,answer FROM message_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND key=$3', [...key,checked.request.idempotencyKey])).rows[0];
  if (prior) return prior.body_hash === checked.bodyHash ? {status:202,body:prior.answer} : {status:409,body:{reason:'idempotency_conflict'}};
  const messageId = randomUUID();
  const runId = await deliver(messageId);
  const body: MessageReceipt = {messageId,delivered:runId !== undefined,...(runId === undefined ? {} : {runId})};
  if (runId === undefined) {
    const usage = (await client.query<{count:string;bytes:string}>(
      'SELECT count(*)::text AS count, COALESCE(sum(payload_bytes),0)::text AS bytes FROM workflow_messages WHERE tenant_id=$1 AND workspace_id=$2',key)).rows[0]!;
    if (Number(usage.count) >= MAX_KEPT_MESSAGES || Number(usage.bytes) + checked.payloadBytes > MAX_KEPT_MESSAGE_BYTES) return {status:429,body:{reason:'message_capacity'},retryAfter:60};
    const r = checked.request;
    await client.query(`INSERT INTO workflow_messages (tenant_id,workspace_id,id,message,key,flow_ref,payload,payload_bytes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,[...key,messageId,r.message,r.key,r.flowRef ?? null,checked.payloadJson,checked.payloadBytes]);
    afterMetricCommit(client, () => engineMetrics.add(ENGINE_METRICS.messagesKept, {}));
  }
  await client.query('INSERT INTO message_idempotency (tenant_id,workspace_id,key,body_hash,answer) VALUES ($1,$2,$3,$4,$5)',
    [...key,checked.request.idempotencyKey,checked.bodyHash,JSON.stringify(body)]);
  return {status:202,body};
}

/** Remove the oldest eligible, unexpired message, including any flow restriction.
 * Caller holds the workspace lock and must persist its graph transition before commit.
 */
export async function takeMessageInbox(client: pg.PoolClient, scope: VerifiedScope, message: string, key: string, flowRef: string): Promise<{payload:unknown;receivedAt:string} | undefined> {
  const row = (await client.query<{payload:unknown;received_at:string}>(`DELETE FROM workflow_messages WHERE (tenant_id,workspace_id,id)=(
    SELECT tenant_id,workspace_id,id FROM workflow_messages
    WHERE tenant_id=$1 AND workspace_id=$2 AND message=$3 AND key=$4
      AND (flow_ref IS NULL OR flow_ref=$5) AND expires_at>clock_timestamp()
    ORDER BY accepted_at,id LIMIT 1 FOR UPDATE
  ) RETURNING payload, to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received_at`,
  [scope.tenantId,scope.workspaceId,message,key,flowRef])).rows[0];
  return row ? {payload:row.payload,receivedAt:row.received_at} : undefined;
}
