import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateTestDispatcherConfig } from './test-dispatcher.js';

const valid = Object.freeze({ role: 'test-dispatcher', engineProtocolEndpoint: 'http://engine:8080/protocol' });

test('test-dispatcher accepts only its role and engine protocol endpoint', () => {
  assert.deepEqual(validateTestDispatcherConfig(valid), { accepted: true, config: valid });
});

for (const key of [
  'credentialResolutionEndpoint', 'credentialSecretRef', 'connectorEndpoint', 's3Endpoint', 'serverlessEndpoint',
  'FW_CREDENTIAL_SERVICE_URL', 'FW_DISPATCH_CREDENTIAL_SECRET_NAME', 'FW_S3_ENDPOINT', 'FW_SERVERLESS_URL', 'unknown',
]) {
  test(`test-dispatcher rejects forbidden or unknown key ${key}`, () => {
    assert.deepEqual(validateTestDispatcherConfig({ ...valid, [key]: undefined }), { accepted: false, code: 'UNKNOWN_KEY', key });
  });
}

test('test-dispatcher validation is deterministic and leaves input unchanged', () => {
  for (const input of [valid, Object.freeze({ ...valid, connectorEndpoint: 'https://connector.invalid' })]) {
    const before = Object.getOwnPropertyDescriptors(input);
    assert.deepEqual(validateTestDispatcherConfig(input), validateTestDispatcherConfig(input));
    assert.deepEqual(Object.getOwnPropertyDescriptors(input), before);
  }
});

for (const endpoint of ['', 'ftp://engine', '/protocol', 'http://engine/?route=connector', 'http://engine/#route', 'http://engine/@route', ' http://engine', 'http:\\engine']) {
  test(`test-dispatcher rejects invalid engine endpoint ${JSON.stringify(endpoint)}`, () => {
    assert.deepEqual(validateTestDispatcherConfig({ ...valid, engineProtocolEndpoint: endpoint }), { accepted: false, code: 'INVALID_VALUE', key: 'engineProtocolEndpoint' });
  });
}

test('test-dispatcher rejects missing keys and invalid roles', () => {
  for (const key of ['role', 'engineProtocolEndpoint'] as const) {
    const input: Partial<typeof valid> = { ...valid };
    delete input[key];
    assert.deepEqual(validateTestDispatcherConfig(input), { accepted: false, code: 'MISSING_KEY', key });
  }
  assert.deepEqual(validateTestDispatcherConfig({ ...valid, role: 'worker' }), { accepted: false, code: 'INVALID_VALUE', key: 'role' });
});

test('test-dispatcher rejects non-records, inherited routes, hidden keys and accessors', () => {
  for (const input of [null, undefined, [], 'test-dispatcher', Object.create({ connectorEndpoint: 'http://connector.invalid' })]) {
    assert.deepEqual(validateTestDispatcherConfig(input), { accepted: false, code: 'INVALID_OBJECT', key: 'config' });
  }
  for (const key of ['hiddenRoute', Symbol('route')]) {
    const input = Object.defineProperty({ ...valid }, key, { value: undefined });
    assert.deepEqual(validateTestDispatcherConfig(input), { accepted: false, code: 'UNKNOWN_KEY', key });
  }
  const input = Object.defineProperty({ ...valid }, 'engineProtocolEndpoint', { get() { throw new Error('must not execute'); } });
  assert.deepEqual(validateTestDispatcherConfig(input), { accepted: false, code: 'INVALID_VALUE', key: 'engineProtocolEndpoint' });
});
