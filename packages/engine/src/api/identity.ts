import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IncomingMessage, RequestListener } from 'node:http';
import type pg from 'pg';
import type { DefinitionScope } from '../definitions/index.js';
import { createEngineApi, createHttpTransport, parseJson, type ApiRequest, type ContractValidator } from './index.js';

/** Administrator-provided public configuration. No key discovery or signing. */
export interface AlphaIdentityConfiguration {
  issuer: string; audience: string; caller: string; keyId: string;
  verificationKey: string | KeyObject;
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const exact = (value: Record<string, unknown>, names: string[]) =>
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
function decode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('Invalid assertion');
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new Error('Invalid assertion');
  return bytes;
}
function object(segment: string): Record<string, unknown> {
  const value: unknown = parseJson(new TextDecoder('utf-8', { fatal: true }).decode(decode(segment)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid assertion');
  return value as Record<string, unknown>;
}
/** Invalid configuration disables admission. Assertions and errors are never logged. */
export function createAlphaIdentityVerifier(configuration?: AlphaIdentityConfiguration) {
  let configured: { issuer: string; audience: string; caller: string; keyId: string; key: KeyObject } | undefined;
  try {
    if (!configuration || !exact(configuration as unknown as Record<string, unknown>, ['issuer', 'audience', 'caller', 'keyId', 'verificationKey']) ||
      ![configuration.issuer, configuration.audience, configuration.caller, configuration.keyId].every(text)) throw new Error('Invalid configuration');
    const supplied = configuration.verificationKey;
    const key = typeof supplied === 'string' ? createPublicKey(supplied) : supplied;
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' ||
      (typeof supplied === 'string' && !supplied.startsWith('-----BEGIN PUBLIC KEY-----'))) throw new Error('Invalid public key');
    configured = { issuer: configuration.issuer, audience: configuration.audience, caller: configuration.caller, keyId: configuration.keyId, key };
  } catch { /* Fail closed, including absent configuration. */ }
  return (request: Pick<IncomingMessage, 'rawHeaders'>, now = Date.now() / 1000): DefinitionScope | undefined => {
    try {
      if (!configured || !Number.isFinite(now)) return undefined;
      const carriers: string[] = [];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        if (request.rawHeaders[i]!.toLowerCase() === 'authorization') carriers.push(request.rawHeaders[i + 1]!);
      }
      if (carriers.length !== 1 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(carriers[0]!)) return undefined;
      const [h, p, s] = carriers[0]!.slice(7).split('.') as [string, string, string];
      const header = object(h);
      if (!exact(header, ['alg', 'typ', 'kid']) || header.alg !== 'EdDSA' || header.typ !== 'JWT' || header.kid !== configured.keyId) return undefined;
      const signature = decode(s);
      if (signature.length !== 64 || !verify(null, Buffer.from(`${h}.${p}`), configured.key, signature)) return undefined;
      const claims = object(p);
      if (!exact(claims, ['iss', 'aud', 'sub', 'tenantId', 'workspaceId', 'actorSubject', 'iat', 'nbf', 'exp']) ||
        !['iss', 'aud', 'sub', 'tenantId', 'workspaceId', 'actorSubject'].every(name => text(claims[name])) ||
        claims.iss !== configured.issuer || claims.aud !== configured.audience || claims.sub !== configured.caller ||
        !['iat', 'nbf', 'exp'].every(name => Number.isSafeInteger(claims[name]))) return undefined;
      const { iat, nbf, exp } = claims as { iat: number; nbf: number; exp: number };
      if (nbf !== iat || exp <= iat || exp - iat > 60 || iat > now + 5 || nbf > now + 5 || now >= exp + 5) return undefined;
      return Object.freeze({ tenantId: claims.tenantId as string, workspaceId: claims.workspaceId as string, actorSubject: claims.actorSubject as string });
    } catch { return undefined; }
  };
}

/** Alpha public routes only; worker authentication is a separate bootstrap. */
export function createAlphaEngineApi(pool: pg.Pool, options: { identity?: AlphaIdentityConfiguration; valid: ContractValidator }) {
  const verifyIdentity = createAlphaIdentityVerifier(options.identity);
  const dispatch = createEngineApi<DefinitionScope>(pool, { valid: options.valid, authenticate: async scope => scope });
  return async (request: ApiRequest, context: IncomingMessage) => {
    const scope = verifyIdentity(context);
    if (!scope) return { status: 401, body: { reason: 'identity_required' } };
    // Alternative identity carriers never override the signed context.
    const forbidden = new Set(['x-tenant-id', 'x-workspace-id', 'x-actor', 'x-actor-subject', 'x-user-id']);
    if (context.rawHeaders.some((value, i) => i % 2 === 0 && forbidden.has(value.toLowerCase())) ||
      (request.body && typeof request.body === 'object' && ['tenantId', 'workspaceId', 'actorSubject', 'scope'].some(key => Object.hasOwn(request.body!, key))))
      return { status: 400, body: { reason: 'invalid_request' } };
    return dispatch(request, scope);
  };
}
/** Concrete #420 bootstrap: mount as startRuntime's engineApi, behind TLS. */
export function createAlphaEngineHttpHandler(pool: pg.Pool, options: { identity?: AlphaIdentityConfiguration; valid: ContractValidator; signal?: AbortSignal }): RequestListener {
  const authenticate = createAlphaIdentityVerifier(options.identity);
  const handler = createHttpTransport(createAlphaEngineApi(pool, options), options.signal);
  return (request, response) => {
    if (!authenticate(request)) {
      response.statusCode = 401;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ reason: 'identity_required' }));
      return;
    }
    return handler(request, response);
  };
}
