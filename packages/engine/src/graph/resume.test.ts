import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interpret, type GraphPlan, type GraphResult, type Node } from './index.js';
import { continuation } from './resume.js';

const task = (id: string, next?: string, params: unknown = {}): Node => ({
  id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'echo', params }, ...(next ? { next } : {}),
});
const plan = (...nodes: Node[]): GraphPlan => ({ interpreterVersion: 'beta-graph-v1', graph: { nodes } });
const start = (p: GraphPlan) => interpret(p, undefined, { kind: 'start', input: {}, now: 100 });
const done = (p: GraphPlan, r: GraphResult, nodeId: string, output: unknown = nodeId) =>
  interpret(p, r.state, { kind: 'completed', nodeId, output, now: 200 });
const fail = (p: GraphPlan, r: GraphResult, nodeId: string) =>
  interpret(p, r.state, { kind: 'failed', nodeId, error: { code: 'DEFINITIVE_FAILURE', retryable: false }, now: 300 });
const resume = (p: GraphPlan, r: GraphResult) => {
  const before = structuredClone(r.state);
  const prepared = continuation(p, r.state);
  assert.ok(prepared);
  const result = interpret(p, prepared.state, { kind: 'resume', containers: prepared.containers, resumedFrom: prepared.resumedFrom, now: 1_000 });
  assert.deepEqual(r.state, before, 'continuation must never modify the source graph');
  return result;
};
const dispatched = (r: GraphResult) => r.commands.flatMap(command => command.kind === 'start_task' ? [command.nodeId] : []);
const map = (extra: Partial<Extract<Node, {type: 'map'}>> = {}): Node => ({
  id: 'm', type: 'map', collection: '[1,2,3]', maxItems: 3, maxConcurrency: 2,
  failurePolicy: { mode: 'fail-fast' }, body: task('body') as Extract<Node, {type: 'task'}>, ...extra,
});
const item = (index: number) => JSON.stringify(['map', 'm', index]);

test('continuation retries the first, middle or last failed task without replaying completed tasks', () => {
  for (const failed of ['a', 'b', 'c']) {
    const p = plan(task('a', 'b'), task('b', 'c'), task('c'));
    let r = start(p);
    for (const id of ['a', 'b', 'c']) {
      if (id === failed) { r = fail(p, r, id); break; }
      r = done(p, r, id);
    }
    r = resume(p, r);
    assert.deepEqual(dispatched(r), [failed]);
    for (const id of ['a', 'b', 'c'].slice(['a', 'b', 'c'].indexOf(failed))) r = done(p, r, id);
    assert.equal(r.state.status, 'succeeded');
    for (const id of ['a', 'b', 'c'].slice(0, ['a', 'b', 'c'].indexOf(failed))) assert.equal(r.state.activations[id]!.reused, true);
  }
});

test('a continuation can fail and continue again with fresh operations and attempt one', () => {
  const p = plan(task('a', 'b'), task('b'));
  let r = fail(p, done(p, start(p), 'a', 'A'), 'b');
  r = resume(p, r);
  const firstOperation = r.state.activations.b!.operationId;
  r = resume(p, fail(p, r, 'b'));
  assert.notEqual(r.state.activations.b!.operationId, firstOperation);
  assert.equal(r.state.activations.b!.attempt, 1);
  assert.equal(r.state.nodes.a!.output, 'A');
  assert.equal(done(p, r, 'b').state.status, 'succeeded');
});

test('a parallel in a sequence preserves a previous output until its new visit completes', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['c', 'p'] },
    { id: 'p', type: 'parallel', branches: ['b', 'c'] },
    task('b', undefined, '${nodes.c.output.v}'), task('c'));
  let r = done(p, start(p), 'c', { v: 42 });
  r = resume(p, fail(p, r, 'b'));
  assert.deepEqual(dispatched(r), ['c', 'b']);
  const b = r.commands.find(command => command.kind === 'start_task' && command.nodeId === 'b');
  assert.equal(b?.kind === 'start_task' && b.input, 42);
  r = done(p, done(p, r, 'b'), 'c', { v: 99 });
  assert.equal(r.state.status, 'succeeded');
});

