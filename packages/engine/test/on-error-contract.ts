import { observeTestPool } from '../src/persistence/test-cleanup.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { createEngineApi } from '../src/api/index.js';
import { publishDefinition } from '../src/definitions/index.js';
import { startRun, completeTask, failTask, type TaskCompletion } from '../src/runs/index.js';
import { cancelRun } from '../src/runs/controls.js';
import { claimTask, beginTaskInvoke, heartbeatTask, type HostedClaimedTask, type WorkerClaim } from '../src/tasks/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { graphStateId } from '../src/graph/persistence.js';
import { fireDueTimer } from '../src/graph/timers.js';
import type { GraphState, Node } from '../src/graph/types.js';
import { loadContractValidator } from '../src/alpha/validator.js';

const SECRET = 'reason-text-that-no-expression-may-see';

/** Caught step errors against the migrated schema, as the unprivileged runtime role. */
export async function onErrorContract(settings: ConnectionSettings, t: TestContext) {
  const scope = { tenantId: 'on-error', workspaceId: 'w', actorSubject: 'operator' };
  const closed: Promise<void>[] = [];
  const openPool = () => {
    const pool = observeTestPool(new pg.Pool({ ...settings, max: 4 }));
    pool.on('connect', client => { closed.push(new Promise<void>(done => client.once('end', done))); });
    return pool;
  };
  let pool = openPool();
  const closePool = async () => { await pool.end(); await Promise.all(closed); };
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  const api = () => createEngineApi(pool, { valid, async authenticate() { return scope; } });
  let serial = 0;
  type Ref = { flowRef: string; definitionVersion: string; compiledPlanHash: string };
  const publishRaw = (nodes: unknown[], extra: object = {}, flowRef = `on-error-${++serial}`) =>
    api()({ method: 'POST', path: '/definitions', body: { flowRef, definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { ...extra, nodes } } } }, undefined);
  const publish = async (nodes: unknown[], extra: object = {}): Promise<Ref> => {
    const r = await publishRaw(nodes, extra);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const { flowRef, definitionVersion, compiledPlanHash } = r.body as Ref;
    return { flowRef, definitionVersion, compiledPlanHash };
  };
  const launch = async (nodes: unknown[], extra: object = {}, input?: Record<string, unknown>) => {
    const r = await startRun(pool, scope, { ...await publish(nodes, extra), idempotencyKey: 'start', ...(input ? { input } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert('runId' in r.body); return r.body.runId;
  };
  const task = (id: string, extra: object = {}) => ({ id, type: 'task', taskType: 'http.request', ...extra });
  const to = (next: string) => ({ onError: { next } });
  const read = async (path: string, contract: string) => {
    const r = await api()({ method: 'GET', path }, undefined);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert(valid('run', contract, r.body), `${contract}: ${JSON.stringify(r.body)}`);
    return r.body as any;
  };
  const view = (id: string) => read(`/runs/${id}`, 'RunView');
  const nodes = async (id: string) => Object.fromEntries((await read(`/runs/${id}/nodes`, 'RunNodes')).nodes.map((n: any) => [n.nodeId, n.status]));
  const events = async (id: string) => (await read(`/runs/${id}/events?limit=500&include=data`, 'RunEvents')).events as any[];
  const state = (id: string) => transaction(pool, scope, async c => (await c.query<{ state: GraphState }>(
    'SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2', [id, graphStateId(id)])).rows[0]!.state);
  const claims = { alpha: true, omitInvokeReferences: true, async credentialForRun(): Promise<never> { throw Error('unused'); } };
  const claimAny = () => claimTask(pool, scope, claims, ['http.request']);
  const claim = async (id: string, nodeId: string) => {
    const c = await claimAny() as HostedClaimedTask | null;
    assert(c, `no task for ${nodeId}`); assert.equal(c.runId, id); assert.equal(c.nodeId, nodeId); return c;
  };
  const complete = async (c: WorkerClaim, output: unknown = 'ok') =>
    (await completeTask(pool, scope, { ...c, expectedRevision: BigInt(c.expectedRevision), result: { status: 'completed', output } })).status;
  const fail = async (c: WorkerClaim, code = 'BROKEN', retryable = false) =>
    assert.equal((await failTask(pool, scope, { ...c, expectedRevision: BigInt(c.expectedRevision), error: { code, reason: SECRET, retryable } })).status, 'committed');
  const drain = async () => { while (await fireDueTimer(pool, scope)); };
  /** Moves a durable deadline into the past, in the state and in its timer. */
  const expire = (id: string, kind: 'retry' | 'runTimeout' | 'approval' | 'lease' | 'startToClose') => transaction(pool, scope, async c => {
    const s = (await c.query<{ state: GraphState }>('SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2', [id, graphStateId(id)])).rows[0]!.state;
    if (kind === 'runTimeout') s.runDeadline = 0;
    if (kind === 'retry' || kind === 'approval') for (const a of Object.values(s.activations)) if (!a.done && a.phase === kind) a.nextAt = 0;
    await c.query('UPDATE node_occurrences SET state=$3 WHERE run_id=$1 AND id=$2', [id, graphStateId(id), JSON.stringify(s)]);
    if (kind === 'lease') await c.query("UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}','\"2000-01-01T00:00:00Z\"') WHERE run_id=$1 AND state->'lease' IS NOT NULL AND state->>'status'='ready'", [id]);
    assert.equal((await c.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'=$2", [id, kind])).rowCount, 1);
  });
  /** One transition in a fresh engine process. */
  const inProcess = async (script: string, data: object) => {
    const p = fork(new URL(script, import.meta.url), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const exited = once(p, 'exit');
    try {
      const ready = once(p, 'message'); p.send(data); assert.equal((await ready)[0], 'ready');
      const answer = once(p, 'message'); p.send('go'); const [result] = await answer;
      await exited; assert.notEqual(result, 'unexpected_error'); return result;
    } finally { if (p.exitCode === null) { p.kill(); await exited; } }
  };
  /** The run succeeded although the step stays failed in the run views and history. */
  const succeededWithFailed = async (id: string, nodeId: string, code: string) => {
    const run = await view(id);
    assert.equal(run.terminalOutcome, 'succeeded', JSON.stringify(run)); assert.equal(run.error, undefined);
    assert.equal((await nodes(id))[nodeId], 'failed');
    const ended = (await events(id)).filter(e => e.kind === 'node.ended' && e.nodeId === nodeId);
    assert.equal(ended.at(-1).outcome, 'failed'); assert.equal(ended.at(-1).error.code, code);
    const held = await state(id);
    assert.equal(held.nodes[nodeId]!.error!.code, code); assert.equal(held.nodes[nodeId]!.output, undefined);
    assert(!JSON.stringify(held.nodes).includes(SECRET));
  };
  t.afterEach(async () => {
    const active = await transaction(pool, scope, async c => (await c.query<{ id: string }>("SELECT id FROM runs WHERE parent_id IS NULL AND state->>'executionStatus'<>'terminal'")).rows);
    for (const { id } of active) await cancelRun(pool, scope, id, { idempotencyKey: 'test-cleanup' });
  });
  try {
    await t.test('publication refuses a bad edge and names the node', async () => {
      const refused = async (graphNodes: unknown[], node: string, extra: object = {}) => {
        const r = await publishRaw(graphNodes, extra);
        assert.equal(r.status, 422, JSON.stringify(r.body)); assert.deepEqual(r.body, { reason: 'unsupported_node', node });
      };
      await refused([task('a', to('missing'))], 'a');
      await refused([task('a', to('a'))], 'a');
      await refused([task('a', { next: 'b' }), task('b', to('a'))], 'a');
      await refused([task('a')], 'onFailure', { onFailure: task('handler', to('a')) });
    });

    const steps = (id: string, extra: object): { node: object; code: string; break: (run: string) => Promise<void> }[] => [
      { node: task(id, extra), code: 'BROKEN', break: async run => fail(await claim(run, id)) },
      { node: { id, type: 'approval', timeout: 'P1D', ...extra }, code: 'APPROVAL_TIMEOUT', break: async run => { await expire(run, 'approval'); await drain(); } },
      { node: { id, type: 'map', collection: '[1]', maxItems: 2, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: task('item'), ...extra }, code: 'BROKEN',
        break: async run => { const c = await claimAny(); assert.equal(c!.runId, run); await fail(c!); } },
    ];
    for (const index of [0, 1, 2]) {
      const type = ['task', 'approval', 'map'][index]!;
      await t.test(`${type} with and without onError`, async () => {
        const without = steps('step', { next: 'after' })[index]!;
        const failed = await launch([without.node, task('after')]);
        await without.break(failed);
        assert.equal((await view(failed)).terminalOutcome, 'failed'); assert.equal((await view(failed)).error.code, without.code);
        assert.equal(await claimAny(), null);
        const withEdge = steps('step', { next: 'after', ...to('tell') })[index]!;
        const id = await launch([withEdge.node, task('after'), task('tell', { input: { code: '${nodes.step.error.code}', node: '${nodes.step.error.nodeId}', all: '${nodes}' } })]);
        await withEdge.break(id);
        const tell = await claim(id, 'tell');
        const input = tell.input as any;
        assert.equal(input.code, withEdge.code); assert.equal(input.node, 'step');
        assert.deepEqual(input.all.step, { error: { code: withEdge.code, nodeId: 'step', ...(type === 'map' ? { index: 0 } : {}) } });
        assert(!JSON.stringify(input).includes(SECRET));
        assert.equal(await complete(tell), 'committed');
        await succeededWithFailed(id, 'step', withEdge.code);
        assert.equal((await nodes(id)).after, 'skipped');
      });
    }
    await t.test('sub-flow with and without onError, and a child cancelled directly', async () => {
      const leaf = await publish([task('work')]);
      const sub = (extra: object = {}) => ({ id: 'child', type: 'sub-flow', ...leaf, ...extra });
      const failed = await launch([sub()]); await drain();
      await fail((await claimAny())!); await drain();
      assert.equal((await view(failed)).error.code, 'SUB_FLOW_FAILED');
      for (const how of ['fail', 'cancel']) {
        const id = await launch([sub(to('tell')), task('tell', { input: { e: '${nodes.child.error}' } })]); await drain();
        if (how === 'fail') await fail((await claimAny())!);
        else {
          const childId = await transaction(pool, scope, async c => (await c.query<{ id: string }>('SELECT id FROM runs WHERE parent_id=$1', [id])).rows[0]!.id);
          await cancelRun(pool, scope, childId, { idempotencyKey: 'direct' });
        }
        await drain();
        const tell = await claim(id, 'tell');
        assert.deepEqual(tell.input, { e: { code: 'SUB_FLOW_FAILED', nodeId: 'child' } });
        await complete(tell);
        await succeededWithFailed(id, 'child', 'SUB_FLOW_FAILED');
      }
    });
    await t.test('retries and time limits are used up first', async () => {
      const id = await launch([task('a', { retryPolicy: { maxAttempts: 2, initialInterval: 'P1D' }, ...to('tell') }), task('tell')]);
      await fail(await claim(id, 'a'), 'DOWNSTREAM_BUSY', true);
      assert.equal(await claimAny(), null); assert.equal((await nodes(id)).a, 'waiting');
      await expire(id, 'retry'); await drain();
      const second = await claim(id, 'a'); assert.equal(second.attempt, 2);
      await fail(second, 'DOWNSTREAM_BUSY', true);
      await complete(await claim(id, 'tell'));
      await succeededWithFailed(id, 'a', 'DOWNSTREAM_BUSY');
      const slow = await launch([task('a', { retryPolicy: { timeouts: { startToClose: 'PT30S' } }, ...to('tell') }), task('tell')]);
      const held = await claim(slow, 'a'); await expire(slow, 'startToClose'); await drain();
      await complete(await claim(slow, 'tell'));
      assert.equal(await complete(held), 'stale');
      await succeededWithFailed(slow, 'a', 'TASK_TIMEOUT');
    });
    await t.test('AMBIGUOUS_INVOKE and LEASE_EXPIRED are caught and nothing is repeated', async () => {
      const ambiguous = await launch([task('a', to('tell')), task('tell')]);
      await fail(await claim(ambiguous, 'a'), 'AMBIGUOUS_INVOKE');
      await complete(await claim(ambiguous, 'tell'));
      await succeededWithFailed(ambiguous, 'a', 'AMBIGUOUS_INVOKE');
      const lost = await launch([task('a', { retryPolicy: { maxAttempts: 3 }, ...to('tell') }), task('tell')]);
      const held = await claim(lost, 'a'); assert.equal(await beginTaskInvoke(pool, scope, held), true);
      await expire(lost, 'lease'); await drain();
      await complete(await claim(lost, 'tell'));
      assert.equal(await claimAny(), null);
      await succeededWithFailed(lost, 'a', 'LEASE_EXPIRED');
    });
    await t.test('invalid expressions and bad collections are caught', async () => {
      const leaf = await publish([task('work')]);
      const map = (extra: object) => ({ id: 'step', type: 'map', collection: '[1]', maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: task('item'), ...to('tell'), ...extra });
      for (const [node, code] of [
        [task('step', { input: { x: '${input.missing}' }, ...to('tell') }), 'INVALID_EXPRESSION'],
        [{ id: 'step', type: 'sub-flow', ...leaf, input: { x: '${input.missing}' }, ...to('tell') }, 'INVALID_EXPRESSION'],
        [map({ collection: 'input.missing' }), 'INVALID_EXPRESSION'],
        [map({ body: task('item', { input: { x: '${input.missing}' } }) }), 'INVALID_EXPRESSION'],
        [map({ collection: '1' }), 'MAP_COLLECTION_NOT_LIST'],
        [map({ collection: '[1,2]' }), 'MAP_MAX_ITEMS_EXCEEDED'],
      ] as const) {
        const id = await launch([node, task('tell')]);
        await complete(await claim(id, 'tell'));
        await succeededWithFailed(id, 'step', code);
      }
    });
    await t.test('a refused input or collection leaves the budget to the error path', async () => {
      const declared = { inputs: { big: { type: 'string', required: true } } };
      const leaf = await publish([task('work')]);
      // 32 fields of 256 KiB use the whole 8 MiB, so the object that holds them is over it.
      const fields = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`f${i}`, '${input.big + input.big}']));
      // Within the budget, but over what a step accepts.
      const large = { x: '${input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big + input.big}' };
      for (const [node, code] of [
        [task('step', { input: fields, ...to('tell') }), 'INVALID_EXPRESSION'],
        [task('step', { input: large, ...to('tell') }), 'INVALID_EXPRESSION'],
        [{ id: 'step', type: 'sub-flow', ...leaf, input: fields, ...to('tell') }, 'INVALID_EXPRESSION'],
        [{ id: 'step', type: 'map', collection: Array(32).fill('input.big + input.big').join(' + '), maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: task('item'), ...to('tell') }, 'MAP_COLLECTION_NOT_LIST'],
      ] as const) {
        const id = await launch([node, task('tell', { input: { code: '${nodes.step.error.code}' } })], declared, { big: 'x'.repeat(131071) });
        const tell = await claim(id, 'tell'); assert.deepEqual(tell.input, { code });
        await complete(tell);
        await succeededWithFailed(id, 'step', code);
      }
    });
    await t.test('a fail-fast map drops its other items and their children', async () => {
      const id = await launch([{ id: 'each', type: 'map', collection: '[1,2,3]', maxItems: 3, maxConcurrency: 2, failurePolicy: { mode: 'fail-fast' }, body: task('item'), ...to('tell') }, task('tell')]);
      const first = (await claimAny())!, second = (await claimAny())!;
      assert.equal(await beginTaskInvoke(pool, scope, second), true);
      await fail(first);
      assert.equal((await heartbeatTask(pool, scope, second)).cancelRequested, true);
      assert.equal(await complete(second), 'stale');
      await complete(await claim(id, 'tell'));
      assert.equal(await claimAny(), null);
      await succeededWithFailed(id, 'each', 'BROKEN');
      const leaf = await publish([task('work')]);
      const subs = await launch([{ id: 'each', type: 'map', collection: '[1,2]', maxItems: 2, maxConcurrency: 2, failurePolicy: { mode: 'fail-fast' }, body: { id: 'item', type: 'sub-flow', ...leaf }, ...to('tell') }, task('tell')]);
      await drain(); await fail((await claimAny())!); await drain();
      const tell = await claim(subs, 'tell');
      assert.equal(await claimAny(), null);
      await complete(tell);
      const children = await transaction(pool, scope, async c => (await c.query<{ state: { executionStatus: string } }>('SELECT state FROM runs WHERE parent_id=$1', [subs])).rows);
      assert.deepEqual(children.map(r => r.state.executionStatus), ['terminal', 'terminal']);
      await succeededWithFailed(subs, 'each', 'SUB_FLOW_FAILED');
    });
    await t.test('nested in sequence, branch and parallel; both paths join and read safely', async () => {
      const graph = [
        { id: 'seq', type: 'sequence', steps: ['choose', 'both'], next: 'end' },
        { id: 'choose', type: 'branch', arms: [{ when: 'true', next: 'pay' }] },
        task('pay', { next: 'join', ...to('tell') }), task('tell', { next: 'join' }), task('join'),
        { id: 'both', type: 'parallel', branches: ['left', 'right'] },
        task('left', to('leftTell')), task('leftTell'), task('right'),
        { id: 'end', type: 'branch', arms: [{ when: 'has(nodes.pay.error)', next: 'report' }], default: 'plain' },
        task('report', { input: { paid: '${has(nodes.pay.output) ? nodes.pay.output : "unpaid"}', code: '${nodes.pay.error.code}' } }),
        task('plain', { input: { paid: '${nodes.pay.output}', failed: '${has(nodes.pay.error)}' } }),
      ];
      const bad = await launch(graph);
      await fail(await claim(bad, 'pay'));
      await complete(await claim(bad, 'tell'));
      await complete(await claim(bad, 'join'));
      const held = [await claimAny() as HostedClaimedTask, await claimAny() as HostedClaimedTask];
      const right = held.find(c => c.nodeId === 'right')!;
      await fail(held.find(c => c.nodeId === 'left')!);
      assert.equal((await heartbeatTask(pool, scope, right)).accepted, true);
      await complete(await claim(bad, 'leftTell'));
      await complete(right);
      const report = await claim(bad, 'report');
      assert.deepEqual(report.input, { paid: 'unpaid', code: 'BROKEN' });
      await complete(report);
      await succeededWithFailed(bad, 'pay', 'BROKEN'); assert.equal((await nodes(bad)).left, 'failed');
      const good = await launch(graph);
      await complete(await claim(good, 'pay'), 'paid');
      await complete(await claim(good, 'join'));
      await complete((await claimAny())!); await complete((await claimAny())!);
      const plain = await claim(good, 'plain');
      assert.deepEqual(plain.input, { paid: 'paid', failed: false });
      await complete(plain);
      assert.equal((await view(good)).terminalOutcome, 'succeeded');
    });
    await t.test('an error on the error path fails the run with it, then onFailure runs', async () => {
      const id = await launch([task('a', to('tell')), task('tell')], { onFailure: task('handler', { input: { code: '${error.code}', node: '${error.nodeId}', first: '${nodes.a.error.code}' } }) });
      await fail(await claim(id, 'a'), 'FIRST');
      await fail(await claim(id, 'tell'), 'SECOND');
      const handler = await claim(id, 'handler');
      assert.deepEqual(handler.input, { code: 'SECOND', node: 'tell', first: 'FIRST' });
      await complete(handler);
      const run = await view(id);
      assert.equal(run.terminalOutcome, 'failed'); assert.equal(run.error.code, 'SECOND'); assert.equal(run.error.nodeId, 'tell');
      assert.equal((await nodes(id)).a, 'failed'); assert.equal((await nodes(id)).tell, 'failed');
    });
    await t.test('a caught approval timeout is not a decision', async () => {
      const id = await launch([{ id: 'ok', type: 'approval', timeout: 'P1D', ...to('tell') }, task('tell')]);
      await expire(id, 'approval');
      const decide = (idempotencyKey: string) => api()({ method: 'POST', path: `/runs/${id}/nodes/ok/decision`, body: { idempotencyKey, approved: true, decidedBy: 'operator' } }, undefined);
      for (const key of ['late', 'later']) assert.deepEqual((await decide(key)).body, { reason: 'not_waiting' });
      assert.equal((await read(`/runs/${id}/nodes`, 'RunNodes')).nodes[0].decision, undefined);
      await complete(await claim(id, 'tell'));
      await succeededWithFailed(id, 'ok', 'APPROVAL_TIMEOUT');
    });
    await t.test('an engine restart between the failure and the next step', async () => {
      const id = await launch([task('a', to('pause')), { id: 'pause', type: 'wait', duration: 'PT0S', next: 'tell' }, task('tell', { input: { code: '${nodes.a.error.code}' } })]);
      const c = await claim(id, 'a');
      assert.equal(await inProcess('./graph-completion-process.js', { settings, scope, completion: { ...c, result: { status: 'failed', error: { code: 'BROKEN' } } } }), 'committed');
      await closePool(); pool = openPool();
      assert.equal(await inProcess('./graph-timer-process.js', { settings, scope }), true);
      const tell = await claim(id, 'tell'); assert.deepEqual(tell.input, { code: 'BROKEN' });
      assert.equal(await inProcess('./graph-completion-process.js', { settings, scope, completion: { ...tell, result: { status: 'completed', output: 'told' } } }), 'committed');
      await succeededWithFailed(id, 'a', 'BROKEN');
      assert.equal((await view(id)).output, 'told');
    });
    await t.test('cancel on the error path', async () => {
      const id = await launch([task('a', to('tell')), task('tell')]);
      await fail(await claim(id, 'a'));
      const tell = await claim(id, 'tell');
      await cancelRun(pool, scope, id, { idempotencyKey: 'c' });
      assert.equal((await view(id)).terminalOutcome, 'cancelled');
      assert.equal(await complete(tell), 'stale');
      assert.deepEqual(await nodes(id), { a: 'failed', tell: 'cancelled' });
    });
    await t.test('cancellation of the run and the run timeout are not caught', async () => {
      for (const how of ['cancel', 'timeout']) {
        const id = await launch([task('a', to('tell')), task('tell')], { timeout: 'P1D' });
        await claim(id, 'a');
        if (how === 'cancel') await cancelRun(pool, scope, id, { idempotencyKey: 'c' });
        else { await expire(id, 'runTimeout'); await drain(); }
        const run = await view(id);
        assert.equal(run.terminalOutcome, how === 'cancel' ? 'cancelled' : 'failed');
        if (how === 'timeout') assert.equal(run.error.code, 'RUN_TIMEOUT');
        assert.equal(await claimAny(), null);
        assert.equal((await state(id)).activations.tell, undefined);
      }
    });
    await t.test('TIMER_TRANSITION_FAILED is not caught', async () => {
      const id = await launch([{ id: 'a', type: 'approval', timeout: 'PT0S', ...to('tell') }, task('tell')]);
      await transaction(pool, scope, c => c.query('UPDATE timers SET failure_count=4 WHERE run_id=$1', [id]));
      assert(await fireDueTimer(pool, scope, undefined, async () => ({ async transition() { throw Error('fixture'); }, async close() {} })));
      assert.equal((await view(id)).error.code, 'TIMER_TRANSITION_FAILED');
      assert.equal(await claimAny(), null);
    });
    await t.test('a map result too large for the run is not caught', async () => {
      const id = await launch([{ id: 'each', type: 'map', collection: '[1,2]', maxItems: 2, maxConcurrency: 2, failurePolicy: { mode: 'continue' }, body: task('item'), ...to('tell') }, task('tell')]);
      const large = 'x'.repeat(600 * 1024);
      const first = (await claimAny())!, second = (await claimAny())!;
      await complete(first, large); await complete(second, large);
      assert.equal((await view(id)).error.code, 'MAP_RESULT_TOO_LARGE');
      assert.equal(await claimAny(), null);
    });
  } finally { await closePool(); }
}
