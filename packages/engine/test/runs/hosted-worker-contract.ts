import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { format } from 'node:util';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { createAlphaEngineBootstrap } from '../../src/bootstrap.js';
import { publishDefinition } from '../../src/definitions/index.js';
import { startRun } from '../../src/runs/index.js';
import { transaction } from '../../src/persistence/index.js';
import type { ClaimedTask } from '../../src/tasks/index.js';

/** Runs inside the mandatory PostgreSQL suite, using its non-owner RLS role. */
export async function hostedWorkerContract(pool: pg.Pool): Promise<void> {
  const captured: string[] = [], assertions: string[] = [];
  const spies: { mock: { restore(): void } }[] = [process.stdout, process.stderr].map(stream => mock.method(stream, 'write', (...args: unknown[]) => {
    captured.push(String(args[0]));
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }));
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'dir', 'trace'] as const) {
    spies.push(mock.method(console, method, (...args: unknown[]) => { captured.push(format(...args)); }));
  }
  try {
    await runContract(pool, assertions);
    const output = captured.join('');
    assert(!output.includes('-----BEGIN'), 'logs must not contain PEM material');
    for (const assertion of assertions) assert(!output.includes(assertion), 'logs must not contain assertions or keys');
  } finally {
    for (const spy of spies) spy.mock.restore();
  }
}