test('finished parallel branches and selected branch arms remain closed', () => {
  const p = plan({ id: 'branch', type: 'branch', arms: [{ when: 'true', next: 'p' }] },
    { id: 'p', type: 'parallel', branches: ['a', 'b'] }, task('a'), task('b'));
  let r = resume(p, fail(p, done(p, start(p), 'a', 'A'), 'b'));
  assert.deepEqual(dispatched(r), ['b']);
  assert.deepEqual(r.events.filter(e => e.kind === 'node.started').map(e => e.nodeId), ['branch', 'p', 'b']);
  r = done(p, r, 'b', 'B');
  assert.deepEqual(r.state.output, { a: 'A', b: 'B' });
});

test('parallel branches not visited before a synchronous failure remain part of the current visit', () => {
  const p = plan({ id: 'p', type: 'parallel', branches: ['a', 'b'] },
    task('a', undefined, '${nodes.source.output}'), task('b'));
  const failed = start(p);
  assert.equal(failed.state.status, 'failed');
  assert.equal(failed.state.activations.b, undefined);
  // Supply an earlier output to isolate reopening of a never-started branch.
  failed.state.nodes.source = { output: 'available' };
  let r = resume(p, failed);
  assert.deepEqual(dispatched(r), ['a', 'b']);
  r = done(p, done(p, r, 'a'), 'b');
  assert.equal(r.state.status, 'succeeded');
});

test('caught failures keep their error and their error path on continuation', () => {
  const p = plan(task('pre', 'a'), { ...task('a'), onError: { next: 'b' } } as Node, task('b'));
  let r = done(p, start(p), 'pre', 'PRE');
  r = fail(p, fail(p, r, 'a'), 'b');
  r = resume(p, r);
  assert.deepEqual(dispatched(r), ['b']);
  assert.equal(r.state.activations.a!.reused, true);
  assert.deepEqual(r.state.nodes.a, { error: { code: 'DEFINITIVE_FAILURE', nodeId: 'a' } });
  assert.equal(done(p, r, 'b').state.status, 'succeeded');
});

test('finished approval output is copied whole and completed waits are not started again', () => {
  const p = plan({ id: 'approval', type: 'approval', next: 'wait' }, { id: 'wait', type: 'wait', duration: 'PT1S', next: 'a' }, task('a'));
  const decision = { approved: true, values: { futureField: ['kept'] }, decidedAt: '2027-01-01T00:00:00Z' };
  let r = done(p, start(p), 'approval', decision);
  const activation = r.state.activations.wait!;
  r = interpret(p, r.state, { kind: 'timer', nodeId: 'wait', operationId: activation.operationId!, timerKind: 'wait', now: 2_000 });
  r = resume(p, fail(p, r, 'a'));
  assert.deepEqual(dispatched(r), ['a']);
  assert.deepEqual(r.state.activations.approval!.output, decision);
  assert.equal(r.commands.some(command => command.kind === 'timer'), false);
  assert.equal(done(p, r, 'a').state.status, 'succeeded');
});

test('map continuation retains finished item positions, pumps once and respects concurrency', () => {
  const p = plan(map());
  let r = done(p, start(p), item(0), 'zero');
  r = resume(p, fail(p, r, item(1)));
  assert.deepEqual(dispatched(r), [item(1), item(2)]);
  assert.deepEqual(r.state.activations.m!.map!.items, ['zero']);
  assert.deepEqual(r.state.reusedMapItems, [item(0)]);
  r = done(p, done(p, r, item(2), 'two'), item(1), 'one');
  assert.deepEqual(r.state.output, { items: ['zero', 'one', 'two'] });
  assert.equal(r.state.status, 'succeeded');
});

test('an oversized map result is retried rather than reused', () => {
  const p = plan(map());
  let r = done(p, start(p), item(0), 'x'.repeat(600 * 1024));
  r = done(p, r, item(1), 'y'.repeat(600 * 1024));
  assert.equal(r.state.error?.code, 'MAP_RESULT_TOO_LARGE');
  r = resume(p, r);
  assert.deepEqual(dispatched(r), [item(1), item(2)]);
  r = done(p, done(p, r, item(1), 'small'), item(2), 'two');
  assert.equal(r.state.status, 'succeeded');
});

