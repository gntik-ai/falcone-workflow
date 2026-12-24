import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { resolve } from 'node:path';
import pg from 'pg';
import { createEngineHttpHandler } from '../src/api/index.js';
import { loadContractValidator } from '../src/alpha/validator.js';
import type { Publication } from '../src/definitions/index.js';
import type { ClaimedTask } from '../src/tasks/index.js';
import { startRun, type RunView } from '../src/runs/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { prepareGraphWorker } from '../src/graph/host.js';
/** Real HTTP + claims + durable PostgreSQL, including two independent completion processes. */
export async function graphContract(settings: ConnectionSettings): Promise<void> {
  const scope = { tenantId: 'graph-contract', workspaceId: 'w', actorSubject: 'test' };
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  let database!: pg.Pool; let server!: Server; let origin!: string;
  const stop = async () => {
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); }
    if (database) await database.end();
  };
  const restart = async () => {
    await stop(); database = new pg.Pool(settings);
    const warm = await prepareGraphWorker(); await warm.close();
    server = createServer(createEngineHttpHandler(database, { valid,
      async authenticate(request) { return request.headers['x-test-worker'] ? undefined : scope; },
      tasks: { alpha: true, async authenticateWorker(request) { return request.headers['x-test-worker'] ? scope : undefined; },
        async credentialForRun(lineage) { assert.equal(lineage.tenantId, scope.tenantId); assert.equal(lineage.workspaceId, scope.workspaceId); assert.equal(lineage.runId, lineage.rootRunId); return { name: 'test-invoke', key: 'token' }; } },
    }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string'); origin = `http://127.0.0.1:${address.port}`;
  };
  const call = async (path: string, body?: unknown, worker = false) => {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(worker ? { 'x-test-worker': 'yes' } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const task = (id: string, next?: string, params: unknown = {}) => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'echo', params }, ...(next ? { next } : {}) });
  await restart();
  try {
    const definition = { apiVersion: 'v1.0', graph: { inputs: { value: { type: 'number', required: true }, go: { type: 'boolean', default: true } }, nodes: [
      task('first','choose','${input.value}'), { id: 'choose', type: 'branch', arms: [{ when: 'input.go && first.output == input.value', next: 'both' }], default: 'otherwise' },
      { id: 'both', type: 'parallel', branches: ['left','right'], next: 'last' },
      task('left', undefined, '${nodes.first.output}'), task('right', undefined, '${nodes.first.output + 1}'),
      task('last', undefined, { left: '${nodes.left.output}', right: '${nodes.right.output}' }), task('otherwise'),
    ] } };
    const publication = await call('/definitions', { flowRef: 'graph', definitionVersion: '1', definition });
    assert.equal(publication.status, 201); const published = publication.body as Publication;
    assert.equal(published.plan.interpreterVersion, 'beta-graph-v1');
    assert.equal((await call('/definitions', { flowRef: 'graph', definitionVersion: '1', definition })).status, 200);
    assert.deepEqual((await call(`/definitions/graph/plans/${encodeURIComponent(published.compiledPlanHash)}`)).body, published);
    const base = { flowRef: 'graph', definitionVersion: '1', compiledPlanHash: published.compiledPlanHash };
    assert.deepEqual(await call('/runs', { ...base, idempotencyKey: 'invalid', input: {} }), { status: 422, body: { reason: 'invalid_input', field: 'value' } });
    for (const input of [null, [], 3]) assert.equal((await call('/runs', { ...base, idempotencyKey: 'invalid-shape', input })).status, 422);
    assert.equal((await call('/runs', { ...base, idempotencyKey: 'bad-type', input: { value: 'bad' } })).status, 422);
    assert.equal((await call('/runs', { ...base, idempotencyKey: 'unknown-field', input: { value: 1, extra: true } })).status, 422);
    assert.equal((await call('/runs', { ...base, idempotencyKey: 'large', input: { value: '€'.repeat(100000) } })).status, 422);
    for (const order of ['left-first','right-first','process-race']) {
      const start = { ...base, idempotencyKey: order, input: { value: 7 } };
      const receipt = await call('/runs', start); assert.equal(receipt.status, 201); const runId = receipt.body.runId as string;
      assert.deepEqual(await call('/runs', start), { status: 200, body: receipt.body });
      assert.equal((await call('/runs', { ...start, input: { value: 8 } })).status, 409);
      await restart();
      const claim = async () => (await call('/worker/claim', {}, true)).body as ClaimedTask;
      const complete = async (c: ClaimedTask, output: unknown) => call('/worker/complete', { ...c, output }, true);
      const first = await claim(); assert.equal(first.operationId, 'first'); assert.equal(first.input, 7);
      assert.equal((await complete(first, 7)).body.status, 'committed');
      await restart();
      const claims = [await claim(), await claim()]; assert.deepEqual(claims.map(c => c.operationId).sort(), ['left','right']);
      assert.equal((await call('/worker/claim', {}, true)).body, null);
      const left = claims.find(c => c.operationId === 'left')!, right = claims.find(c => c.operationId === 'right')!;
      assert.equal(left.input, 7); assert.equal(right.input, 8);
      assert.equal(left.expectedRevision, right.expectedRevision);
      assert.equal((await complete({ ...left, fencingToken: '999' }, 'forged')).body.status, 'stale');
      assert.equal((await complete({ ...right, attemptId: 'missing' }, 'forged')).body.status, 'stale');
      // Restart while both leases are outstanding; both original revisions remain valid.
      await restart();
      if (order === 'process-race') {
        const children = claims.map(() => fork(new URL('./graph-completion-process.js', import.meta.url), [], { stdio: ['ignore','ignore','inherit','ipc'] }));
        try {
          const results = children.map((child, i) => new Promise<string>((resolve, reject) => {
            let ready = false;
            const timer = setTimeout(() => reject(new Error('graph race timed out')), 20000);
            child.on('error', reject);
            child.on('message', value => {
              if (value === 'ready') { ready = true; }
              else { clearTimeout(timer); resolve(String(value)); }
              (child as any).ready = ready;
              if (value === 'ready' && children.every(c => (c as any).ready)) children.forEach(c => c.send('go'));
            });
            child.send({ settings, scope, completion: { ...claims[i], expectedRevision: '0', result: { status: 'completed', output: claims[i]!.operationId === 'left' ? 10 : 20 } } });
          }));
          assert.deepEqual(await Promise.all(results), ['committed','committed']);
          await Promise.all(children.map(child => child.connected ? once(child, 'exit') : Promise.resolve()));
        } finally { children.forEach(child => child.kill('SIGKILL')); }
      } else {
        const ordered = order === 'left-first' ? [left,right] : [right,left];
        for (const c of ordered) { assert.equal((await complete({ ...c, expectedRevision: '0' }, c.operationId === 'left' ? 10 : 20)).body.status, 'committed'); await restart(); }
      }
      const final = await claim(); assert.equal(final.operationId, 'last'); assert.deepEqual(final.input, { left: 10, right: 20 });
      await restart(); assert.equal((await complete(final, { total: 30 })).body.status, 'committed'); await restart();
      const view = (await call(`/runs/${runId}`)).body as RunView;
      assert.deepEqual(view, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: { total: 30 } });
      assert.equal((await complete(left, 'late')).body.status, 'stale');
      await transaction(database, scope, async client => {
        const events = (await client.query('SELECT payload FROM run_events WHERE run_id=$1 ORDER BY sequence', [runId])).rows.map(r => r.payload);
        for (const id of ['first','choose','both','left','right','last']) for (const kind of ['node.started','node.ended']) assert.equal(events.filter(e => e.kind === kind && e.nodeId === id).length, 1, `${kind} ${id}`);
      });
    }
    const mutable = { value: 7, go: false };
    const starting = startRun(database, scope, { ...base, idempotencyKey: 'snapshot', input: mutable });
    mutable.value = 99;
    const started = await starting; assert.equal(started.status, 201);
    const snapshotFirst = (await call('/worker/claim', {}, true)).body as ClaimedTask;
    assert.equal(snapshotFirst.input, 7);
    assert.equal((await call('/worker/complete', { ...snapshotFirst, output: 7 }, true)).body.status, 'committed');
    const snapshotLast = (await call('/worker/claim', {}, true)).body as ClaimedTask;
    assert.equal(snapshotLast.operationId, 'otherwise');
    assert.equal((await call('/worker/complete', { ...snapshotLast, output: 'snapshot' }, true)).body.status, 'committed');
    const alpha = await call('/definitions', { flowRef: 'alpha-input', definitionVersion: '1', definition: { apiVersion: 'v1.0', sequence: [{ id: 'a', type: 'functions.invoke', target: 'echo', input: { kind: 'literal', value: {} } }] } });
    assert.deepEqual(await call('/runs', { flowRef: 'alpha-input', definitionVersion: '1', compiledPlanHash: alpha.body.compiledPlanHash, idempotencyKey: 'input', input: {} }), { status: 400, body: { reason: 'invalid_request' } });
    // A transition which fails after queuing a sibling must persist no ready task.
    const bad = await call('/definitions', { flowRef: 'bad', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { nodes: [
      { id: 'p', type: 'parallel', branches: ['a','b'] }, task('a'), task('b', undefined, '${input.missing}'),
    ] } } });
    const failed = await call('/runs', { flowRef: 'bad', definitionVersion: '1', compiledPlanHash: bad.body.compiledPlanHash, idempotencyKey: 'failed' });
    assert.equal((await call(`/runs/${failed.body.runId}`)).body.error.nodeId, 'b');
    assert.equal((await call('/worker/claim', {}, true)).body, null);
    await transaction(database, scope, async client => { assert.equal((await client.query('SELECT * FROM tasks WHERE run_id=$1', [failed.body.runId])).rowCount, 0); });
    // Already claimed siblings become stale after the first failure; unclaimed siblings cannot be claimed.
    const failPublication = await call('/definitions', { flowRef: 'fail', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { nodes: [
      { id: 'p', type: 'parallel', branches: ['a','b','c'] }, task('a'), task('b'), task('c'),
    ] } } });
    await call('/runs', { flowRef: 'fail', definitionVersion: '1', compiledPlanHash: failPublication.body.compiledPlanHash, idempotencyKey: 'fail' });
    const a = (await call('/worker/claim', {}, true)).body, b = (await call('/worker/claim', {}, true)).body;
    assert.equal((await call('/worker/fail', { ...a, error: 'controlled failure' }, true)).body.status, 'committed');
    const before = await call(`/runs/${a.runId}`);
    assert.equal((await call('/worker/complete', { ...b, output: 'late' }, true)).body.status, 'stale');
    assert.deepEqual(await call(`/runs/${a.runId}`), before);
    assert.equal((await call('/worker/claim', {}, true)).body, null);
  } finally { await stop(); }
}
