import { posix } from 'node:path';

export const CALLBACK_CONFIG_VERSION = 1;
/** Seconds; provisional pending M0 measurement. */
export const CALLBACK_DEFAULTS = Object.freeze({ defaultTokenLifetimeSeconds: 900, maximumTokenLifetimeSeconds: 3600 });

export interface CallbackConfig {
  /** Section schema version, exactly 1. */
  readonly version: typeof CALLBACK_CONFIG_VERSION;
  /** Kubernetes Secret name reference; never resolved key material. */
  readonly signingKeySecretName: string;
  /** Absolute path of the key file on a read-only Secret mount. No file is read here. */
  readonly signingKeyMountPath: string;
  /** Identifier of the active signing key, not the key itself. */
  readonly currentKeyId: string;
  /** Optional identifier of the previous verification key during rotation. */
  readonly previousKeyId?: string;
  /** Default token lifetime in seconds; provisional pending M0. */
  readonly defaultTokenLifetimeSeconds: number;
  /** Maximum token lifetime in seconds; provisional pending M0. */
  readonly maximumTokenLifetimeSeconds: number;
  /** Public, token-free HTTPS facade callback route without tenant/workspace segments. */
  readonly baseUrl: string;
}
export interface CallbackConfigFieldError { readonly field: string; readonly rule: string }
export type CallbackConfigResult = { readonly ok: true; readonly config: CallbackConfig } | { readonly ok: false; readonly errors: readonly CallbackConfigFieldError[] };

/** Pure, closed-section parser. Diagnostics contain field names and rules only. */
export function parseCallbackConfig(input: unknown): CallbackConfigResult {
  const errors: CallbackConfigFieldError[] = [];
  const error = (field: string, rule: string) => { errors.push({ field, rule }); };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, errors: [{ field: 'callback', rule: 'must be an object' }] };
  const value = input as Record<string, unknown>;
  const keys = ['version', 'signingKeySecretName', 'signingKeyMountPath', 'currentKeyId', 'previousKeyId', 'defaultTokenLifetimeSeconds', 'maximumTokenLifetimeSeconds', 'baseUrl'];
  // Unknown names are themselves untrusted and may contain sensitive material.
  if (Object.keys(value).some(key => !keys.includes(key))) error('callback', 'unknown fields and inline key material are forbidden');
  if (value.version !== CALLBACK_CONFIG_VERSION) error('version', 'must be version 1');
  const secretName = value.signingKeySecretName;
  if (typeof secretName !== 'string' || secretName.length > 253 || !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/.test(secretName)) error('signingKeySecretName', 'must be a Secret name');
  const mountPath = value.signingKeyMountPath;
  if (typeof mountPath !== 'string' || !posix.isAbsolute(mountPath) || mountPath === '/' || mountPath.includes('\0') || mountPath.split('/').includes('..') || mountPath.endsWith('/')) error('signingKeyMountPath', 'must be an absolute key file path on a read-only mount');
  for (const field of ['currentKeyId', 'previousKeyId'] as const) {
    if (field === 'previousKeyId' && value[field] === undefined) continue;
    if (typeof value[field] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value[field])) error(field, 'must be a non-empty key identifier');
  }
  if (value.previousKeyId !== undefined && !value.currentKeyId) error('previousKeyId', 'requires currentKeyId');
  const defaultLifetime = value.defaultTokenLifetimeSeconds === undefined ? CALLBACK_DEFAULTS.defaultTokenLifetimeSeconds : value.defaultTokenLifetimeSeconds;
  const maximumLifetime = value.maximumTokenLifetimeSeconds === undefined ? CALLBACK_DEFAULTS.maximumTokenLifetimeSeconds : value.maximumTokenLifetimeSeconds;
  for (const [field, lifetime] of [['defaultTokenLifetimeSeconds', defaultLifetime], ['maximumTokenLifetimeSeconds', maximumLifetime]] as const) {
    if (typeof lifetime !== 'number' || !Number.isSafeInteger(lifetime) || lifetime <= 0) error(field, 'must be a positive safe integer in seconds');
  }
  if (typeof defaultLifetime === 'number' && typeof maximumLifetime === 'number' && defaultLifetime > maximumLifetime) error('defaultTokenLifetimeSeconds', 'must not exceed maximumTokenLifetimeSeconds');
  try {
    if (typeof value.baseUrl !== 'string' || !/^https:\/\//.test(value.baseUrl) || /[?#\\\s]/.test(value.baseUrl)) throw Error();
    const url = new URL(value.baseUrl);
    const segments = decodeURIComponent(url.pathname).split('/');
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || segments.some(segment => /^(tenants?|workspaces?)$/i.test(segment))) throw Error();
  } catch { error('baseUrl', 'must be absolute HTTPS without credentials, query, fragment, or tenant/workspace path segments'); }
  if (errors.length) return { ok: false, errors };
  return { ok: true, config: Object.freeze({ version: CALLBACK_CONFIG_VERSION, signingKeySecretName: secretName as string, signingKeyMountPath: mountPath as string, currentKeyId: value.currentKeyId as string, ...(value.previousKeyId === undefined ? {} : { previousKeyId: value.previousKeyId as string }), defaultTokenLifetimeSeconds: defaultLifetime as number, maximumTokenLifetimeSeconds: maximumLifetime as number, baseUrl: value.baseUrl as string }) };
}
export type CallbackReadiness = { readonly ready: true } | { readonly ready: false; readonly reason: 'CALLBACK_SIGNING_KEY_MISSING' | 'CALLBACK_BASE_URL_MISSING' };
/** Validates configuration only, without checking mount contents or offering unsigned operation. */
export function callbackReadiness(input: unknown): CallbackReadiness {
  const result = parseCallbackConfig(input);
  if (result.ok) return { ready: true };
  return { ready: false, reason: result.errors.some(error => error.field !== 'baseUrl') ? 'CALLBACK_SIGNING_KEY_MISSING' : 'CALLBACK_BASE_URL_MISSING' };
}
