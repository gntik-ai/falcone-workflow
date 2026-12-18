import { readFile } from 'node:fs/promises';
import type { SecretReference, VerifiedScope } from '@falcone-workflow/engine';
import type { Dispatch, ReportIdentity } from './index.js';

/** Reject unsigned JWTs before any transport. Signature/issuer/audience/policy
 * verification remains mandatory in the supplied authoritative verifier. */
export function requireSignedCredential(token: string): void {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error('Signed credential required');
  const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as { alg?: string };
  if (typeof header.alg !== 'string' || !header.alg || header.alg.toLowerCase() === 'none') throw new Error('Signed credential required');
  const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: number };
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) throw new Error('Unexpired credential required');
}
export function secretCredentialResolver(options: {
  /** Operator allowlist of projected Secret files; no task-controlled paths. */
  bindings: readonly { reference: SecretReference; path: string }[];
  verify(token: string, lineage: VerifiedScope & { runId: string; rootRunId: string }): Promise<boolean>;
}) {
  return async (reference: SecretReference, lineage: VerifiedScope & { runId: string; rootRunId: string }): Promise<string> => {
    const binding = options.bindings.find(b => b.reference.name === reference.name && b.reference.key === reference.key);
    if (!binding) throw new Error('Unapproved Secret reference');
    const token = (await readFile(binding.path, 'utf8')).trim();
    requireSignedCredential(token);
    if (!await options.verify(token, lineage)) throw new Error('Unauthorized lineage credential');
    return token;
  };
}
export function httpDispatch(endpoint: string, credential: () => Promise<string>): Dispatch {
  const base = new URL(endpoint);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new Error('Invalid engine origin');
  async function send(operation: string, body: unknown) {
    const token = await credential(); requireSignedCredential(token);
    const response = await fetch(new URL(`/worker/${operation}`, base), { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Engine dispatch request refused'); }
    return response.json() as Promise<unknown>;
  }
  const identity = (task: ReportIdentity) => ({ runId: task.runId, operationId: task.operationId, fencingToken: task.fencingToken, attemptId: task.attemptId, expectedRevision: task.expectedRevision });
  return {
    claim: () => send('claim', {}),
    async begin(task) { const result = await send('begin', identity(task)); return !!result && typeof result === 'object' && 'accepted' in result && result.accepted === true; },
    complete: (task, output) => send('complete', { ...identity(task), output }),
    fail: (task, error) => send('fail', { ...identity(task), error }),
  };
}