test('a closed caught map never restarts its failed or dropped items', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['m', 'last'] }, map({ onError: { next: 'recover' } }), task('recover'), task('last'));
  let r = fail(p, start(p), item(0));
  r = done(p, r, 'recover');
  r = resume(p, fail(p, r, 'last'));
  assert.deepEqual(dispatched(r), ['last']);
  assert.equal(r.state.activations[item(0)]!.done, true);
  assert.equal(r.state.activations[item(1)]!.done, true);
  assert.equal(done(p, r, 'last').state.status, 'succeeded');
});

test('a current map visit never reopens dropped items from an earlier caught visit', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['m', 'm'] }, map({ maxConcurrency: 1, onError: { next: 'recover' } }), task('recover'));
  let r = fail(p, start(p), item(0));
  r = done(p, r, 'recover');
  // The second visit has completed index zero and is working on index one.
  r = done(p, r, item(0), 'second-zero');
  r = interpret(p, { ...r.state, runDeadline: 400 }, { kind: 'timer', nodeId: '', operationId: '', timerKind: 'runTimeout', now: 400 });
  r = resume(p, r);
  assert.deepEqual(dispatched(r), [item(1)]);
  r = done(p, r, item(1), 'second-one');
  assert.deepEqual(dispatched(r), [item(2)]);
  r = done(p, r, item(2), 'second-two');
  assert.deepEqual(r.state.output, { items: ['second-zero', 'second-one', 'second-two'] });
  assert.equal(r.state.status, 'succeeded');
});

test('only the pending items of the current map visit are reopened', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['m', 'm'] }, map({ onError: { next: 'recover' } }), task('recover'));
  let r = fail(p, done(p, start(p), item(0)), item(1));
  // Item two was cut off in the caught visit; the current visit has not reached it.
  r = done(p, r, 'recover');
  r = interpret(p, { ...r.state, runDeadline: 400 }, { kind: 'timer', nodeId: '', operationId: '', timerKind: 'runTimeout', now: 400 });
  r = resume(p, r);
  assert.deepEqual(dispatched(r).sort(), [item(0), item(1)]);
  assert.equal(r.state.activations[item(2)]!.done, true);
  assert.equal(r.state.activations[item(2)]!.reused, true);
  r = done(p, r, item(0), 'zero');
  assert.deepEqual(dispatched(r), [item(2)]);
  r = done(p, done(p, r, item(1), 'one'), item(2), 'two');
  assert.equal(r.state.status, 'succeeded');
});

test('resumed nested maps dispatch each remaining item once and never exceed maxConcurrency', () => {
  const p = plan({ id: 's', type: 'sequence', steps: ['p'] },
    { id: 'p', type: 'parallel', branches: ['nested', 'sibling'] },
    { id: 'nested', type: 'sequence', steps: ['m', 'after'] }, map(), task('after'), task('sibling'));
  let r = done(p, start(p), item(0), 'zero');
  r = done(p, r, 'sibling');
  r = resume(p, fail(p, r, item(1)));
  const calls = new Map<string, number>();
  const queue: string[] = [];
  const collect = () => {
    for (const id of dispatched(r)) {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      queue.push(id);
    }
    assert(queue.filter(id => id.startsWith('["map"')).length <= 2);
  };
  collect();
  while (queue.length) {
    const id = queue.shift()!;
    r = done(p, r, id);
    collect();
  }
  assert.equal(r.state.status, 'succeeded');
  assert.deepEqual(Object.fromEntries(calls), { [item(1)]: 1, [item(2)]: 1, after: 1 });
  assert.equal(r.state.activations.sibling!.reused, true);
});

