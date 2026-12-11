/** Version of the closed event-delivery configuration contract. */
export const EVENT_DELIVERY_CONFIG_VERSION = 1;

export const EVENT_DELIVERY_DEFAULTS = Object.freeze({
  relay: Object.freeze({
    claimBatchSize: 100, // Provisional pending M0; records per claim.
    pollIntervalMs: 1000, // Provisional pending M0; milliseconds.
    retryBackoffInitialMs: 1000, // Provisional pending M0; milliseconds.
    retryBackoffMaxMs: 60000, // Provisional pending M0; milliseconds.
  }),
  inbox: Object.freeze({
    dedupRetentionSeconds: 604800, // Provisional pending M0; seconds.
  }),
});

export interface EventDeliveryConfig {
  /** Bounds flow-to-flow chain depth for EVT-05; required, with no default.
   * Provisional pending M0 measurement, per the design's provisional-numbers decision.
   */
  readonly maxFlowToFlowChainDepth: number;
  /** Unitless schema version, exactly 1. */
  readonly version: typeof EVENT_DELIVERY_CONFIG_VERSION;
  readonly relay: {
    /** Whether outbound delivery is enabled (boolean). */
    readonly enabled: boolean;
    /** Maximum records claimed per batch. */
    readonly claimBatchSize: number;
    /** Poll interval in milliseconds. */
    readonly pollIntervalMs: number;
    /** Initial retry delay in milliseconds. */
    readonly retryBackoffInitialMs: number;
    /** Maximum retry delay in milliseconds. */
    readonly retryBackoffMaxMs: number;
  };
  readonly kafka: {
    /** Non-empty list of broker addresses (strings). */
    readonly bootstrapServers: readonly string[];
    /** Outbound Kafka topic name (string). */
    readonly outboundTopic: string;
    /** Secret name reference (string), never a resolved credential. */
    readonly credentialSecretName: string;
  };
  /** Consumer group names mapped to boolean delivery controls. */
  readonly consumers: Readonly<Record<string, {
    /** Whether this group is enabled (boolean). */
    readonly enabled: boolean;
    /** Whether this group is paused (boolean). */
    readonly paused: boolean;
  }>>;
  readonly inbox: {
    /** Deduplication retention in seconds. */
    readonly dedupRetentionSeconds: number;
  };
  readonly backlog: {
    readonly tenantWorkspace: {
      /** Soft high-water threshold in records per tenant/workspace. */
      readonly softHighWater: number;
      /** Hard limit in records per tenant/workspace. */
      readonly hardLimit: number;
      /** Recovery low-water threshold in records per tenant/workspace. */
      readonly lowWater: number;
      /** Number of accounting shards per tenant/workspace. */
      readonly shardCount: number;
    };
    readonly database: {
      /** Database-wide soft high-water threshold in records. */
      readonly softHighWater: number;
      /** Database-wide recovery low-water threshold in records. */
      readonly lowWater: number;
      /** Accounting refresh interval in milliseconds. */
      readonly refreshIntervalMs: number;
    };
  };
}

export type EventDeliveryConfigErrorCode =
  | 'MISSING_KEY' | 'INVALID_VALUE' | 'INCONSISTENT' | 'UNKNOWN_KEY' | 'UNSUPPORTED_VERSION';

export class EventDeliveryConfigError extends Error {
  constructor(readonly code: EventDeliveryConfigErrorCode, readonly path: string) {
    super(`${code} at ${path}`);
    this.name = 'EventDeliveryConfigError';
  }
}

function fail(code: EventDeliveryConfigErrorCode, path: string): never {
  throw new EventDeliveryConfigError(code, path);
}

function object(input: unknown, path: string, keys?: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('INVALID_VALUE', path);
  if (keys) for (const key of Object.keys(input)) {
    if (!keys.includes(key)) fail('UNKNOWN_KEY', `${path === '$' ? '' : `${path}.`}${key}`);
  }
  return input as Record<string, unknown>;
}

function required(obj: Record<string, unknown>, key: string, path: string): unknown {
  if (!Object.hasOwn(obj, key)) fail('MISSING_KEY', path);
  return obj[key];
}

function number(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) fail('INVALID_VALUE', path);
  return value;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail('INVALID_VALUE', path);
  return value;
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail('INVALID_VALUE', path);
  return value;
}

