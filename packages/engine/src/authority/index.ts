import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import type { ClaimIdentity } from '../tasks/index.js';
import { MAX_SUB_FLOW_DEPTH } from '../graph/types.js';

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
        AND e.revoked_at IS NULL
        -- Lineage: a root run, or a sub-flow child the engine created whose every ancestor is live and unrevoked.
        AND EXISTS (WITH RECURSIVE lineage AS (
            SELECT id,parent_id,root_id,parent_operation_id,0 AS depth FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=r.id
            UNION ALL SELECT p.id,p.parent_id,p.root_id,p.parent_operation_id,l.depth+1 FROM lineage l
              JOIN runs p ON p.id=l.parent_id AND p.root_id=l.root_id
              JOIN execution_authorities a ON (a.tenant_id,a.workspace_id,a.run_id)=(p.tenant_id,p.workspace_id,p.id) AND a.revoked_at IS NULL
              WHERE p.tenant_id=$1 AND p.workspace_id=$2 AND p.state->>'executionStatus'<>'terminal'
                AND l.parent_operation_id IS NOT NULL AND l.depth<$8)
          SELECT 1 FROM lineage WHERE parent_id IS NULL AND id=root_id)
        AND r.state->>'executionStatus'<>'terminal' AND t.operation_id=$5 AND a.id=$6
        AND a.lease_generation=t.lease_generation AND t.lease_generation::text=$7
        AND n.state->>'status'='ready' AND n.state->'lease'->>'token'=$7
        AND (n.state->'lease'->>'until')::timestamptz>clock_timestamp()`,
      [scope.tenantId, scope.workspaceId, request.runId, request.reference, request.operationId, request.attemptId, request.fencingToken, MAX_SUB_FLOW_DEPTH]);
      return result.rowCount === 1
        ? { status: 'resolved', binding: { tenantId: scope.tenantId, workspaceId: scope.workspaceId, runId: request.runId, reference: request.reference } }
        : denied;
    });
  } catch { return denied; }
}
