import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { resolve } from 'node:path';
import { createEngineApi } from '../api/index.js';
import { loadContractValidator } from '../alpha/validator.js';
import { publishDefinition } from '../definitions/index.js';
import { clusterApi, withNamespace } from '../persistence/harness.js';
import { transaction } from '../persistence/index.js';
import { migrate } from '../persistence/migrate.js';
import { dropTestDatabase, observeTestPool } from '../persistence/test-cleanup.js';
import { completeTask, getRun, startRun } from '../runs/index.js';
import { beginTaskInvoke, claimTask, type WorkerClaim } from '../tasks/index.js';
import { runControlsContract } from '../../test/run-controls-contract.js';
import { fireDueTimer } from './timers.js';
import { graphStateId } from './persistence.js';
import type { GraphPlan, Node } from './types.js';

/** Real API contracts, transactions, worker dispatch and reconnect; never skipped. */
test('continuation graph survives PostgreSQL reconnect and dispatches only remaining tasks', async () => {
  for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'])
    if (!process.env[name]) throw Error(`Missing database setting ${name}`);
  await withNamespace(clusterApi(), process.env, async () => {
    const settings = { host: process.env.PGHOST!, port: Number(process.env.PGPORT), user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE!, max: 2 };
    const suffix = randomBytes(8).toString('hex');
    const database = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = new pg.Client(settings);
    await admin.connect();
    let pool: pg.Pool | undefined;
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      const ownerSettings = { ...settings, database, user: owner, password };
      await migrate(ownerSettings, runtime);
      const runtimeSettings = { ...ownerSettings, user: runtime };
      pool = observeTestPool(new pg.Pool(runtimeSettings));
      const scope = { tenantId: 'continuation', workspaceId: 'w', actorSubject: 'test' };
      const plan: GraphPlan = { interpreterVersion: 'beta-graph-v1', graph: { inputs:{seed:{type:'string',required:true}}, nodes: [
        { id: 'a', type: 'task', taskType: 'http.request', next: 'b' },
        { id: 'b', type: 'task', taskType: 'http.request', input: { previous: '${nodes.a.output}' }, next: 'c' },
        { id: 'c', type: 'task', taskType: 'http.request' },
      ] } };
      const publication = await publishDefinition(pool, scope, { flowRef: 'f', definitionVersion: '1', definition: { apiVersion: 'v1.0', graph: plan.graph } });
      assert.equal(publication.status, 201);
      assert('compiledPlanHash' in publication.body);
      const hash = publication.body.compiledPlanHash;
      const started = await startRun(pool, scope, { flowRef: 'f', definitionVersion: '1', compiledPlanHash: hash, idempotencyKey: 'start', input:{seed:'kept'}, labels:{saved:'label'}, attributes:{saved:{type:'string',value:'attribute'}} });
      assert.equal(started.status, 201);
      assert('runId' in started.body);
      const sourceId = started.body.runId;
      const valid = await loadContractValidator(resolve('../engine-api/contracts'));
      const api = (method: string, path: string, body?: unknown, context = scope) =>
        createEngineApi(pool!, { valid, async authenticate(value: typeof scope) { return value; } })({ method, path, body }, context);
      const rerun = (key: string, extra: object = {}) => api('POST', `/runs/${sourceId}/rerun`, { idempotencyKey: key, from: 'failed', ...extra });
      assert.deepEqual(await rerun('not-failed'), { status: 409, body: { reason: 'run_not_failed' } });
      assert.equal((await api('POST', `/runs/${sourceId}/rerun`, { idempotencyKey: 'foreign', from: 'failed' }, { ...scope, tenantId: 'other' })).status, 404);
      const calls: string[] = [];
      const claim = async (invoke = true, taskTypes: ('http.request' | 'functions.invoke')[] = ['http.request']) => {
        const c = await claimTask(pool!, scope, { alpha: true, omitInvokeReferences: true, async credentialForRun() { throw Error('Hosted claims must not resolve an invoke credential'); } }, taskTypes);
        assert.ok(c);
        if (invoke) {
          assert.equal(await beginTaskInvoke(pool!, scope, c), true);
          calls.push(c.nodeId!);
        }
        return c;
      };
      const complete = async (c: WorkerClaim, result: { status: 'completed'; output: unknown } | { status: 'failed'; error: unknown }) => {
        assert.equal((await completeTask(pool!, scope, { ...c, expectedRevision: BigInt(c.expectedRevision), result })).status, 'committed');
      };
      await complete(await claim(), { status: 'completed', output: { value: 'A' } });
      await complete(await claim(), { status: 'failed', error: { code: 'DEFINITIVE_FAILURE', retryable: false } });
      const legacy = await api('POST', `/runs/${sourceId}/rerun`, {idempotencyKey:'legacy-options',repeatUnknown:true});
      assert.equal(legacy.status,201);
      const legacyReplay = await api('POST', `/runs/${sourceId}/rerun`, {idempotencyKey:'legacy-options'});
      assert.equal(legacyReplay.status,200);
      assert.deepEqual(legacyReplay.body,legacy.body);
      await complete(await claim(false),{status:'failed',error:{code:'DEFINITIVE_FAILURE',retryable:false}});
      const snapshot = () => transaction(pool!, scope, async client => {
        const key = [scope.tenantId, scope.workspaceId, sourceId];
        return {
          run: (await client.query('SELECT * FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', key)).rows,
          nodes: (await client.query('SELECT * FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 ORDER BY id', key)).rows,
          history: (await client.query('SELECT * FROM run_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 ORDER BY sequence', key)).rows,
        };
      });
      const original = await snapshot();
      const replies = await Promise.all([rerun('continue'), rerun('continue')]);
      assert.deepEqual(replies.map(r => r.status).sort(), [200, 201]);
      assert.deepEqual(replies[0]!.body, replies[1]!.body);
      const receipt = replies[0]!.body as { runId: string; resumedFrom: string[] };
      assert.deepEqual(receipt.resumedFrom, ['b']);
      const continuedId = receipt.runId;
      await transaction(pool!,scope,async client=>{
        const rows = (await client.query('SELECT id,root_id,request FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=ANY($3::text[])',[scope.tenantId,scope.workspaceId,[sourceId,continuedId]])).rows;
        const old = rows.find(r=>r.id===sourceId)!, fresh = rows.find(r=>r.id===continuedId)!;
        assert.equal(fresh.root_id,continuedId);
        for (const field of ['input','labels','attributes','compiledPlanHash','definitionVersion']) assert.deepEqual(fresh.request[field],old.request[field]);
        const authorities = (await client.query('SELECT reference FROM execution_authorities WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=ANY($3::text[])',[scope.tenantId,scope.workspaceId,[sourceId,continuedId]])).rows;
        assert.equal(authorities.length,2);
        assert.notEqual(authorities[0].reference,authorities[1].reference);
      });
      assert.deepEqual(await rerun('continue', { repeatUnknown: true }), { status: 409, body: { reason: 'idempotency_conflict' } });
      assert.equal((await api('POST', `/runs/${sourceId}/rerun`, { idempotencyKey: 'continue' })).status, 409);
      const oldNodes = await api('GET', `/runs/${sourceId}/nodes?include=data`);
      const newNodes = await api('GET', `/runs/${continuedId}/nodes?include=data`);
      for (const response of [oldNodes, newNodes]) {
        const b = (response.body as {nodes:any[]}).nodes.find(n => n.nodeId === 'b');
        assert.equal(Object.hasOwn(b, 'output'), false);
      }
      const oldA = (oldNodes.body as { nodes: any[] }).nodes.find(n => n.nodeId === 'a');
      const newA = (newNodes.body as { nodes: any[] }).nodes.find(n => n.nodeId === 'a');
      assert.equal(newA.reused, true);
      assert.equal(newA.startedAt, oldA.startedAt);
      assert.equal(newA.endedAt, oldA.endedAt);
      assert.deepEqual(newA.output, { value: 'A' });
      const history = await api('GET', `/runs/${continuedId}/events?include=data`);
      assert.ok((history.body as { events: any[] }).events.some(e => e.nodeId === 'a' && e.reused));
      await pool.end();
      pool = undefined;
      const restarted = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../test/runs/resume-restart-process.js', import.meta.url))], {
        env: {...process.env,FW_RESUME_TEST_DATABASE:JSON.stringify(runtimeSettings),FW_RESUME_TEST_RUN:continuedId}, timeout:30_000,
      });
      calls.push(...JSON.parse(restarted.stdout) as string[]);
      pool = observeTestPool(new pg.Pool(runtimeSettings));
      assert.deepEqual(calls, ['a', 'b', 'b', 'c']);
      assert.equal((await api('GET', `/runs/${continuedId}`)).status, 200);
      const view = await getRun(pool, scope, continuedId);
      assert.equal(view.status === 200 && view.body.terminalOutcome, 'succeeded');
      assert.equal(view.status === 200 && view.body.rerunOf, sourceId);
      assert.deepEqual(view.status === 200 && view.body.resumedFrom, ['b']);
      assert.deepEqual(await snapshot(), original);
      assert.deepEqual(await api('POST', `/runs/${continuedId}/rerun`, {idempotencyKey:'successful',from:'failed'}),{status:409,body:{reason:'run_not_failed'}});
      const continueRun = async (id: string, key: string, extra: object = {}) => {
        const response = await api('POST', `/runs/${id}/rerun`, {idempotencyKey:key, from:'failed', ...extra});
        assert.equal(response.status, 201, JSON.stringify(response.body));
        return (response.body as {runId:string}).runId;
      };
      let scenario = 0;
      const startGraph = async (nodes: Node[], extra: object = {}) => {
        const flowRef = `scenario-${++scenario}`;
        const published = await publishDefinition(pool!, scope, {flowRef, definitionVersion:'1', definition:{apiVersion:'v1.0', graph:{nodes, ...extra}}});
        assert.equal(published.status, 201, JSON.stringify(published.body));
        assert('compiledPlanHash' in published.body);
        const result = await startRun(pool!, scope, {flowRef, definitionVersion:'1', compiledPlanHash:published.body.compiledPlanHash, idempotencyKey:'start'});
        assert('runId' in result.body);
        return result.body.runId;
      };
      const task = (id: string, next?: string): Node => ({id, type:'task', taskType:'http.request', ...(next ? {next} : {})});
      const done = async () => complete(await claim(), {status:'completed', output:'ok'});
      const fail = async (code = 'DEFINITIVE_FAILURE') => complete(await claim(), {status:'failed', error:{code, retryable:false}});
      for (const failed of [0, 1, 2]) {
        const id = await startGraph([task('a','b'), task('b','c'), task('c')]);
        const before = calls.length;
        for (let i=0; i<failed; i++) await done();
        await fail();
        const resumed = await continueRun(id, 'resume');
        // Resume a resumed run after a second definitive failure.
        await fail();
        const again = await continueRun(resumed, 'again');
        for (let i=failed; i<3; i++) await done();
        assert.equal((await getRun(pool!, scope, again)).status === 200, true);
        assert.deepEqual(calls.slice(before), [...['a','b','c'].slice(0,failed+1), ['a','b','c'][failed], ...['a','b','c'].slice(failed)]);
      }
      for (const code of ['AMBIGUOUS_INVOKE', 'LEASE_EXPIRED', 'TASK_TIMEOUT']) {
        const id = await startGraph([task('unknown')]);
        await fail(code);
        assert.deepEqual(await api('POST', `/runs/${id}/rerun`, {idempotencyKey:'retry', from:'failed'}), {status:409, body:{reason:'outcome_unknown',stepIds:['unknown']}});
        const resumed = await continueRun(id, 'retry', {repeatUnknown:true});
        await done();
        const result = await getRun(pool!, scope, resumed);
        assert.equal(result.status === 200 && result.body.terminalOutcome, 'succeeded');
      }
      // Earlier visits of a restarted step remain visible as reused history.
      {
        const id = await startGraph([
          {id:'sequence',type:'sequence',steps:['a','b','a']}, task('a'), task('b'),
        ]);
        const before = calls.length;
        await done(); await done(); await fail();
        const original = await api('GET', `/runs/${id}/events?include=data`);
        const events = (original.body as {events:any[]}).events;
        const lastStart = events.map(e=>e.nodeId==='a' && e.kind==='node.started').lastIndexOf(true);
        assert.ok(lastStart>0);
        const earlier = events.slice(0,lastStart).filter(e=>e.nodeId==='a');
        assert.ok(earlier.some(e=>e.kind==='node.ended'));
        const resumed = await continueRun(id,'resume');
        const history = await api('GET', `/runs/${resumed}/events?include=data`);
        const reused = (history.body as {events:any[]}).events.filter(e=>e.nodeId==='a' && e.reused);
        assert.deepEqual(reused.map(({sequence,...e})=>e),earlier.map(({sequence,...e})=>({...e,reused:true})));
        assert.deepEqual(await api('GET', `/runs/${id}/events?include=data`),original);
        await done();
        assert.deepEqual(calls.slice(before),['a','b','a','a']);
        const result = await getRun(pool!,scope,resumed);
        assert.equal(result.status===200 && result.body.terminalOutcome,'succeeded');
      }
      // Preserve finished parallel branches and map item positions in stored state.
      for (const nodes of [
        [{id:'parallel',type:'parallel',branches:['a','b']} as Node, task('a'),task('b')],
        [{id:'map',type:'map',collection:'${[0,1]}',maxItems:2,maxConcurrency:1,failurePolicy:{mode:'fail-fast'},body:task('item')} as Node],
        [{id:'branch',type:'branch',arms:[{when:'true',next:'a'}]} as Node, task('a','b'),task('b')],
        [{id:'sequence',type:'sequence',steps:['a','b']} as Node, task('a'),task('b')],
      ]) {
        const id = await startGraph(nodes);
        const before = calls.length;
        await done(); await fail();
        if (nodes[0]!.type==='map') {
          const originalNodes = await api('GET', `/runs/${id}/nodes`);
          assert.equal((originalNodes.body as {nodes:any[]}).nodes.some(n => n.nodeId===calls[before]),false);
        }
        const resumed = await continueRun(id, 'resume');
        const nodesView = await api('GET', `/runs/${resumed}/nodes?include=data`);
        const reused = (nodesView.body as {nodes:any[]}).nodes.find(n=>n.nodeId===calls[before]);
        assert.ok(reused,JSON.stringify({kind:nodes[0]!.type,first:calls[before],body:nodesView.body}));
        assert.equal(reused.reused,true);
        await done();
        if (nodes[0]!.type==='map') {
          const result = await getRun(pool!,scope,resumed);
          assert.deepEqual(result.status===200 && result.body.output,{items:['ok','ok']});
        }
        const invoked = calls.slice(before);
        assert.equal(invoked.filter(n => n === invoked[0]).length, 1, JSON.stringify(invoked));
        assert.equal(invoked[1], invoked[2]);
      }
      for (const prefix of [
        {id:'approval',type:'approval',next:'b'} as Node,
        {id:'wait',type:'wait',duration:'PT0S',next:'b'} as Node,
      ]) {
        const id = await startGraph([prefix, task('b')]);
        if (prefix.type==='approval') {
          const decided = await api('POST', `/runs/${id}/nodes/approval/decision`, {idempotencyKey:'decision',approved:true,comment:'given',decidedBy:scope.actorSubject});
          assert.equal(decided.status,200,JSON.stringify(decided.body));
        } else assert.equal(await fireDueTimer(pool!,scope),true);
        await fail();
        const resumed = await continueRun(id,'resume');
        const nodes = await api('GET', `/runs/${resumed}/nodes?include=data`);
        const reused = (nodes.body as {nodes:any[]}).nodes.find(n=>n.nodeId===prefix.id);
        assert.equal(reused.reused,true);
        if (prefix.type==='approval') assert.equal(reused.decision.approved,true);
        await done();
      }
      // Step data uses the same bounded JSON prefix as event data.
      {
        const id = await startGraph([task('large','fail'), task('fail')]);
        const output = '😀'.repeat(5000);
        await complete(await claim(), {status:'completed',output});
        await fail();
        const resumed = await continueRun(id,'resume');
        for (const runId of [id,resumed]) {
          const response = await api('GET', `/runs/${runId}/nodes?include=data`);
          const large = (response.body as {nodes:any[]}).nodes.find(n=>n.nodeId==='large');
          assert.equal(large.truncated,true);
          assert.ok(Buffer.byteLength(large.output)<=16384);
          assert.ok(JSON.stringify(output).startsWith(large.output));
          const plain = await api('GET', `/runs/${runId}/nodes`);
          const hidden = (plain.body as {nodes:any[]}).nodes.find(n=>n.nodeId==='large');
          assert.equal(Object.hasOwn(hidden,'output'),false);
          assert.equal(Object.hasOwn(hidden,'truncated'),false);
        }
        await done();
      }
      // A failure on an error path retains the caught error rather than repeating it.
      {
        const a = {...task('a'),onError:{next:'recover'}} as Node;
        const id = await startGraph([task('prefix','a'),a,task('recover')]);
        await done(); await fail(); await fail();
        const source = await api('GET', `/runs/${id}/nodes?include=data`);
        assert.equal(Object.hasOwn((source.body as {nodes:any[]}).nodes.find(n=>n.nodeId==='a'),'output'),false);
        const resumed = await continueRun(id,'resume');
        const nodes = await api('GET', `/runs/${resumed}/nodes?include=data`);
        const reused = (nodes.body as {nodes:any[]}).nodes.find(n=>n.nodeId==='a');
        assert.equal(reused.reused,true);
        assert.equal(reused.error.code,'DEFINITIVE_FAILURE');
        assert.equal(Object.hasOwn(reused,'output'),false);
        const c = await claim(); assert.equal(c.nodeId,'recover');
        await complete(c,{status:'completed',output:'recovered'});
      }
      // Begun siblings cut off by a parallel/map failure have unknown outcomes.
      for (const nodes of [
        [{id:'parallel',type:'parallel',branches:['a','b']} as Node,task('a'),task('b')],
        [{id:'map',type:'map',collection:'${[0,1]}',maxItems:2,maxConcurrency:2,failurePolicy:{mode:'fail-fast'},body:task('item')} as Node],
      ]) {
        const id = await startGraph(nodes);
        const ordinaryNodes = await api('GET', `/runs/${id}/nodes?include=data`);
        assert.deepEqual((ordinaryNodes.body as {nodes:any[]}).nodes.map(n=>n.nodeId),nodes.map(n=>n.id));
        const failed = await claim(), interrupted = await claim(nodes[0]!.type === 'map');
        await complete(failed,{status:'failed',error:{code:'DEFINITIVE_FAILURE',retryable:false}});
        const denied = await api('POST', `/runs/${id}/rerun`, {idempotencyKey:'retry',from:'failed'});
        assert.deepEqual(denied,{status:409,body:{reason:'outcome_unknown',stepIds:[interrupted.nodeId]}});
        await continueRun(id,'retry',{repeatUnknown:true});
        const fresh = await claim(); assert.notEqual(fresh.operationId,failed.operationId);
        await complete(fresh,{status:'completed',output:'ok'}); await done();
      }
      // The old timeout and its handler are not inherited; an invoked task needs consent.
      {
        const id = await startGraph([task('work')],{timeout:'PT1H',onFailure:task('handler')});
        await claim();
        await transaction(pool!,scope,async client=>{
          await client.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{runDeadline}','0') WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4`,[scope.tenantId,scope.workspaceId,id,graphStateId(id)]);
          await client.query(`UPDATE timers SET due_at='2000-01-01' WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload->>'kind'='runTimeout'`,[scope.tenantId,scope.workspaceId,id]);
        });
        assert.equal(await fireDueTimer(pool!,scope),true);
        const handler = await claim(); assert.equal(handler.nodeId,'handler');
        await complete(handler,{status:'completed',output:'handled'});
        assert.deepEqual(await api('POST', `/runs/${id}/rerun`,{idempotencyKey:'retry',from:'failed'}),{status:409,body:{reason:'outcome_unknown',stepIds:['work']}});
        const resumed = await continueRun(id,'retry',{repeatUnknown:true});
        const c = await claim(); assert.equal(c.nodeId,'work');
        await complete(c,{status:'completed',output:'ok'});
        const result = await getRun(pool!,scope,resumed);
        assert.equal(result.status===200 && result.body.terminalOutcome,'succeeded');
      }
      // A failed child step starts a distinct child from the beginning.
      for (const code of ['DEFINITIVE_FAILURE','AMBIGUOUS_INVOKE']) {
        const published = await publishDefinition(pool!,scope,{flowRef:`child-${code}`,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[task('child-a','child-b'),task('child-b')]}}});
        assert('compiledPlanHash' in published.body);
        const id = await startGraph([{id:'child',type:'sub-flow',flowRef:`child-${code}`,definitionVersion:'1',compiledPlanHash:published.body.compiledPlanHash}]);
        assert.equal(await fireDueTimer(pool!,scope),true);
        const first = await claim(); const childId = first.runId;
        await complete(first,{status:'completed',output:'ok'}); await fail(code);
        assert.equal(await fireDueTimer(pool!,scope),true);
        assert.deepEqual(await api('POST', `/runs/${childId}/rerun`,{idempotencyKey:'child',from:'failed'}),{status:409,body:{reason:'child_run'}});
        if (code==='AMBIGUOUS_INVOKE') assert.deepEqual(await api('POST', `/runs/${id}/rerun`,{idempotencyKey:'retry',from:'failed'}),{status:409,body:{reason:'outcome_unknown',stepIds:['child-b']}});
        await continueRun(id,'retry',code==='AMBIGUOUS_INVOKE' ? {repeatUnknown:true} : {});
        assert.equal(await fireDueTimer(pool!,scope),true);
        const fresh = await claim(); assert.equal(fresh.nodeId,'child-a'); assert.notEqual(fresh.runId,childId);
        await complete(fresh,{status:'completed',output:'ok'}); await done();
        assert.equal(await fireDueTimer(pool!,scope),true);
      }
      // Alpha sub-flows have operation ids but no graph node ids. Unknown
      // effects must require consent before a fresh child can repeat them.
      for (const code of ['AMBIGUOUS_INVOKE', 'LEASE_EXPIRED', 'TASK_TIMEOUT']) {
        const flowRef = `alpha-child-${code}`;
        const published = await publishDefinition(pool!, scope, {flowRef, definitionVersion:'1', definition:{apiVersion:'v1.0', sequence:[{id:'pay', type:'functions.invoke', target:'pay', input:{kind:'literal',value:{}}}]}});
        assert.equal(published.status,201,JSON.stringify(published));
        assert('compiledPlanHash' in published.body);
        const id = await startGraph([{id:'child',type:'sub-flow',flowRef,definitionVersion:'1',compiledPlanHash:published.body.compiledPlanHash}]);
        assert.equal(await fireDueTimer(pool!,scope),true);
        const original = await claim(true, ['functions.invoke']);
        await complete(original,{status:'failed',error:{code,retryable:false}});
        assert.equal(await fireDueTimer(pool!,scope),true);
        assert.deepEqual(await api('POST', `/runs/${id}/rerun`,{idempotencyKey:'retry',from:'failed'}),{status:409,body:{reason:'outcome_unknown',stepIds:[original.operationId]}});
        await continueRun(id,'retry',{repeatUnknown:true});
        assert.equal(await fireDueTimer(pool!,scope),true);
        const fresh = await claim(true, ['functions.invoke']);
        assert.notEqual(fresh.runId,original.runId);
        assert.equal(fresh.operationId,original.operationId);
        await complete(fresh,{status:'completed',output:'paid'});
        assert.equal(await fireDueTimer(pool!,scope),true);
      }
      // A child whose caught failure is already done is reused without a refusal.
      {
        const published = await publishDefinition(pool!,scope,{flowRef:'caught-child',definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{...task('child-error'),onError:{next:'recover'}},task('recover')]}}});
        assert('compiledPlanHash' in published.body);
        const id = await startGraph([{id:'child',type:'sub-flow',flowRef:'caught-child',definitionVersion:'1',compiledPlanHash:published.body.compiledPlanHash,next:'last'},task('last')]);
        assert.equal(await fireDueTimer(pool!,scope),true);
        await fail('AMBIGUOUS_INVOKE'); await done();
        assert.equal(await fireDueTimer(pool!,scope),true);
        await fail();
        await continueRun(id,'resume');
        const c = await claim(); assert.equal(c.nodeId,'last');
        await complete(c,{status:'completed',output:'ok'});
      }
      // Refusals leave no idempotency record, and scope is always current.
      assert.equal((await api('POST', `/runs/${sourceId}/rerun`, {idempotencyKey:'foreign',from:'failed'}, {...scope,workspaceId:'other'})).status,404);
      for (const [reason, patch] of [
        ['child_run', {parent_id:continuedId}],
        ['unsupported_plan', {interpreter_version:'unsupported'}],
        ['start_request_unavailable', {request:null}],
      ] as const) {
        await transaction(pool!, scope, async client => {
          const field = Object.keys(patch)[0]!;
          if (field==='request') await client.query('DELETE FROM start_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3', [scope.tenantId,scope.workspaceId,sourceId]);
          await client.query(`UPDATE runs SET ${field}=$4 WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3`, [scope.tenantId,scope.workspaceId,sourceId,Object.values(patch)[0]]);
        });
        assert.deepEqual(await rerun(`refuse-${reason}`), {status:409,body:{reason}});
        await transaction(pool!, scope, async client => {
          const row = original.run[0]!;
          const field = Object.keys(patch)[0]!;
          await client.query(`UPDATE runs SET ${field}=$4 WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3`, [scope.tenantId,scope.workspaceId,sourceId,field==='request' ? JSON.stringify(row[field]) : row[field]]);
        });
      }
      await transaction(pool!, scope, async client => {
        await client.query('DELETE FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId,scope.workspaceId,graphStateId(sourceId)]);
      });
      assert.deepEqual(await rerun('no-state'), {status:409,body:{reason:'state_unavailable'}});
      await transaction(pool!, scope, async client => {
        const row = original.nodes.find(n => n.id===graphStateId(sourceId))!;
        await client.query('INSERT INTO node_occurrences (tenant_id,workspace_id,id,run_id,state) VALUES ($1,$2,$3,$4,$5)', [scope.tenantId,scope.workspaceId,row.id,sourceId,JSON.stringify(row.state)]);
      });
      await transaction(pool!,scope,async client=>{
        const refused = await client.query(`SELECT count(*)::int AS count FROM run_control_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND (key LIKE 'refuse-%' OR key IN ('no-state','not-failed'))`,[scope.tenantId,scope.workspaceId,sourceId]);
        assert.equal(refused.rows[0].count,0);
      });
      await runControlsContract(runtimeSettings, ownerSettings);
      // A refused key is not reserved; opting into an unknown repeat can use it.
      await transaction(pool, scope, async client => {
        await client.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{error,code}','"AMBIGUOUS_INVOKE"') WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4`, [scope.tenantId, scope.workspaceId, sourceId, graphStateId(sourceId)]);
      });
      assert.deepEqual(await rerun('unknown'), { status: 409, body: { reason: 'outcome_unknown', stepIds: ['b'] } });
      assert.equal((await rerun('unknown', { repeatUnknown: true })).status, 201);

      assert.equal((await getRun(pool, { ...scope, tenantId: 'other' }, continuedId)).status, 404);
    } finally {
      await pool?.end();
      await dropTestDatabase(admin, database);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});
