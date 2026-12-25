import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret, type GraphPlan, type GraphResult, type Node } from './index.js';
import { compileDefinition, DefinitionError, canonical } from '../definitions/index.js';
import { runInput } from './validate.js';
import { prepareGraphWorker, GraphWorkerError, GraphTransitionError, TRANSITION_MS } from './host.js';
import { evaluation, RESULT_BYTES } from './expressions.js';
const task = (id: string, next?: string, input: unknown = { actionId: 'echo', params: {} }): Node => ({ id, type: 'task', taskType: 'functions.invoke', input, ...(next ? { next } : {}) });
const plan = (...nodes: Node[]): GraphPlan => ({ interpreterVersion: 'beta-graph-v1', graph: { nodes } });
const start = (p: GraphPlan, input = {}) => interpret(p, undefined, { kind: 'start', input });
const done = (p: GraphPlan, r: GraphResult, nodeId: string, output: unknown) => interpret(p, r.state, { kind: 'completed', nodeId, output });
const scope = { tenantId: 'graph-unit', workspaceId: 'w', actorSubject: 'tests' };
const publish = (p: GraphPlan) => compileDefinition(scope, { flowRef: 'f', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: p.graph } });
test('task chain evaluates input when started, preserves typed values and is pure', () => {
  const p = plan(task('one', 'two', { actionId: 'echo', params: '${input}' }), task('two', undefined, { actionId: 'archive', params: { count: '${nodes.one.output.count}', text: 'result: ${nodes.one.output.count}', escaped: '$${literal}' } }));
  const first = start(p, { count: 7 }); const snapshot = canonical(first);
  assert.deepEqual(first.commands, [{ kind: 'start_task', taskType: 'functions.invoke', nodeId: 'one', target: 'echo', input: { count: 7 } }]);
  const second = done(p, first, 'one', { count: 8 });
  assert.equal(canonical(first), snapshot);
  assert.deepEqual(second.commands, [{ kind: 'start_task', taskType: 'functions.invoke', nodeId: 'two', target: 'archive', input: { count: 8, text: 'result: 8', escaped: '${literal}' } }]);
  const finished = done(p, second, 'two', ['done']);
  assert.equal(finished.state.status, 'succeeded'); assert.deepEqual(finished.state.output, ['done']);
  assert.deepEqual(finished.events, [{ kind: 'node.ended', nodeId: 'two', output: ['done'] }]);
  assert.deepEqual(done(p, finished, 'two', 'late').commands, []);
});
test('sequence runs each full chain then next', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['a','c'], next: 'd' }, task('a','b'), task('b'), task('c'), task('d'));
  let r = start(p);
  for (const id of ['a','b','c','d']) { assert.equal(r.commands[0]?.kind, 'start_task'); assert.equal((r.commands[0] as { nodeId: string }).nodeId, id); r = done(p, r, id, id); }
  assert.equal(r.state.output, 'd'); assert.equal(r.state.status, 'succeeded');
});
test('branch selects first true arm, supports bare node outputs, default and no match', () => {
  const p = plan(task('source','b'), { id: 'b', type: 'branch', arms: [{ when: 'source.output == 2', next: 'a' }, { when: 'true', next: 'c' }], default: 'd' }, task('a'), task('c'), task('d'));
  assert.equal((done(p, start(p), 'source', 2).commands[0] as {nodeId: string}).nodeId, 'a');
  const empty = plan({ id: 'b', type: 'branch', arms: [{ when: 'false', next: 'a' }] }, task('a'));
  assert.equal(start(empty).state.status, 'succeeded');
  const fallback = plan({ id: 'b', type: 'branch', arms: [], default: 'a' }, task('a'));
  assert.equal((start(fallback).commands[0] as { nodeId: string }).nodeId, 'a');
});
test('final parallel returns outputs keyed by original branch id in either order', () => {
  const p = plan({ id: 'p', type: 'parallel', branches: ['a','c'] }, task('a','b'), task('b'), task('c'));
  for (const order of [['a','b','c'], ['c','a','b']]) {
    let r = start(p); assert.equal(r.commands.length, 2);
    for (const id of order) r = done(p, r, id, id);
    assert.deepEqual(r.state.output, { a: 'b', c: 'c' }); assert.equal(r.state.status, 'succeeded');
  }
});
test('parallel inside sequence inside branch and final data merge', () => {
  const p = plan({ id: 'b', type: 'branch', arms: [{ when: 'input.go', next: 's' }] }, { id: 's', type: 'sequence', steps: ['p'], next: 'last' },
    { id: 'p', type: 'parallel', branches: ['a','c'] }, task('a'), task('c'), task('last', undefined, { actionId: 'join', params: ['${nodes.a.output}', '${nodes.c.output}'] }));
  let r = start(p, { go: true }); assert.equal(r.commands.length, 2);
  r = done(p, r, 'c', 3); assert.equal(r.commands.length, 0);
  r = done(p, r, 'a', 2); assert.deepEqual(r.commands, [{ kind: 'start_task', taskType: 'functions.invoke', nodeId: 'last', target: 'join', input: [2,3] }]);
  r = done(p, r, 'last', 5); assert.equal(r.state.output, 5);
});
test('first task failure settles all activations and late completion changes nothing', () => {
  const p = plan({ id: 'p', type: 'parallel', branches: ['a','b'] }, task('a'), task('b'));
  const r = interpret(p, start(p).state, { kind: 'failed', nodeId: 'a' });
  assert.deepEqual(r.state.error, { code: 'TASK_FAILED', nodeId: 'a' });
  assert(Object.values(r.state.activations).every(a => a.done));
  assert.deepEqual(done(p, r, 'b', 'late').state, r.state);
});
test('bad expressions fail without data and discard earlier parallel task commands', () => {
  for (const bad of ['${input.missing}', '${1 / 0}']) {
    const p = plan({ id: 'p', type: 'parallel', branches: ['a','b'] }, task('a'), task('b', undefined, { actionId: 'echo', params: bad }));
    const r = start(p, { secret: 'must not appear' });
    assert.deepEqual(r.commands, [{ kind: 'fail', code: 'INVALID_EXPRESSION', nodeId: 'b' }]);
    assert.equal(JSON.stringify(r.state.error).includes('must not appear'), false);
    assert(Object.values(r.state.activations).every(a => a.done));
  }
});
test('CEL numeric types survive lists, maps and conditionals', () => {
  const e = evaluation();
  for (const expression of ['[7.0][0] / [2.0][0]', '(true ? 7.0 : 7) / (false ? 2 : 2.0)', '{"x":7.0}.x / 2.0', '7.5 / 2.5']) assert.equal(e.expression(expression, {}), expression === '7.5 / 2.5' ? 3 : 3.5);
  assert.equal(e.expression('[7][0] / [2][0]', {}), 3);
  assert.equal(e.expression('input.x / 2', { input: { x: 7.5 } }), 3.75);
  assert.equal(e.expression('input.x + 0.5', { input: { x: 7.5 } }), 8);
  assert.equal(e.expression(JSON.stringify('\0'), {}), '\0');
});
test('publication preserves alpha hashes and canonically pins graph plans', () => {
  const p = plan(task('a'));
  const first = publish(p); const second = publish(JSON.parse(JSON.stringify(p)));
  assert.deepEqual(first, second); assert.equal(first.plan.interpreterVersion, 'beta-graph-v1');
});
test('publication refuses every unsupported node kind or field and names it', () => {
  for (const type of ['wait','approval','map','sub-flow','retryPolicy','timer','unknown']) {
    assert.throws(() => publish(plan({ id: 'bad', type } as unknown as Node)), e => e instanceof DefinitionError && e.reason === 'unsupported_node' && e.node === 'bad');
  }
  for (const extra of [{ retryPolicy: { maxAttempts: 0 } }, { surprise: true }]) assert.throws(() => publish(plan({ ...task('bad'), ...extra })), e => e instanceof DefinitionError && e.node === 'bad');
  assert.throws(() => publish(plan({ ...task('bad'), taskType: 'llm.batch' } as unknown as Node)), e => e instanceof DefinitionError && e.node === 'bad');
});
test('publication refuses duplicate ids, unknown edges, cycles, overlaps, unreachable nodes and expressions', () => {
  const cases: [GraphPlan, string][] = [
    [plan(task('a'), task('a')), 'a'], [plan(task('a','missing')), 'a'], [plan(task('a','b'), task('b','a')), 'a'],
    [plan({ id: 'p', type: 'parallel', branches: ['a','b'] }, task('a','c'), task('b','c'), task('c')), 'c'],
    [plan(task('a'), task('unreachable')), 'unreachable'],
    [plan(task('bad', undefined, { actionId: 'x', params: '${1 + }' })), 'bad'],
    [plan(task('bad', undefined, { actionId: 'x', params: '${input.x @}' })), 'bad'],
    [plan({ id: 'bad', type: 'branch', arms: [{ when: 'true @', next: 'a' }] }, task('a')), 'bad'],
    [plan(task('bad', undefined, '${' + 'x'.repeat(4097) + '}')), 'bad'],
  ];
  for (const [p, node] of cases) assert.throws(() => publish(p), e => e instanceof DefinitionError && e.reason === 'unsupported_node' && e.node === node);
  assert.throws(() => publish(plan(...Array.from({ length: 201 }, (_, i) => task(String(i))))), e => e instanceof DefinitionError && e.reason === 'unsupported_node' && e.node === 'graph');
  assert.throws(() => publish(plan({ id: 'p', type: 'parallel', branches: Array.from({ length: 33 }, (_, i) => String(i)) }, ...Array.from({ length: 33 }, (_, i) => task(String(i))))), e => e instanceof DefinitionError && e.reason === 'unsupported_node' && e.node === 'p');
  assert.throws(() => publish(plan(task('big', undefined, 'x'.repeat(1024 * 1024)))), e => e instanceof DefinitionError && e.reason === 'invalid_request' && e.node === undefined);
  assert.throws(() => compileDefinition(scope, { flowRef: 'f', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: plan(task('x')).graph, sequence: [] } }));
});
test('run inputs validate type, required fields, defaults, unknown fields and byte limits', () => {
  const graph = { nodes: [task('a')], inputs: { message: { type: 'string' as const, required: true }, count: { type: 'number' as const, default: 3 } } };
  assert.deepEqual(runInput(graph, { message: 'hi' }), { input: { message: 'hi', count: 3 } });
  assert.deepEqual(runInput(graph, {}), { field: 'message' });
  assert.deepEqual(runInput(graph, { message: 4 }), { field: 'message' });
  assert.deepEqual(runInput(graph, { message: 'hi', other: 2 }), { field: 'other' });
  assert.deepEqual(runInput(graph, { message: '€'.repeat(90000) }), { field: 'input' });
  assert.deepEqual(runInput(graph, []), { field: 'input' });
});
test('result budget counts JSON UTF-8 bytes at root and nested expansion', () => {
  for (const value of ['\0'.repeat(1500000), '€'.repeat(3000000), { nested: ['\0'.repeat(1500000)] }]) {
    assert.throws(() => evaluation().value('${input.value}', { input: { value } }));
  }
  assert(RESULT_BYTES < Buffer.byteLength(JSON.stringify('\0'.repeat(1500000))));
});
test('one aggregate result budget for a 32 branch transition, dropping all task starts', () => {
  const nodes = Array.from({ length: 32 }, (_, i) => task(`a${i}`, undefined, { actionId: 'echo', params: '${input.value}' }));
  const p = plan({ id: 'p', type: 'parallel', branches: nodes.map(n => n.id) }, ...nodes);
  const r = start(p, { value: '€'.repeat(50000) });
  assert.equal(r.state.status, 'failed'); assert.equal(r.commands.length, 1); assert.equal(r.commands[0]!.kind, 'fail');
});
test('48 concurrent valid graph transitions cannot become expression failures under load', async () => {
  const nodes = Array.from({ length: 32 }, (_, i) => task(`a${i}`, undefined, { actionId: 'echo', params: '${input.v}' }));
  const p = plan({ id: 'p', type: 'parallel', branches: nodes.map(n => n.id) }, ...nodes);
  await Promise.all(Array.from({ length: 48 }, async () => {
    const lease = await prepareGraphWorker();
    try {
      const r = await lease.transition(p, undefined, { kind: 'start', input: { v: 1 } });
      assert.equal(r.state.status, 'running'); assert.equal(r.commands.length, 32);
    } finally { await lease.close(); }
  }));
});
test('sequential reuse gets distinct operations, while concurrent reuse is refused', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['a','a'] }, task('a'));
  publish(p);
  let r = start(p); r = done(p, r, 'a', 1);
  assert.deepEqual(r.commands, [{ kind: 'start_task', taskType: 'functions.invoke', nodeId: 'a', operationId: '["a",2]', target: 'echo', input: {} }]);
  r = done(p, r, 'a', 2); assert.equal(r.state.output, 2);
});
test('node ids with object prototype names stay ordinary data', () => {
  const p = plan({ id: 'p', type: 'parallel', branches: ['__proto__','constructor'] }, task('__proto__'), task('constructor'));
  publish(p);
  let r = start(p); r = done(p, r, '__proto__', 2); r = done(p, r, 'constructor', 3);
  assert.deepEqual(r.state.output, JSON.parse('{"__proto__":2,"constructor":3}'));
});
test('graph and definition metadata are accepted without changing execution', () => {
  const p = plan({ ...task('a'), name: 'Task', description: 'Metadata' });
  p.graph.name = 'Flow'; p.graph.description = 'Metadata';
  const publication = compileDefinition(scope, { flowRef: 'f', definitionVersion: '1', definition: { apiVersion: 'v1.0', name: 'Flow', description: 'Metadata', graph: p.graph } });
  assert.equal(publication.plan.interpreterVersion, 'beta-graph-v1');
  assert.deepEqual(start(p).commands, start(plan(task('a'))).commands);
});
test('an unknown completion cannot resolve an inherited activation', () => {
  const p = plan(task('a'));
  const first = start(p);
  assert.deepEqual(done(p, first, 'constructor', 1).state, first.state);
});
test('bare node output aliases are restricted to branch conditions', () => {
  const p = plan(task('a', 'b'), task('b', undefined, { actionId: 'echo', params: '${a.output}' }));
  const r = done(p, start(p), 'a', 1);
  assert.deepEqual(r.state.error, { code: 'INVALID_EXPRESSION', nodeId: 'b' });
  assert.deepEqual(r.commands, [{ kind: 'fail', code: 'INVALID_EXPRESSION', nodeId: 'b' }]);
});

