import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret, validateGraph, type Graph, type GraphEvent, type GraphPlan, type GraphResult, type Node } from './index.js';
import { compileDefinition } from '../definitions/index.js';

const task = (id: string, extra: object = {}): Extract<Node, {type: 'task'}> => ({ id, type: 'task', taskType: 'http.request', ...extra });
const to = (next: string) => ({ onError: { next } });
const plan = (graph: Graph): GraphPlan => ({ interpreterVersion: 'beta-graph-v1', graph: validateGraph(graph) });
const start = (p: GraphPlan) => interpret(p, undefined, { kind: 'start', input: {}, now: 1000 });
const step = (p: GraphPlan, r: GraphResult, event: GraphEvent) => interpret(p, r.state, { ...event, now: 2000 });
const tasks = (r: GraphResult) => r.commands.flatMap(c => c.kind === 'start_task' ? [c.nodeId] : []);

test('the edge is validated like next', () => {
  const refused = (graph: unknown, node: string) => assert.throws(() => validateGraph(graph), (e: { node?: string }) => e.node === node);
  refused({ nodes: [task('a', to('missing'))] }, 'a');
  refused({ nodes: [task('a', { next: 'b' }), task('b', to('a'))] }, 'a');
  for (const onError of [{}, { next: '' }, { next: 'b', code: 'X' }, 'b', null]) refused({ nodes: [task('a', { onError }), task('b')] }, 'a');
  refused({ nodes: [task('a')], onFailure: task('h', to('a')) }, 'onFailure');
  refused({ nodes: [{ id: 'm', type: 'map', collection: '[]', maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: task('i', to('t')) }, task('t')] }, 'm');
  for (const node of [{ id: 'a', type: 'wait', duration: 'PT1S' }, { id: 'a', type: 'sequence', steps: ['b'] }, { id: 'a', type: 'parallel', branches: ['b'] }, { id: 'a', type: 'branch', arms: [] }])
    refused({ nodes: [{ ...node, ...to('b') }, task('b')] }, 'a');
  // Concurrent branches may not both lead to one node through their error edges.
  refused({ nodes: [{ id: 'p', type: 'parallel', branches: ['a', 'b'] }, task('a', to('t')), task('b', to('t')), task('t')] }, 't');
  // The target alone makes a node reachable, and may be the same as next.
  validateGraph({ nodes: [task('a', to('t')), task('t')] });
  validateGraph({ nodes: [task('a', { next: 't', ...to('t') }), task('t')] });
});

test('definitions without the field keep their plan hash', () => {
  const published = compileDefinition({ tenantId: 't', workspaceId: 'w', actorSubject: 'a' }, { flowRef: 'f', definitionVersion: '1',
    definition: { apiVersion: 'v1.0', graph: { nodes: [task('a', { next: 'b' }), task('b')] } } });
  assert.equal(published.compiledPlanHash, 'sha256:adcc4ac82eee1ddd2dbf523cea5c396202c3414df14cc689b7e968f7b76af51e');
});

test('a caught step carries code and node only, and the run can succeed', () => {
  const p = plan({ nodes: [task('a', { next: 'after', ...to('tell') }), task('after'), task('tell', { input: { nodes: '${nodes}' } })] });
  const r = step(p, start(p), { kind: 'failed', nodeId: 'a', error: { code: 'BROKEN', reason: 'text' } });
  assert.deepEqual(tasks(r), ['tell']);
  assert.deepEqual(r.commands.find(c => c.kind === 'start_task')?.input, { nodes: { a: { error: { code: 'BROKEN', nodeId: 'a' } } } });
  const end = step(p, r, { kind: 'completed', nodeId: 'tell', output: 'told' });
  assert.equal(end.state.status, 'succeeded'); assert.equal(end.state.output, 'told');
});

test('a map failing while it is still dispatching starts none of its items', () => {
  const p = plan({ nodes: [{ id: 'm', type: 'map', collection: '["ok", "bad", "ok"]', maxItems: 3, maxConcurrency: 3, failurePolicy: { mode: 'fail-fast' },
    body: task('i', { input: { v: '${item == "ok" ? item : input.missing}' }, retryPolicy: { timeouts: { scheduleToClose: 'PT1M' } } }), ...to('t') }, task('t')] });
  const r = start(p);
  assert.deepEqual(tasks(r), ['t']);
  assert.equal(r.commands.filter(c => c.kind === 'timer').length, 0);
  assert.equal(r.state.abandoned?.length, 2);
  assert.deepEqual(r.state.nodes.m, { error: { code: 'INVALID_EXPRESSION', nodeId: 'm', index: 1 } });
});

test('an expression result over budget does not poison the error path', () => {
  const p = plan({ nodes: [task('a', { input: { v: '${input.big + input.big}' }, ...to('t') }), task('t')] });
  const r = interpret(p, undefined, { kind: 'start', input: { big: 'x'.repeat(5 * 1024 * 1024) }, now: 1000 });
  assert.deepEqual(tasks(r), ['t']);
});

test('a refused result takes back all it charged', () => {
  const input = { big: 'x'.repeat(131071) };
  const fields = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`f${i}`, '${input.big + input.big}']));
  const whole = '${[' + Array(30).fill('input.big + input.big').join(', ') + ']}';
  const map = (collection: string) => ({ id: 'a', type: 'map' as const, collection, maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' as const }, body: task('i'), ...to('t') });
  const text = '${' + Array(30).fill('input.big + input.big').join(' + ') + '}';
  // The error path needs more than any of the refused results would have left over.
  const handler = task('t', { input: Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`f${i}`, '${input.big + input.big}'])) });
  for (const [node, code] of [
    [task('a', { input: fields, ...to('t') }), 'INVALID_EXPRESSION'],
    [task('a', { input: { v: whole }, ...to('t') }), 'INVALID_EXPRESSION'],
    [map(whole), 'MAP_MAX_ITEMS_EXCEEDED'],
    [map(text), 'MAP_COLLECTION_NOT_LIST'],
  ] as const) {
    const r = interpret(plan({ nodes: [node, handler] }), undefined, { kind: 'start', input, now: 1000 });
    assert.deepEqual(tasks(r), ['t']);
    assert.equal(r.state.nodes.a!.error!.code, code);
  }
});
