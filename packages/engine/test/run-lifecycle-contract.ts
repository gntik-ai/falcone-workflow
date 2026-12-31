import { observeTestPool } from '../src/persistence/test-cleanup.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { createEngineApi } from '../src/api/index.js';
import { publishDefinition } from '../src/definitions/index.js';
import { startRun, getRun, type TaskCompletion } from '../src/runs/index.js';
import { cancelRun, rerunRun, getRunNodes } from '../src/runs/controls.js';
import { claimTask, beginTaskInvoke, heartbeatTask, type HostedClaimedTask } from '../src/tasks/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { graphStateId } from '../src/graph/persistence.js';
import type { Graph, GraphState, Node } from '../src/graph/types.js';
import { fireDueTimer } from '../src/graph/timers.js';
import { prepareGraphWorker } from '../src/graph/host.js';
import { loadContractValidator } from '../src/alpha/validator.js';

/** Runs inside the PostgreSQL harness against its migrated, unprivileged runtime role. */
export async function runLifecycleContract(settings: ConnectionSettings, t: TestContext) {
  const scope = {tenantId:'run-lifecycle',workspaceId:'w',actorSubject:'operator'};
  const pool = observeTestPool(new pg.Pool({...settings,max:2}));
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  const api = createEngineApi(pool,{valid,async authenticate() {return scope;}});
  const readApi = async (id: string) => {
    const response = await api({method:'GET',path:`/runs/${id}`},undefined);
    assert.equal(response.status,200);
    assert.equal((response.body as {terminalOutcome:string}).terminalOutcome,'none');
    assert.equal(Object.hasOwn(response.body as object,'error'),false);
  };
  let serial = 0;
  t.afterEach(async () => {
    const active = await transaction(pool,scope,async c => (await c.query<{id:string}>("SELECT id FROM runs WHERE state->>'executionStatus'<>'terminal'")).rows);
    for (const {id} of active) await cancelRun(pool,scope,id,{idempotencyKey:'test-cleanup'});
  });
  const task = (id: string): Extract<Node,{type:'task'}> => ({id,type:'task',taskType:'http.request'});
  const handler = {...task('failure'),input:{code:'${error.code}',nodeId:'${error.nodeId}',input:'${input}',nodes:'${nodes}'}};
  const publish = (graph: Graph) => publishDefinition(pool,scope,{flowRef:`lifecycle-${++serial}`,definitionVersion:'1',definition:{apiVersion:'v1.0',graph}});
  const launch = async (graph: Graph) => {
    const p = await publish(graph); assert.equal(p.status,201); assert('compiledPlanHash' in p.body);
    const r = await startRun(pool,scope,{flowRef:p.body.flowRef,definitionVersion:'1',compiledPlanHash:p.body.compiledPlanHash,idempotencyKey:'start'});
    assert.equal(r.status,201); assert('runId' in r.body); return r.body.runId;
  };
  const view = async (id: string) => {const r = await getRun(pool,scope,id); assert.equal(r.status,200); assert('terminalOutcome' in r.body); return r.body;};
  const state = (id: string) => transaction(pool,scope,async c => (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2',[id,graphStateId(id)])).rows[0]!.state);
  const claim = async (id: string, nodeId: string) => {
    const c = await claimTask(pool,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun() {throw Error('unused');}},['http.request']);
    assert(c && c.type === 'http.request'); assert.equal(c.runId,id); assert.equal(c.nodeId,nodeId); return c;
  };
  // Each transition uses a fresh engine process, including retry and final settlement.
  const child = async (script: string, data: object, barrier?: () => Promise<void>) => {
    const p = fork(new URL(script,import.meta.url),[],{stdio:['ignore','ignore','pipe','ipc']});
    const exited = once(p,'exit');
    try {
      const ready = once(p,'message'); p.send(data); assert.equal((await ready)[0],'ready');
      await barrier?.();
      const answer = once(p,'message'); p.send('go'); const [result] = await answer;
      const [code] = await exited; assert.equal(code,0); assert.notEqual(result,'unexpected_error'); return result;
    } finally { if (p.exitCode === null) {p.kill(); await exited;} }
  };
  const complete = (c: HostedClaimedTask, result: TaskCompletion['result'] = {status:'completed',output:{handled:true}}, barrier?: () => Promise<void>) => child('./graph-completion-process.js',{settings,scope,completion:{...c,result}},barrier);
  const timer = (barrier?: () => Promise<void>) => child('./graph-timer-process.js',{settings,scope},barrier);
  const expire = (id: string, kind: 'runTimeout' | 'failureTimeout' | 'retry') => transaction(pool,scope,async c => {
    const s = (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2',[id,graphStateId(id)])).rows[0]!.state;
    if (kind === 'runTimeout') s.runDeadline = 0;
    else if (kind === 'failureTimeout') s.failureDeadline = 0;
    else for (const a of Object.values(s.activations)) if (!a.done && a.phase === 'retry') a.nextAt = 0;
    await c.query('UPDATE node_occurrences SET state=$3 WHERE run_id=$1 AND id=$2',[id,graphStateId(id),JSON.stringify(s)]);
    assert.equal((await c.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'=$2",[id,kind])).rowCount,1);
  });
  const onceOnly = (id: string) => transaction(pool,scope,async c => {
    assert.equal((await c.query("SELECT count(*)::int AS n FROM run_events WHERE run_id=$1 AND payload->>'kind'='node.started' AND payload->>'nodeId'='failure'",[id])).rows[0].n,1);
  });
  const finishHandler = async (id: string, code: string) => {
    const c = await claim(id,'failure'); assert.equal((c.input as {code:string}).code,code);
    assert.equal(await complete(c),'committed');
    const v = await view(id); assert.equal(v.terminalOutcome,'failed'); assert.equal((v.error as {code:string}).code,code);
    await onceOnly(id);
    const apiNodes = await api({method:'GET',path:`/runs/${id}/nodes?include=data`},undefined); assert.equal(apiNodes.status,200);
    const nodes = await getRunNodes(pool,scope,id,{include:'data'}); assert.equal(nodes.status,200); assert('nodes' in nodes.body);
    assert.deepEqual(nodes.body.nodes.find(n => n.nodeId === 'failure')?.output,{handled:true});
    assert.equal(await timer(),false);
  };
  try {
    await t.test('legacy parallel failure keeps leased sibling cancellation behavior',async () => {
      const id = await launch({nodes:[{id:'p',type:'parallel',branches:['a','b']},task('a'),task('b')]});
      const a = await claim(id,'a'); const b = await claim(id,'b');
      await complete(a,{status:'failed',error:{code:'ORIGINAL'}});
      assert.equal((await view(id)).terminalOutcome,'failed');
      assert.equal((await heartbeatTask(pool,scope,b)).cancelRequested,false);
    });
    await t.test('publication validates run duration and detached task handler',async () => {
      const validator = await loadContractValidator(resolve('../engine-api/contracts'));
      assert(validator('run','RunNodes',{runId:'schema-check',nodes:[{nodeId:'failure',status:'done',output:{handled:true}}]}));
      assert(validator('definition','Definition',{apiVersion:'v1.0',graph:{timeout:'P30D',onFailure:handler,nodes:[task('a')]}}));
      for (const timeout of ['P31D','30 days','P1M','PTNaNS']) assert.equal((await publish({timeout,nodes:[task('a')]})).status,422);
      assert.equal((await publish({timeout:'P30D',nodes:[task('a')]})).status,201);
      for (const onFailure of [{...handler,next:'a'},{...handler,id:'a'},{id:'failure',type:'wait',duration:'PT1S'}])
        assert.equal((await publish({nodes:[task('a')],onFailure} as Graph)).status,422);
    });
    for (const phase of ['task','wait','approval','retry'] as const) await t.test(`run timeout during ${phase}, then handler once across restarts`,async () => {
      const node: Node = phase === 'wait' ? {id:'a',type:'wait',duration:'P20D'} : phase === 'approval' ? {id:'a',type:'approval'} : {...task('a'),...(phase === 'retry' ? {retryPolicy:{maxAttempts:2,initialInterval:'P1D'}} : {})};
      const id = await launch({timeout:'P1D',onFailure:handler,nodes:[node]});
      const open = phase === 'task' || phase === 'retry' ? await claim(id,'a') : undefined;
      if (phase === 'retry') assert.equal(await complete(open!,{status:'failed',error:{code:'DOWNSTREAM_BUSY'}}),'committed');
      await expire(id,'runTimeout');
      if (open && phase === 'task') assert.equal(await beginTaskInvoke(pool,scope,open),false);
      assert.equal(await timer(),true);
      assert.equal((await state(id)).error?.code,'RUN_TIMEOUT');
      if (open) {
        assert.equal(await complete(open!),phase === 'retry' ? 'duplicate' : 'stale');
        if (phase === 'task') assert.equal((await heartbeatTask(pool,scope,open)).cancelRequested,true);
      }
      await finishHandler(id,'RUN_TIMEOUT');
    });
    await t.test('expiry and completion racing yield a single failed ending',async () => {
      const id = await launch({timeout:'P1D',onFailure:handler,nodes:[task('a')]}); const c = await claim(id,'a');
      await expire(id,'runTimeout');
      let release!: () => void;
      const gate = new Promise<void>(resolve => {release = resolve;});
      let ready = 0;
      const barrier = async () => {if (++ready === 2) release(); await gate;};
      const results = await Promise.all([complete(c,undefined,barrier),timer(barrier)]); assert.equal(results[0],'stale');
      // SKIP LOCKED may defer the timer while completion holds the run lock.
      if (results[1] === false) assert.equal(await timer(),true);
      else assert.equal(results[1],true);
      await finishHandler(id,'RUN_TIMEOUT');
    });
    await t.test('failure handler retries, preserves original error and never starts twice',async () => {
      const id = await launch({onFailure:{...handler,retryPolicy:{maxAttempts:2,initialInterval:'P1D'}},nodes:[task('a')]});
      const a = await claim(id,'a'); assert.equal(await complete(a,{status:'failed',error:{code:'ORIGINAL'}}),'committed');
      await readApi(id); // ready
      let c = await claim(id,'failure');
      await readApi(id); // leased
      assert.equal((c.input as {nodeId:string}).nodeId,'a');
      assert.equal(await complete(c,{status:'failed',error:{code:'HANDLER_FAILED',retryable:true}}),'committed');
      await readApi(id); // retry pause
      await expire(id,'retry'); assert.equal(await timer(),true);
      c = await claim(id,'failure'); assert.equal(c.attempt,2);
      assert.equal(await complete(c,{status:'failed',error:{code:'HANDLER_FAILED_AGAIN'}}),'committed');
      assert.equal((await view(id)).terminalOutcome,'failed'); assert.equal((await state(id)).error?.code,'ORIGINAL'); await onceOnly(id);
      assert.equal(await complete(c),'stale'); assert.equal(await timer(),false);
    });
    for (const phase of ['task','retry'] as const) await t.test(`handler has a ten minute deadline during ${phase} with a hand-moved clock`,async () => {
      const id = await launch({onFailure:{...handler,retryPolicy:{maxAttempts:3,initialInterval:'P1D'}},nodes:[task('a')]});
      const a = await claim(id,'a'); await complete(a,{status:'failed',error:{code:'ORIGINAL'}});
      const s = await state(id); assert(s.failureDeadline);
      await transaction(pool,scope,async c => {
        const due = (await c.query("SELECT extract(epoch FROM due_at)*1000 AS ms FROM timers WHERE run_id=$1 AND payload->>'kind'='failureTimeout'",[id])).rows[0];
        assert.equal(Number(due.ms),s.failureDeadline);
        assert(s.failureDeadline! - Date.now() > 590_000 && s.failureDeadline! - Date.now() <= 600_000);
      });
      const c = await claim(id,'failure');
      if (phase === 'retry') await complete(c,{status:'failed',error:{code:'RETRY',retryable:true}});
      await expire(id,'failureTimeout'); assert.equal(await timer(),true);
      assert.equal((await view(id)).terminalOutcome,'failed'); assert.equal((await state(id)).error?.code,'ORIGINAL'); await onceOnly(id);
      assert.equal(await timer(),false);
      assert.deepEqual((await state(id)).nodes.failure?.output,{error:{code:'FAILURE_HANDLER_TIMEOUT'}});
    });
    await t.test('cancel during handler stops it and preserves failure; rerun starts afresh',async () => {
      const id = await launch({timeout:'P1D',onFailure:handler,nodes:[task('a')]});
      const a = await claim(id,'a'); await complete(a,{status:'failed',error:{code:'ORIGINAL'}});
      const c = await claim(id,'failure');
      const request = {method:'POST',path:`/runs/${id}/cancel`,body:{idempotencyKey:'cancel'}};
      const cancelled = await api(request,undefined);
      assert.equal(cancelled.status,200);
      assert.deepEqual(await api(request,undefined),cancelled); assert.equal((cancelled.body as {terminalOutcome:string}).terminalOutcome,'failed');
      assert.equal((await heartbeatTask(pool,scope,c)).cancelRequested,true); assert.equal(await beginTaskInvoke(pool,scope,c),false);
      assert.equal(await complete(c),'stale'); assert.equal((await state(id)).error?.code,'ORIGINAL'); await onceOnly(id);
      const rerun = await rerunRun(pool,scope,id,{idempotencyKey:'rerun'}); assert.equal(rerun.status,201); assert('runId' in rerun.body);
      const fresh = await state(rerun.body.runId); assert.equal(fresh.failureStarted,undefined); assert.equal(fresh.originalError,undefined);
      assert(fresh.runDeadline! > (await state(id)).runDeadline!);
      const next = await claim(rerun.body.runId,'a'); await complete(next,{status:'failed',error:{code:'NEW'}}); await finishHandler(rerun.body.runId,'NEW');
    });
    await t.test('timeout without a handler cancels open work and fails',async () => {
      const id = await launch({timeout:'P1D',nodes:[task('a')]}); const c = await claim(id,'a');
      await expire(id,'runTimeout'); assert.equal(await timer(),true);
      assert.equal((await view(id)).terminalOutcome,'failed'); assert.equal((await state(id)).error?.code,'RUN_TIMEOUT');
      assert.equal((await heartbeatTask(pool,scope,c)).cancelRequested,true); assert.equal(await complete(c),'stale');
    });
    await t.test('expression and approval failures also schedule the handler',async () => {
      const expression = await launch({nodes:[{...task('a'),input:{value:'${input.missing}'}}],onFailure:handler});
      await finishHandler(expression,'INVALID_EXPRESSION');
      const approval = await launch({nodes:[{id:'a',type:'approval',timeout:'PT0S'}],onFailure:handler});
      assert.equal(await timer(),true); await finishHandler(approval,'APPROVAL_TIMEOUT');
    });
    await t.test('permanent timer transition failure schedules the handler and retains closed-node history',async () => {
      const id = await launch({nodes:[{id:'a',type:'wait',duration:'PT0S'}],onFailure:handler});
      await transaction(pool,scope,async c => {await c.query('UPDATE timers SET failure_count=4 WHERE run_id=$1',[id]);});
      let prepared = 0;
      assert(await fireDueTimer(pool,scope,undefined,async () => {
        if (++prepared > 1) return prepareGraphWorker();
        return {async transition() {throw Error('fixture transition failure');},async close() {}};
      }));
      await transaction(pool,scope,async c => {
        assert.equal((await c.query("SELECT 1 FROM run_events WHERE run_id=$1 AND payload->>'kind'='node.ended' AND payload->>'nodeId'='a'",[id])).rowCount,1);
      });
      await finishHandler(id,'TIMER_TRANSITION_FAILED');
    });
    for (const outcome of ['success','cancel'] as const) await t.test(`no failure handler after ${outcome}`,async () => {
      const id = await launch({timeout:'P1D',onFailure:handler,nodes:[task('a')]});
      if (outcome === 'success') await complete(await claim(id,'a')); else await cancelRun(pool,scope,id,{idempotencyKey:'cancel'});
      assert.equal((await view(id)).terminalOutcome,outcome === 'success' ? 'succeeded' : 'cancelled');
      assert.equal((await state(id)).failureStarted,undefined); assert.equal(await timer(),false);
      assert.equal(await claimTask(pool,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun() {throw Error('unused');}},['http.request']),null);
    });
  } finally { await pool.end(); }
}
