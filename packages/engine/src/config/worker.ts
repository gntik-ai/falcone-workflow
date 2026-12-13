import { posix } from 'node:path';

export const WORKER_CONFIG_SCHEMA_VERSION = 1 as const;

/** Capacity settings deliberately have no defaults pending M0 measurements. */
export const WORKER_CONFIG_KEYS = Object.freeze({
  FW_ENGINE_DISPATCH_ENDPOINT: { type: 'http-url', provisional: false },
  FW_PROTOCOL_VERSION_MIN: { type: 'integer', provisional: false },
  FW_PROTOCOL_VERSION_MAX: { type: 'integer', provisional: false },
  FW_WORKER_PROFILE: { type: 'profile', provisional: false, default: 'production' },
  FW_TEST_CONNECTORS_ENABLED: { type: 'boolean', provisional: false, default: false },
  FW_ALLOWED_TASK_TYPES: { type: 'task-type-set', provisional: false },
  FW_CLAIM_BATCH_SIZE: { type: 'integer', provisional: true },
  FW_HEARTBEAT_INTERVAL_MS: { type: 'integer', provisional: true },
  FW_RENEWAL_INTERVAL_MS: { type: 'integer', provisional: true },
  FW_WRITABLE_PATHS: { type: 'absolute-path-list', provisional: false },
  FW_DISPATCH_CREDENTIAL_SECRET_NAME: { type: 'secret-name', provisional: false, credential: true },
} as const);

export interface WorkerConfig {
  readonly schemaVersion: typeof WORKER_CONFIG_SCHEMA_VERSION;
  readonly engineDispatchEndpoint: string;
  readonly protocolVersionRange: Readonly<{ min: number; max: number }>;
  readonly workerProfile: 'production' | 'test';
  readonly testConnectorsEnabled: boolean;
  readonly allowedTaskTypes: readonly string[];
  readonly claimBatchSize: number;
  readonly heartbeatIntervalMs: number;
  readonly renewalIntervalMs: number;
  readonly writablePaths: readonly string[];
  readonly dispatchCredentialSecretName: string;
}

/** A standalone worker-role contract: accepts only listed keys and never reads credentials. */
export function loadWorkerConfig(input: Readonly<Record<string, unknown>>): WorkerConfig {
  const invalid = (key: string): never => { throw new Error(`Invalid worker configuration: ${key}`); };
  // Unknown key names are also untrusted and may themselves contain sensitive data.
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !Object.hasOwn(WORKER_CONFIG_KEYS, key)) {
      throw new Error('Unlisted worker configuration key');
    }
  }
  const get = (key: keyof typeof WORKER_CONFIG_KEYS): unknown => Object.hasOwn(input, key) ? input[key] : undefined;
  const string = (key: keyof typeof WORKER_CONFIG_KEYS): string => {
    const value = get(key);
    return typeof value === 'string' && value.length > 0 && value === value.trim() ? value : invalid(key);
  };
  const integer = (key: keyof typeof WORKER_CONFIG_KEYS, minimum = 1): number => {
    const raw = get(key);
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+$/.test(raw))) return invalid(key);
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= minimum ? value : invalid(key);
  };
  const profile = (get('FW_WORKER_PROFILE') === undefined ? 'production' : get('FW_WORKER_PROFILE'));
  if (profile !== 'production' && profile !== 'test') return invalid('FW_WORKER_PROFILE');
  const toggle = (get('FW_TEST_CONNECTORS_ENABLED') === undefined ? false : get('FW_TEST_CONNECTORS_ENABLED'));
  if (![true, false, 'true', 'false'].includes(toggle as boolean | string)) return invalid('FW_TEST_CONNECTORS_ENABLED');
  const enabled = toggle === true || toggle === 'true';
  if (profile === 'production' && enabled) return invalid('FW_TEST_CONNECTORS_ENABLED');
  const list = (key: 'FW_ALLOWED_TASK_TYPES' | 'FW_WRITABLE_PATHS'): string[] => {
    const raw = get(key);
    const values = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? [...raw] : invalid(key);
    if (values.some(value => typeof value !== 'string' || !value.trim())) return invalid(key);
    return values.map(value => (value as string).trim());
  };
  const taskTypes = list('FW_ALLOWED_TASK_TYPES');
  if (!taskTypes.length || taskTypes.some(value => value.includes('*') || (profile === 'production' && /^(echo|mock)([.:/]|$)/i.test(value))) || new Set(taskTypes).size !== taskTypes.length) return invalid('FW_ALLOWED_TASK_TYPES');
  const paths = get('FW_WRITABLE_PATHS') === undefined ? [] : list('FW_WRITABLE_PATHS');
  if (paths.some(path => !posix.isAbsolute(path) || posix.normalize(path) === '/' || path.includes('\0')) || new Set(paths.map(posix.normalize)).size !== paths.length) return invalid('FW_WRITABLE_PATHS');
  const endpoint = string('FW_ENGINE_DISPATCH_ENDPOINT');
  try {
    const url = new URL(endpoint);
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) return invalid('FW_ENGINE_DISPATCH_ENDPOINT');
  } catch { return invalid('FW_ENGINE_DISPATCH_ENDPOINT'); }
  const min = integer('FW_PROTOCOL_VERSION_MIN', 0);
  const max = integer('FW_PROTOCOL_VERSION_MAX', 0);
  if (min > max) return invalid('FW_PROTOCOL_VERSION_MAX');
  const secretName = string('FW_DISPATCH_CREDENTIAL_SECRET_NAME');
  if (secretName.length > 253 || !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/.test(secretName)) return invalid('FW_DISPATCH_CREDENTIAL_SECRET_NAME');
  return Object.freeze({
    schemaVersion: WORKER_CONFIG_SCHEMA_VERSION, engineDispatchEndpoint: endpoint,
    protocolVersionRange: Object.freeze({ min, max }), workerProfile: profile,
    testConnectorsEnabled: enabled, allowedTaskTypes: Object.freeze(taskTypes),
    claimBatchSize: integer('FW_CLAIM_BATCH_SIZE'), heartbeatIntervalMs: integer('FW_HEARTBEAT_INTERVAL_MS'),
    renewalIntervalMs: integer('FW_RENEWAL_INTERVAL_MS'), writablePaths: Object.freeze(paths.map(posix.normalize)),
    dispatchCredentialSecretName: secretName,
  });
}
