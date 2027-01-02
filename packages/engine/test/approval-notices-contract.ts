import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import pg from 'pg';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createEngineApi } from '../src/api/index.js';
import { loadContractValidator } from '../src/alpha/validator.js';
import { publishDefinition } from '../src/definitions/index.js';
import { startRun, getRun, cancelRun, rerunRun, getRunNodes, getRunEvents, decideNode } from '../src/runs/index.js';
import { claimTask, beginTaskInvoke, heartbeatTask } from '../src/tasks/index.js';
import { completeTask } from '../src/runs/completion.js';
import { fireDueTimer } from '../src/graph/timers.js';
import { graphStateId, databaseNow } from '../src/graph/persistence.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import type { GraphState, Node } from '../src/graph/types.js';
import type { ApprovalNotices } from '../src/graph/approval-notices.js';

/** Real migrated database, run locks, fenced worker API, durable reminder and attempt timers. */
export async function approvalNoticesContract(settings: ConnectionSettings) {
  const scope = {tenantId:'approval-notices',workspaceId:'w',actorSubject:'reviewer'};
  let pool = new pg.Pool(settings);
  let serial = 0;
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  const config: ApprovalNotices = {task:{taskType:'email.send',input:{message:'private notice'}},onStart:true,remindAfter:'PT5M',repeatEvery:'PT5M',maxReminders:10};
  const launch = async (notices: ApprovalNotices = config, before: Node[] = [], after: Node[] = [], approval: Partial<Extract<Node,{type:'approval'}>> = {}) => {
    const flowRef = `notices-${++serial}`;
    const p = await publishDefinition(pool,scope,{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[...before,{id:'a',type:'approval',notices,...approval},...after]}}});
    assert.equal(p.status,201); assert('compiledPlanHash' in p.body);
    const r = await startRun(pool,scope,{flowRef,definitionVersion:'1',compiledPlanHash:p.body.compiledPlanHash,idempotencyKey:'start'});
    assert.equal(r.status,201); assert('runId' in r.body); return r.body.runId;
  };
  const view = async (id:string) => {const r = await getRun(pool,scope,id); assert('executionStatus' in r.body); return r.body;};
  const answer = (id:string) => decideNode(pool,scope,id,'a',{idempotencyKey:'decision',approved:true,decidedBy:scope.actorSubject});
  const claim = () => claimTask(pool,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun(){throw Error('unused');}},['email.send']);
  const graph = (id:string) => transaction(pool,scope,async c => (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2',[id,graphStateId(id)])).rows[0]!.state);
  const report = async (c:NonNullable<Awaited<ReturnType<typeof claim>>>, retryable?:boolean, ambiguous?:boolean) => completeTask(pool,scope,{...c,expectedRevision:BigInt(c.expectedRevision),result:retryable === undefined ? {status:'completed',output:{private:'discarded'}} : {status:'failed',error:{code:'private error',retryable,ambiguous}}});
  // Move both persisted clocks together; never bypass the production timer dispatcher or run lock.
  const due = (id:string, operation?:string) => transaction(pool,scope,async c => {
    await c.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[id]);
    const state = (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE run_id=$1 AND id=$2',[id,graphStateId(id)])).rows[0]!.state;
    const now = Math.floor(await databaseNow(c))-(operation ? 1 : 3_600_000);
    const notice = state.activations.a!.notices!;
    if (operation) notice.attempts.find(a=>a.operationId===operation)!.deadline = now;
    else notice.nextReminderAt = now;
    await c.query('UPDATE node_occurrences SET state=$3 WHERE run_id=$1 AND id=$2',[id,graphStateId(id),JSON.stringify(state)]);
    await c.query("UPDATE timers SET due_at=$3 WHERE run_id=$1 AND payload->>'operationId'=$2 AND payload->>'kind'=$4",[id,operation ?? 'a',new Date(now),operation ? 'noticeAttempt':'notice']);
  });
  const checkPublic = async (id:string) => {
    const nodes = await getRunNodes(pool,scope,id); assert(valid('run','RunNodes',nodes.body));
    const events = await getRunEvents(pool,scope,id,{}); assert(valid('run','RunEvents',events.body));
    assert(!JSON.stringify({nodes,events}).includes('private'));
    assert(!JSON.stringify(events).includes('unknown'));
    return nodes;
  };
  try {
    // Exercise the HTTP response contract as well as publication validation.
    const api = createEngineApi(pool,{valid,async authenticate() {return scope;}});
    for (const fields of [
      {notices:config},
      {form:[{name:'amount',label:'Amount',type:'number',required:true}]},
    ]) {
      const flowRef = `notice-http-${++serial}`;
      const request = {method:'POST',path:'/definitions',body:{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'a',type:'approval',...fields}]}}}};
      const published = await api(request,undefined);
      assert.equal(published.status,201);
      const hash = (published.body as {compiledPlanHash:string}).compiledPlanHash;
      assert.match(hash,/^sha256:[a-f0-9]{64}$/);
      assert.deepEqual(await api(request,undefined),{status:200,body:published.body});
      const plan = await api({method:'GET',path:`/definitions/${flowRef}/plans/${hash}`},undefined);
      assert.deepEqual(plan,{status:200,body:published.body});
    }
    for (const [notices,path] of [
      [{...config,remindAfter:'PT1M'},'notices.remindAfter'],
      [{task:config.task,remindAfter:'PT5M',repeatEvery:'PT5M'},'notices.maxReminders'],
      [{...config,maxReminders:1},'notices.maxReminders'],
    ] as const) {
      const refused = await api({method:'POST',path:'/definitions',body:{flowRef:`notice-invalid-${++serial}`,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'a',type:'approval',notices}]}}}},undefined);
      assert.equal(refused.status,422);
      assert.equal((refused.body as {node:string}).node,`a.${path}`);
    }
    // Retryable known failures get new operations, capped at three; they never fail the approval.
    let id = await launch();
    for (let attempt=1; attempt<=3; attempt++) {
      const c = await claim(); assert(c); assert.equal(c.runId,id); assert.equal(c.attempt,attempt);
      assert.equal((c.input as {notice:{kind:string}}).notice.kind,'requested');
      const heartbeat = await heartbeatTask(pool,scope,c); assert(heartbeat.accepted);
      assert.equal(heartbeat.leaseUntil,c.leaseUntil);
      assert(await beginTaskInvoke(pool,scope,c));
      assert.equal((await report(c,true)).status,'committed');
    }
    assert.equal(await claim(),null); assert.equal((await view(id)).executionStatus,'waiting');
    assert.equal((await graph(id)).activations.a!.notices!.attempts.length,3);
    const events = await getRunEvents(pool,scope,id,{}); assert('events' in events.body);
    assert.equal(events.body.events.filter(e=>e.kind === 'notice.failed').length,1);
    await checkPublic(id); await answer(id);

    // Worker death before begin retries. After begin the unknown outcome is never repeated.
    for (const began of [false,true]) {
      id = await launch({task:config.task,onStart:true});
      const c = await claim(); assert(c);
      if (began) assert(await beginTaskInvoke(pool,scope,c));
      await due(id,c.operationId); assert(await fireDueTimer(pool,scope));
      const next = await claim();
      if (began) assert.equal(next,null);
      else { assert(next); assert.equal(next.attempt,2); assert.notEqual(next.operationId,c.operationId); }
      assert.equal((await report(c)).status,'duplicate');
      await answer(id);
    }
    // Explicit ambiguous error does not retry, regardless of retryable flag.
    id = await launch({task:config.task,onStart:true});
    const ambiguous = await claim(); assert(ambiguous); assert(await beginTaskInvoke(pool,scope,ambiguous));
    assert.equal((await report(ambiguous,true,true)).status,'committed'); assert.equal(await claim(),null); await answer(id);

    // Restart and outage: each durable due time dispatches once across competing replicas.
    id = await launch({...config,onStart:false});
    for (let number=1; number<=10; number++) {
      await due(id);
      await pool.end(); pool = new pg.Pool(settings);
      const replica = new pg.Pool(settings);
      try {
        const other = number === 1 ? (async () => {
          const child = fork(new URL('./graph-timer-process.js',import.meta.url),[],{stdio:['ignore','ignore','ignore','ipc']});
          try {
            let response = once(child,'message'); child.send({settings,scope}); assert.equal((await response)[0],'ready');
            response = once(child,'message'); const exit = once(child,'exit'); child.send('go');
            const [fired] = await response; await exit; return fired;
          } finally {child.kill();}
        })() : fireDueTimer(replica,scope);
        const fired = await Promise.all([fireDueTimer(pool,scope),other]);
        assert.equal(fired.filter(Boolean).length,1);
      } finally { await replica.end(); }
      const c = await claim(); assert(c); assert.equal((c.input as {notice:{number:number}}).notice.number,number);
      assert(await beginTaskInvoke(pool,scope,c)); assert.equal((await report(c)).status,'committed');
      assert.equal(await claim(),null);
      const state = (await graph(id)).activations.a!.notices!;
      assert.equal(state.remindersSent,number);
      if (number<10) assert(state.nextReminderAt! > Date.now()+290_000);
      else assert.equal(state.nextReminderAt,undefined);
      const nodes = await checkPublic(id); assert('nodes' in nodes.body); assert.equal(nodes.body.nodes[0]!.remindersSent,number);
    }
    const sent = await getRunEvents(pool,scope,id,{}); assert('events' in sent.body); assert.equal(sent.body.events.filter(e=>e.kind==='notice.sent').length,10);
    await answer(id);

    // Even exhausted timer infrastructure failures are isolated from the run and its failure handler.
    id = await launch({...config,onStart:false}); await due(id);
    await transaction(pool,scope,async c=>{await c.query('UPDATE timers SET failure_count=4 WHERE run_id=$1',[id]);});
    const codes:string[] = [];
    assert(await fireDueTimer(pool,scope,code=>codes.push(code),async ()=>({async transition(){throw Error('private worker failure');},async close(){}})));
    assert.deepEqual(codes,['NOTICE_FAILED']); assert.equal((await view(id)).executionStatus,'waiting');
    assert.equal((await graph(id)).activations.a!.notices!.remindersSent,1);
    assert((await graph(id)).activations.a!.notices!.nextReminderAt! > Date.now()+290_000);
    await checkPublic(id); await answer(id);

    // An unclaimed notice is bounded too: three attempts, then dropped, without changing the wait.
    id = await launch({task:config.task,onStart:true});
    for (let attempt=1; attempt<=3; attempt++) {
      const state = (await graph(id)).activations.a!.notices!;
      const pending = state.attempts.find(a=>a.status==='pending'); assert(pending);
      await due(id,pending.operationId); assert(await fireDueTimer(pool,scope));
    }
    assert.equal(await claim(),null); assert.equal((await view(id)).executionStatus,'waiting'); await answer(id);

    // Decision racing an exactly-due reminder serializes under the same run lock.
    id = await launch({...config,onStart:false}); await due(id);
    await Promise.all([answer(id),fireDueTimer(pool,scope)]);
    assert.equal((await view(id)).terminalOutcome,'succeeded'); assert.equal(await claim(),null);
    assert.equal((await graph(id)).activations.a!.notices!.nextReminderAt,undefined);

    // Cancellation retires notices, accepts fenced late reports, and rerun starts fresh.
    id = await launch(); const late = await claim(); assert(late); assert(await beginTaskInvoke(pool,scope,late));
    await cancelRun(pool,scope,id,{idempotencyKey:'cancel'});
    assert.equal((await report(late)).status,'duplicate'); assert.equal(await claim(),null);
    const rerun = await rerunRun(pool,scope,id,{idempotencyKey:'rerun'}); assert.equal(rerun.status,201); assert('runId' in rerun.body);
    const fresh = await claim(); assert(fresh); assert.equal(fresh.runId,rerun.body.runId);
    await answer(fresh.runId); assert.equal((await report(fresh)).status,'duplicate');

    // Approval timeout closes its pending notice before another worker can begin it.
    id = await launch({task:config.task,onStart:true},[],[],{timeout:'PT0.01S',onTimeout:'reject'});
    await pool.query('SELECT pg_sleep(0.02)');
    assert.equal(await claim(),null);
    assert(await fireDueTimer(pool,scope));
    assert.equal((await view(id)).terminalOutcome,'succeeded');
    assert((await graph(id)).activations.a!.notices!.closed);

    // Invocation notices use the existing action target/params contract and engine metadata wins.
    id = await launch({task:{taskType:'functions.invoke',input:{actionId:'notify',params:{message:'private',notice:'forged'}}},onStart:true});
    const invoke = await claimTask(pool,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun(){throw Error('unused');}});
    assert(invoke?.type === 'functions.invoke'); assert.equal(invoke.target,'notify');
    assert.equal((invoke.input as {notice:{kind:string}}).notice.kind,'requested');
    assert(await beginTaskInvoke(pool,scope,invoke)); await answer(id);
    assert.equal((await report(invoke)).status,'duplicate');
    assert.equal((await completeTask(pool,scope,{...invoke,fencingToken:'999',expectedRevision:0n,result:{status:'completed',output:{}}})).status,'stale');

    // Input evaluation failures are sanitized failed notices; approval still accepts a decision.
    id = await launch({task:{taskType:'email.send',input:{message:'${input.privateMissing.field}'}},onStart:true});
    assert.equal(await claim(),null); assert.equal((await view(id)).executionStatus,'waiting');
    await checkPublic(id); assert.equal((await answer(id)).status,200);

    // PostgreSQL-incompatible evaluated text fails only the notice, at every entry point.
    for (const escape of ['\\u0000', '\\ud800']) {
      const message = '${"x' + escape + '"}';
      for (const entry of ['start', 'decision', 'reminder'] as const) {
        id = await launch({task:{taskType:'email.send',input:{nested:[{message}] }},
          ...(entry === 'reminder' ? {remindAfter:'PT5M'} : {onStart:true})},
          entry === 'decision' ? [{id:'before',type:'approval',next:'a'}] : []);
        if (entry === 'decision') {
          const decided = await decideNode(pool,scope,id,'before',{idempotencyKey:'before',approved:true,decidedBy:scope.actorSubject});
          assert.equal(decided.status,200);
        }
        if (entry === 'reminder') { await due(id); assert(await fireDueTimer(pool,scope)); }
        assert.equal(await claim(),null);
        assert.equal((await view(id)).executionStatus,'waiting');
        const failed = await getRunEvents(pool,scope,id,{}); assert('events' in failed.body);
        assert.equal(failed.body.events.filter(e=>e.kind==='notice.failed').length,1);
        const notice = (await graph(id)).activations.a!.notices!;
        assert.equal(notice.attempts[0]!.status,'failed');
        assert.equal(notice.attempts[0]!.input,undefined);
        await checkPublic(id);
        assert.equal((await answer(id)).status,200);
        assert.equal((await view(id)).terminalOutcome,'succeeded');
      }
    }

    // Nesting uses the same approval activation and does not add graph nodes for notices.
    for (const before of [
      [{id:'s',type:'sequence',steps:['a']}] as Node[],
      [{id:'p',type:'parallel',branches:['a','b']},{id:'b',type:'approval'}] as Node[],
      [{id:'branch',type:'branch',arms:[{when:'true',next:'a'}]}] as Node[],
    ]) {
      id = await launch({task:config.task,onStart:true},before);
      const c = await claim(); assert(c); assert.equal(c.runId,id);
      assert.equal(Object.keys((await graph(id)).activations).includes(c.operationId),false);
      await answer(id); assert.equal((await report(c)).status,'duplicate');
      await cancelRun(pool,scope,id,{idempotencyKey:'cleanup'});
    }
    // Sub-flows use ordinary child run claims; deciding the child never waits for its notice.
    const childFlow = `notice-child-${++serial}`;
    const childPlan = await publishDefinition(pool,scope,{flowRef:childFlow,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'a',type:'approval',notices:{task:config.task,onStart:true}}]}}});
    assert('compiledPlanHash' in childPlan.body);
    const parentFlow = `notice-parent-${++serial}`;
    const parentPlan = await publishDefinition(pool,scope,{flowRef:parentFlow,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'child',type:'sub-flow',flowRef:childFlow,definitionVersion:'1',compiledPlanHash:childPlan.body.compiledPlanHash}]}}});
    assert('compiledPlanHash' in parentPlan.body);
    const parent = await startRun(pool,scope,{flowRef:parentFlow,definitionVersion:'1',compiledPlanHash:parentPlan.body.compiledPlanHash,idempotencyKey:'start'}); assert('runId' in parent.body);
    assert(await fireDueTimer(pool,scope));
    const childNotice = await claim(); assert(childNotice); assert.equal(childNotice.rootRunId,parent.body.runId);
    assert.equal((await answer(childNotice.runId)).status,200);
    assert.equal((await report(childNotice)).status,'duplicate');
    assert(await fireDueTimer(pool,scope)); assert.equal((await view(parent.body.runId)).terminalOutcome,'succeeded');
  } finally { await pool.end(); }
}
