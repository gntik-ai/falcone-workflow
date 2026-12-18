import assert from 'node:assert/strict';
import type pg from 'pg';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createAlphaIdentityVerifier } from '../../src/api/identity.js';
import { publishDefinition } from '../../src/definitions/index.js';
import { startRun } from '../../src/runs/index.js';
import { claimTask } from '../../src/tasks/index.js';
import { createTaskApi } from '../../src/tasks/api.js';
import { resolveExecutionAuthority } from '../../src/authority/index.js';
import { transaction } from '../../src/persistence/index.js';

export async function authorityContract(pool: pg.Pool) {
  // The #431 synthetic EdDSA format, with keys/signing confined to test memory.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const config = { issuer: 'synthetic', audience: 'synthetic', caller: 'synthetic', keyId: 'synthetic', verificationKey: publicKey };
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: config.keyId })}.${encode({
    iss: config.issuer, aud: config.audience, sub: config.caller, tenantId: 'authority-tenant',
    workspaceId: 'authority-workspace', actorSubject: 'synthetic', iat: now, nbf: now, exp: now + 60,
  })}`;
  const verified = createAlphaIdentityVerifier(config)({ rawHeaders: ['Authorization',
    `Bearer ${payload}.${sign(null, Buffer.from(payload), privateKey).toString('base64url')}`] });
  assert.ok(verified);
  const scope = { tenantId: verified.tenantId, workspaceId: verified.workspaceId };
  const publication = await publishDefinition(pool, { ...scope, actorSubject: 'synthetic' }, {
    flowRef: 'authority-flow', definitionVersion: '1', definition: { apiVersion: 'v1.0', sequence: [
      { id: 'invoke', type: 'functions.invoke', target: 'res_function', input: { kind: 'literal', value: {
        tenantId: 'forged', workspaceId: 'forged', runId: 'forged', reference: 'forged',
      } } },
    ] },
  });
  if (!('compiledPlanHash' in publication.body)) throw Error('missing plan');
  const input = { flowRef: 'authority-flow', definitionVersion: '1', compiledPlanHash: publication.body.compiledPlanHash,
    tenantId: 'forged', workspaceId: 'forged', runId: 'forged', reference: 'forged' };
  const options = { alpha: true, credentialForRun: async () => ({ name: 'synthetic', key: 'synthetic' }) };
  const start = async (key: string, database = pool) => {
    const result = await startRun(database, scope, { ...input, idempotencyKey: key });
    if (!('runId' in result.body)) throw Error('missing run');
    return result.body.runId;
  };
  const runId = await start('first');
  assert.equal(await start('first'), runId);
  const first = (await claimTask(pool, scope, options))!;
  assert.equal(first.runId, runId);
  const reference = first.authorityReference!;
  assert.match(reference, /^[A-Za-z0-9_-]{43}$/);
  for (const id of [scope.tenantId, scope.workspaceId, runId, 'forged']) assert.equal(reference.includes(id), false);
  const request = { ...first, reference };
  const expected = { status: 'resolved', binding: { ...scope, runId, reference } };
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, request), expected);
  const denied = { status: 'denied', reason: 'execution_authority_denied' };
  for (const context of [undefined, { ...scope, tenantId: 'foreign' }, { ...scope, workspaceId: 'foreign' }])
    assert.deepEqual(await resolveExecutionAuthority(pool, context, request), denied);
  for (const change of [{ reference: 'unknown' }, { runId: 'unknown' }, { operationId: 'wrong' },
    { attemptId: 'wrong' }, { fencingToken: '999' }, { attemptId: '' }])
    assert.deepEqual(await resolveExecutionAuthority(pool, scope, { ...request, ...change }), denied);
  const otherRun = await start('second');
  const second = (await claimTask(pool, scope, options))!;
  assert.equal(second.runId, otherRun);
  assert.notEqual(second.authorityReference, reference);
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, { ...request, runId: otherRun }), denied);
  await transaction(pool, scope, async c => {
    const rows = (await c.query('SELECT * FROM execution_authorities ORDER BY run_id')).rows;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => [row.run_id, row.reference]).sort(),
      [[runId, reference], [otherRun, second.authorityReference]].sort());
    const protection = (await c.query(`SELECT relrowsecurity, relforcerowsecurity,
      pg_get_userbyid(relowner)=current_user AS owned FROM pg_class WHERE oid='execution_authorities'::regclass`)).rows[0];
    assert.deepEqual(protection, { relrowsecurity: true, relforcerowsecurity: true, owned: false });
    for (const row of rows) {
      assert.equal(row.tenant_id, scope.tenantId); assert.equal(row.workspace_id, scope.workspaceId);
      assert.equal(row.revoked_at, null); assert.ok(row.created_at);
    }
    await c.query('UPDATE runs SET parent_id=$1,root_id=$1 WHERE id=$2', [runId, otherRun]);
  });
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, { ...second, reference: second.authorityReference! }), denied);
  const api = createTaskApi(pool, { ...options, authenticate: async () => scope });
  assert.deepEqual(await api({ method: 'POST', path: '/worker/resolve-authority', body: request }, {}), { status: 200, body: expected });
  const absent = createTaskApi(pool, { ...options, authenticate: async () => undefined });
  assert.deepEqual(await absent({ method: 'POST', path: '/worker/resolve-authority', body: request }, {}), { status: 403, body: denied });
  const disabled = createTaskApi(pool, { ...options, alpha: false, authenticate: async () => scope });
  assert.deepEqual(await disabled({ method: 'POST', path: '/worker/resolve-authority', body: request }, {}), { status: 403, body: denied });
  const rejected = createTaskApi(pool, { ...options, authenticate: async () => { throw Error('untrusted'); } });
  assert.deepEqual(await rejected({ method: 'POST', path: '/worker/resolve-authority', body: request }, {}), { status: 403, body: denied });
  assert.deepEqual(await api({ method: 'POST', path: '/worker/resolve-authority', body: null }, {}), { status: 403, body: denied });
  await transaction(pool, scope, c => c.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE run_id=$1`, [runId]));
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, request), denied);
  const reclaimed = (await claimTask(pool, scope, options))!;
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, request), denied);
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, { ...reclaimed, reference }), expected);
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, { ...reclaimed, reference, attemptId: first.attemptId }), denied);
  await transaction(pool, scope, c => c.query(`UPDATE runs SET state=jsonb_set(state,'{executionStatus}','"terminal"') WHERE id=$1`, [runId]));
  assert.deepEqual(await resolveExecutionAuthority(pool, scope, { ...reclaimed, reference }), denied);
  assert.equal((await pool.query('SELECT * FROM execution_authorities')).rowCount, 0);
  await assert.rejects(pool.query('INSERT INTO execution_authorities (tenant_id,workspace_id,run_id,reference) VALUES ($1,$2,$3,$4)',
    [scope.tenantId, scope.workspaceId, runId, 'absent-context']), { code: '42501' });
  for (const foreign of [{ ...scope, tenantId: 'foreign' }, { ...scope, workspaceId: 'foreign' }]) {
    await transaction(pool, foreign, async c => {
      assert.equal((await c.query('SELECT * FROM execution_authorities WHERE reference=$1', [reference])).rowCount, 0);
    });
    await assert.rejects(transaction(pool, foreign, c => c.query(
      'INSERT INTO execution_authorities (tenant_id,workspace_id,run_id,reference) VALUES ($1,$2,$3,$4)',
      [scope.tenantId, scope.workspaceId, runId, 'forbidden'])), { code: '42501' });
  }
  // Fail COMMIT after all start writes, proving the authority rolls back with the run.
  const broken = new Proxy(pool, { get(target, prop) {
    if (prop !== 'connect') return Reflect.get(target, prop, target);
    return async () => {
      const client = await pool.connect();
      return new Proxy(client, { get(c, key) {
        if (key === 'query') return async (...args: unknown[]) => {
          if (args[0] === 'COMMIT') throw Error('injected start rollback');
          return (c.query as (...a: unknown[]) => Promise<unknown>)(...args);
        };
        const value = Reflect.get(c, key, c);
        return typeof value === 'function' ? value.bind(c) : value;
      } });
    };
  } });
  await assert.rejects(start('rollback', broken), /injected start rollback/);
  await transaction(pool, scope, async c => {
    assert.equal((await c.query('SELECT * FROM execution_authorities')).rowCount, 2);
    assert.equal((await c.query("SELECT * FROM start_idempotency WHERE key='rollback'")).rowCount, 0);
    assert.equal((await c.query('SELECT * FROM runs')).rowCount, 2);
  });
  const unavailable = new Proxy(pool, { get(target, key) {
    return key === 'connect' ? async () => { throw Error('database unavailable'); } : Reflect.get(target, key, target);
  } });
  assert.deepEqual(await resolveExecutionAuthority(unavailable, scope, request), denied);
}
