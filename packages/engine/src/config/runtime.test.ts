import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { loadRuntimeConfig, dumpRuntimeConfig, RuntimeConfigError, RUNTIME_DEFAULTS } from './index.js';
import { validFixtures, invalidFixtures } from './fixtures.js';
import { liveness, readiness } from '../health/index.js';
import { startRuntime } from '../main.js';
const sentinel = () => ['sensitive', Math.random().toString(36)].join('-');
const password = sentinel();
const user = sentinel();
const env = (role: keyof typeof validFixtures = 'engine'): Record<string, string | undefined> => ({ ...validFixtures[role], ...(role === 'evaluator' ? {} : { FW_DB_RUNTIME_USER: user, FW_DB_RUNTIME_PASSWORD: password }) });
function rejects(input: Record<string, string | undefined>, code: string, key: string) {
  assert.throws(() => loadRuntimeConfig(input), error => {
    assert.ok(error instanceof RuntimeConfigError);
    assert.equal(error.code, code); assert.equal(error.key, key);
    assert.ok(!inspect(error).includes(password)); assert.ok(!inspect(error).includes(user));
    return true;
  });
}
test('valid role fixtures yield typed values and redacted dumps', () => {
  for (const role of ['engine', 'worker', 'evaluator'] as const) {
    const config = loadRuntimeConfig(env(role));
    assert.equal(config.role, role); assert.equal(config.version, 1);
    assert.equal(config.healthPort, 8080);
    if (config.role === 'engine') { assert.equal(config.dbBudgetTotal, 20); assert.equal(config.dispatchHold, false); assert.equal(config.dbMigrationHeadroom, 2); }
    if (config.role === 'worker') assert.equal(config.serverlessUrl, 'https://serverless.example');
    if (config.role === 'evaluator') assert.equal(config.evaluatorTimeoutMs, 1000);
    else assert.equal(config.dbRuntimePassword.reveal(), password);
    for (const dump of [dumpRuntimeConfig(config), inspect(config), JSON.stringify({ config })]) {
      assert.ok(!dump.includes(password)); assert.ok(!dump.includes(user));
    }
  }
  for (const entry of Object.values(RUNTIME_DEFAULTS)) assert.equal(entry.provisional, true);
});
test('invalid fixtures and required budget', () => {
  for (const fixture of invalidFixtures) rejects({ ...env('evaluator'), ...fixture.values }, fixture.code, fixture.key);
  rejects({ ...env(), FW_DB_BUDGET_TOTAL: undefined }, 'MISSING_KEY', 'FW_DB_BUDGET_TOTAL');
  rejects({ ...env(), FW_DB_BUDGET_TOTAL: '13' }, 'DB_BUDGET_EXCEEDED', 'FW_DB_BUDGET_TOTAL');
  rejects({ ...env(), FW_DISPATCH_HOLD: 'yes' }, 'INVALID_VALUE', 'FW_DISPATCH_HOLD');
  for (const value of ['relative', '/tmp,/tmp', '/tmp,/tmp/../tmp']) rejects({ ...env(), FW_WRITABLE_PATHS: value }, 'INVALID_VALUE', 'FW_WRITABLE_PATHS');
  assert.deepEqual(loadRuntimeConfig({ ...env(), FW_WRITABLE_PATHS: '/tmp,/cache', PATH: 'ignored' }).writablePaths, ['/tmp', '/cache']);
});
test('migration credentials forbidden across all roles; headroom exemption', () => {
  for (const role of ['engine', 'worker', 'evaluator'] as const) {
    for (const suffix of ['URL', 'USER', 'PASSWORD', 'PASSWORD_FILE']) {
      const key = `FW_DB_MIGRATION_${suffix}`;
      rejects({ ...env(role), [key]: password }, 'MIGRATION_CREDENTIAL_FORBIDDEN', key);
    }
    rejects({ ...env(role), FW_DB_MIGRATION_FOO: password }, 'UNKNOWN_KEY', 'FW_DB_MIGRATION_FOO');
    if (role !== 'engine') rejects({ ...env(role), FW_DB_MIGRATION_HEADROOM: '3' }, 'ROLE_KEY_NOT_ALLOWED', 'FW_DB_MIGRATION_HEADROOM');
  }
  const config = loadRuntimeConfig({ ...env(), FW_DB_MIGRATION_HEADROOM: '3' });
  assert.ok(config.role === 'engine'); assert.equal(config.dbMigrationHeadroom, 3);
});
test('file credential loading, conflicts, path containment, and sanitized failures', () => {
  const path = '/var/run/secrets/falcone-workflow/password';
  const input = { ...env(), FW_DB_RUNTIME_PASSWORD: undefined, FW_DB_RUNTIME_PASSWORD_FILE: path };
  const config = loadRuntimeConfig(input, { realpath: value => value, read: () => password });
  assert.ok(config.role === 'engine'); assert.equal(config.dbRuntimePassword.reveal(), password);
  rejects({ ...env(), FW_DB_RUNTIME_PASSWORD_FILE: path }, 'CREDENTIAL_CONFLICT', 'FW_DB_RUNTIME_PASSWORD_FILE');
  for (const file of ['/tmp/password', '/var/run/secrets/falcone-workflow/../password', 'relative']) rejects({ ...input, FW_DB_RUNTIME_PASSWORD_FILE: file }, 'INVALID_VALUE', 'FW_DB_RUNTIME_PASSWORD_FILE');
  for (const files of [{ realpath: () => '/tmp/password', read: () => password }, { realpath: () => { throw Error(password); }, read: () => password }]) {
    assert.throws(() => loadRuntimeConfig(input, files), error => error instanceof RuntimeConfigError && !inspect(error).includes(password));
  }
  rejects({ ...env(), FW_DB_RUNTIME_URL: `postgresql://${user}:${password}@db/workflow` }, 'INVALID_VALUE', 'FW_DB_RUNTIME_URL');
});
test('readiness requires config, reachable runtime role and compatible schema; liveness is independent', async () => {
  const config = loadRuntimeConfig({ ...env(), FW_DISPATCH_HOLD: 'true' });
  const good = async () => ({ reachable: true, runtimeRole: true, schemaCompatible: true });
  assert.equal((await readiness(undefined, good)).ready, false);
  for (const check of [async () => { throw Error(password); }, async () => ({ reachable: false, runtimeRole: true, schemaCompatible: true }), async () => ({ reachable: true, runtimeRole: false, schemaCompatible: true }), async () => ({ reachable: true, runtimeRole: true, schemaCompatible: false })]) {
    const result = await readiness(config, check);
    assert.equal(result.ready, false); assert.equal(result.dispatchHold, true); assert.deepEqual(liveness(), { healthy: true });
  }
  assert.deepEqual(await readiness(config, good), { ready: true, reason: 'ready', dispatchHold: true });
  assert.equal((await readiness(loadRuntimeConfig(env('evaluator')), async () => { throw Error('must not access DB'); })).ready, true);
});
test('startup log is safe and health HTTP endpoints expose probe status', async () => {
  const lines: string[] = [];
  const { server } = startRuntime({ env: { ...env(), FW_DISPATCH_HOLD: 'true' }, log: line => lines.push(line), listen: false });
  server.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const live = await fetch(`http://127.0.0.1:${address.port}/livez`); assert.equal(live.status, 200);
    const ready = await fetch(`http://127.0.0.1:${address.port}/readyz`); assert.equal(ready.status, 503);
    assert.equal((await ready.json()).dispatchHold, true);
    assert.ok(lines[0]?.includes('"dispatchHold":true'));
    assert.ok(!lines.join('').includes(password)); assert.ok(!lines.join('').includes(user));
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
