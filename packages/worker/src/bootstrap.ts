import type { AuthorityResolution, SecretReference, VerifiedScope } from '@falcone-workflow/engine';
import { AuthorizationFailure, type CredentialLineage, type WorkerOptions } from './index.js';
import { loadAlphaInvokeRouteConfig } from './config.js';
import { httpDispatch, requireSignedCredential } from './transport.js';

export interface AlphaWorkerBootstrapOptions {
  scope: VerifiedScope;
  engineOrigin: string;
  falconeOrigin: string;
  invokeRoute: unknown;
  /** Separate signed worker identity; never the invoke-route service credential. */
  dispatchCredential(): Promise<string>;
  /** Reads the single configured installation reference. No task-controlled paths. */
  readSecret(reference: SecretReference, lineage: CredentialLineage): Promise<string>;
  /** Installation service signature/issuer/audience/expiry policy, not task policy. */
  verifyServiceCredential(credential: string): Promise<boolean>;
  timeoutMs?: number;
}
const origin = (value: string) => {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid bootstrap origin');
  return url.origin;
};

/** Concrete host composition; all trust inputs are required installation settings. */
export function createAlphaWorkerBootstrap(options: AlphaWorkerBootstrapOptions): WorkerOptions {
  const config = loadAlphaInvokeRouteConfig(options.invokeRoute);
  const scope = Object.freeze({ ...options.scope });
  const engineOrigin = origin(options.engineOrigin), falconeOrigin = origin(options.falconeOrigin);
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!scope.tenantId || !scope.workspaceId || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
    ![options.dispatchCredential, options.readSecret, options.verifyServiceCredential].every(f => typeof f === 'function')) throw new Error('Invalid worker bootstrap');
  const { dispatchCredential, readSecret, verifyServiceCredential } = options;
  const dispatch = httpDispatch(engineOrigin, dispatchCredential);
  return { alpha: true, scope, falconeOrigin, dispatch, timeoutMs,
    async resolveCredential(reference: SecretReference, lineage: CredentialLineage) {
      try {
        if (reference.name !== config.invokeRouteSecret.name || reference.key !== config.invokeRouteSecret.key ||
          lineage.tenantId !== scope.tenantId || lineage.workspaceId !== scope.workspaceId ||
          lineage.rootRunId !== lineage.runId || !lineage.authorityReference) throw new AuthorizationFailure();
        const signal = AbortSignal.timeout(timeoutMs);
        // Bound credential acquisition as well as the HTTP roundtrip. Losing work
        // cannot proceed to a Secret read after timeout.
        const resolution = (async () => {
          const token = await dispatchCredential(); requireSignedCredential(token);
          signal.throwIfAborted();
          const response = await fetch(`${engineOrigin}/worker/resolve-authority`, {
            method: 'POST', redirect: 'error', signal,
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ reference: lineage.authorityReference, runId: lineage.runId,
              operationId: lineage.operationId, attemptId: lineage.attemptId, fencingToken: lineage.fencingToken }),
          });
          if (!response.ok) { await response.body?.cancel(); throw new AuthorizationFailure(); }
          return await response.json() as AuthorityResolution;
        })();
        const result = await bounded(resolution, signal);
        if (result.status !== 'resolved' || result.binding.tenantId !== scope.tenantId ||
          result.binding.workspaceId !== scope.workspaceId || result.binding.runId !== lineage.runId ||
          result.binding.reference !== lineage.authorityReference) throw new AuthorizationFailure();
        signal.throwIfAborted();
        const credential = await bounded(readSecret(config.invokeRouteSecret, lineage), signal);
        requireSignedCredential(credential);
        signal.throwIfAborted();
        if (!await bounded(verifyServiceCredential(credential), signal)) throw new AuthorizationFailure();
        return credential;
      } catch { throw new AuthorizationFailure(); }
    },
  };
}
async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: () => void = () => {};
  try { return await Promise.race([work, new Promise<never>((_, reject) => {
    stop = () => reject(new AuthorizationFailure()); signal.addEventListener('abort', stop, { once: true });
  })]); } finally { signal.removeEventListener('abort', stop); }
}

/** Embedding host used by #420: no deployment-owned bootstrap module required. */
export async function startAlphaWorkerHost(options: AlphaWorkerBootstrapOptions, signal: AbortSignal): Promise<void> {
  const { runWorker } = await import('./index.js');
  await runWorker(createAlphaWorkerBootstrap(options), signal);
}