async function runContract(pool: pg.Pool, assertions: string[]): Promise<void> {
  const facade = generateKeyPairSync('ed25519'), worker = generateKeyPairSync('ed25519'), hosted = generateKeyPairSync('ed25519');
  for (const pair of [facade, worker, hosted]) {
    assertions.push(pair.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    assertions.push(pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  }
  const identity = (caller: string, verificationKey: typeof facade.publicKey) => ({ issuer: 'test', audience: 'engine', caller, keyId: caller, verificationKey });
  const options = { facadeIdentity: identity('facade', facade.publicKey), workerIdentity: identity('worker', worker.publicKey),
    hostedWorkerIdentity: identity('hosted', hosted.publicKey), workerScope: { tenantId: 'hosted-a', workspaceId: 'one' },
    invokeRouteSecret: { name: 'invoke-service', key: 'token' }, valid: () => true };
  for (const other of [options.facadeIdentity, options.workerIdentity]) {
    assert.throws(() => createAlphaEngineBootstrap(pool, { ...options, hostedWorkerIdentity: { ...options.hostedWorkerIdentity, caller: other.caller } }), /Invalid engine bootstrap/);
    // Compare key material even when one configuration uses PEM and another KeyObject.
    assert.throws(() => createAlphaEngineBootstrap(pool, { ...options, hostedWorkerIdentity: { ...options.hostedWorkerIdentity,
      verificationKey: other.verificationKey.export({ type: 'spki', format: 'pem' }).toString() } }), /Invalid engine bootstrap/);
  }
  assert.throws(() => createAlphaEngineBootstrap(pool, { ...options, hostedWorkerIdentity: { ...options.hostedWorkerIdentity, extra: true } } as typeof options), /Invalid engine bootstrap/);
  const scopes = [options.workerScope, { tenantId: 'hosted-b', workspaceId: 'two' }];
  const token = (scope = scopes[0]!, caller = 'hosted', key = hosted.privateKey, age = 0, extra = {}) => {
    const now = Math.floor(Date.now() / 1000) - age;
    const data = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: key === worker.privateKey ? 'worker' : 'hosted' })).toString('base64url') + '.' +
      Buffer.from(JSON.stringify({ iss: 'test', aud: 'engine', sub: caller, ...scope, actorSubject: 'test', iat: now, nbf: now, exp: now + 60, ...extra })).toString('base64url');
    const assertion = data + '.' + sign(null, Buffer.from(data), key).toString('base64url');
    assertions.push(assertion);
    return assertion;
  };
  const server = createServer(createAlphaEngineBootstrap(pool, options));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, assertion: string, body: unknown = {}, headers = {}) => {
    const response = await fetch(origin + '/worker/' + path, { method: 'POST', headers: { authorization: `Bearer ${assertion}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  let pinnedPlanHash = '';
  try {
    for (const scope of scopes) {
      const published = await publishDefinition(pool, { ...scope, actorSubject: 'test' }, { flowRef: 'hosted', definitionVersion: '1', definition: {
        apiVersion: 'v1.0', sequence: [{ id: 'invoke', type: 'functions.invoke', target: 'res_function', input: { kind: 'literal', value: {} } }],
      } });
      assert.equal(published.status, 201);
      if (!('compiledPlanHash' in published.body)) throw Error('missing publication');
      if (scope === scopes[0]) pinnedPlanHash = published.body.compiledPlanHash;
      const run = await startRun(pool, scope, { flowRef: 'hosted', definitionVersion: '1', compiledPlanHash: published.body.compiledPlanHash, idempotencyKey: 'hosted' });
      assert.equal(run.status, 201);
    }
    for (const assertion of [token(scopes[0], 'hosted', facade.privateKey), token(scopes[0], 'hosted', hosted.privateKey, 120),
      token(scopes[0], 'facade'), token(scopes[0], 'worker'), token(scopes[0], 'hosted', hosted.privateKey, 0, { credential: options.invokeRouteSecret })]) {
      assert.equal((await post('claim', assertion)).status, 403);
    }
    assert.equal((await post('claim', token(scopes[1], 'worker', worker.privateKey))).status, 403);
    assert.equal((await post('resolve-authority', token())).status, 403);
    const a = (await post('claim', token(), { tenantId: scopes[1]!.tenantId, workspaceId: scopes[1]!.workspaceId }, { 'x-tenant-id': scopes[1]!.tenantId })).body as ClaimedTask;
    assert.equal(Object.hasOwn(a, 'credential'), false);
    assert.equal(Object.hasOwn(a, 'authorityReference'), false);
    assert.equal(a.tenantId, scopes[0]!.tenantId);
    assert.equal(a.workspaceId, scopes[0]!.workspaceId);
    const snapshot = () => transaction(pool, scopes[0]!, async c => {
      const rows = [];
      for (const table of ['runs', 'tasks', 'node_occurrences', 'attempts', 'run_events', 'execution_authorities']) rows.push((await c.query(`SELECT * FROM ${table} ORDER BY 1,2,3`)).rows);
      return rows;
    });
    const authorityRows = await transaction(pool, scopes[0]!, c => c.query('SELECT reference FROM execution_authorities WHERE run_id=$1', [a.runId]));
    assert.equal(authorityRows.rowCount, 1);
    const before = await snapshot();
    for (const path of ['begin', 'heartbeat', 'complete', 'fail']) {
      const response = await post(path, token(scopes[1]), { ...a, output: 42, error: 'test' });
      assert.equal(response.status, 200);
      if (path === 'begin' || path === 'heartbeat') assert.equal(response.body.accepted, false);
      else assert.equal(response.body.status, 'not_found');
      assert.deepEqual(await snapshot(), before);
    }
    assert.equal((await post('claim', token())).body, null);
    const b = (await post('claim', token(scopes[1]))).body as ClaimedTask;
    assert.equal(Object.hasOwn(b, 'credential'), false);
    assert.equal(Object.hasOwn(b, 'authorityReference'), false);
    assert.equal(b.tenantId, scopes[1]!.tenantId);
    assert.equal(b.workspaceId, scopes[1]!.workspaceId);
    assert.notEqual(a.runId, b.runId);
    // Same tenant, different workspace cannot renew the lease either.
    const foreign = await post('heartbeat', token({ ...scopes[0]!, workspaceId: 'foreign' }), a);
    assert.equal(foreign.status, 200);
    assert.equal(foreign.body.accepted, false);
    assert.deepEqual(await snapshot(), before);
    for (const [scope, claim] of [[scopes[0]!, a], [scopes[1]!, b]] as const) {
      assert.equal((await post('heartbeat', token(scope), claim)).body.accepted, true);
      assert.equal((await post('begin', token(scope), claim)).body.accepted, true);
      assert.equal((await post('complete', token(scope), { ...claim, output: 42 })).body.status, 'committed');
      assert.equal((await post('claim', token(scope))).body, null);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  const pinned = await startRun(pool, scopes[0]!, { flowRef: 'hosted', definitionVersion: '1', compiledPlanHash: pinnedPlanHash, idempotencyKey: 'pinned' });
  assert.equal(pinned.status, 201);
  const { hostedWorkerIdentity: _hosted, ...legacyOptions } = options;
  const legacy = createServer(createAlphaEngineBootstrap(pool, legacyOptions));
  await new Promise<void>(resolve => legacy.listen(0, '127.0.0.1', resolve));
  try {
    for (const [assertion, status] of [[token(), 403], [token(scopes[1], 'worker', worker.privateKey), 403], [token(scopes[0], 'worker', worker.privateKey), 200]] as const) {
      const response = await fetch(`http://127.0.0.1:${(legacy.address() as AddressInfo).port}/worker/claim`, { method: 'POST', headers: { authorization: `Bearer ${assertion}`, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(response.status, status);
      const claim = await response.json() as ClaimedTask;
      if (status === 200) {
        assert.deepEqual(claim.credential, options.invokeRouteSecret);
        assert.match(claim.authorityReference!, /^[A-Za-z0-9_-]{43}$/);
      }
    }
  } finally {
    legacy.closeAllConnections();
    await new Promise<void>((resolve, reject) => legacy.close(error => error ? reject(error) : resolve()));
  }
}
