import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { startRuntime } from '../src/main.js';
import { validFixtures } from '../src/config/fixtures.js';
import { createEngineHttpHandler, type ApiRequest, type ContractValidator } from '../src/api/index.js';
import { completeTask } from '../src/runs/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';

/** Real publication/handlers/PostgreSQL. Only facade authentication and function results are controlled fixtures. */
export async function publicationContract(pool: pg.Pool, settings: ConnectionSettings): Promise<void> {
  const base = resolve('../engine-api/contracts');
  const oracle = await import(pathToFileURL(resolve(base, 'engine-definition-v1/contract.mjs')).href);
  const fixture = JSON.parse(await readFile(resolve(base, 'engine-definition-v1/fixtures.json'), 'utf8'));
  const schema = JSON.parse(await readFile(resolve(base, 'engine-run-v1/schema.json'), 'utf8'));
  // Use the consumer package's existing offline AJV installation, without a new engine dependency.
  const { Ajv } = createRequire(resolve('../engine-api/package.json'))('ajv');
  const ajv = new Ajv({ strict: false, validateFormats: false }); ajv.addSchema(schema);
  const valid: ContractValidator = (contract, name, value) => contract === 'definition'
    ? oracle.valid(name, value) : ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);
  const scope = { tenantId: 'publication-proof', workspaceId: 'w', actorSubject: 'test-facade' };
  let authenticated: typeof scope | undefined;
  const api = (database: pg.Pool) => createEngineHttpHandler(database, {
    // Controlled authenticated test facade; deliberately no identity from headers/body.
    async authenticate() { return authenticated; }, valid,
  });
  let handler = api(pool);
  const { server } = startRuntime({ env: { ...validFixtures.engine, FW_DB_RUNTIME_USER: settings.user, FW_DB_RUNTIME_PASSWORD: settings.password }, listen: false, log() {},
    engineApi: (request, response) => handler(request, response) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const dispatch = async (request: ApiRequest, context: typeof scope | undefined) => {
    authenticated = context;
    const response = await fetch(origin + request.path, { method: request.method,
      headers: { 'content-type': 'application/json' },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }) });
    return { status: response.status, body: await response.json() as unknown };
  };
  try {
  const call = (method: string, path: string, body?: unknown, context: typeof scope | undefined = scope) =>
    dispatch({ method, path, ...(body === undefined ? {} : { body }) }, context);
  const request = { ...fixture.request, flowRef: 'publication/round trip' };
  assert.equal((await dispatch({ method: 'POST', path: '/definitions', body: request }, undefined)).status, 401);
  authenticated = scope;
  for (const body of ['{"flowRef":"one","flowRef":"two"}', '{"x":{"target":1,"\\u0074arget":2}}', '{']) {
    const response = await fetch(origin + '/definitions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(response.status, 400);
  }
  assert.equal((await call('GET', '/definitions/%ZZ/plans/invalid')).status, 400);
  assert.equal((await call('POST', '/runs', { tenantId: scope.tenantId })).status, 400);
  assert.equal((await call('POST', '/runs?scope=forged', {})).status, 400);
  assert.equal((await call('POST', '/internal/runs', {})).status, 404);
  const publication = await call('POST', '/definitions', request);
  assert.equal(publication.status, 201);
  const expected = oracle.compile(scope, request);
  assert.deepEqual(publication.body, expected); // Independent pinned hashing/compiler oracle.
  assert.deepEqual(await call('POST', '/definitions', request), { status: 200, body: expected });
  const changed = structuredClone(request); changed.definition.sequence[0].target = 'changed';
  assert.equal((await call('POST', '/definitions', changed)).status, 409);
  const unsupported = structuredClone(request); unsupported.definition.sequence[0].type = 'parallel';
  assert.equal((await call('POST', '/definitions', unsupported)).status, 422);
  const definitionPath = `/definitions/${encodeURIComponent(request.flowRef)}/plans/${encodeURIComponent(expected.compiledPlanHash)}`;
  assert.deepEqual(await call('GET', definitionPath), { status: 200, body: expected });
  const start = { flowRef: request.flowRef, definitionVersion: request.definitionVersion, compiledPlanHash: expected.compiledPlanHash, idempotencyKey: 'one' };
  const receipt = await call('POST', '/runs', start);
  assert.equal(receipt.status, 201);
  const runId = (receipt.body as { runId: string }).runId;
  assert.deepEqual(await call('POST', '/runs', start), { status: 200, body: receipt.body });
  assert.equal((await call('POST', '/runs', { ...start, labels: {} })).status, 409);
  assert.deepEqual(await call('POST', '/runs', { ...start, idempotencyKey: 'unknown', compiledPlanHash: 'sha256:' + '0'.repeat(64) }), { status: 422, body: { reason: 'unknown_plan' } });
  assert.equal((await call('POST', '/runs', { ...start, idempotencyKey: 'version', definitionVersion: 'wrong' })).status, 422);
  for (const context of [{ ...scope, tenantId: 'other' }, { ...scope, workspaceId: 'other' }]) {
    assert.equal((await call('GET', definitionPath, undefined, context)).status, 404);
    assert.equal((await call('GET', `/runs/${runId}`, undefined, context)).status, 404);
    assert.deepEqual(await call('POST', '/runs', start, context), { status: 422, body: { reason: 'unknown_plan' } });
  }
  async function ready(database: pg.Pool) {
    return transaction(database, scope, async c => (await c.query(
      `SELECT t.id,t.operation_id,o.state FROM tasks t JOIN node_occurrences o
       ON (t.tenant_id,t.workspace_id,t.run_id,t.id)=(o.tenant_id,o.workspace_id,o.run_id,o.id)
       WHERE t.run_id=$1 AND o.state->>'status'='ready'`, [runId])).rows);
  }
  const first = await ready(pool);
  assert.equal(first.length, 1);
  assert.equal(first[0].id, JSON.stringify([runId, 'one']));
  assert.equal(first[0].operation_id, 'one');
  assert.equal(first[0].state.type, 'functions.invoke');
  assert.equal(first[0].state.target, 'echo-v1');
  assert.deepEqual(first[0].state.input, fixture.request.definition.sequence[0].input.value);
  const firstResult = { status: 'completed' as const, output: { echoed: 'controlled function result' } };
  assert.deepEqual(await completeTask(pool, scope, { runId, operationId: 'two', expectedRevision: 1n, result: firstResult }), { status: 'not_ready' });
  // Commit in another process, kill it, then resume solely from durable work in a fresh pool.
  await new Promise<void>((done, reject) => {
    const child = fork(new URL('./runs/completion-process.js', import.meta.url), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('publication completion timed out')); }, 15000);
    child.on('message', () => child.kill('SIGKILL'));
    child.on('error', reject);
    child.on('exit', (_code, signal) => { clearTimeout(timer); signal === 'SIGKILL' ? done() : reject(Error('publication completion failed')); });
    child.send({ settings, scope, completion: { runId, operationId: 'one', expectedRevision: '1', result: firstResult } });
  });
  const restarted = new pg.Pool(settings);
  try {
    handler = api(restarted);
    const second = await ready(restarted);
    assert.equal(second.length, 1);
    assert.equal(second[0].id, JSON.stringify([runId, 'two']));
    assert.equal(second[0].operation_id, 'two');
    assert.equal(second[0].state.type, 'functions.invoke');
    assert.equal(second[0].state.target, 'archive-v2');
    assert.deepEqual(second[0].state.input, firstResult.output);
    assert.equal((await call('GET', `/runs/${runId}`)).status, 200);
    assert.deepEqual(await completeTask(restarted, scope, { runId, operationId: 'one', expectedRevision: 1n, result: firstResult }), { status: 'duplicate' });
    const output = { archived: firstResult.output };
    assert.deepEqual(await completeTask(restarted, scope, { runId, operationId: 'two', expectedRevision: 2n, result: { status: 'completed', output } }), { status: 'committed', revision: 3n });
    assert.deepEqual(await call('GET', `/runs/${runId}`), { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output } });
    assert.deepEqual(await call('POST', '/runs', start), { status: 200, body: receipt.body });
    assert.deepEqual(await ready(restarted), []);
    await transaction(restarted, scope, async c => {
      assert.deepEqual((await c.query('SELECT payload FROM run_events WHERE run_id=$1 ORDER BY sequence', [runId])).rows.map(r => r.payload.kind), ['run.started', 'task.completed', 'task.completed']);
      assert.equal((await c.query('SELECT * FROM runs')).rowCount, 1);
    });
  } finally { await restarted.end(); }
  } finally { server.closeAllConnections(); await new Promise<void>((done, reject) => server.close(e => e ? reject(e) : done())); }
}
