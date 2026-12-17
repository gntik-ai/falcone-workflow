import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import type pg from 'pg';
import { compileDefinition, DefinitionError, getDefinition, publishDefinition } from '../src/definitions/index.js';
import { transaction } from '../src/persistence/index.js';

export async function definitionContract(pool: pg.Pool): Promise<void> {
  const base = resolve('../../packages/engine-api/contracts/engine-definition-v1');
  const oracle = await import(pathToFileURL(resolve(base, 'contract.mjs')).href);
  const f = JSON.parse(await readFile(resolve(base, 'fixtures.json'), 'utf8'));
  assert(oracle.valid('PublishRequest', f.request));
  assert(oracle.valid('GetRequest', f.get));
  assert.deepEqual(compileDefinition(f.scope, f.request), f.publication);
  const reordered = structuredClone(f.request);
  reordered.definition.sequence[0].input.value = { count: 1, message: 'hello' };
  assert.deepEqual(compileDefinition(f.scope, reordered), f.publication);
  for (const n of f.negative) {
    const result = await publishDefinition(pool, f.scope, n.request);
    assert.deepEqual(result.body, { reason: n.reason }, n.id);
    assert(oracle.valid('Refusal', result.body));
  }
  for (const type of ['parallel', 'approval', 'timer', 'sub-flow']) {
    const request = structuredClone(f.request); request.definition.sequence[0].type = type;
    assert.throws(() => compileDefinition(f.scope, request), (e: unknown) => e instanceof DefinitionError && e.reason === 'unsupported_node' && e.node === 'one');
    assert.equal((await publishDefinition(pool, f.scope, request)).status, 422);
  }
  await transaction(pool, f.scope, async c => assert.equal((await c.query('SELECT * FROM pinned_plans')).rowCount, 0));
  const results = await Promise.all([publishDefinition(pool, f.scope, f.request), publishDefinition(pool, f.scope, f.request)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
  for (const r of results) { assert.deepEqual(r.body, f.publication); assert(oracle.valid('Publication', r.body)); }
  assert.deepEqual(await getDefinition(pool, f.scope, f.get), { status: 200, body: f.publication });
  assert.equal((await publishDefinition(pool, { ...f.scope, actorSubject: 'another' }, f.request)).status, 200);
  const changed = structuredClone(f.request); changed.definition.sequence[0].target = 'changed';
  assert.equal((await publishDefinition(pool, f.scope, changed)).status, 409);
  for (const scope of [{ ...f.scope, tenantId: 'other' }, { ...f.scope, workspaceId: 'other' }])
    assert.deepEqual(await getDefinition(pool, scope, f.get), { status: 404, body: { reason: 'not_found' } });
  assert.equal((await publishDefinition(pool, {} as typeof f.scope, f.request)).status, 401);
  await transaction(pool, f.scope, async c => {
    assert.equal((await c.query('SELECT * FROM pinned_plans')).rowCount, 1);
    await assert.rejects(c.query('UPDATE pinned_plans SET plan=plan'), { code: '42501' });
  });
  await transaction(pool, f.scope, async c => assert.equal((await c.query('SELECT * FROM pinned_plans')).rowCount, 1));
  assert.equal((await pool.query('SELECT * FROM pinned_plans')).rowCount, 0);
}
