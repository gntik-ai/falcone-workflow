import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAlphaInvokeRouteConfig, type WorkerOptions } from './index.js';

const fixture = () => ({ schemaVersion: 1, invokeRouteSecret: { name: 'synthetic-invoke', key: 'credential' } });

test('installation config snapshots exactly one reference for the existing resolver interface', async () => {
  const source = fixture();
  const config = loadAlphaInvokeRouteConfig(source);
  source.invokeRouteSecret.name = 'changed';
  assert.deepEqual(config.invokeRouteSecret, { name: 'synthetic-invoke', key: 'credential' });
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.invokeRouteSecret));
  let calls = 0;
  // Inert provider: no credential, file, signer or external call.
  const provider: WorkerOptions['resolveCredential'] = async (reference, lineage) => {
    calls++;
    assert.deepEqual(reference, config.invokeRouteSecret);
    assert.equal(lineage.runId, 'committed-run');
    throw new Error('Synthetic provider unavailable');
  };
  await assert.rejects(provider(config.invokeRouteSecret, {
    tenantId: 'tenant', workspaceId: 'workspace', runId: 'committed-run', rootRunId: 'committed-run', operationId: 'task', attemptId: 'attempt', fencingToken: '1', authorityReference: 'authority',
  }), /Synthetic provider unavailable/);
  assert.equal(calls, 1);
});

test('missing, malformed, duplicate and conflicting installation references fail closed', () => {
  for (const input of [undefined, null, {}, [], { ...fixture(), schemaVersion: 2 },
    { schemaVersion: 1 }, { ...fixture(), invokeRouteSecret: {} },
    ...[undefined, '', ' ', 'UPPER', '-bad', 'bad..name', 'a'.repeat(254)].map(name => ({ ...fixture(), invokeRouteSecret: { name, key: 'credential' } })),
    ...[undefined, '', ' ', 'bad/key', 'a'.repeat(254)].map(key => ({ ...fixture(), invokeRouteSecret: { name: 'synthetic', key } })),
    { ...fixture(), invokeRouteSecret: [fixture().invokeRouteSecret, fixture().invokeRouteSecret] },
    { ...fixture(), alternateReference: fixture().invokeRouteSecret },
    { ...fixture(), invokeRouteSecret: { ...fixture().invokeRouteSecret, path: '/untrusted' } },
  ]) assert.throws(() => loadAlphaInvokeRouteConfig(input), /^Error: Invalid alpha invoke-route installation configuration$/);
});

test('untrusted task data cannot select or override installation config; diagnostics are redacted', () => {
  const config = loadAlphaInvokeRouteConfig(fixture());
  const input = { invokeRouteSecret: { name: 'untrusted-sensitive-marker', key: 'override' } };
  assert.throws(() => loadAlphaInvokeRouteConfig(input), error =>
    error instanceof Error && error.message === 'Invalid alpha invoke-route installation configuration');
  assert.throws(() => loadAlphaInvokeRouteConfig({ ...fixture(), input }));
  assert.equal(config.invokeRouteSecret.name, 'synthetic-invoke');
  assert.throws(() => loadAlphaInvokeRouteConfig(Object.defineProperty(fixture(), 'invokeRouteSecret', {
    get() { throw new Error('untrusted-sensitive-marker'); },
  })), /^Error: Invalid alpha invoke-route installation configuration$/);
});
