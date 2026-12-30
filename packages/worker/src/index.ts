import { requireSignedCredential } from './transport.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, SecretReference, VerifiedScope } from '@falcone-workflow/engine';

export type ReportIdentity = Pick<ClaimedTask, 'tenantId' | 'workspaceId' | 'runId' | 'operationId' | 'fencingToken' | 'attemptId' | 'expectedRevision'>;
export interface Dispatch {
  claim(): Promise<unknown>;
  begin(task: ClaimedTask): Promise<boolean>;
  complete(task: ClaimedTask, output: unknown): Promise<unknown>;
  fail(task: ReportIdentity, error: { code: string; reason: string }): Promise<unknown>;
}
export type CredentialLineage = VerifiedScope & Pick<ClaimedTask, 'runId' | 'rootRunId' | 'operationId' | 'attemptId' | 'fencingToken'> & { authorityReference: string };
export class AuthorizationFailure extends Error {
  readonly code = 'AUTHORIZATION_FAILED';
  constructor() { super('Execution authorization failed'); this.name = 'AuthorizationFailure'; }
}
export interface WorkerOptions {
  alpha: boolean;
  scope: VerifiedScope;
  falconeOrigin: string;
  dispatch: Dispatch;
  /** Required authoritative gate, followed by installation-only Secret resolution. */
  resolveCredential(reference: SecretReference, lineage: CredentialLineage): Promise<string>;
  timeoutMs?: number;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
function validReportIdentity(value: unknown, scope: VerifiedScope): value is ReportIdentity {
  return object(value) && text(scope.tenantId) && text(scope.workspaceId) &&
    value.tenantId === scope.tenantId && value.workspaceId === scope.workspaceId &&
    text(value.runId) && text(value.operationId) && text(value.attemptId) &&
    typeof value.fencingToken === 'string' && /^[1-9][0-9]*$/.test(value.fencingToken) &&
    typeof value.expectedRevision === 'string' && /^[0-9]+$/.test(value.expectedRevision);
}
export function validateTask(value: unknown, scope: VerifiedScope): asserts value is ClaimedTask & { credential: SecretReference } {
  if (!object(value) || value.type !== 'functions.invoke' || !text(scope.tenantId) || !text(scope.workspaceId) ||
    value.tenantId !== scope.tenantId || value.workspaceId !== scope.workspaceId ||
    !['runId', 'rootRunId', 'operationId', 'attemptId'].every(k => text(value[k])) ||
    typeof value.target !== 'string' || !/^(?:fn_[0-9a-f]{8}-[0-9a-f]{3}|res_[0-9a-z]+)$/.test(value.target) ||
    typeof value.fencingToken !== 'string' || !/^[1-9][0-9]*$/.test(value.fencingToken) ||
    typeof value.expectedRevision !== 'string' || !/^[0-9]+$/.test(value.expectedRevision) ||
    typeof value.ambiguous !== 'boolean' || typeof value.leaseUntil !== 'string' || !(Date.parse(value.leaseUntil) > Date.now()) ||
    !object(value.credential) || typeof value.credential.name !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(value.credential.name) ||
    typeof value.credential.key !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(value.credential.key) ||
    !object(value.input) || Buffer.byteLength(JSON.stringify(value.input)) > 1024 * 1024)
    throw new Error('Invalid or unauthorized functions.invoke task');
}
function origin(value: string): string {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid Falcone origin');
  return url.origin;
}

/** Validate before credential resolution or network I/O; no retries of invocation. */
export async function executeTask(value: unknown, options: WorkerOptions, signal?: AbortSignal): Promise<void> {
  if (!options.alpha) return;
  try { validateTask(value, options.scope); }
  catch {
    if (!validReportIdentity(value, options.scope)) throw new AuthorizationFailure();
    await options.dispatch.fail(value, { code: 'INVALID_TASK', reason: 'Invalid or unauthorized functions.invoke task' });
    return;
  }
  const task = structuredClone(value);
  const base = origin(options.falconeOrigin);
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('Invalid invoke timeout');
  const fail = (code: string, reason: string) => options.dispatch.fail(task, { code, reason });
  if (task.ambiguous) { await fail('AMBIGUOUS_INVOKE', 'A previous claim may have invoked the function'); return; }
  if (!text(task.authorityReference)) { await fail('AUTHORIZATION_FAILED', 'Execution authorization failed'); return; }
  let credential: string;
  try {
    credential = await options.resolveCredential(task.credential, { tenantId: task.tenantId, workspaceId: task.workspaceId, runId: task.runId, rootRunId: task.rootRunId, operationId: task.operationId, attemptId: task.attemptId, fencingToken: task.fencingToken, authorityReference: task.authorityReference });
    requireSignedCredential(credential);
  } catch { await fail('AUTHORIZATION_FAILED', 'Execution authorization failed'); return; }
  // Persist before sending: any crash after this point has an unknown outcome.
  if (Date.parse(task.leaseUntil) <= Date.now() || !await options.dispatch.begin(task)) return;
  const operationKey = createHash('sha256').update(JSON.stringify([task.tenantId, task.workspaceId, task.runId, task.operationId])).digest('hex');
  const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'X-API-Version': '2026-03-26', 'X-Correlation-Id': operationKey };
  let output: unknown;
  let failure: { code: string; reason: string } | undefined;
  try {
    const response = await fetch(`${base}/v1/functions/actions/${encodeURIComponent(task.target)}/invocations`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(timeoutMs, Math.max(1, Date.parse(task.leaseUntil) - Date.now()))),
      headers: { ...headers, 'idempotency-key': operationKey },
      body: JSON.stringify({ parameters: task.input, responseMode: 'wait_for_result', idempotencyScope: 'request' }),
    });
    if (!response.ok) {
      // Do not persist provider text: it can contain credentials or request echoes.
      await response.body?.cancel();
      throw new InvokeFailure(response.status >= 500 ? 'AMBIGUOUS_INVOKE' : response.status === 404 ? 'FUNCTION_NOT_FOUND' : response.status === 401 ? 'UNAUTHENTICATED' : response.status === 403 ? 'FORBIDDEN' : 'FUNCTION_INVOKE_REJECTED',
        `Falcone invoke returned HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    if (!object(body)) throw new InvokeFailure('AMBIGUOUS_INVOKE', 'Unrecognized Falcone invoke response');
    if (JSON.stringify(body).includes(credential)) throw new InvokeFailure('FUNCTION_INVOKE_REJECTED', 'Unsafe Falcone result');
    if (body.status === 'failed') throw new InvokeFailure('FUNCTION_ERROR', 'Function execution failed');
    if (body.status !== 'completed' || !text(body.invocationId) || body.resourceId !== task.target) {
      throw new InvokeFailure('AMBIGUOUS_INVOKE', 'Unrecognized Falcone invoke outcome');
    }
    // The public synchronous invocation returns an activation receipt; its documented
    // result endpoint supplies the output. This GET never re-invokes the function.
    const resultResponse = await fetch(`${base}/v1/functions/actions/${encodeURIComponent(task.target)}/activations/${encodeURIComponent(body.invocationId)}/result`, {
      headers, redirect: 'error', signal: AbortSignal.timeout(Math.min(timeoutMs, Math.max(1, Date.parse(task.leaseUntil) - Date.now()))),
    });
    if (!resultResponse.ok) { await resultResponse.body?.cancel(); throw new InvokeFailure('AMBIGUOUS_INVOKE', 'Completed activation result could not be read'); }
    const result: unknown = await resultResponse.json();
    if (!object(result) || result.activationId !== body.invocationId || result.status !== 'available' || !Object.hasOwn(result, 'result')) {
      throw new InvokeFailure('AMBIGUOUS_INVOKE', 'Completed activation result is unavailable');
    }
    if (JSON.stringify(result).includes(credential)) throw new InvokeFailure('FUNCTION_INVOKE_REJECTED', 'Unsafe Falcone result');
    output = { status: 'success', activationId: body.invocationId, result: result.result };
  } catch (error) {
    failure = error instanceof InvokeFailure ? { code: error.code, reason: error.message }
      : { code: 'AMBIGUOUS_INVOKE', reason: 'Falcone invoke outcome is unknown' };
  }
  // Drop our credential references before waiting for outcome reporting.
  credential = '';
  headers.authorization = '';
  // Reporting failure must never cause another invocation.
  const reportSignal = AbortSignal.any([AbortSignal.timeout(Math.max(1, Date.parse(task.leaseUntil) - Date.now())), ...(signal ? [signal] : [])]);
  while (!reportSignal.aborted && Date.now() < Date.parse(task.leaseUntil)) {
    let onAbort: () => void = () => {};
    try {
      await Promise.race([
        failure ? options.dispatch.fail(task, failure) : options.dispatch.complete(task, output),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(reportSignal.reason);
          reportSignal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      return; // Includes stale/duplicate replies: the engine has decided the claim.
    } catch {
      if (reportSignal.aborted) return;
      await delay(500, undefined, { signal: reportSignal }).catch(() => {});
    } finally { reportSignal.removeEventListener('abort', onAbort); }
  }
}
class InvokeFailure extends Error {
  constructor(readonly code: string, reason: string) { super(reason); }
}
export async function runWorker(options: WorkerOptions, signal: AbortSignal): Promise<void> {
  if (!options.alpha) return;
  origin(options.falconeOrigin);
  let failures = 0;
  while (!signal.aborted) {
    try {
      const task = await options.dispatch.claim();
      if (task !== null) await executeTask(task, options, signal);
      failures = 0;
      if (task !== null) continue;
    } catch {
      // Retry polling, never the invocation. executeTask retries only the final
      // report with unknown outcome, bounded by the lease and worker shutdown.
      // A persisted begin marker makes any later reclaim ambiguous.
      failures = Math.min(failures + 1, 6);
    }
    await delay(Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1)), undefined, { signal })
      .catch(error => { if (!signal.aborted) throw error; });
  }
}
export * from './transport.js';
export * from './config.js';

export * from './bootstrap.js';
