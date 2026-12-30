import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import pg from 'pg';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createAlphaEngineBootstrap } from '../src/bootstrap.js';
import { createEngineHttpHandler } from '../src/api/index.js';
import { loadContractValidator } from '../src/alpha/validator.js';
import { EVENT_KINDS, getRunEvents, getRunNodes, listRuns, NODE_STATUSES } from '../src/runs/index.js';
import { fireDueTimer } from '../src/graph/timers.js';
import { prepareGraphWorker } from '../src/graph/host.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import type { ClaimedTask } from '../src/tasks/index.js';

/** Real HTTP and PostgreSQL: run history, list, nodes, cancel and rerun. No skips. */
export async function runControlsContract(settings: ConnectionSettings, ownerSettings: ConnectionSettings): Promise<void> {
  const scope = { tenantId: 'controls', workspaceId: 'w', actorSubject: 'test' };
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  let database!: pg.Pool; let server!: Server; let origin!: string; let stopping!: AbortController;
  const stop = async () => {
    stopping?.abort();
    if (server) { server.closeAllConnections(); await new Promise<void>((done, fail) => server.close(e => e ? fail(e) : done())); }
    if (database) await database.end();
  };
  const restart = async () => {
    await stop(); database = new pg.Pool(settings); stopping = new AbortController();
    const warm = await prepareGraphWorker(); await warm.close();
    server = createServer(createEngineHttpHandler(database, { valid, signal: stopping.signal,
      async authenticate(request) {
        if (request.headers['x-test-worker']) return undefined;
        return { ...scope, ...(request.headers['x-tenant'] ? { tenantId: String(request.headers['x-tenant']) } : {}), ...(request.headers['x-workspace'] ? { workspaceId: String(request.headers['x-workspace']) } : {}) };
      },
      tasks: { alpha: true, async authenticateWorker(request) { return request.headers['x-test-worker'] ? scope : undefined; },
        async credentialForRun() { return { name: 'test-invoke', key: 'token' }; } },
    }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string'); origin = `http://127.0.0.1:${address.port}`;
  };
  type Reply = { status: number; body: any };
  const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const response = await fetch(origin + path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const get = (path: string, headers?: Record<string, string>) => send('GET', path, undefined, headers);
  const post = (path: string, body: unknown, headers?: Record<string, string>) => send('POST', path, body, headers);
  const worker = { 'x-test-worker': 'yes' };
  const claim = async () => (await post('/worker/claim', {}, worker)).body as ClaimedTask | null;
  const complete = (c: ClaimedTask, output: unknown) => post('/worker/complete', { ...c, output }, worker);
  const failWith = (c: ClaimedTask, error: unknown) => post('/worker/fail', { ...c, error }, worker);
  const task = (id: string, next?: string, params: unknown = {}, extra: object = {}) => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'echo', params }, ...(next ? { next } : {}), ...extra });
  let flows = 0; let keys = 0;
  const publish = async (nodes: unknown[], inputs?: unknown) => {
    const flowRef = `controls-${++flows}`;
    const published = await post('/definitions', { flowRef, definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: { ...(inputs ? { inputs } : {}), nodes } } });
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return { flowRef, definitionVersion: '1', compiledPlanHash: published.body.compiledPlanHash as string };
  };
  const start = async (flow: Awaited<ReturnType<typeof publish>>, extra: object = {}) => {
    const receipt = await post('/runs', { ...flow, idempotencyKey: `k${++keys}`, ...extra });
    assert.equal(receipt.status, 201); return receipt.body.runId as string;
  };
  const events = async (runId: string) => {
    const all: any[] = []; let after = 0;
    for (;;) {
      const page = await get(`/runs/${runId}/events?after=${after}&limit=2`);
      assert.equal(page.status, 200); all.push(...page.body.events);
      if (!page.body.events.length || page.body.terminal) return { all, terminal: page.body.terminal as boolean };
      after = page.body.nextAfter;
    }
  };
  const nodes = async (runId: string) => Object.fromEntries(((await get(`/runs/${runId}/nodes`)).body.nodes as any[]).map(n => [n.nodeId, n]));
  const drain = async () => { for (let i = 0; i < 20; i++) if (!await fireDueTimer(database, scope)) return; };
  const count = async (sql: string, runId: string) => transaction(database, scope, async c => (await c.query(sql, [runId])).rowCount);
  const other = { tenant: { 'x-tenant': 'controls-other' }, workspace: { 'x-workspace': 'sibling' } };
  await restart();
  try {
    // ---- 1. Event order and completeness under two parallel branches, with paging.
    const parallel = await publish([{ id: 'p', type: 'parallel', branches: ['left', 'right'], next: 'last' }, task('left'), task('right'), task('last')]);
    for (const mode of ['sequential', 'concurrent']) {
      const runId = await start(parallel, { labels: { team: 'a' } });
      const claims = [(await claim())!, (await claim())!];
      assert.deepEqual(claims.map(c => c.operationId).sort(), ['left', 'right']);
      if (mode === 'concurrent') assert.deepEqual((await Promise.all(claims.map(c => complete(c, c.operationId)))).map(r => r.body.status), ['committed', 'committed']);
      else for (const c of claims) assert.equal((await complete(c, c.operationId)).body.status, 'committed');
      const last = (await claim())!; assert.equal(last.operationId, 'last');
      assert.equal((await events(runId)).terminal, false);
      assert.equal((await complete(last, 'done')).body.status, 'committed');
      const { all, terminal } = await events(runId);
      assert.equal(terminal, true);
      assert.deepEqual(all.map(e => e.sequence), all.map((_, i) => i + 1), 'contiguous, ascending sequences');
      assert.equal(all[0].kind, 'run.started');
      for (const e of all) { assert(EVENT_KINDS.includes(e.kind)); assert(e.at, 'database time'); }
      assert(all.every((e, i) => i === 0 || Date.parse(e.at) >= Date.parse(all[i - 1].at)));
      for (const id of ['p', 'left', 'right', 'last']) for (const kind of ['node.started', 'node.ended']) assert.equal(all.filter(e => e.kind === kind && e.nodeId === id).length, 1, `${mode} ${kind} ${id}`);
      const index = (kind: string, id: string) => all.findIndex(e => e.kind === kind && e.nodeId === id);
      assert(index('node.started', 'p') < index('node.started', 'left') && index('node.ended', 'left') < index('node.started', 'last'));
      assert(index('node.ended', 'right') < index('node.started', 'last') && index('node.ended', 'p') > index('node.ended', 'right'));
      for (const e of all) { assert.equal(e.output, undefined); assert.equal(e.input, undefined); }
      assert.deepEqual(Object.values(await nodes(runId)).map((n: any) => n.status), ['done', 'done', 'done', 'done']);
      // A page beyond the end is empty, terminal, and keeps the caller's position.
      assert.deepEqual((await get(`/runs/${runId}/events?after=${all.length}`)).body, { events: [], nextAfter: all.length, terminal: true });
      assert.deepEqual((await get(`/runs/${runId}/events?after=999`)).body, { events: [], nextAfter: 999, terminal: true });
    }

    // ---- 2. include=data: input and output, each cut at 16 KiB with truncated:true.
    const data = await publish([task('a', undefined, '${input.value}')], { value: { type: 'string', required: true } });
    const big = 'é'.repeat(20000);
    const dataRun = await start(data, { input: { value: big } });
    const dataClaim = (await claim())!; assert.equal((await complete(dataClaim, { big })).body.status, 'committed');
    const plain = (await events(dataRun)).all; assert(plain.every(e => !('input' in e) && !('output' in e) && !('truncated' in e)));
    const withData = (await get(`/runs/${dataRun}/events?include=data`)).body.events as any[];
    const started = withData.find(e => e.kind === 'node.started' && e.nodeId === 'a'), ended = withData.find(e => e.kind === 'node.ended' && e.nodeId === 'a');
    for (const e of [started, ended]) { assert.equal(e.truncated, true); }
    assert(Buffer.byteLength(started.input) <= 16384 && Buffer.byteLength(ended.output) <= 16384);
    assert(started.input.startsWith('{') || started.input.startsWith('"'));
    const small = await start(await publish([task('a', undefined, 'small')]));
    assert.equal((await complete((await claim())!, { ok: 1 })).body.status, 'committed');
    const smallData = (await get(`/runs/${small}/events?include=data`)).body.events as any[];
    assert.deepEqual(smallData.find(e => e.kind === 'node.ended').output, { ok: 1 });
    assert.equal(smallData.find(e => e.kind === 'node.ended').truncated, undefined);
    // A node used twice keeps what each occurrence saw: history does not change as execution moves on.
    const repeated = await publish([{ id: 's', type: 'sequence', steps: ['a', 'a'] }, task('a', undefined, { n: '${input.n}' })], { n: { type: 'number', required: true } });
    const repeatedRun = await start(repeated, { input: { n: 7 } });
    assert.equal((await complete((await claim())!, 'first')).body.status, 'committed');
    const afterFirst = (await get(`/runs/${repeatedRun}/events?include=data`)).body.events as any[];
    assert.equal(afterFirst.filter(e => e.kind === 'node.ended' && e.nodeId === 'a')[0].output, 'first');
    // Between occurrences /nodes describes the second one only: the first one's end is not carried over.
    const secondStart = afterFirst.filter(e => e.kind === 'node.started' && e.nodeId === 'a')[1].at;
    assert.deepEqual((await nodes(repeatedRun)).a, { nodeId: 'a', status: 'ready', attempt: 1, startedAt: secondStart });
    const secondTask = (await claim())!;
    assert.deepEqual((await nodes(repeatedRun)).a, { nodeId: 'a', status: 'running', attempt: 1, startedAt: secondStart });
    assert.equal((await complete(secondTask, 'second')).body.status, 'committed');
    const afterSecond = (await get(`/runs/${repeatedRun}/events?include=data`)).body.events as any[];
    const endedA = afterSecond.filter(e => e.kind === 'node.ended' && e.nodeId === 'a');
    assert.deepEqual(endedA.map(e => e.output), ['first', 'second']);
    assert.deepEqual((await nodes(repeatedRun)).a, { nodeId: 'a', status: 'done', attempt: 1, startedAt: secondStart, endedAt: endedA[1].at });
    assert.deepEqual(afterSecond.slice(0, afterFirst.length), afterFirst, 'earlier events are unchanged by later execution');
    assert.deepEqual(afterSecond.filter(e => e.kind === 'node.started' && e.nodeId === 'a').map(e => e.input), [{ n: 7 }, { n: 7 }]);
    for (const query of ['after=-1', 'after=x', 'limit=0', 'limit=501', 'wait=21', 'wait=-1', 'include=all', 'unknown=1', 'limit=1&limit=2'])
      assert.equal((await get(`/runs/${small}/events?${query}`)).status, 400, query);
    assert.equal((await get(`/runs/${small}/events?limit=500&wait=0&after=0`)).status, 200);
    // Events written before the migration have no time; they are still served.
    await transaction(database, scope, c => c.query("INSERT INTO run_events (tenant_id,workspace_id,run_id,sequence,payload,at) SELECT $1,$2,$3,max(sequence)+1,'{\"kind\":\"legacy\"}',NULL FROM run_events WHERE run_id=$3", [scope.tenantId, scope.workspaceId, small]));
    const legacy = (await get(`/runs/${small}/events?after=0&limit=500`)).body.events.at(-1);
    assert.equal(legacy.kind, 'unknown'); assert.equal(legacy.at, undefined);

    // ---- 3. The waiting read: new work wakes it, a quiet run answers empty, an engine stop never loses or repeats an event.
    const two = await publish([task('a', 'b'), task('b')]);
    const waiting = await start(two);
    const quiet = Date.now(); const empty = await get(`/runs/${waiting}/events?after=2&wait=1`);
    assert(Date.now() - quiet >= 900); assert.deepEqual(empty.body, { events: [], nextAfter: 2, terminal: false });
    const held = Date.now(); const pending = get(`/runs/${waiting}/events?after=2&wait=20`);
    await new Promise(r => setTimeout(r, 500));
    // No database connection is held while waiting: the pool is free for others.
    assert.equal(database.waitingCount + database.totalCount - database.idleCount, 0);
    const first = (await claim())!; assert.equal((await complete(first, 1)).body.status, 'committed');
    const woken = await pending; assert(Date.now() - held < 10000); assert(woken.body.events.length > 0); assert.equal(woken.body.events[0].sequence, 3);
    let position = woken.body.nextAfter as number;
    const seen = [...woken.body.events.map((e: any) => e.sequence)];
    // The deployed bootstrap threads the shutdown signal: a waiting read answers at once when it aborts.
    {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const identity = (caller: string) => ({ issuer: 'iss', audience: 'aud', caller, keyId: 'k', verificationKey: publicKey });
      const shutdown = new AbortController();
      const deployed = createServer(createAlphaEngineBootstrap(database, { facadeIdentity: identity('facade'), workerIdentity: { ...identity('worker'), keyId: 'k' },
        workerScope: scope, invokeRouteSecret: { name: 'test-invoke', key: 'token' }, valid, signal: shutdown.signal }));
      deployed.listen(0, '127.0.0.1'); await once(deployed, 'listening');
      const address = deployed.address(); assert(address && typeof address !== 'string');
      const now = Math.floor(Date.now() / 1000);
      const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
      const data = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'k' })}.${encode({ iss: 'iss', aud: 'aud', sub: 'facade', tenantId: scope.tenantId, workspaceId: scope.workspaceId, actorSubject: 'test', iat: now, nbf: now, exp: now + 60 })}`;
      const authorization = `Bearer ${data}.${sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
      try {
        const begun = Date.now();
        const read = fetch(`http://127.0.0.1:${address.port}/runs/${waiting}/events?after=${position}&wait=20`, { headers: { authorization } });
        await new Promise(r => setTimeout(r, 400));
        shutdown.abort();
        const answer = await read; assert.equal(answer.status, 200);
        assert.deepEqual(await answer.json(), { events: [], nextAfter: position, terminal: false });
        assert(Date.now() - begun < 5000, 'shutdown ends the waiting read');
      } finally { deployed.closeAllConnections(); await new Promise<void>(done => deployed.close(() => done())); }
    }
    // Graceful stop during a wait: it answers at once with nothing new.
    const interrupted = get(`/runs/${waiting}/events?after=${position}&wait=20`);
    await new Promise(r => setTimeout(r, 300));
    stopping.abort();
    const stopped = await interrupted; assert.equal(stopped.status, 200); assert.deepEqual(stopped.body, { events: [], nextAfter: position, terminal: false });
    // Hard stop during a wait: the caller's connection fails, resuming from its position loses nothing.
    await restart();
    const killed = fetch(`${origin}/runs/${waiting}/events?after=${position}&wait=20`).then(() => 'answered', () => 'failed');
    await new Promise(r => setTimeout(r, 300));
    server.closeAllConnections(); await restart(); assert.equal(await killed, 'failed');
    const second = (await claim())!; assert.equal(second.operationId, 'b'); assert.equal((await complete(second, 2)).body.status, 'committed');
    const rest = await get(`/runs/${waiting}/events?after=${position}&wait=5`);
    seen.push(...rest.body.events.map((e: any) => e.sequence)); position = rest.body.nextAfter;
    assert.equal(rest.body.terminal, true);
    const full = (await events(waiting)).all.map(e => e.sequence);
    assert.deepEqual(seen, full.filter(sequence => sequence > 2), 'no event lost or repeated across stops');
    // A waiting read ends when the run ends.
    const ending = await start(await publish([{ id: 'w', type: 'wait', duration: 'PT1S' }]));
    const endWait = get(`/runs/${ending}/events?after=2&wait=20`);
    await new Promise(r => setTimeout(r, 1300)); await drain();
    const ended2 = await endWait; assert.equal(ended2.status, 200);
    assert.equal(ended2.body.terminal, true); assert.equal(ended2.body.events.at(-1).kind, 'node.ended');

    // ---- 4. Cancel against a claim, a completion and a timer at the same moment.
    const cancel = (runId: string, idempotencyKey: string, reason?: string) => post(`/runs/${runId}/cancel`, { idempotencyKey, ...(reason ? { reason } : {}) });
    for (let round = 0; round < 6; round++) {
      const runId = await start(two);
      const [cancelled, claimed] = await Promise.all([cancel(runId, 'c'), claim()]);
      assert.deepEqual(cancelled, { status: 200, body: { runId, executionStatus: 'terminal', terminalOutcome: 'cancelled' } });
      assert.equal((await get(`/runs/${runId}`)).body.terminalOutcome, 'cancelled');
      if (claimed) {
        assert.equal(claimed.runId, runId);
        assert.deepEqual((await post('/worker/heartbeat', claimed, worker)).body, { accepted: false, cancelRequested: true });
        assert.equal((await complete(claimed, 'late')).body.status, 'stale');
        assert.equal((await post('/worker/begin', claimed, worker)).body.accepted, false);
      }
      assert.equal(await claim(), null);
      assert.equal(await count('SELECT 1 FROM timers WHERE run_id=$1', runId), 0);
      assert.equal((await events(runId)).all.filter(e => e.kind === 'run.cancelled').length, 1);
    }
    for (let round = 0; round < 6; round++) {
      const runId = await start(two);
      const a = (await claim())!;
      const [cancelled, completed] = await Promise.all([cancel(runId, 'c', 'race'), complete(a, 1)]);
      assert.equal(cancelled.status, 200); assert(['committed', 'stale'].includes(completed.body.status));
      assert.equal((await get(`/runs/${runId}`)).body.terminalOutcome, 'cancelled');
      assert.equal(await claim(), null);
      assert.equal((await complete(a, 2)).body.status, 'stale');
      const log = (await events(runId)).all; assert.equal(log.at(-1).kind, 'run.cancelled'); assert.equal(log.at(-1).reason, 'race');
      assert.deepEqual(log.map(e => e.sequence), log.map((_, i) => i + 1));
      assert(Object.values(await nodes(runId)).every((n: any) => ['done', 'cancelled'].includes(n.status)));
    }
    const timed = await publish([{ id: 'w', type: 'wait', duration: 'PT0S', next: 't' }, task('t')]);
    for (let round = 0; round < 6; round++) {
      const runId = await start(timed);
      const [cancelled] = await Promise.all([cancel(runId, 'c'), fireDueTimer(database, scope)]);
      assert.equal(cancelled.status, 200);
      await drain();
      assert.equal(await claim(), null);
      assert.equal(await count('SELECT 1 FROM timers WHERE run_id=$1', runId), 0);
      assert.equal((await get(`/runs/${runId}`)).body.terminalOutcome, 'cancelled');
    }
    // Retry and lease timers go with the run, and the leased worker is told to stop.
    const retrying = await start(await publish([task('a', undefined, {}, { retryPolicy: { maxAttempts: 3, initialInterval: 'PT1S', timeouts: { startToClose: 'PT30S' } } })]));
    const leased = (await claim())!; assert(((await count('SELECT 1 FROM timers WHERE run_id=$1', retrying)) ?? 0) > 0);
    assert.equal((await post('/worker/heartbeat', leased, worker)).body.accepted, true);
    assert.equal((await cancel(retrying, 'c')).status, 200);
    assert.equal(await count('SELECT 1 FROM timers WHERE run_id=$1', retrying), 0);
    assert.deepEqual((await post('/worker/heartbeat', leased, worker)).body, { accepted: false, cancelRequested: true });
    assert.deepEqual((await post('/worker/heartbeat', { ...leased, fencingToken: '999' }, worker)).body, { accepted: false, cancelRequested: false });
    await drain(); assert.equal((await get(`/runs/${retrying}`)).body.terminalOutcome, 'cancelled');
    // Idempotency and already-terminal answers.
    const doneRun = await start(await publish([task('a')])); assert.equal((await complete((await claim())!, 'x')).body.status, 'committed');
    const refused = await cancel(doneRun, 'k1');
    assert.deepEqual(refused, { status: 409, body: { reason: 'already_terminal', runId: doneRun, executionStatus: 'terminal', terminalOutcome: 'succeeded' } });
    assert.deepEqual(await cancel(doneRun, 'k1'), refused);
    const again = await start(two); const first200 = await cancel(again, 'same', 'why');
    assert.deepEqual(await cancel(again, 'same', 'other reason'), first200);
    const second409 = await cancel(again, 'different');
    assert.deepEqual(second409, { status: 409, body: { reason: 'already_terminal', runId: again, executionStatus: 'terminal', terminalOutcome: 'cancelled' } });
    assert.deepEqual(await cancel(again, 'same'), first200);
    for (const body of [{}, { idempotencyKey: '' }, { idempotencyKey: 'k', extra: 1 }, { idempotencyKey: 'k', reason: 3 }]) assert.equal((await post(`/runs/${again}/cancel`, body)).status, 400);
    assert.equal((await cancel('missing', 'k')).status, 404);
    // Cancelled node states.
    const stages = await publish([{ id: 's', type: 'sequence', steps: ['one', 'two', 'three'] }, task('one'), task('two'), task('three')]);
    const staged = await start(stages); const one = (await claim())!;
    let view = await nodes(staged); assert.deepEqual([view.s.status, view.one.status, view.two.status, view.three.status], ['running', 'running', 'pending', 'pending']);
    assert.equal(view.one.attempt, 1); assert(view.one.startedAt); assert.equal(view.one.endedAt, undefined);
    assert.equal((await cancel(staged, 'c')).status, 200); void one;
    view = await nodes(staged); assert.deepEqual([view.s.status, view.one.status, view.two.status, view.three.status], ['cancelled', 'cancelled', 'cancelled', 'cancelled']);
    assert(view.one.endedAt);

    // ---- 5. Node states: ready, waiting, failed, skipped, done.
    const mixed = await publish([{ id: 'branch', type: 'branch', arms: [{ when: 'input.go', next: 'yes' }], default: 'no' }, task('yes'), task('no')], { go: { type: 'boolean', default: true } });
    const run5 = await start(mixed);
    assert.deepEqual((await nodes(run5)).yes.status, 'ready');
    const yes = (await claim())!; assert.equal((await nodes(run5)).yes.status, 'running');
    assert.equal((await complete(yes, 1)).body.status, 'committed');
    view = await nodes(run5); assert.deepEqual([view.branch.status, view.yes.status, view.no.status], ['done', 'done', 'skipped']);
    assert.deepEqual(Object.keys(view), ['branch', 'yes', 'no']); for (const n of Object.values(view) as any[]) assert(NODE_STATUSES.includes(n.status));
    const sleeper = await start(await publish([{ id: 'w', type: 'wait', duration: 'PT1H' }]));
    assert.equal((await nodes(sleeper)).w.status, 'waiting'); assert.equal((await cancel(sleeper, 'c')).status, 200);
    const fails = await publish([{ id: 'p', type: 'parallel', branches: ['x', 'y'] }, task('x'), task('y')]);
    const failing = await start(fails); const cx = (await claim())!, cy = (await claim())!;
    const failed = cx.operationId === 'x' ? cx : cy; void cy;
    assert.equal((await failWith(failed, { code: 'BOOM', retryable: false })).body.status, 'committed');
    view = await nodes(failing); assert.deepEqual([view.p.status, view.x.status, view.y.status], ['failed', 'failed', 'cancelled']);
    const retryFlow = await start(await publish([task('a', undefined, {}, { retryPolicy: { maxAttempts: 2, initialInterval: 'PT1H' } })]));
    assert.equal((await failWith((await claim())!, { code: 'RETRY_ME', retryable: true })).body.status, 'committed');
    view = await nodes(retryFlow); assert.equal(view.a.status, 'waiting'); assert.equal(view.a.attempt, 1);
    assert.equal((await cancel(retryFlow, 'c')).status, 200);

    // ---- 6. Rerun of a succeeded, a failed and a cancelled run.
    const rerunFlow = await publish([task('a', undefined, '${input.n}')], { n: { type: 'number', required: true } });
    const attributes = { tier: { type: 'string', value: 'gold' }, n: { type: 'number', value: 3 } };
    const make = async (outcome: 'succeeded' | 'failed' | 'cancelled') => {
      const runId = await start(rerunFlow, { input: { n: outcome.length }, labels: { team: 'x', outcome }, attributes });
      if (outcome === 'cancelled') await cancel(runId, 'c');
      else { const c = (await claim())!; await (outcome === 'succeeded' ? complete(c, 1) : failWith(c, { code: 'NO', retryable: false })); }
      assert.equal((await get(`/runs/${runId}`)).body.terminalOutcome, outcome);
      return runId;
    };
    for (const outcome of ['succeeded', 'failed', 'cancelled'] as const) {
      const source = await make(outcome);
      const rerun = await post(`/runs/${source}/rerun`, { idempotencyKey: 'again' });
      assert.equal(rerun.status, 201); assert.deepEqual(Object.keys(rerun.body).sort(), ['acceptance', 'rerunOf', 'runId']);
      assert.equal(rerun.body.rerunOf, source); assert.notEqual(rerun.body.runId, source);
      assert.deepEqual(await post(`/runs/${source}/rerun`, { idempotencyKey: 'again' }), { status: 200, body: rerun.body });
      const second = await post(`/runs/${source}/rerun`, { idempotencyKey: 'another' });
      assert.equal(second.status, 201); assert.notEqual(second.body.runId, rerun.body.runId);
      const next = (await claim())!; assert.equal(next.runId, rerun.body.runId); assert.equal(next.input, outcome.length);
      await transaction(database, scope, async c => {
        const rows = (await c.query(`SELECT r.id,r.plan_hash,r.rerun_of,r.request,e.reference,e.revoked_at FROM runs r JOIN execution_authorities e ON (e.tenant_id,e.workspace_id,e.run_id)=(r.tenant_id,r.workspace_id,r.id) WHERE r.id = ANY($1) ORDER BY r.rerun_of NULLS FIRST`, [[source, rerun.body.runId]])).rows;
        assert.equal(rows.length, 2); const [old, fresh] = rows;
        assert.equal(fresh.plan_hash, old.plan_hash); assert.equal(fresh.rerun_of, source); assert.equal(old.rerun_of, null);
        assert.notEqual(fresh.reference, old.reference); assert.equal(fresh.revoked_at, null);
        for (const field of ['input', 'labels', 'attributes', 'flowRef', 'definitionVersion', 'compiledPlanHash']) assert.deepEqual(fresh.request[field], old.request[field], field);
      });
      assert.equal((await complete(next, 1)).body.status, 'committed');
      const second2 = (await claim())!; assert.equal((await complete(second2, 1)).body.status, 'committed');
      // A rerun of a rerun keeps the original input.
      const chained = await post(`/runs/${rerun.body.runId}/rerun`, { idempotencyKey: 'chain' });
      assert.equal(chained.status, 201); assert.equal(chained.body.rerunOf, rerun.body.runId);
      assert.equal(((await claim())!).input, outcome.length);
      const listed = (await get(`/runs?limit=200`)).body.runs.find((r: any) => r.runId === rerun.body.runId); assert.equal(listed.rerunOf, source);
    }
    while (await claim());
    assert.equal((await post('/runs/missing/rerun', { idempotencyKey: 'k' })).status, 404);
    assert.equal((await post(`/runs/${doneRun}/rerun`, { idempotencyKey: '' })).status, 400);
    assert.equal((await post(`/runs/${doneRun}/rerun`, { idempotencyKey: 'k', input: {} })).status, 400);
    // Runs that predate the retained start request cannot be rerun.
    await transaction(database, scope, c => c.query("UPDATE runs SET request=NULL WHERE id=$1", [doneRun]));
    await transaction(database, scope, c => c.query("DELETE FROM start_idempotency WHERE run_id=$1", [doneRun]));
    assert.deepEqual(await post(`/runs/${doneRun}/rerun`, { idempotencyKey: 'old' }), { status: 409, body: { reason: 'rerun_unavailable' } });

    // ---- 7. The run list: newest first, stable cursor, no data.
    const listFlow = await publish([task('a')]);
    const created: string[] = [];
    for (let i = 0; i < 5; i++) created.unshift(await start(listFlow, { labels: { i: String(i) } }));
    // Older runs have no stored flow reference; the pinned plan still supplies it.
    await transaction(database, scope, c => c.query('UPDATE runs SET flow_ref=NULL WHERE id=$1', [created[2]]));
    const everything: string[] = []; let cursor: string | undefined; const pages: number[] = [];
    for (let guard = 0; guard < 100; guard++) {
      const page = await get(`/runs?flowRef=${listFlow.flowRef}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.equal(page.status, 200); pages.push(page.body.runs.length); everything.push(...page.body.runs.map((r: any) => r.runId));
      if (guard === 0) await start(listFlow); // a run created mid-listing neither repeats nor drops an older one
      cursor = page.body.nextCursor; if (!cursor) break;
    }
    assert.deepEqual(everything, created); assert.deepEqual(pages, [2, 2, 1]);
    const item = (await get(`/runs?flowRef=${listFlow.flowRef}&limit=1`)).body.runs[0];
    assert.deepEqual(Object.keys(item).sort(), ['definitionVersion', 'flowRef', 'outcome', 'runId', 'startedAt', 'status']);
    assert.equal(item.flowRef, listFlow.flowRef); assert.equal(item.definitionVersion, '1'); assert.equal(item.status, 'running'); assert.equal(item.outcome, 'none');
    const all = (await get('/runs?limit=200')).body.runs as any[];
    assert(all.every((r, i) => i === 0 || Date.parse(all[i - 1].startedAt) >= Date.parse(r.startedAt)));
    assert(all.every(r => !('input' in r) && !('output' in r) && !('error' in r)));
    const finished = all.find(r => r.runId === doneRun); assert.equal(finished.outcome, 'succeeded'); assert(finished.finishedAt); assert(Date.parse(finished.finishedAt) >= Date.parse(finished.startedAt));
    const cancelledOnly = (await get('/runs?status=cancelled&limit=200')).body.runs as any[];
    assert(cancelledOnly.length > 0 && cancelledOnly.every(r => r.outcome === 'cancelled'));
    assert((await get('/runs?status=running&limit=200')).body.runs.every((r: any) => r.status === 'running'));
    assert((await get('/runs?status=terminal&limit=200')).body.runs.every((r: any) => r.status === 'terminal'));
    assert.deepEqual((await get('/runs?flowRef=nothing')).body, { runs: [] });
    for (const query of ['limit=0', 'limit=201', 'status=bogus', 'cursor=!!', 'flowRef=', 'other=1', 'limit=1&limit=2']) assert.equal((await get(`/runs?${query}`)).status, 400, query);
    assert.equal((await get(`/runs/${again}?limit=1`)).status, 400);
    assert.equal((await post('/runs?x=1', {})).status, 400);

    // ---- 8. Another tenant and a sibling workspace get 404 on every route.
    const victim = await start(two); const mine = (await get(`/runs/${victim}/nodes`)).status; assert.equal(mine, 200);
    for (const [name, headers] of Object.entries(other)) {
      for (const path of [`/runs/${victim}`, `/runs/${victim}/events`, `/runs/${victim}/events?wait=1`, `/runs/${victim}/nodes`])
        assert.deepEqual(await get(path, headers), { status: 404, body: { reason: 'not_found' } }, `${name} ${path}`);
      for (const action of ['cancel', 'rerun']) assert.deepEqual(await post(`/runs/${victim}/${action}`, { idempotencyKey: 'x' }, headers), { status: 404, body: { reason: 'not_found' } }, `${name} ${action}`);
      assert.deepEqual((await get('/runs?limit=200', headers)).body, { runs: [] }, name);
    }
    assert.equal((await get(`/runs/${victim}`)).body.terminalOutcome, 'none');
    assert.equal((await events(victim)).all.some(e => e.kind === 'run.cancelled'), false);
    // Controls and worker boundaries: the service identity has no authority over the public routes.
    assert.equal((await get('/runs', worker)).status, 401);
    assert.equal((await post(`/runs/${victim}/cancel`, { idempotencyKey: 'w' }, worker)).status, 401);

    // ---- 9. A read is one snapshot: what a second connection commits between its queries is not seen.
    // The wrapper commits right after the first query that matches, while the read's transaction is still open.
    const interleaved = (pattern: RegExp, commit: () => Promise<void>) => {
      const hook = { fired: false, pool: { async connect() {
        const client = await database.connect();
        return { async query(text: string, values?: unknown[]) {
          const result = await client.query(text, values);
          if (!hook.fired && pattern.test(text)) { hook.fired = true; await commit(); }
          return result;
        }, on: client.on.bind(client), off: client.off.bind(client), release: (error?: Error) => client.release(error) };
      } } as unknown as pg.Pool };
      return hook;
    };
    while (await claim());
    for (const point of [/FROM runs\b/, /FROM run_events\b/, /SELECT state FROM node_occurrences\b/]) {
      for (const change of ['repeated node', 'cancellation'] as const) {
        const runId = await start(change === 'repeated node' ? repeated : stages, change === 'repeated node' ? { input: { n: 1 } } : {});
        const held = (await claim())!; assert.equal(held.runId, runId);
        const commit = async () => {
          if (change === 'cancellation') assert.equal((await cancel(runId, 'snapshot')).status, 200);
          else assert.equal((await complete(held, 'first')).body.status, 'committed');
        };
        const before = (await get(`/runs/${runId}/nodes`)).body;
        const read = interleaved(point, commit);
        assert.deepEqual(await getRunNodes(read.pool, scope, runId), { status: 200, body: before }, `nodes: ${change} after ${point}`);
        assert(read.fired);
        assert.notDeepEqual((await get(`/runs/${runId}/nodes`)).body, before, 'the change did commit');
        await cancel(runId, 'cleanup');
      }
    }
    for (const change of ['repeated node', 'cancellation'] as const) {
      const runId = await start(change === 'repeated node' ? repeated : stages, change === 'repeated node' ? { input: { n: 1 } } : {});
      const held = (await claim())!; assert.equal(held.runId, runId);
      const before = (await get(`/runs/${runId}/events?limit=500`)).body;
      const read = interleaved(/FROM runs\b/, async () => {
        if (change === 'cancellation') assert.equal((await cancel(runId, 'snapshot')).status, 200);
        else assert.equal((await complete(held, 'first')).body.status, 'committed');
      });
      assert.deepEqual(await getRunEvents(read.pool, scope, runId, { limit: '500' }), { status: 200, body: before }, `events: ${change}`);
      assert(read.fired);
      assert((await get(`/runs/${runId}/events?limit=500`)).body.events.length > before.events.length, 'the change did commit');
      await cancel(runId, 'cleanup');
    }
    // RC1: exact time borders, ORed states, tied microseconds and bound cursors over HTTP.
    const range = 'flowRef=range&startedAfter=2026-01-01T00:00:00Z&startedBefore=2026-01-02T00:00:00Z&status=running&status=failed';
    const seed = async (tenantId: string, workspaceId: string, id: string, at: string | null, status = 'running', outcome = 'none') => transaction(database, { tenantId, workspaceId }, c => c.query(
      `INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version,flow_ref,created_at)
       VALUES ($1,$2,$3,$4,'range-plan','v1','range',$5)`, [tenantId, workspaceId, id, JSON.stringify({ executionStatus: status, terminalOutcome: outcome }), at]));
    await seed('controls', 'w', 'range-low', '2026-01-01T00:00:00Z');
    await seed('controls', 'w', 'range-a', '2026-01-01T12:00:00.123456Z', 'terminal', 'failed');
    await seed('controls', 'w', 'range-b', '2026-01-01T12:00:00.123456Z');
    await seed('controls', 'w', 'range-wait', '2026-01-01T13:00:00Z', 'waiting');
    await seed('controls', 'w', 'range-high', '2026-01-02T00:00:00Z');
    await seed('controls', 'w', 'range-null', null);
    await seed('controls', 'w', 'range-null-a', null);
    await seed('controls-other', 'w', 'range-foreign', '2026-01-01T12:00:00Z');
    await seed('controls', 'sibling', 'range-sibling', '2026-01-01T12:00:00Z');
    const ids = (reply: Reply) => { assert.equal(reply.status, 200); return reply.body.runs.map((r: any) => r.runId); };
    assert.deepEqual(ids(await get(`/runs?${range}`)), ['range-b', 'range-a', 'range-low']);
    assert(ids(await get('/runs?flowRef=range')).includes('range-null'), 'unbounded legacy rows still sort last');
    const unbounded: string[] = [];
    let legacyCursor: string | undefined;
    do {
      const page = await get(`/runs?flowRef=range&limit=1${legacyCursor ? `&cursor=${legacyCursor}` : ''}`);
      assert.equal(page.status, 200);
      unbounded.push(...ids(page));
      legacyCursor = page.body.nextCursor;
    } while (legacyCursor);
    assert.deepEqual(unbounded.slice(-2), ['range-null-a', 'range-null']);
    assert.equal(new Set(unbounded).size, unbounded.length);
    assert.equal((await get(`/runs?cursor=${Buffer.from(JSON.stringify([null, 'old-id'])).toString('base64url')}`)).status, 400);
    assert(!ids(await get('/runs?flowRef=range&startedBefore=2026-01-02T00:00:00Z')).includes('range-null'));
    assert.deepEqual(ids(await get('/runs?flowRef=range&startedAfter=2026-01-02T00:00:00Z')), ['range-high']);
    for (const bound of ['0000-01-01T00:00:00Z', '2025-12-31T23:59:60Z', '2026-01-01T00:00:00%2B23:59'])
      assert.equal((await get(`/runs?flowRef=range&startedAfter=${bound}`)).status, 200, bound);
    const firstRange = await get(`/runs?${range}&limit=1`);
    assert.deepEqual(ids(firstRange), ['range-b']);
    const rangeCursor = firstRange.body.nextCursor; assert(rangeCursor);
    await seed('controls', 'w', 'range-new', '2026-01-01T23:00:00Z');
    assert.deepEqual(ids(await get(`/runs?${range}&limit=2&cursor=${rangeCursor}`)), ['range-a', 'range-low']);
    const equivalent = range.replace('status=running&status=failed', 'status=failed&status=running').replace('2026-01-01T00:00:00Z', '2026-01-01T01:00:00%2B01:00');
    assert.deepEqual(ids(await get(`/runs?${equivalent}&cursor=${rangeCursor}`)), ['range-a', 'range-low']);
    for (const changed of [range.replace('flowRef=range', 'flowRef=other'), range.replace('&status=failed', ''), range.replace('2026-01-02', '2026-01-03'), range.replace('2026-01-01T00', '2025-01-01T00'), ''])
      assert.equal((await get(`/runs?${changed}${changed ? '&' : ''}cursor=${rangeCursor}`)).status, 400);
    for (const headers of Object.values(other)) {
      assert.equal((await get(`/runs?${range}&cursor=${rangeCursor}`, headers)).status, 400);
      assert(ids(await get(`/runs?${range}`, headers)).every((id: string) => ['range-foreign', 'range-sibling'].includes(id)));
    }
    assert.deepEqual(ids(await get('/runs?flowRef=range&startedAfter=2026-01-01T12:00:00.1234561Z&startedBefore=2026-01-01T12:00:00.1234562Z')), []);
    assert.deepEqual(ids(await get('/runs?flowRef=range&startedAfter=2026-01-01T12:00:00.123456Z&startedBefore=2026-01-01T12:00:00.1234561Z')), ['range-b', 'range-a']);
    for (const bad of ['startedAfter=', 'startedAfter=2026-01-01T00:00:00Z%0A', 'startedBefore=2026-01-01', 'startedAfter=2026-01-01T00:00:00', 'startedAfter=2026-02-30T00:00:00Z', 'startedAfter=2026-01-01T24:00:00Z', 'startedBefore=2026-01-01T00:00:00%2B24:00', 'startedAfter=2026-01-02T00:00:00Z&startedBefore=2026-01-01T00:00:00Z', 'startedAfter=2026-01-01T00:00:00Z&startedBefore=2026-01-01T01:00:00%2B01:00', 'startedAfter=x&startedAfter=y', 'status=', 'status=running&status=bogus', Array(8).fill('status=running').join('&')])
      assert.equal((await get(`/runs?${bad}`)).status, 400, bad);
    assert.equal((await get(`/runs?${Array(7).fill('status=running').join('&')}`)).status, 200);

    // Run the real list query, including RLS and the lateral plan lookup, over 50,000 rows.
    for (const workspaceId of ['w', 'sibling']) await transaction(database, { tenantId: 'list-plan', workspaceId }, c => c.query(
      `INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version,flow_ref,created_at)
       SELECT 'list-plan',$1,'bulk-' || i, jsonb_build_object('executionStatus', CASE WHEN i%4000=0 THEN 'terminal' WHEN i%2=0 THEN 'running' ELSE 'terminal' END, 'terminalOutcome', CASE WHEN i%4000=0 THEN 'cancelled' WHEN i%2=0 THEN 'none' ELSE 'failed' END),
         'bulk-plan','v1',CASE WHEN i<=20 THEN 'rare' ELSE 'flow-' || (i%5) END, '2026-01-01'::timestamptz + i * interval '1 second'
       FROM generate_series(1, CASE WHEN $1='w' THEN 40000 ELSE 10000 END) i`, [workspaceId]));
    const owner = new pg.Client(ownerSettings);
    await owner.connect();
    try { await owner.query('VACUUM ANALYZE runs'); } finally { await owner.end(); }
    let plans: any[] = [];
    const explained = { async connect() {
      const client = await database.connect();
      return { on: client.on.bind(client), off: client.off.bind(client), release: (error?: Error) => client.release(error), async query(sql: string, values?: unknown[]) {
        if (sql.startsWith('SELECT * FROM (')) plans = (await client.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, values)).rows[0]['QUERY PLAN'];
        return client.query(sql, values);
      } };
    } } as unknown as pg.Pool;
    const planScope = { tenantId: 'list-plan', workspaceId: 'w' };
    const filters = { flowRef: 'rare', status: ['running', 'failed'], startedAfter: '2026-01-01T00:00:00Z', startedBefore: '2026-01-01T06:00:00Z' };
    const assertBounds = () => {
      const conditions: string[] = [];
      const visit = (node: any): void => {
        if (node['Index Cond'] && (node['Relation Name'] === 'runs' || node['Index Name']?.startsWith('runs_'))) conditions.push(node['Index Cond']);
        for (const child of node.Plans ?? []) visit(child);
      };
      visit(plans[0].Plan);
      assert(conditions.some(c => /created_at >=/.test(c) && /created_at </.test(c)), JSON.stringify(plans));
    };
    const narrow = await listRuns(explained, planScope, { startedAfter: '2026-01-01T01:00:00Z', startedBefore: '2026-01-01T01:01:00Z' });
    assert.equal(narrow.status, 200);
    assertBounds();
    const narrowPlan = plans;
    const checkPlan = (node: any): void => {
      if (node['Relation Name'] === 'runs') assert.notEqual(node['Node Type'], 'Seq Scan', JSON.stringify(plans));
      for (const child of node.Plans ?? []) checkPlan(child);
    };
    checkPlan(narrowPlan[0].Plan);
    const planNodes = (node: any): any[] => [node, ...(node.Plans ?? []).flatMap(planNodes)];
    for (const query of [{ flowRef: 'rare' }, filters, { flowRef: 'missing' }]) {
      const planned = await listRuns(explained, planScope, query);
      assert.equal(planned.status, 200);
      checkPlan(plans[0].Plan);
      assert(planNodes(plans[0].Plan).some(n => n['Index Name'] === 'runs_list_flow_time' && /flow_ref =/.test(n['Index Cond'] ?? '')), JSON.stringify(plans));
      if ('startedAfter' in query) assertBounds();
      if (planned.status === 200) assert.equal(planned.body.runs.length, query.flowRef === 'missing' ? 0 : 20);
    }
    // Rare and absent states must seek within the scoped state index, without flowRef.
    for (const workspaceId of ['w', 'sibling']) {
      for (const status of [['cancelled'], ['waiting'], ['waiting', 'cancelled'], ['terminal', 'failed']]) {
        for (const ranged of [false, true]) {
          const bounds = ranged ? { startedAfter: '2026-01-01T01:00:00Z', startedBefore: '2026-01-01T11:00:00Z' } : {};
          const scope = { tenantId: 'list-plan', workspaceId };
          const planned = await listRuns(explained, scope, { status, ...bounds });
          assert.equal(planned.status, 200);
          checkPlan(plans[0].Plan);
          const scans = planNodes(plans[0].Plan).filter(n => n['Relation Name'] === 'runs');
          const read = scans.reduce((total, n) => total + ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'], 0);
          assert(read <= 4 * 51, JSON.stringify(plans));
          const reference = await transaction(database, scope, c => c.query<{ id: string }>(
            `SELECT id FROM runs WHERE tenant_id=$1 AND workspace_id=$2
             AND (state->>'executionStatus'=ANY($3::text[]) OR state->>'terminalOutcome'=ANY($3::text[]))
             ${ranged ? 'AND created_at >= $4::timestamptz AND created_at < $5::timestamptz' : ''}
             ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 50`,
            ranged ? [scope.tenantId, workspaceId, status, bounds.startedAfter, bounds.startedBefore] : [scope.tenantId, workspaceId, status]));
          if (planned.status === 200) {
            const ids = planned.body.runs.map(r => r.runId);
            assert.deepEqual(ids, reference.rows.map(r => r.id));
            assert.equal(new Set(ids).size, ids.length);
          }
        }
      }
    }
    // A deep page seeks directly to the key, rather than filtering 30,000 newer runs.
    const firstPage = await listRuns(database, planScope, {});
    assert.equal(firstPage.status, 200);
    if (firstPage.status === 200) {
      const decoded = JSON.parse(Buffer.from(firstPage.body.nextCursor!, 'base64url').toString());
      decoded[0] = '2026-01-01T02:46:41.000000Z';
      decoded[1] = 'bulk-10001';
      const deep = await listRuns(explained, planScope, { cursor: Buffer.from(JSON.stringify(decoded)).toString('base64url') });
      assert.equal(deep.status, 200);
      checkPlan(plans[0].Plan);
      const scans = planNodes(plans[0].Plan).filter(n => n['Relation Name'] === 'runs');
      assert(scans.some(n => /ROW\(created_at, id\) </.test(n['Index Cond'] ?? '')), JSON.stringify(plans));
      assert(scans.every(n => (n['Rows Removed by Filter'] ?? 0) < 100), JSON.stringify(plans));
    }
  } finally { await stop(); }
}
