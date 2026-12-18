import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import type { ClaimIdentity } from '../tasks/index.js';

export interface AuthorityBinding extends VerifiedScope { runId: string; reference: string }
export type AuthorityResolution = { status: 'resolved'; binding: AuthorityBinding }
  | { status: 'denied'; reason: 'execution_authority_denied' };
const denied: AuthorityResolution = { status: 'denied', reason: 'execution_authority_denied' };

/** Only trusted verified context supplies scope. All failures are indistinguishable and fail closed. */
export async function resolveExecutionAuthority(pool: pg.Pool, scope: VerifiedScope | undefined,
  request: ClaimIdentity & { reference: string }): Promise<AuthorityResolution> {
  try {
    if (!scope?.tenantId || !scope.workspaceId || !request || !request.reference || !request.runId ||
      !request.operationId || !request.attemptId || !/^[1-9][0-9]*$/.test(request.fencingToken)) return denied;
    return await transaction(pool, scope, async client => {
      // Match the claim/completion locking order and re-read after acquiring the run lock.
      await client.query('SELECT id FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE',
        [scope.tenantId, scope.workspaceId, request.runId]);
      const result = await client.query(`SELECT e.reference FROM execution_authorities e
        JOIN runs r ON (r.tenant_id,r.workspace_id,r.id)=(e.tenant_id,e.workspace_id,e.run_id)
        JOIN tasks t ON (t.tenant_id,t.workspace_id,t.run_id)=(r.tenant_id,r.workspace_id,r.id)
        JOIN node_occurrences n ON (n.tenant_id,n.workspace_id,n.id,n.run_id)=(t.tenant_id,t.workspace_id,t.id,t.run_id)
        JOIN attempts a ON (a.tenant_id,a.workspace_id,a.task_id)=(t.tenant_id,t.workspace_id,t.id)
        WHERE e.tenant_id=$1 AND e.workspace_id=$2 AND e.run_id=$3 AND e.reference=$4
        AND e.revoked_at IS NULL AND r.parent_id IS NULL AND r.root_id=r.id
        AND r.state->>'executionStatus'<>'terminal' AND t.operation_id=$5 AND a.id=$6
        AND a.lease_generation=t.lease_generation AND t.lease_generation::text=$7
        AND n.state->>'status'='ready' AND n.state->'lease'->>'token'=$7
        AND (n.state->'lease'->>'until')::timestamptz>clock_timestamp()`,
      [scope.tenantId, scope.workspaceId, request.runId, request.reference, request.operationId, request.attemptId, request.fencingToken]);
      return result.rowCount === 1
        ? { status: 'resolved', binding: { tenantId: scope.tenantId, workspaceId: scope.workspaceId, runId: request.runId, reference: request.reference } }
        : denied;
    });
  } catch { return denied; }
}
