import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { inspect } from 'node:util';

export type Role = 'engine' | 'worker' | 'evaluator';
export type ConfigErrorCode = 'UNKNOWN_KEY' | 'ROLE_KEY_NOT_ALLOWED' | 'MISSING_KEY' | 'UNSUPPORTED_VERSION' | 'INVALID_VALUE' | 'MIGRATION_CREDENTIAL_FORBIDDEN' | 'CREDENTIAL_CONFLICT' | 'CREDENTIAL_FILE_ERROR' | 'DB_BUDGET_EXCEEDED';
export class RuntimeConfigError extends Error {
  constructor(readonly code: ConfigErrorCode, readonly key: string) {
    super(`${code}: ${key}`);
    this.name = 'RuntimeConfigError';
  }
}
const fail = (code: ConfigErrorCode, key: string): never => { throw new RuntimeConfigError(code, key); };
/** Every numeric default is provisional pending ADR-0013 M0 measurement. */
export const RUNTIME_DEFAULTS = Object.freeze({
  FW_HEALTH_PORT: { value: 8080, provisional: true },
  FW_METRICS_PORT: { value: 9464, provisional: true },
  FW_DRAIN_TIMEOUT_MS: { value: 30000, provisional: true },
  FW_DB_POOL_MAX: { value: 10, provisional: true },
  FW_DB_RECOVERY_HEADROOM: { value: 2, provisional: true },
  FW_DB_MIGRATION_HEADROOM: { value: 2, provisional: true },
  FW_LEASE_TTL_MS: { value: 30000, provisional: true },
  FW_RECOVERY_SCAN_INTERVAL_MS: { value: 1000, provisional: true },
  FW_EVALUATOR_TIMEOUT_MS: { value: 1000, provisional: true },
  FW_EVALUATOR_MAX_MEMORY_MB: { value: 128, provisional: true },
} as const);
export interface Secret {
  /** Only the database adapter should explicitly reveal this value. */
  reveal(): string;
  toJSON(): string;
}
function secret(value: string): Secret {
  return Object.freeze(Object.defineProperties({}, {
    reveal: { value: () => value },
    toJSON: { value: () => '[REDACTED]' },
    [inspect.custom]: { value: () => '[REDACTED]' },
  })) as Secret;
}
interface Common {
  readonly version: 1;
  readonly profile: 'production' | 'test';
  readonly healthPort: number;
  readonly metricsPort: number;
  readonly drainTimeoutMs: number;
  readonly writablePaths: readonly string[];
}
interface Database {
  readonly dbRuntimeUrl: string;
  readonly dbRuntimeUser: Secret;
  readonly dbRuntimePassword: Secret;
  readonly dbPoolMax: number;
  readonly kafkaBrokers: readonly string[];
  readonly leaseTtlMs: number;
}
export type RuntimeConfig = Common & (
  | (Database & { readonly role: 'engine';
      /** Provisional; timer due evaluation only. Never lease, heartbeat or fencing time. */
      readonly testTimerClockOffsetMs?: number; readonly dbBudgetTotal: number; readonly dbRecoveryHeadroom: number; readonly dbMigrationHeadroom: number; readonly recoveryScanIntervalMs: number; readonly dispatchHold: boolean })
  | (Database & { readonly role: 'worker'; readonly s3Endpoint: string; readonly credentialServiceUrl: string; readonly serverlessUrl: string })
  | { readonly role: 'evaluator'; readonly evaluatorTimeoutMs: number; readonly evaluatorMaxMemoryMb: number }
);
const common = ['FW_PROFILE', 'FW_CONFIG_VERSION', 'FW_ROLE', 'FW_HEALTH_PORT', 'FW_METRICS_PORT', 'FW_DRAIN_TIMEOUT_MS', 'FW_WRITABLE_PATHS'];
const database = ['FW_DB_RUNTIME_URL', 'FW_DB_RUNTIME_USER', 'FW_DB_RUNTIME_PASSWORD', 'FW_DB_RUNTIME_PASSWORD_FILE', 'FW_DB_POOL_MAX', 'FW_KAFKA_BROKERS', 'FW_LEASE_TTL_MS'];
const roleKeys = {
  engine: [...database, 'FW_TEST_TIMER_CLOCK_OFFSET_MS', 'FW_DB_BUDGET_TOTAL', 'FW_DB_RECOVERY_HEADROOM', 'FW_DB_MIGRATION_HEADROOM', 'FW_RECOVERY_SCAN_INTERVAL_MS', 'FW_DISPATCH_HOLD'],
  worker: [...database, 'FW_S3_ENDPOINT', 'FW_CREDENTIAL_SERVICE_URL', 'FW_SERVERLESS_URL'],
  evaluator: ['FW_EVALUATOR_TIMEOUT_MS', 'FW_EVALUATOR_MAX_MEMORY_MB'],
};
const forbidden = ['FW_DB_MIGRATION_URL', 'FW_DB_MIGRATION_USER', 'FW_DB_MIGRATION_PASSWORD', 'FW_DB_MIGRATION_PASSWORD_FILE'];
const secretRoot = '/var/run/secrets/falcone-workflow/';
export interface FileReader {
  realpath(path: string): string;
  read(path: string): string;
}
/** Errors intentionally contain only a stable code and key, never input values or I/O errors. */
export function loadRuntimeConfig(env: Readonly<Record<string, string | undefined>> = process.env, files: FileReader = {
  realpath: realpathSync, read: path => readFileSync(path, 'utf8'),
}, log: (line: string) => void = console.log): RuntimeConfig {
  for (const key of forbidden) if (env[key] !== undefined) fail('MIGRATION_CREDENTIAL_FORBIDDEN', key);
  const required = (key: string): string => env[key]?.trim() ? env[key]! : fail('MISSING_KEY', key);
  const role = required('FW_ROLE');
  if (role !== 'engine' && role !== 'worker' && role !== 'evaluator') fail('INVALID_VALUE', 'FW_ROLE');
  const typedRole = role as Role;
  for (const key of Object.keys(env).filter(key => key.startsWith('FW_') && env[key] !== undefined)) {
    if (![...common, ...Object.values(roleKeys).flat()].includes(key)) fail('UNKNOWN_KEY', key);
    if (![...common, ...roleKeys[typedRole]].includes(key)) fail('ROLE_KEY_NOT_ALLOWED', key);
  }
  if (required('FW_CONFIG_VERSION') !== '1') fail('UNSUPPORTED_VERSION', 'FW_CONFIG_VERSION');
  function number(key: string, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
    const raw = env[key] ?? (RUNTIME_DEFAULTS[key as keyof typeof RUNTIME_DEFAULTS]?.value.toString());
    if (raw === undefined) return fail('MISSING_KEY', key);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) fail('INVALID_VALUE', key);
    return value;
  }
  function url(key: string, protocols: readonly string[]): string {
    const value = required(key);
    try {
      const parsed = new URL(value);
      if (!protocols.includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || value.includes('@')) fail('INVALID_VALUE', key);
    } catch { fail('INVALID_VALUE', key); }
    return value;
  }
  const profile = env.FW_PROFILE === 'test' ? 'test' : 'production';
  const offsetConfigured = env.FW_TEST_TIMER_CLOCK_OFFSET_MS !== undefined;
  if (offsetConfigured && profile !== 'test') fail('INVALID_VALUE', 'FW_TEST_TIMER_CLOCK_OFFSET_MS');
  const testTimerClockOffsetMs = offsetConfigured ? number('FW_TEST_TIMER_CLOCK_OFFSET_MS', 0) : undefined;
  const writablePaths = env.FW_WRITABLE_PATHS === undefined || env.FW_WRITABLE_PATHS === '' ? [] : env.FW_WRITABLE_PATHS.split(',').map(path => path.trim());
  if (writablePaths.some(path => !isAbsolute(path)) || new Set(writablePaths.map(normalize)).size !== writablePaths.length) fail('INVALID_VALUE', 'FW_WRITABLE_PATHS');
  const base: Common = { version: 1, profile, healthPort: number('FW_HEALTH_PORT', 1, 65535), metricsPort: number('FW_METRICS_PORT', 0, 65535), drainTimeoutMs: number('FW_DRAIN_TIMEOUT_MS'), writablePaths: Object.freeze(writablePaths) };
  if (base.metricsPort !== 0 && base.metricsPort === base.healthPort) fail('INVALID_VALUE', 'FW_METRICS_PORT');
  let config: RuntimeConfig;
  if (typedRole === 'evaluator') {
    config = { ...base, role: typedRole, evaluatorTimeoutMs: number('FW_EVALUATOR_TIMEOUT_MS'), evaluatorMaxMemoryMb: number('FW_EVALUATOR_MAX_MEMORY_MB') };
  } else {
    if (env.FW_DB_RUNTIME_PASSWORD !== undefined && env.FW_DB_RUNTIME_PASSWORD_FILE !== undefined) fail('CREDENTIAL_CONFLICT', 'FW_DB_RUNTIME_PASSWORD_FILE');
    let password: string;
    if (env.FW_DB_RUNTIME_PASSWORD_FILE !== undefined) {
      const key = 'FW_DB_RUNTIME_PASSWORD_FILE';
      const path = env[key]!;
      if (!isAbsolute(path) || !normalize(path).startsWith(secretRoot)) fail('INVALID_VALUE', key);
      try {
        const resolved = files.realpath(path);
        if (!isAbsolute(resolved) || !normalize(resolved).startsWith(secretRoot)) fail('CREDENTIAL_FILE_ERROR', key);
        password = files.read(resolved);
      } catch { return fail('CREDENTIAL_FILE_ERROR', key); }
      if (!password) fail('INVALID_VALUE', key);
    } else password = required('FW_DB_RUNTIME_PASSWORD');
    const brokers = required('FW_KAFKA_BROKERS').split(',').map(value => value.trim());
    if (brokers.some(value => !value || value.includes('@'))) fail('INVALID_VALUE', 'FW_KAFKA_BROKERS');
    const db: Database = { dbRuntimeUrl: url('FW_DB_RUNTIME_URL', ['postgres:', 'postgresql:']), dbRuntimeUser: secret(required('FW_DB_RUNTIME_USER')), dbRuntimePassword: secret(password), dbPoolMax: number('FW_DB_POOL_MAX'), kafkaBrokers: Object.freeze(brokers), leaseTtlMs: number('FW_LEASE_TTL_MS') };
    if (typedRole === 'engine') {
      const hold = env.FW_DISPATCH_HOLD ?? 'false';
      if (hold !== 'true' && hold !== 'false') fail('INVALID_VALUE', 'FW_DISPATCH_HOLD');
      config = { ...base, ...db, role: typedRole, ...(testTimerClockOffsetMs === undefined ? {} : { testTimerClockOffsetMs }), dbBudgetTotal: number('FW_DB_BUDGET_TOTAL'), dbRecoveryHeadroom: number('FW_DB_RECOVERY_HEADROOM', 0), dbMigrationHeadroom: number('FW_DB_MIGRATION_HEADROOM', 0), recoveryScanIntervalMs: number('FW_RECOVERY_SCAN_INTERVAL_MS'), dispatchHold: hold === 'true' };
      if (config.dbPoolMax + config.dbRecoveryHeadroom + config.dbMigrationHeadroom > config.dbBudgetTotal) fail('DB_BUDGET_EXCEEDED', 'FW_DB_BUDGET_TOTAL');
    } else config = { ...base, ...db, role: typedRole, s3Endpoint: url('FW_S3_ENDPOINT', ['http:', 'https:']), credentialServiceUrl: url('FW_CREDENTIAL_SERVICE_URL', ['http:', 'https:']), serverlessUrl: url('FW_SERVERLESS_URL', ['http:', 'https:']) };
  }
  // Dumps omit connection strings too: query parameters may contain credentials.
  const dump = () => Object.fromEntries(Object.entries(config).map(([key, value]) => [key, /url|endpoint|password|user|brokers/i.test(key) ? '[REDACTED]' : value]));
  Object.defineProperties(config, { toJSON: { value: dump }, [inspect.custom]: { value: dump } });
  if (profile === 'test' && testTimerClockOffsetMs !== undefined) log(JSON.stringify({ event: 'test_timer_clock_offset_configured', testTimerClockOffsetMs }));
  return Object.freeze(config);
}
export function dumpRuntimeConfig(config: RuntimeConfig): string { return JSON.stringify(config); }

export * from './callback.js';
export * from './worker.js';