test('run timeout and failure handler state are discarded, task deadlines are new', () => {
  const p = plan({ ...task('a'), retryPolicy: { maxAttempts: 2, timeouts: { scheduleToClose: 'PT10S' } } } as Node);
  p.graph.timeout = 'PT20S';
  p.graph.onFailure = task('handler') as Extract<Node, {type: 'task'}>;
  let r = start(p);
  r = interpret(p, r.state, { kind: 'timer', nodeId: '', operationId: '', timerKind: 'runTimeout', now: 20_100 });
  r = done(p, r, 'handler');
  assert.equal(r.state.status, 'failed');
  r = resume(p, r);
  assert.deepEqual(dispatched(r), ['a']);
  assert.equal(r.state.activations.handler, undefined);
  assert.equal(r.state.originalError, undefined);
  assert.equal(r.state.failureStarted, undefined);
  assert.equal(r.state.runDeadline, 21_000);
  assert.equal(r.state.activations.a!.deadline, 11_000);
});

test('failed sub-flow starts from its beginning with newly evaluated child input', () => {
  const p = plan(task('pre', 'child'), { id: 'child', type: 'sub-flow', flowRef: 'child-flow', definitionVersion: '1', compiledPlanHash: 'hash', input: { value: '${nodes.pre.output}' } });
  let r = fail(p, done(p, start(p), 'pre', 'PRE'), 'child');
  const oldOperation = r.state.activations.child!.operationId;
  r = resume(p, r);
  assert.notEqual(r.state.activations.child!.operationId, oldOperation);
  assert.deepEqual(r.state.activations.child!.child?.input, { value: 'PRE' });
  assert.equal(r.commands.some(command => command.kind === 'timer' && command.payload.kind === 'child'), true);
});

test('missing graph state, empty failure snapshots and non-failed graphs cannot continue', () => {
  const p = plan(task('a'));
  assert.equal(continuation(p, start(p).state), undefined);
  assert.equal(continuation(p, { input: {}, nodes: {}, activations: {}, status: 'failed', error: { code: 'TIMER_TRANSITION_FAILED', nodeId: '' } }), undefined);
});


test('a later visit clears map item reuse markers from a continuation', () => {
  const p = plan({id:'s',type:'sequence',steps:['m','m']}, map({maxConcurrency:1}));
  let r = resume(p, fail(p, done(p,start(p),item(0),'old'),item(1)));
  assert.deepEqual(r.state.reusedMapItems,[item(0)]);
  r = done(p,done(p,r,item(1),'one'),item(2),'two');
  assert.deepEqual(dispatched(r),[item(0)]);
  assert.deepEqual(r.state.reusedMapItems,[]);
});


test('a failed container expression restarts that step instead of refusing its intact state', () => {
  for (const node of [
    {id:'branch',type:'branch',arms:[{when:'missing.value',next:'a'}]} as Node,
    map({collection:'null'}),
  ]) {
    const p = plan(node,task('a'));
    const failed = start(p);
    assert.equal(failed.state.status,'failed');
    const prepared = continuation(p,failed.state);
    assert.ok(prepared);
    assert.deepEqual(prepared.resumedFrom,[node.id]);
    const continued = resume(p,failed);
    assert.equal(continued.state.status,'failed');
    assert.ok(continued.events.some(e=>e.kind==='node.started' && e.nodeId===node.id));
  }
});


test('unvisited parallel containers start their first visit on continuation', () => {
  for (const container of [
    {id:'container',type:'sequence',steps:['b']} as Node,
    {id:'container',type:'parallel',branches:['b']} as Node,
    {id:'container',type:'branch',arms:[{when:'true',next:'b'}]} as Node,
    {...map({collection:'[1]',maxItems:1}),id:'container'} as Node,
  ]) {
    const p = plan({id:'p',type:'parallel',branches:['a',container.id]},task('a',undefined,'${nodes.source.output}'),container,task('b'));
    const failed = start(p);
    failed.state.nodes.source = {output:'available'};
    let r = resume(p,failed);
    const ids = dispatched(r);
    assert.equal(ids.length,2,container.type);
    for (const id of ids) r = done(p,r,id);
    assert.equal(r.state.status,'succeeded',container.type);
  }
});
