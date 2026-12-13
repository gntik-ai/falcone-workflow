import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadWorkerConfig, WORKER_CONFIG_KEYS, WORKER_CONFIG_SCHEMA_VERSION } from '../../src/config/worker.js';

const valid = () => ({
  FW_ENGINE_DISPATCH_ENDPOINT: 'https://engine.internal/dispatch',
  FW_PROTOCOL_VERSION_MIN: 1, FW_PROTOCOL_VERSION_MAX: 2,
  FW_ALLOWED_TASK_TYPES: ['http.request'], FW_CLAIM_BATCH_SIZE: 5,
  FW_HEARTBEAT_INTERVAL_MS: 100, FW_RENEWAL_INTERVAL_MS: 200,
  FW_WRITABLE_PATHS: ['/tmp/worker'], FW_DISPATCH_CREDENTIAL_SECRET_NAME: 'worker-dispatch',
});

test('worker config defaults to production with test connectors off', () => {
  const config = loadWorkerConfig(valid());
  assert.equal(config.workerProfile, 'production');
  assert.equal(config.testConnectorsEnabled, false);
  assert.deepEqual(config.allowedTaskTypes, ['http.request']);
});
test('worker config requires explicit test profile for test connectors', () => {
  assert.throws(() => loadWorkerConfig({ ...valid(), FW_TEST_CONNECTORS_ENABLED: true }), /FW_TEST_CONNECTORS_ENABLED/);
  assert.equal(loadWorkerConfig({ ...valid(), FW_WORKER_PROFILE: 'test', FW_TEST_CONNECTORS_ENABLED: true }).testConnectorsEnabled, true);
});
test('worker config rejects unsafe production task sets', () => {
  for (const value of [undefined, [], '', '*', ['echo'], ['mock'], ['http.request', 'mock.run']]) {
    assert.throws(() => loadWorkerConfig({ ...valid(), FW_ALLOWED_TASK_TYPES: value }), /FW_ALLOWED_TASK_TYPES/);
  }
});
test('worker config capacity keys are required positive integers without defaults', () => {
  for (const key of ['FW_CLAIM_BATCH_SIZE', 'FW_HEARTBEAT_INTERVAL_MS', 'FW_RENEWAL_INTERVAL_MS']) {
    for (const value of [undefined, 0, -1, 1.5, 'no']) {
      assert.throws(() => loadWorkerConfig({ ...valid(), [key]: value }), new RegExp(key));
    }
  }
});
test('worker config descriptors identify provisional keys and Secret names', () => {
  for (const [key, descriptor] of Object.entries(WORKER_CONFIG_KEYS)) {
    assert.equal(descriptor.provisional, ['FW_CLAIM_BATCH_SIZE', 'FW_HEARTBEAT_INTERVAL_MS', 'FW_RENEWAL_INTERVAL_MS'].includes(key));
    if (descriptor.provisional) assert.equal('default' in descriptor, false);
  }
  assert.deepEqual(Object.values(WORKER_CONFIG_KEYS).filter(d => 'credential' in d).map(d => d.type), ['secret-name']);
  assert.equal(loadWorkerConfig(valid()).schemaVersion, WORKER_CONFIG_SCHEMA_VERSION);
});
test('worker config errors never expose rejected values', () => {
  for (const override of [{ FW_DISPATCH_CREDENTIAL_SECRET_NAME: 'INVALID/VALUE' }, { FW_TOKEN: 'INVALID/VALUE' }]) {
    assert.throws(() => loadWorkerConfig({ ...valid(), ...override }), error => error instanceof Error && !error.message.includes('INVALID/VALUE'));
  }
});
test('worker config validates endpoint, protocol range, paths and unlisted keys', () => {
  for (const override of [
    { FW_ENGINE_DISPATCH_ENDPOINT: 'invalid' }, { FW_ENGINE_DISPATCH_ENDPOINT: 'https://user:pass@example.com' },
    { FW_PROTOCOL_VERSION_MIN: 3 }, { FW_WRITABLE_PATHS: ['relative'] },
    { FW_WRITABLE_PATHS: ['/'] }, { FW_WRITABLE_PATHS: ['/tmp/..'] }, { unexpected: true },
  ]) assert.throws(() => loadWorkerConfig({ ...valid(), ...override }));
});
