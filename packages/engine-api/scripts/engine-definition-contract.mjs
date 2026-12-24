import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Ajv } from 'ajv';
import { canonical, compile, digest, getOutcome, publicationOutcome, schema, valid } from '../contracts/engine-definition-v1/contract.mjs';
const root = new URL('../../../', import.meta.url);
const base = 'packages/engine-api/contracts/engine-definition-v1/';
const bytes = path => readFileSync(new URL(path, root));
const read = path => JSON.parse(bytes(path));
const hash = data => createHash('sha256').update(data).digest('hex');
const manifest = read(base + 'manifest.json');
assert.equal(hash(bytes(base + 'manifest.json')), 'ae35e989da8b4e05e1b6f146a77c118567be382f09c6c6d59f0295abf99316df');
function pins(m) {
  assert.equal(m.contract, 'ctr-engine-definition-api');
  assert.equal(m.version, 'v1');
  assert.deepEqual(Object.keys(m.files).sort(), ['README.md','contract.mjs','fixtures.json','schema.json'].map(p => base + p).sort());
  for (const [path, expected] of Object.entries(m.files)) assert.equal(hash(bytes(path)), expected, path);
}
pins(manifest);
const altered = structuredClone(manifest); altered.files[base + 'fixtures.json'] = '0'.repeat(64);
assert.throws(() => pins(altered));
const ajv = new Ajv({ strict: false }); ajv.addSchema(schema);
for (const name of Object.keys(schema.definitions)) ajv.compile({ $ref: `${schema.$id}#/definitions/${name}` });
const broken = structuredClone(schema); broken.definitions.Task.properties.input = { $ref: '#/definitions/Missing' };
assert.throws(() => new Ajv({ strict:false }).compile({ ...broken, $ref: '#/definitions/PublishRequest' }));
const f = read(base + 'fixtures.json');
assert.ok(valid('PublishRequest', f.request));
assert.ok(valid('Publication', f.publication));
assert.deepEqual(compile(f.scope, f.request), f.publication);
const record = { scope: f.scope, publication: f.publication };
assert.deepEqual(publicationOutcome(f.scope, f.request), {status:201,body:f.publication});
assert.deepEqual(publicationOutcome(f.scope, f.request, record), {status:200,body:f.publication});
const changed = structuredClone(f.request); changed.definition.sequence[0].target = 'changed-target';
assert.deepEqual(publicationOutcome(f.scope, changed, record), {status:409,body:{reason:'immutable_version_conflict'}});
assert.deepEqual(f.negative.map(c => c.id), ['missing-flow','untrusted-scope','wrong-version','unsupported-node','duplicate-id','first-previous','missing-target','empty-sequence','expression']);
for (const c of f.negative) {
  const result = compile(f.scope, c.request);
  assert.deepEqual(result, {reason:c.reason}, c.id);
  assert.ok(valid('Refusal', result));
  assert.equal(valid('Publication', result), false);
}
assert.deepEqual(compile({}, f.request), {reason:'identity_required'});
assert.deepEqual(getOutcome(f.scope,f.get,record), {status:200,body:f.publication});
for (const field of ['tenantId','workspaceId']) {
  const other = {...f.scope,[field]:'other'};
  assert.deepEqual(getOutcome(other,f.get,record), {status:404,body:{reason:'not_found'}});
  const published = compile(other,f.request);
  assert.notEqual(published.compiledPlanHash, f.publication.compiledPlanHash);
  assert.notEqual(published.definitionHash, f.publication.definitionHash);
  assert.deepEqual(publicationOutcome(other,f.request,record), {status:201,body:published});
}
assert.deepEqual(getOutcome(f.scope,{...f.get,compiledPlanHash:'sha256:'+'0'.repeat(64)},record), {status:404,body:{reason:'not_found'}});
assert.deepEqual(getOutcome(f.scope,{...f.get,flowRef:'other'},record), {status:404,body:{reason:'not_found'}});
assert.deepEqual(getOutcome(f.scope,f.get), {status:404,body:{reason:'not_found'}});
assert.equal(getOutcome({},f.get,record).status,401);
assert.equal(getOutcome(f.scope,{...f.get,compiledPlanHash:'bad'},record).status,400);
const corrupt = structuredClone(record); corrupt.publication.plan.nodes[0].target = 'tampered';
assert.throws(()=>getOutcome(f.scope,f.get,corrupt), /Corrupt/);
assert.throws(()=>publicationOutcome(f.scope,f.request,corrupt), /Corrupt/);
const reorder = value => Array.isArray(value) ? value.map(reorder) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k,v])=>[k,reorder(v)])) : value;
assert.deepEqual(compile(f.scope,reorder(f.request)),f.publication);
assert.deepEqual(compile({...f.scope,actorSubject:'another'},f.request),f.publication);
for (const mutate of [r=>r.definitionVersion='2',r=>r.flowRef='other',r=>r.definition.sequence[0].input.value.message='changed',r=>r.definition.sequence[1].input={kind:'literal',value:null},r=>r.definition.sequence[1].target='other']) {
  const r=structuredClone(f.request); mutate(r);
  const p=compile(f.scope,r);
  assert.ok(valid('Publication',p));
  assert.notEqual(p.definitionHash,f.publication.definitionHash);
  assert.notEqual(p.compiledPlanHash,f.publication.compiledPlanHash);
}
assert.deepEqual(f.publication.plan.nodes.map(n=>n.target),['echo-v1','archive-v2']);
assert.deepEqual(f.publication.plan.nodes.map(n=>n.input),f.request.definition.sequence.map(n=>n.input));
assert.deepEqual(f.publication.plan.nodes.map(n=>n.dependencies),[[],['one']]);
assert.equal(canonical({z:0,a:[null,true,'é']}), '{"a":[null,true,"é"],"z":0}');
assert.equal(digest({a:1}), 'sha256:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862');
assert.throws(()=>canonical(NaN));
// Use the pinned run schema offline to prove the shared start identity fields.
const runSchema=read('packages/engine-api/contracts/engine-run-v1/schema.json');
const runAjv=new Ajv({strict:false,validateFormats:false}); runAjv.addSchema(runSchema);
assert.ok(runAjv.validate({$ref:runSchema.$id+'#/definitions/StartRunRequest'}, {flowRef:f.publication.flowRef,definitionVersion:f.publication.definitionVersion,compiledPlanHash:f.publication.compiledPlanHash,idempotencyKey:'publication-proof'}));
console.log('ctr-engine-definition-api v1: offline schemas, independent fixtures, scoped identity, immutable replay and pins passed');
// Additive graph publication and named negative controls; alpha fixtures above are unchanged.
const graphRequest = { flowRef: 'beta', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { nodes: [
  { id: 'both', type: 'parallel', branches: ['a','b'] },
  { id: 'a', type: 'task', taskType: 'functions.invoke', input: { actionId: 'echo', params: '${input.value}' } },
  { id: 'b', type: 'task', taskType: 'functions.invoke', input: { actionId: 'echo', params: '${nodes.a.output}' } },
] } } };
const graphPublication = compile(f.scope, graphRequest);
assert.ok(valid('PublishRequest',graphRequest)); assert.ok(valid('Publication',graphPublication));
assert.equal(graphPublication.plan.interpreterVersion,'beta-graph-v1');
assert.deepEqual(getOutcome(f.scope,{flowRef:'beta',compiledPlanHash:graphPublication.compiledPlanHash},{scope:f.scope,publication:graphPublication}).body,graphPublication);
for (const mutate of [r=>r.definition.graph.nodes[1].retryPolicy={},r=>r.definition.graph.nodes[1].input.params='${1 + }',r=>r.definition.graph.nodes[1].next='missing',r=>r.definition.graph.nodes[1].next='a']) {
  const r=structuredClone(graphRequest); mutate(r);
  assert.deepEqual(compile(f.scope,r),{reason:'unsupported_node',node:'a'});
}
assert.ok(valid('Refusal',{reason:'unsupported_node',node:'a'}));