/** Parse configuration without I/O, returning a detached, deeply frozen value. */
export function parseEventDeliveryConfig(input: unknown): EventDeliveryConfig {
  const root = object(input, '$', ['version', 'relay', 'kafka', 'consumers', 'inbox', 'backlog', 'maxFlowToFlowChainDepth']);
  const maxFlowToFlowChainDepth = required(root, 'maxFlowToFlowChainDepth', 'maxFlowToFlowChainDepth');
  if (typeof maxFlowToFlowChainDepth !== 'number' || !Number.isInteger(maxFlowToFlowChainDepth) || maxFlowToFlowChainDepth < 1) {
    fail('INVALID_VALUE', 'maxFlowToFlowChainDepth');
  }
  const version = required(root, 'version', 'version');
  number(version, 'version');
  if (version !== EVENT_DELIVERY_CONFIG_VERSION) fail('UNSUPPORTED_VERSION', 'version');
  const relayInput = object(required(root, 'relay', 'relay'), 'relay', ['enabled', ...Object.keys(EVENT_DELIVERY_DEFAULTS.relay)]);
  const relayNumbers = {} as Record<keyof typeof EVENT_DELIVERY_DEFAULTS.relay, number>;
  for (const key of Object.keys(EVENT_DELIVERY_DEFAULTS.relay) as (keyof typeof EVENT_DELIVERY_DEFAULTS.relay)[]) {
    relayNumbers[key] = number(Object.hasOwn(relayInput, key) ? relayInput[key] : EVENT_DELIVERY_DEFAULTS.relay[key], `relay.${key}`, 1);
  }
  const relay = Object.freeze({ enabled: boolean(required(relayInput, 'enabled', 'relay.enabled'), 'relay.enabled'), ...relayNumbers });
  if (relay.retryBackoffInitialMs > relay.retryBackoffMaxMs) fail('INCONSISTENT', 'relay.retryBackoffInitialMs');
  const kafkaInput = object(required(root, 'kafka', 'kafka'), 'kafka', ['bootstrapServers', 'outboundTopic', 'credentialSecretName']);
  const servers = required(kafkaInput, 'bootstrapServers', 'kafka.bootstrapServers');
  if (!Array.isArray(servers) || servers.length === 0) fail('INVALID_VALUE', 'kafka.bootstrapServers');
  const kafka = Object.freeze({
    bootstrapServers: Object.freeze(Array.from(servers, (value, index) => string(value, `kafka.bootstrapServers.${index}`))),
    outboundTopic: string(required(kafkaInput, 'outboundTopic', 'kafka.outboundTopic'), 'kafka.outboundTopic'),
    credentialSecretName: string(required(kafkaInput, 'credentialSecretName', 'kafka.credentialSecretName'), 'kafka.credentialSecretName'),
  });
  const consumersInput = object(required(root, 'consumers', 'consumers'), 'consumers');
  const consumers = Object.freeze(Object.fromEntries(Object.entries(consumersInput).map(([group, value]) => {
    string(group, 'consumers');
    const path = `consumers.${group}`;
    const entry = object(value, path, ['enabled', 'paused']);
    return [group, Object.freeze({
      enabled: boolean(required(entry, 'enabled', `${path}.enabled`), `${path}.enabled`),
      paused: boolean(required(entry, 'paused', `${path}.paused`), `${path}.paused`),
    })];
  })));
  const inboxInput = object(required(root, 'inbox', 'inbox'), 'inbox', ['dedupRetentionSeconds']);
  const inbox = Object.freeze({ dedupRetentionSeconds: number(Object.hasOwn(inboxInput, 'dedupRetentionSeconds') ? inboxInput.dedupRetentionSeconds : EVENT_DELIVERY_DEFAULTS.inbox.dedupRetentionSeconds, 'inbox.dedupRetentionSeconds', 1) });
  const backlogInput = object(required(root, 'backlog', 'backlog'), 'backlog', ['tenantWorkspace', 'database']);
  function counts<K extends string>(level: string, keys: readonly K[]): Readonly<Record<K, number>> {
    const path = `backlog.${level}`;
    const entry = object(required(backlogInput, level, path), path, keys);
    return Object.freeze(Object.fromEntries(keys.map(key => [key, number(required(entry, key, `${path}.${key}`), `${path}.${key}`)]))) as Readonly<Record<K, number>>;
  }
  const tenantWorkspace = counts('tenantWorkspace', ['softHighWater', 'hardLimit', 'lowWater', 'shardCount']);
  if (tenantWorkspace.lowWater >= tenantWorkspace.softHighWater) fail('INCONSISTENT', 'backlog.tenantWorkspace.lowWater');
  if (tenantWorkspace.softHighWater > tenantWorkspace.hardLimit) fail('INCONSISTENT', 'backlog.tenantWorkspace.softHighWater');
  if (tenantWorkspace.shardCount < 1 || tenantWorkspace.shardCount > tenantWorkspace.hardLimit) fail('INCONSISTENT', 'backlog.tenantWorkspace.shardCount');
  const database = counts('database', ['softHighWater', 'lowWater', 'refreshIntervalMs']);
  if (database.lowWater >= database.softHighWater) fail('INCONSISTENT', 'backlog.database.lowWater');
  if (database.refreshIntervalMs < 1) fail('INCONSISTENT', 'backlog.database.refreshIntervalMs');
  return Object.freeze({ version: EVENT_DELIVERY_CONFIG_VERSION, maxFlowToFlowChainDepth, relay, kafka, consumers, inbox, backlog: Object.freeze({ tenantWorkspace, database }) });
}
