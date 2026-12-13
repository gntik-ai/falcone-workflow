import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync } from 'node:fs';
import { parseCallbackConfig, callbackReadiness, CALLBACK_DEFAULTS } from '../../../src/config/callback.js';

const valid = () => ({ version: 1, signingKeySecretName: 'callback-signing', signingKeyMountPath: '/var/run/secrets/callback/key', currentKeyId: 'current', defaultTokenLifetimeSeconds: 60, maximumTokenLifetimeSeconds: 120, baseUrl: 'https://facade.example/api/callback' });
function rejected(patch: Record<string, unknown>, field: string) {
  const result = parseCallbackConfig({ ...valid(), ...patch });
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.errors.some(error => error.field === field));
}

test('callback config parses references and lifetimes and is ready', () => {
  const result = parseCallbackConfig(valid());
  assert.ok(result.ok);
  assert.deepEqual(result.config, valid());
  assert.ok(Object.isFrozen(result.config));
  assert.deepEqual(callbackReadiness(valid()), { ready: true });
  const defaults = parseCallbackConfig({ ...valid(), defaultTokenLifetimeSeconds: undefined, maximumTokenLifetimeSeconds: undefined });
  assert.ok(defaults.ok);
  assert.equal(defaults.config.defaultTokenLifetimeSeconds, CALLBACK_DEFAULTS.defaultTokenLifetimeSeconds);
});
test('callback config rejects inline fields without echoing their contents or unknown names', () => {
  const rejectedValue = ['sensitive', Math.random().toString(36)].join('-');
  const result = parseCallbackConfig({ ...valid(), signingKey: rejectedValue, [rejectedValue]: true });
  assert.ok(!result.ok);
  assert.ok(result.errors.some(error => error.field === 'callback'));
  assert.ok(!JSON.stringify(result).includes(rejectedValue));
});
test('callback readiness fails closed for absent or invalid key references and base URLs', () => {
  for (const patch of [{ signingKeySecretName: undefined }, { signingKeyMountPath: undefined }, { currentKeyId: undefined }, { signingKeyMountPath: 'relative' }]) {
    assert.deepEqual(callbackReadiness({ ...valid(), ...patch }), { ready: false, reason: 'CALLBACK_SIGNING_KEY_MISSING' });
  }
  for (const baseUrl of [undefined, '', 'http://example.test/callback']) assert.deepEqual(callbackReadiness({ ...valid(), baseUrl }), { ready: false, reason: 'CALLBACK_BASE_URL_MISSING' });
  assert.deepEqual(callbackReadiness(undefined), { ready: false, reason: 'CALLBACK_SIGNING_KEY_MISSING' });
});
test('callback lifetimes must be positive safe integers with default at most maximum', () => {
  for (const field of ['defaultTokenLifetimeSeconds', 'maximumTokenLifetimeSeconds']) {
    for (const value of [0, -1, 0.5, Infinity, NaN, '60']) rejected({ [field]: value }, field);
  }
  rejected({ defaultTokenLifetimeSeconds: 121 }, 'defaultTokenLifetimeSeconds');
});
test('callback base URL rejects unsafe shapes and tenant or workspace segments', () => {
  for (const baseUrl of ['http://example.test/callback', '/callback', 'https://example.test/callback?q=1', 'https://example.test/callback?', 'https://example.test/callback#', 'https://example.test/tenant/id/callback', 'https://example.test/tenants/id/callback', 'https://example.test/workspace/id/callback', 'https://example.test/workspaces/id/callback', 'https://example.test/%74enant/id', 'https://example.test/WORKSPACES/id', 'https://user@example.test/callback']) rejected({ baseUrl }, 'baseUrl');
  for (const baseUrl of ['https://example.test/callback', 'https://example.test/api/workspace-callback', 'https://example.test/tenantless/callback']) assert.ok(parseCallbackConfig({ ...valid(), baseUrl }).ok);
});
test('callback previous key identifier requires current identifier', () => {
  rejected({ previousKeyId: 'previous', currentKeyId: undefined }, 'previousKeyId');
  assert.ok(parseCallbackConfig({ ...valid(), previousKeyId: 'previous' }).ok);
});
test('callback schema and key reference validation rejects invalid fields', () => {
  rejected({ version: 2 }, 'version');
  rejected({ signingKeySecretName: 'INVALID' }, 'signingKeySecretName');
  for (const signingKeyMountPath of ['relative', '/', '/keys/../key']) rejected({ signingKeyMountPath }, 'signingKeyMountPath');
});
test('production build contains index.js and no test JavaScript', () => {
  const files = readdirSync(new URL('../../../../../dist/', import.meta.url), { recursive: true });
  assert.ok(files.some(file => file.toString() === 'index.js'));
  // Test compilation lives beneath dist but is separate from the production build.
  assert.ok(!files.some(file => !file.toString().startsWith('test-build/') && file.toString().endsWith('.test.js')));
});
