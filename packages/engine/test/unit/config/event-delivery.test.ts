import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT_DELIVERY_DEFAULTS, EventDeliveryConfigError, parseEventDeliveryConfig } from '../../../src/config/event-delivery.js';

function fixture() {
  return {
    version: 1,
    maxFlowToFlowChainDepth: 5,
    relay: { enabled: true, claimBatchSize: 20, pollIntervalMs: 200, retryBackoffInitialMs: 50, retryBackoffMaxMs: 5000 },
    kafka: { bootstrapServers: ['broker:9092'], outboundTopic: 'events', credentialSecretName: 'broker-reference' },
    consumers: { delivery: { enabled: true, paused: false } },
    inbox: { dedupRetentionSeconds: 100 },
    backlog: {
      tenantWorkspace: { lowWater: 10, softHighWater: 20, hardLimit: 30, shardCount: 2 },
      database: { lowWater: 100, softHighWater: 200, refreshIntervalMs: 1000 },
    },
  };
}
function change(input: object, path: string, value?: unknown, remove = false) {
  const keys = path.split('.');
  const key = keys.pop()!;
  let target = input as Record<string, unknown>;
  for (const part of keys) target = target[part] as Record<string, unknown>;
  if (remove) delete target[key];
  else target[key] = value;
}
function rejects(path: string, value: unknown, code: string, remove = false) {
  const input = fixture();
  change(input, path, value, remove);
  assert.throws(() => parseEventDeliveryConfig(input), (error: unknown) => {
    assert.ok(error instanceof EventDeliveryConfigError);
    assert.equal(error.code, code);
    assert.equal(error.path, path);
    assert.ok(error.message.includes(path));
    return true;
  });
}

test('valid config is equal, detached and deeply frozen', () => {
  const input = fixture();
  const result = parseEventDeliveryConfig(input);
  assert.deepEqual(result, input);
  function frozen(value: unknown) {
    if (value !== null && typeof value === 'object') {
      assert.ok(Object.isFrozen(value));
      for (const child of Object.values(value)) frozen(child);
    }
  }
  frozen(result);
  input.kafka.bootstrapServers.push('other');
  assert.equal(result.kafka.bootstrapServers.length, 1);
  assert.equal(Object.isFrozen(input), false);
});
for (const [section, values] of Object.entries(EVENT_DELIVERY_DEFAULTS)) {
  for (const [key, expected] of Object.entries(values)) {
    test(`defaults ${section}.${key}`, () => {
      const input = fixture();
      change(input, `${section}.${key}`, undefined, true);
      const result = parseEventDeliveryConfig(input);
      assert.equal((result[section as 'relay' | 'inbox'] as unknown as Record<string, unknown>)[key], expected);
    });
  }
}
const required = [
  'maxFlowToFlowChainDepth', 'version', 'relay', 'relay.enabled', 'kafka', 'kafka.bootstrapServers', 'kafka.outboundTopic', 'kafka.credentialSecretName',
  'consumers', 'consumers.delivery.enabled', 'consumers.delivery.paused', 'inbox', 'backlog', 'backlog.tenantWorkspace',
  'backlog.tenantWorkspace.lowWater', 'backlog.tenantWorkspace.softHighWater', 'backlog.tenantWorkspace.hardLimit',
  'backlog.tenantWorkspace.shardCount', 'backlog.database', 'backlog.database.lowWater', 'backlog.database.softHighWater',
  'backlog.database.refreshIntervalMs',
];
for (const path of required) test(`requires ${path}`, () => rejects(path, undefined, 'MISSING_KEY', true));
const inconsistent: [string, number][] = [
  ['backlog.tenantWorkspace.lowWater', 20], ['backlog.tenantWorkspace.softHighWater', 31],
  ['backlog.tenantWorkspace.shardCount', 0], ['backlog.tenantWorkspace.shardCount', 31],
  ['backlog.database.lowWater', 200], ['backlog.database.lowWater', 201], ['backlog.database.refreshIntervalMs', 0],
  ['relay.retryBackoffInitialMs', 5001],
];
for (const [path, value] of inconsistent) test(`inconsistent ${path} ${value}`, () => rejects(path, value, 'INCONSISTENT'));
test('allows inclusive tenant limits and independent database thresholds', () => {
  const input = fixture();
  input.backlog.tenantWorkspace.softHighWater = 30;
  input.backlog.tenantWorkspace.shardCount = 30;
  assert.deepEqual(parseEventDeliveryConfig(input), input);
});
const invalid: [string, unknown][] = [
  ['backlog.tenantWorkspace.hardLimit', 1.5], ['backlog.database.lowWater', -1],
  ['relay.claimBatchSize', 0], ['relay.pollIntervalMs', 0], ['relay.retryBackoffInitialMs', 0],
  ['relay.retryBackoffMaxMs', 0], ['inbox.dedupRetentionSeconds', 0],
  ['kafka.bootstrapServers', []], ['kafka.bootstrapServers.0', ''], ['kafka.credentialSecretName', ''],
  ['kafka.outboundTopic', ' '], ['relay.enabled', 'true'], ['consumers.delivery.paused', 0],
  ['backlog.database.refreshIntervalMs', Infinity], ['inbox', null], ['relay.claimBatchSize', undefined],
];
for (const [path, value] of invalid) test(`invalid ${path} ${String(value)}`, () => rejects(path, value, 'INVALID_VALUE'));
for (const path of ['extra', 'relay.extra', 'kafka.password', 'consumers.delivery.extra', 'inbox.extra', 'backlog.extra', 'backlog.database.extra', 'backlog.tenantWorkspace.extra']) {
  test(`rejects unknown ${path}`, () => rejects(path, 'marker', 'UNKNOWN_KEY'));
}
test('rejects unsupported version', () => rejects('version', 2, 'UNSUPPORTED_VERSION'));
test('unknown inline credential never appears in error fields', () => {
  const input = fixture();
  change(input, 'kafka.password', 'rejected-value-marker');
  assert.throws(() => parseEventDeliveryConfig(input), (error: unknown) => {
    assert.ok(error instanceof EventDeliveryConfigError);
    for (const key of Object.getOwnPropertyNames(error)) {
      assert.ok(!String((error as unknown as Record<string, unknown>)[key]).includes('rejected-value-marker'));
    }
    return true;
  });
});

for (const value of [0, -1, 1.5, '3', undefined, null, NaN, Infinity, -Infinity]) {
  test(`invalid maxFlowToFlowChainDepth ${String(value)}`, () => {
    rejects('maxFlowToFlowChainDepth', value, 'INVALID_VALUE');
  });
}
for (const depth of [1, 5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`preserves explicit maxFlowToFlowChainDepth ${depth} without an upper bound`, () => {
    const input = fixture();
    input.maxFlowToFlowChainDepth = depth;
    assert.equal(parseEventDeliveryConfig(input).maxFlowToFlowChainDepth, depth);
  });
}
