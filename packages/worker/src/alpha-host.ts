// Alpha worker process: composes the exported bootstrap from installation files.
// The worker signing key is loaded once; invoke credentials are read per use.
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAlphaWorkerBootstrap, type AlphaWorkerBootstrapOptions } from './bootstrap.js';
import { runWorker } from './index.js';

export interface ServiceCredentialTrust { issuer: string; audience: string; keyId: string; verificationKey: string }
export interface AlphaWorkerFileConfig {
  scope: { tenantId: string; workspaceId: string };
  engineOrigin: string;
  falconeOrigin: string;
  invokeRoute: unknown;
  serviceCredentialTrust: ServiceCredentialTrust;
  workerIdentity: { issuer: string; audience: string; caller: string; keyId: string; actorSubject: string };
}
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const b64 = (s: string) => { if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error(); return Buffer.from(s, 'base64url'); };

/** Load only the installation-pinned SPKI key types and safe RSA sizes. */
function serviceCredentialKey(trust: ServiceCredentialTrust): KeyObject | undefined {
  try {
    if (![trust.issuer, trust.audience, trust.keyId].every(text) || !trust.verificationKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error();
    const key = createPublicKey(trust.verificationKey);
    if (key.asymmetricKeyType === 'ed25519' || (key.asymmetricKeyType === 'rsa' &&
      (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048)) return key;
  } catch { /* Invalid trust fails closed. */ }
  return undefined;
}
/** Signature algorithm is pinned by the configured key, never selected by the token. */
export function createServiceCredentialVerifier(trust: ServiceCredentialTrust, now: () => number = Date.now) {
  const key = serviceCredentialKey(trust);
  const algorithm = key?.asymmetricKeyType === 'rsa' ? 'RS256' : 'EdDSA';
  return async (credential: string): Promise<boolean> => {
    try {
      if (!key) return false;
      const [h, p, s] = credential.split('.') as [string, string, string];
      const header = JSON.parse(b64(h).toString('utf8')) as { alg?: unknown; kid?: unknown };
      if (header.alg !== algorithm || header.kid !== trust.keyId) return false;
      if (!verify(algorithm === 'RS256' ? 'RSA-SHA256' : null, Buffer.from(`${h}.${p}`), key, b64(s))) return false;
      const claims = JSON.parse(b64(p).toString('utf8')) as { iss?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown };
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const seconds = now() / 1000;
      return claims.iss === trust.issuer && aud.includes(trust.audience) && typeof claims.exp === 'number' && claims.exp > seconds &&
        (claims.nbf === undefined || (typeof claims.nbf === 'number' && claims.nbf <= seconds + 5));
    } catch { return false; }
  };
}
export function parseWorkerConfig(raw: string): AlphaWorkerFileConfig {
  const c = JSON.parse(raw) as AlphaWorkerFileConfig;
  if (!c || typeof c !== 'object' || Object.keys(c).sort().join(',') !== 'engineOrigin,falconeOrigin,invokeRoute,scope,serviceCredentialTrust,workerIdentity' ||
    !text(c.scope?.tenantId) || !text(c.scope?.workspaceId) || !c.serviceCredentialTrust || !serviceCredentialKey(c.serviceCredentialTrust)) throw new Error('ALPHA_CONFIG_INVALID');
  return c;
}
/** One non-production installation key, loaded before readiness. Never expose parser errors. */
export async function loadWorkerAssertionSigner(config: AlphaWorkerFileConfig, path: string | undefined,
  now: () => number = Date.now, read: (path: string) => Promise<string> = path => readFile(path, 'utf8')) {
  try {
    if (!text(path) || !isAbsolute(path)) throw new Error();
    const identity = { ...config.workerIdentity };
    const scope = { ...config.scope };
    if (Object.keys(identity).sort().join(',') !== 'actorSubject,audience,caller,issuer,keyId' ||
      !Object.values(identity).every(text) || !text(config.scope.tenantId) || !text(config.scope.workspaceId)) throw new Error();
    const key = createPrivateKey(await read(path));
    if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error();
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const header = encode({ alg: 'EdDSA', typ: 'JWT', kid: identity.keyId });
    return async () => {
      const iat = Math.floor(now() / 1000);
      if (!Number.isSafeInteger(iat)) throw new Error('ALPHA_CLOCK_INVALID');
      const payload = encode({ iss: identity.issuer, aud: identity.audience, sub: identity.caller,
        tenantId: scope.tenantId, workspaceId: scope.workspaceId, actorSubject: identity.actorSubject,
        iat, nbf: iat, exp: iat + 60 });
      const input = `${header}.${payload}`;
      return `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}`;
    };
  } catch { throw new Error('ALPHA_WORKER_KEY_INVALID'); }
}
export async function main(env: NodeJS.ProcessEnv = process.env, readSigningKey?: (path: string) => Promise<string>): Promise<{ server: Server; stop(): void; done: Promise<void> }> {
  if (env.FW_ALPHA_FUNCTIONS_INVOKE !== 'true') throw new Error('ALPHA_DISABLED');
  const paths = [env.FWA_WORKER_CONFIG_FILE, env.FWA_WORKER_SIGNING_KEY_FILE, env.FWA_INVOKE_SECRET_FILE];
  if (!paths.every(p => text(p) && isAbsolute(p))) throw new Error('ALPHA_CONFIG_REQUIRED');
  const [configFile, signingKeyFile, invokeFile] = paths as string[];
  let config: AlphaWorkerFileConfig;
  try { config = parseWorkerConfig(await readFile(configFile!, 'utf8')); } catch { throw new Error('ALPHA_CONFIG_INVALID'); }
  const readTrimmed = async (path: string) => (await readFile(path, 'utf8')).trim();
  const dispatchCredential = await loadWorkerAssertionSigner(config, signingKeyFile, Date.now, readSigningKey);
  const options: AlphaWorkerBootstrapOptions = {
    scope: config.scope, engineOrigin: config.engineOrigin, falconeOrigin: config.falconeOrigin, invokeRoute: config.invokeRoute,
    dispatchCredential,
    // The bootstrap only calls this with the one configured reference, after the engine resolved the lineage.
    readSecret: () => readTrimmed(invokeFile!),
    verifyServiceCredential: createServiceCredentialVerifier(config.serviceCredentialTrust),
  };
  const workerOptions = createAlphaWorkerBootstrap(options); // validates every setting before anything listens
  const controller = new AbortController();
  let ready = false;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/livez' || (request.url === '/readyz' && ready)) response.end('{"ok":true}');
    else { response.statusCode = request.url === '/readyz' ? 503 : 404; response.end(); }
  });
  server.listen(Number(env.FW_HEALTH_PORT ?? 8081));
  const stop = () => { controller.abort(); server.close(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  ready = true;
  console.log(JSON.stringify({ event: 'worker_starting' }));
  return { server, stop, done: runWorker(workerOptions, controller.signal).finally(() => server.close()) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(({ done }) => done).catch(error => {
    console.error(error instanceof Error && /^ALPHA_\w+$/.test(error.message) ? error.message : 'WORKER_FAILED');
    process.exitCode = 1;
  });
}
