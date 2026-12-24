import { TASK_TYPES, type TaskType } from '../graph/types.js';
import { resolveExecutionAuthority } from '../authority/index.js';
import type pg from 'pg';
import type { VerifiedScope } from '../persistence/index.js';
import { completeTask, failTask } from '../runs/completion.js';
import { beginTaskInvoke, claimTask, heartbeatTask, type ClaimOptions } from './index.js';
import type { ApiRequest, ApiResponse } from '../api/index.js';

/** Internal alpha dispatch boundary. Authentication must verify signed service credentials
 * and authorize exactly one tenant/workspace. There is deliberately no default verifier. */
export function createTaskApi<Context>(pool: pg.Pool, options: ClaimOptions & {
  authenticate(context: Context): Promise<VerifiedScope | undefined>;
}) {
  return async (request: ApiRequest, context: Context): Promise<ApiResponse> => {
    const resolving = request.method === 'POST' && request.path === '/worker/resolve-authority';
    if (resolving) {
      let scope: VerifiedScope | undefined;
      try { scope = await options.authenticate(context); } catch { /* Deny without identity details. */ }
      const b = request.body as Record<string, unknown> | undefined;
      const field = (name: string) => b && typeof b[name] === 'string' ? b[name] as string : '';
      const body = await resolveExecutionAuthority(pool, options.alpha ? scope : undefined, {
        runId: field('runId'), operationId: field('operationId'), attemptId: field('attemptId'),
        fencingToken: field('fencingToken'), reference: field('reference'),
      });
      return { status: body.status === 'resolved' ? 200 : 403, body };
    }
    const scope = await options.authenticate(context);
    if (!scope?.tenantId || !scope.workspaceId) return { status: 401, body: { reason: 'identity_required' } };
    if (!options.alpha) return { status: 409, body: { reason: 'migration_blocker' } };
    if (request.method !== 'POST') return { status: 404, body: { reason: 'not_found' } };
    if (request.path === '/worker/claim') {
      const body = request.body as { taskTypes?: unknown } | undefined;
      if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body))) return { status: 400, body: { reason: 'invalid_request' } };
      const types = body?.taskTypes;
      if (types !== undefined && (!Array.isArray(types) || !types.every(t => TASK_TYPES.includes(t)))) return { status: 400, body: { reason: 'invalid_request' } };
      return { status: 200, body: await claimTask(pool, scope, options, types as TaskType[] | undefined) };
    }
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { reason: 'invalid_request' } };
    const b = body as Record<string, unknown>;
    if (typeof b.runId !== 'string' || !b.runId || typeof b.operationId !== 'string' || !b.operationId ||
      typeof b.fencingToken !== 'string' || !/^[1-9][0-9]*$/.test(b.fencingToken)) return { status: 400, body: { reason: 'invalid_request' } };
    const claim = { runId: b.runId, operationId: b.operationId, fencingToken: b.fencingToken, attemptId: typeof b.attemptId === 'string' ? b.attemptId : '' };
    if (request.path === '/worker/heartbeat') return { status: 200, body: await heartbeatTask(pool, scope, claim) };
    if (request.path === '/worker/begin') return { status: 200, body: { accepted: await beginTaskInvoke(pool, scope, claim) } };
    if (typeof b.expectedRevision !== 'string' || !/^[0-9]+$/.test(b.expectedRevision)) return { status: 400, body: { reason: 'invalid_request' } };
    const completion = { ...claim, expectedRevision: BigInt(b.expectedRevision) };
    const result = request.path === '/worker/complete' && Object.hasOwn(b, 'output')
      ? await completeTask(pool, scope, { ...completion, result: { status: 'completed', output: b.output } })
      : request.path === '/worker/fail' && Object.hasOwn(b, 'error')
        ? await failTask(pool, scope, { ...completion, error: b.error }) : undefined;
    return result ? { status: 200, body: JSON.parse(JSON.stringify(result, (_key, value: unknown) => typeof value === 'bigint' ? String(value) : value)) }
      : { status: 400, body: { reason: 'invalid_request' } };
  };
}
