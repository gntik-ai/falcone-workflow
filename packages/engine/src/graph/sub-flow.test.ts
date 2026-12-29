import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret, validateGraph } from './index.js';
import type { GraphPlan, Node } from './types.js';

const pinned = { flowRef: 'leaf', definitionVersion: '1', compiledPlanHash: `sha256:${'a'.repeat(64)}` };
const step = { id: 'child', type: 'sub-flow', ...pinned, input: { n: '${input.n}' } } as Node;

test('publication accepts only a fully pinned sub-flow node, alone or as a map body', () => {
  const map = (body: unknown) => ({ id: 'each', type: 'map', collection: '[1]', maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body });
  assert.doesNotThrow(() => validateGraph({ nodes: [step] }));
  assert.doesNotThrow(() => validateGraph({ nodes: [map(step)] }));
  for (const change of [{ flowRef: '' }, { definitionVersion: undefined }, { compiledPlanHash: 'latest' }, { input: 'text' }, { workspaceId: 'other' }, { retryPolicy: {} }, { input: { x: '${' } }])
    assert.throws(() => validateGraph({ nodes: [{ ...step, ...change }] }), /unsupported_node/, JSON.stringify(change));
  assert.throws(() => validateGraph({ nodes: [map({ ...step, next: 'x' })] }), /unsupported_node/);
  assert.throws(() => validateGraph({ nodes: [step], onFailure: { ...step, id: 'handler' } }), /unsupported_node/);
});

test('a sub-flow step only waits: no task, its input fixed, the child result is its output', () => {
  const plan: GraphPlan = { interpreterVersion: 'beta-graph-v1', graph: { nodes: [step] } };
  const started = interpret(plan, undefined, { kind: 'start', input: { n: 2 }, now: 10 });
  assert.deepEqual(started.commands.map(c => c.kind === 'timer' && c.payload.kind), ['child']);
  assert.deepEqual(started.state.activations.child!.child, { ...pinned, input: { n: 2 } });
  assert.equal(started.state.activations.child!.phase, 'subflow');
  const done = interpret(plan, started.state, { kind: 'completed', nodeId: 'child', output: { ok: true }, now: 20 });
  assert.equal(done.state.status, 'succeeded'); assert.deepEqual(done.state.output, { ok: true });
  const broken = interpret(plan, started.state, { kind: 'failed', nodeId: 'child', error: { code: 'SUB_FLOW_FAILED', childCode: 'X' }, now: 20 });
  assert.deepEqual(broken.state.error, { code: 'SUB_FLOW_FAILED', childCode: 'X', nodeId: 'child' });
});
