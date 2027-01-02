import { observeTestPool } from '../src/persistence/test-cleanup.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { createEngineApi, type ApiResponse } from '../src/api/index.js';
import { compileDefinition, publishDefinition } from '../src/definitions/index.js';
import { startRun, getRun, completeTask, failTask } from '../src/runs/index.js';
import { cancelRun, getRunNodes, rerunRun } from '../src/runs/controls.js';
import { claimTask, heartbeatTask, type WorkerClaim } from '../src/tasks/index.js';
import { resolveExecutionAuthority } from '../src/authority/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { graphStateId } from '../src/graph/persistence.js';
import { fireDueTimer, startTimerLoop } from '../src/graph/timers.js';
import type { GraphState } from '../src/graph/types.js';
import { prepareGraphWorker } from '../src/graph/host.js';
import { loadContractValidator } from '../src/alpha/validator.js';

/** Sub-flow steps against the migrated schema, as the unprivileged runtime role. */
export async function subFlowContract(settings: ConnectionSettings, t: TestContext) {
  const scope = { tenantId: 'sub-flow', workspaceId: 'w', actorSubject: 'operator' };
  const sibling = { ...scope, workspaceId: 'other' };
  const connectionsClosed: Promise<void>[] = [];
  const openPool = () => {
    const pool = observeTestPool(new pg.Pool({ ...settings, max: 4 }));
    pool.on('connect', client => {
      connectionsClosed.push(new Promise<void>(resolve => client.once('end', resolve)));
    });
    return pool;
  };
  let pool = openPool();
  const closePool = async () => {
    await pool.end();
    // pg-pool can finish end() before every idle client's socket has closed.
    // Wait for the clients too, before restart or DROP DATABASE WITH (FORCE).
    await Promise.all(connectionsClosed);
  };
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  const api = () => createEngineApi(pool, { valid, async authenticate() { return scope; } });
  let serial = 0;
  const name = (prefix: string) => `${prefix}-${++serial}`;
  type Ref = { flowRef: string; definitionVersion: string; compiledPlanHash: string };
  const request = (flowRef: string, nodes: unknown[], version = '1', extra: object = {}) =>
    ({ flowRef, definitionVersion: version, definition: { apiVersion: 'v1.0', graph: { ...extra, nodes } } });
  const publishRaw = (flowRef: string, nodes: unknown[], version = '1', extra: object = {}, at = scope) =>
    api()({ method: 'POST', path: '/definitions', body: request(flowRef, nodes, version, extra) }, undefined)
      .then<ApiResponse>(r => at === scope ? r : publishDefinition(pool, at, request(flowRef, nodes, version, extra)));
  const publish = async (flowRef: string, nodes: unknown[], version = '1', extra: object = {}): Promise<Ref> => {
    const r = await publishRaw(flowRef, nodes, version, extra);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { flowRef, definitionVersion: version, compiledPlanHash: (r.body as Ref).compiledPlanHash };
  };
  const refusal = async (flowRef: string, nodes: unknown[], reason: string, node: string, version = '1') => {
    const r = await api()({ method: 'POST', path: '/definitions', body: request(flowRef, nodes, version) }, undefined);
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.deepEqual(r.body, { reason, node });
  };
  /** Stores a genuine plan without the publication walk, so a bad chain is only visible at run time. */
  const seed = async (flowRef: string, nodes: unknown[], version: string): Promise<Ref> => {
    const p = compileDefinition(scope, request(flowRef, nodes, version));
    await transaction(pool, scope, c => c.query('INSERT INTO pinned_plans (tenant_id,workspace_id,flow_id,hash,definition_version,interpreter_version,plan,publication) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [scope.tenantId, scope.workspaceId, flowRef, p.compiledPlanHash, version, p.plan.interpreterVersion, JSON.stringify(p.plan), JSON.stringify(p)]));
    return { flowRef, definitionVersion: version, compiledPlanHash: p.compiledPlanHash };
  };
  const task = (id = 'work', extra: object = {}) => ({ id, type: 'task', taskType: 'http.request', ...extra });
  const sub = (ref: Ref, id = 'child', extra: object = {}) => ({ id, type: 'sub-flow', ...ref, ...extra });
  const launch = async (ref: Ref, input?: Record<string, unknown>) => {
    const r = await startRun(pool, scope, { ...ref, idempotencyKey: name('start'), ...(input ? { input } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert('runId' in r.body); return r.body.runId;
  };
  const drain = async () => { while (await fireDueTimer(pool, scope)); };
  const view = async (id: string) => { const r = await api()({ method: 'GET', path: `/runs/${id}` }, undefined); assert.equal(r.status, 200); return r.body as any; };
  const nodes = async (id: string) => { const r = await api()({ method: 'GET', path: `/runs/${id}/nodes` }, undefined); assert.equal(r.status, 200); return r.body as any; };
  const children = (id: string) => transaction(pool, scope, async c => (await c.query<{ id: string }>(
    'SELECT id FROM runs WHERE parent_id=$1 ORDER BY parent_item_index, created_at, id', [id])).rows.map(r => r.id));
  const onlyChild = async (id: string) => { const all = await children(id); assert.equal(all.length, 1); return all[0]!; };
  const claims = { alpha: true, omitInvokeReferences: true, async credentialForRun(): Promise<never> { throw Error('unused'); } };
  const claim = async () => await claimTask(pool, scope, claims, ['http.request']);
  const claimAll = async () => { const all: WorkerClaim[] = []; for (let c = await claim(); c; c = await claim()) all.push(c); return all; };
  const complete = async (c: WorkerClaim, output: unknown) =>
    (await completeTask(pool, scope, { ...c, expectedRevision: BigInt(c.expectedRevision), result: { status: 'completed', output } })).status;
  const fail = async (c: WorkerClaim, code: string) =>
    (await failTask(pool, scope, { ...c, expectedRevision: BigInt(c.expectedRevision), error: { code, retryable: false } })).status;
  const state = (id: string) => transaction(pool, scope, async c => (await c.query<{ state: GraphState }>(
    'SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2', [id, graphStateId(id)])).rows[0]!.state);
  const subFlowError = (run: any, childCode: string, nodeId = 'child') => {
    assert.equal(run.terminalOutcome, 'failed', JSON.stringify(run));
    assert.equal(run.error.code, 'SUB_FLOW_FAILED'); assert.equal(run.error.childCode, childCode); assert.equal(run.error.nodeId, nodeId);
  };
  t.afterEach(async () => {
    const active = await transaction(pool, scope, async c => (await c.query<{ id: string }>("SELECT id FROM runs WHERE parent_id IS NULL AND state->>'executionStatus'<>'terminal'")).rows);
    for (const { id } of active) await cancelRun(pool, scope, id, { idempotencyKey: 'test-cleanup' });
    await transaction(pool, scope, async c => assert.equal((await c.query("SELECT 1 FROM runs WHERE state->>'executionStatus'<>'terminal'")).rowCount, 0, 'no orphan child survives'));
  });
  try {
    await t.test('result: pinned child, input, output, links in both run views, no worker held', async () => {
      const childFlow = name('leaf');
      const leaf = await publish(childFlow, [task('work', { input: { n: '${input.n}' } })], '1', { inputs: { n: { type: 'number', required: true } } });
      const parent = await publish(name('parent'), [sub(leaf, 'child', { input: { n: '${input.n + 1.0}' }, next: 'after' }), task('after', { input: { got: '${nodes.child.output}' } })], '1', { inputs: { n: { type: 'number' } } });
      // A later child version does not move a published parent.
      await publish(childFlow, [task('newer')], '2');
      const id = await launch(parent, { n: 1 });
      assert.equal((await view(id)).executionStatus, 'waiting');
      assert.equal(await claim(), null);
      await drain();
      const childId = await onlyChild(id);
      const work = (await claim())!;
      assert.equal(work.runId, childId); assert.deepEqual(work.input, { n: 2 });
      assert.deepEqual((await nodes(id)).nodes[0], { ...(await nodes(id)).nodes[0], status: 'waiting', children: [{ runId: childId }] });
      assert.deepEqual((await nodes(childId)).parent, { runId: id, nodeId: 'child' });
      assert.equal(await complete(work, { answer: 42 }), 'committed');
      await drain();
      const after = (await claim())!; assert.equal(after.runId, id); assert.deepEqual(after.input, { got: { answer: 42 } });
      await complete(after, 'done');
      assert.equal((await view(id)).terminalOutcome, 'succeeded');
      assert.deepEqual((await view(childId)).output, { answer: 42 });
      assert.deepEqual(await children(id), [childId]);
      // A child is a normal run: it can be rerun, on its own and without a parent.
      const rerun = await rerunRun(pool, scope, childId, { idempotencyKey: 'again' });
      assert.equal(rerun.status, 201); assert('runId' in rerun.body);
      assert.equal((await nodes(rerun.body.runId)).parent, undefined);
    });
    await t.test('failure: the child code, a child start refusal and a child evaluation error', async () => {
      const leaf = await publish(name('leaf'), [task()]);
      const id = await launch(await publish(name('parent'), [sub(leaf)]));
      await drain(); await fail((await claim())!, 'BROKEN'); await drain();
      subFlowError(await view(id), 'BROKEN');
      const strict = await publish(name('strict'), [task()], '1', { inputs: { need: { type: 'string', required: true } } });
      const invalid = await launch(await publish(name('parent'), [sub(strict)])); await drain();
      subFlowError(await view(invalid), 'INVALID_INPUT');
      assert.deepEqual(await children(invalid), []);
      const expression = await launch(await publish(name('parent'), [sub(leaf, 'child', { input: { x: '${input.missing}' } })]));
      assert.equal((await view(expression)).error.code, 'INVALID_EXPRESSION');
    });
    await t.test('a sequence definition can be a child', async () => {
      const flowRef = name('sequence');
      const published = await publishDefinition(pool, scope, { flowRef, definitionVersion: '1', definition: { apiVersion: 'v1.0', sequence: [{ id: 'one', type: 'functions.invoke', target: 'res_f', input: { kind: 'literal', value: {} } }] } });
      assert.equal(published.status, 201); assert('compiledPlanHash' in published.body);
      const leaf = { flowRef, definitionVersion: '1', compiledPlanHash: published.body.compiledPlanHash };
      await refusal(name('parent'), [sub(leaf, 'child', { input: { a: 1 } })], 'unsupported_node', 'child');
      const id = await launch(await publish(name('parent'), [sub(leaf)])); await drain();
      const c = (await claimTask(pool, scope, claims))!; assert.equal(c.runId, await onlyChild(id));
      assert.equal(await complete(c, 'alpha'), 'committed'); await drain();
      assert.equal((await view(id)).output, 'alpha');
    });
    await t.test('cancel both ways', async () => {
      const leaf = await publish(name('leaf'), [task()]);
      const middle = await publish(name('middle'), [sub(leaf)]);
      const root = await publish(name('parent'), [sub(middle)]);
      const direct = await launch(root); await drain();
      const directChild = await onlyChild(direct);
      assert.equal((await cancelRun(pool, scope, directChild, { idempotencyKey: 'c' })).status, 200);
      assert.equal((await view(await onlyChild(directChild))).terminalOutcome, 'cancelled');
      await drain();
      subFlowError(await view(direct), 'CHILD_CANCELLED');
      const id = await launch(root); await drain();
      const child = await onlyChild(id), grandchild = await onlyChild(child);
      const held = (await claim())!; assert.equal(held.runId, grandchild);
      assert.equal((await cancelRun(pool, scope, id, { idempotencyKey: 'p' })).status, 200);
      for (const run of [id, child, grandchild]) assert.equal((await view(run)).terminalOutcome, 'cancelled');
      assert.equal((await heartbeatTask(pool, scope, held)).cancelRequested, true);
      assert.equal(await complete(held, 'late'), 'stale');
      assert.equal(await claim(), null); assert.equal(await fireDueTimer(pool, scope), false);
      // Cancelled before the child exists: none is ever created.
      const early = await launch(root);
      await cancelRun(pool, scope, early, { idempotencyKey: 'early' }); await drain();
      assert.deepEqual(await children(early), []);
    });
    await t.test('a child ending at once, and racing a parent cancel, leaves one consistent ending', async () => {
      const instant = await publish(name('instant'), [{ id: 'pause', type: 'wait', duration: 'PT0S' }], '1', { timeout: 'PT0S' });
      const id = await launch(await publish(name('parent'), [sub(instant)])); await drain();
      subFlowError(await view(id), 'RUN_TIMEOUT');
      const leaf = await publish(name('leaf'), [task()]);
      const root = await publish(name('parent'), [sub(leaf)]);
      for (let i = 0; i < 5; i++) {
        const run = await launch(root); await drain();
        const child = await onlyChild(run); const c = (await claim())!;
        await Promise.all([complete(c, i), cancelRun(pool, scope, run, { idempotencyKey: 'race' })]);
        assert.equal((await view(run)).terminalOutcome, 'cancelled');
        assert.equal((await view(child)).executionStatus, 'terminal');
      }
    });
    await t.test('engine restart while waiting', async () => {
      const leaf = await publish(name('leaf'), [task()]);
      const id = await launch(await publish(name('parent'), [sub(leaf)]));
      const until = async (done: () => Promise<boolean>) => { for (let i = 0; i < 200 && !await done(); i++) await sleep(50); assert(await done()); };
      let stop = startTimerLoop(pool);
      await until(async () => (await children(id)).length === 1);
      await stop(); await closePool();
      // The child finishes while no timer loop runs; a new engine picks the wake-up from PostgreSQL.
      pool = openPool();
      assert.equal(await complete((await claim())!, 'kept'), 'committed');
      stop = startTimerLoop(pool);
      try { await until(async () => (await view(id)).executionStatus === 'terminal'); } finally { await stop(); }
      assert.equal((await view(id)).output, 'kept');
      assert.equal((await children(id)).length, 1);
    });
    await t.test("the parent's time limit cancels the child", async () => {
      const leaf = await publish(name('leaf'), [task()]);
      const id = await launch(await publish(name('parent'), [sub(leaf)], '1', { timeout: 'P1D' })); await drain();
      const child = await onlyChild(id); const held = (await claim())!;
      await transaction(pool, scope, async c => {
        const s = await state(id); s.runDeadline = 0;
        await c.query('UPDATE node_occurrences SET state=$3 WHERE run_id=$1 AND id=$2', [id, graphStateId(id), JSON.stringify(s)]);
        await c.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='runTimeout'", [id]);
      });
      await drain();
      assert.equal((await view(id)).error.code, 'RUN_TIMEOUT');
      assert.equal((await view(child)).terminalOutcome, 'cancelled');
      assert.equal(await complete(held, 'late'), 'stale');
    });
    await t.test('a failing sibling cancels the child before the failure handler runs', async () => {
      const leaf = await publish(name('leaf'), [task()]);
      const id = await launch(await publish(name('parent'), [{ id: 'both', type: 'parallel', branches: ['child', 'other'] }, sub(leaf), task('other')], '1', { onFailure: task('handle') }));
      const other = (await claim())!; await drain(); const child = await onlyChild(id);
      await fail(other, 'SIBLING');
      assert.equal((await view(child)).terminalOutcome, 'cancelled');
      assert.equal((await view(id)).terminalOutcome, 'none');
      await complete((await claim())!, 'handled');
      assert.equal((await view(id)).error.code, 'SIBLING');
    });
    for (const path of ['completion', 'timer'] as const) await t.test(`parent failures on the ${path} path racing child completions do not exhaust the graph workers`, async () => {
      const leaf = await publish(name('leaf'), [task()]);
      const root = await publish(name('parent'), [{ id: 'both', type: 'parallel', branches: ['child', 'other'] }, sub(leaf), task('other')], '1', { timeout: 'P1D' });
      const parents = [await launch(root), await launch(root)];
      await drain();
      const kids = [await onlyChild(parents[0]!), await onlyChild(parents[1]!)];
      const work = await claimAll(); assert.equal(work.length, 4);
      if (path === 'timer') for (const id of parents) await transaction(pool, scope, async c => {
        await c.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{runDeadline}','0') WHERE run_id=$1 AND id=$2`, [id, graphStateId(id)]);
        await c.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='runTimeout'", [id]);
      });
      const monitor = new pg.Client(settings); await monitor.connect();
      // Sessions idle inside a transaction for this long are waiting for a graph worker.
      const queued = async (count: number) => {
        for (let i = 0; i < 200; i++) {
          const found = (await monitor.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user
            AND state='idle in transaction' AND state_change<clock_timestamp()-interval '200 milliseconds'`)).rowCount;
          if (found === count) return;
          await sleep(50);
        }
        assert.fail(`expected ${count} transactions waiting for a worker`);
      };
      const leases = [await prepareGraphWorker(), await prepareGraphWorker()];
      let deadline: NodeJS.Timeout | undefined;
      try {
        // Both parent failures queue for a worker first, then both children, each holding its run lock.
        const failing = parents.map(async id => path === 'timer' ? assert.equal(await fireDueTimer(pool, scope), true)
          : assert.equal(await fail(work.find(c => c.runId === id)!, 'SIBLING'), 'committed'));
        await queued(2);
        const completing = kids.map(async id => assert.equal(await complete(work.find(c => c.runId === id)!, 'done'), 'committed'));
        await queued(4);
        for (const lease of leases) await lease.close();
        const stalled = new Promise<never>((_, reject) => { deadline = setTimeout(() => {
          // Break the cycle so that the failure is reported instead of hanging the suite.
          void monitor.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'")
            .finally(() => reject(new Error('parents and children deadlocked on the graph workers')));
        }, 10_000); });
        await Promise.race([Promise.all([...failing, ...completing]), stalled]);
      } finally {
        clearTimeout(deadline);
        for (const lease of leases) await lease.close();
        await monitor.end();
      }
      for (const id of parents) assert.equal((await view(id)).error.code, path === 'timer' ? 'RUN_TIMEOUT' : 'SIBLING');
      for (const id of kids) assert.equal((await view(id)).terminalOutcome, 'succeeded');
    });
    await t.test('depth at most five, at publication and at run time', async () => {
      const chain = [await publish(name('depth'), [task()])];
      for (let level = 1; level <= 5; level++) chain.push(await publish(name('depth'), [sub(chain.at(-1)!)]));
      await refusal(name('depth'), [sub(chain[5]!)], 'sub_flow_depth_exceeded', 'child');
      await refusal(name('depth'), [{ id: 'each', type: 'map', collection: '[1]', maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: sub(chain[5]!) }], 'sub_flow_depth_exceeded', 'each');
      const deepest = async (root: string) => { const all = [root]; for (let next = await children(root); next.length; next = await children(next[0]!)) all.push(next[0]!); return all; };
      const settle = async () => { for (let i = 0; i < 20; i++) await drain(); };
      const allowed = await launch(chain[5]!); await settle();
      assert.equal((await deepest(allowed)).length, 6);
      await complete((await claim())!, 'bottom'); await settle();
      assert.equal((await view(allowed)).output, 'bottom');
      const tooDeep = await launch(await seed(name('depth'), [sub(chain[5]!)], '1')); await settle();
      const runs = await deepest(tooDeep);
      assert.equal(runs.length, 6);
      subFlowError(await view(runs.at(-1)!), 'SUB_FLOW_DEPTH_EXCEEDED');
      subFlowError(await view(tooDeep), 'SUB_FLOW_FAILED');
    });
    await t.test('the same flowRef in any version cannot contain itself', async () => {
      const a = name('a'), b = name('b');
      const a1 = await publish(a, [task()]);
      await refusal(a, [sub(a1)], 'sub_flow_recursion', 'child', '2');
      const b1 = await publish(b, [sub(a1)]);
      await refusal(a, [sub(b1)], 'sub_flow_recursion', 'child', '2');
      const self = await launch(await seed(a, [sub(a1)], '3')); await drain();
      subFlowError(await view(self), 'SUB_FLOW_RECURSION');
      assert.deepEqual(await children(self), []);
      const indirect = await launch(await seed(a, [sub(b1)], '4'));
      for (let i = 0; i < 5; i++) await drain();
      subFlowError(await view(indirect), 'SUB_FLOW_FAILED');
      subFlowError(await view(await onlyChild(indirect)), 'SUB_FLOW_RECURSION');
    });
    await t.test("another workspace's plan is unknown", async () => {
      const foreign = await publishDefinition(pool, sibling, request('foreign', [task()]));
      assert.equal(foreign.status, 201); assert('compiledPlanHash' in foreign.body);
      const ref = { flowRef: 'foreign', definitionVersion: '1', compiledPlanHash: foreign.body.compiledPlanHash };
      await refusal(name('parent'), [sub(ref)], 'unknown_plan', 'child');
      const id = await launch(await seed(name('parent'), [sub(ref)], '1')); await drain();
      subFlowError(await view(id), 'UNKNOWN_PLAN');
      assert.deepEqual(await children(id), []);
      for (const extra of [{ workspaceId: 'other' }, { retryPolicy: {} }, { compiledPlanHash: 'latest' }])
        assert.equal((await publishRaw(name('parent'), [sub(ref, 'child', extra)])).status, 422);
    });
    const map = (ref: Ref, mode: 'continue' | 'fail-fast') => ({ id: 'each', type: 'map', collection: 'input.list', maxItems: 10, maxConcurrency: 10, failurePolicy: { mode }, body: sub(ref, 'item', { input: { n: '${item}', index: '${index}' } }) });
    const listed = { inputs: { list: { type: 'array', required: true } } };
    const itemFlow = () => publish(name('item'), [task('work', { input: { n: '${input.n}' } })], '1', { inputs: { n: { type: 'number' }, index: { type: 'number' } } });
    const ten = Array.from({ length: 10 }, (_, i) => i);
    await t.test('ten children in a map', async () => {
      const id = await launch(await publish(name('parent'), [map(await itemFlow(), 'continue')], '1', listed), { list: ten });
      await drain();
      const kids = await children(id); assert.equal(kids.length, 10);
      assert.deepEqual((await nodes(id)).nodes[0].children, kids.map((runId, index) => ({ runId, index })));
      assert.deepEqual((await nodes(kids[7]!)).parent, { runId: id, nodeId: 'each', index: 7 });
      const work = await claimAll(); assert.equal(work.length, 10);
      for (const c of work.reverse()) {
        const n = (c.input as { n: number }).n;
        if (n === 3) await fail(c, 'ITEM_BROKEN'); else assert.equal(await complete(c, n * 2), 'committed');
      }
      await drain();
      assert.deepEqual((await view(id)).output, { items: ten.map(n => n === 3 ? { error: { code: 'SUB_FLOW_FAILED', childCode: 'ITEM_BROKEN' } } : n * 2) });
    });
    await t.test('a fail-fast map cancels the other children', async () => {
      const id = await launch(await publish(name('parent'), [map(await itemFlow(), 'fail-fast')], '1', listed), { list: ten });
      await drain();
      const kids = await children(id); const work = await claimAll();
      const broken = work.find(c => c.runId === kids[4])!;
      await fail(broken, 'ITEM_BROKEN'); await drain();
      const run = await view(id); subFlowError(run, 'ITEM_BROKEN', 'each'); assert.equal(run.error.index, 4);
      for (const kid of kids) assert.equal((await view(kid)).terminalOutcome, kid === kids[4] ? 'failed' : 'cancelled');
    });
    await t.test('a child function task resolves authority only while its lineage is live', async () => {
      const leaf = await publish(name('leaf'), [{ id: 'f', type: 'task', taskType: 'functions.invoke', input: { actionId: 'res_f', params: {} } }]);
      const id = await launch(await publish(name('parent'), [sub(leaf)])); await drain();
      const child = await onlyChild(id);
      const c = (await claimTask(pool, scope, { alpha: true, async credentialForRun(lineage) {
        assert.equal(lineage.rootRunId, id); assert.equal(lineage.runId, child); return { name: 'invoke', key: 'token' };
      } }))!;
      const resolveChild = () => resolveExecutionAuthority(pool, scope, { ...c, reference: c.authorityReference! });
      assert.equal((await resolveChild()).status, 'resolved');
      await transaction(pool, scope, db => db.query(`UPDATE runs SET state=jsonb_set(state,'{executionStatus}','"terminal"') WHERE id=$1`, [id]));
      assert.equal((await resolveChild()).status, 'denied');
      await transaction(pool, scope, db => db.query(`UPDATE runs SET state=jsonb_set(state,'{executionStatus}','"waiting"') WHERE id=$1`, [id]));
      await transaction(pool, scope, db => db.query('UPDATE runs SET parent_operation_id=NULL WHERE id=$1', [child]));
      assert.equal((await resolveChild()).status, 'denied');
      // Restore the link so the cleanup cancel reaches the child.
      await transaction(pool, scope, db => db.query("UPDATE runs SET parent_operation_id='child' WHERE id=$1", [child]));
      assert.equal((await resolveChild()).status, 'resolved');
      assert.equal((await getRunNodes(pool, sibling, child)).status, 404);
      assert.equal((await getRun(pool, sibling, child)).status, 404);
    });
  } finally { await closePool(); }
}
