import { startRuntime } from './main.js';
import { createPublicKey } from 'node:crypto';
import type { RequestListener } from 'node:http';
import type pg from 'pg';
import { createAlphaEngineHttpHandler, createAlphaIdentityVerifier, type AlphaIdentityConfiguration } from './api/identity.js';
import { createHttpTransport, type ContractValidator } from './api/index.js';
import { createTaskApi } from './tasks/api.js';
import type { SecretReference } from './tasks/index.js';
import type { VerifiedScope } from './persistence/index.js';

export interface AlphaEngineBootstrapOptions {
  facadeIdentity: AlphaIdentityConfiguration;
  workerIdentity: AlphaIdentityConfiguration;
  workerScope: VerifiedScope;
  invokeRouteSecret: SecretReference;
  valid: ContractValidator;
  /** Aborted on shutdown: waiting reads answer at once so the server can drain. */
  signal?: AbortSignal;
}
/** #420 can mount this directly as startRuntime's engineApi. No signer or
 * capability-service fallback exists. Trust domains must use distinct callers. */
export function createAlphaEngineBootstrap(pool: pg.Pool, options: AlphaEngineBootstrapOptions): RequestListener {
  try {
    for (const identity of [options.facadeIdentity, options.workerIdentity]) {
      if (!identity || Object.keys(identity).sort().join(',') !== 'audience,caller,issuer,keyId,verificationKey' || ![identity.issuer, identity.audience, identity.caller, identity.keyId].every(v => typeof v === 'string' && v.trim())) throw new Error();
      if (typeof identity.verificationKey === 'string' && !identity.verificationKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error();
      const key = typeof identity.verificationKey === 'string' ? createPublicKey(identity.verificationKey) : identity.verificationKey;
      if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new Error();
    }
    if (options.facadeIdentity.caller === options.workerIdentity.caller || !options.workerScope.tenantId || !options.workerScope.workspaceId ||
      !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(options.invokeRouteSecret.name) ||
      !/^[A-Za-z0-9._-]{1,253}$/.test(options.invokeRouteSecret.key) || typeof options.valid !== 'function') throw new Error();
  } catch { throw new Error('Invalid engine bootstrap'); }
  const scope = { ...options.workerScope }, reference = { ...options.invokeRouteSecret };
  const verifyWorker = createAlphaIdentityVerifier(options.workerIdentity);
  const publicHandler = createAlphaEngineHttpHandler(pool, { identity: options.facadeIdentity, valid: options.valid, ...(options.signal ? { signal: options.signal } : {}) });
  const workerHandler = createHttpTransport(createTaskApi(pool, { alpha: true,
    async authenticate(request: import('node:http').IncomingMessage) {
      const verified = verifyWorker(request);
      return verified?.tenantId === scope.tenantId && verified.workspaceId === scope.workspaceId ? verified : undefined;
    },
    async credentialForRun() { return { ...reference }; },
  }));
  return (request, response) => {
    if (request.url?.startsWith('/worker/')) {
      const verified = verifyWorker(request);
      if (!verified || verified.tenantId !== scope.tenantId || verified.workspaceId !== scope.workspaceId) {
        response.statusCode = 403; response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ status: 'denied', reason: 'execution_authority_denied' })); return;
      }
      return workerHandler(request, response);
    }
    return publicHandler(request, response);
  };
}

/** Embedding host used by #420; validate trust settings before opening a listener. */
export function startAlphaEngineHost(pool: pg.Pool, bootstrap: AlphaEngineBootstrapOptions,
  runtime: Omit<NonNullable<Parameters<typeof startRuntime>[0]>, 'engineApi'> = {}) {
  if ((runtime.env ?? process.env).FW_ROLE !== 'engine') throw new Error('Invalid engine host role');
  return startRuntime({ ...runtime, engineApi: createAlphaEngineBootstrap(pool, bootstrap) });
}