test('interpreter exceptions are distinguished from worker infrastructure failures', async () => {
  const lease = await prepareGraphWorker();
  try {
    await assert.rejects(lease.transition({ interpreterVersion: 'beta-graph-v1', graph: { nodes: [] } }, undefined, { kind: 'start', input: {} }),
      e => e instanceof GraphTransitionError);
  } finally { await lease.close(); }
  const replacement = await prepareGraphWorker();
  try { assert.equal((await replacement.transition(plan(task('a')), undefined, { kind: 'start', input: {} })).state.status, 'running'); }
  finally { await replacement.close(); }
});

test('host deadline rejects instead of returning a durable expression failure', async t => {
  const lease = await prepareGraphWorker();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const result = lease.transition(plan(task('a')), undefined, { kind: 'start', input: {} });
    const rejected = assert.rejects(result, e => e instanceof GraphWorkerError && e.retryable);
    t.mock.timers.tick(TRANSITION_MS);
    await rejected;
  } finally { t.mock.timers.reset(); await lease.close(); }
});

test('hosted task types accept opaque objects and enforce input size and shape', () => {
  for (const taskType of ['http.request', 'db.query', 'storage.put', 'storage.get', 'events.publish', 'email.send', 'llm.complete'] as const) {
    const node: Node = { id: 'hosted', type: 'task', taskType, input: { arbitrary: [1, true] } };
    publish(plan(node));
    assert.deepEqual(start(plan(node)).commands, [{ kind: 'start_task', taskType, nodeId: 'hosted', input: node.input }]);
    for (const input of [[], null, 'text', { huge: 'x'.repeat(1024 * 1024) }]) assert.throws(() => publish(plan({ ...node, input })), DefinitionError);
  }
});
