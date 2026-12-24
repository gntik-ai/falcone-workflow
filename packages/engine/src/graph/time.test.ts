import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret, validateGraph, type GraphPlan, type GraphResult, type Node, type RetryPolicy } from './index.js';
import { duration, MAX_DURATION_MS } from './duration.js';
import { retryable, retryDelay, PASSING_ERRORS } from './retry.js';
import { graphView } from './persistence.js';
const task = (id = 'a', retryPolicy?: RetryPolicy): Extract<Node, {type:'task'}> => ({ id, type: 'task', taskType: 'http.request', ...(retryPolicy ? {retryPolicy} : {}) });
const plan = (...nodes: Node[]): GraphPlan => ({interpreterVersion: 'beta-graph-v1', graph: validateGraph({nodes})});
const start = (p: GraphPlan, now = 1000, input = {}) => interpret(p,undefined,{kind:'start',input,now});
function fire(p: GraphPlan, r: GraphResult, now: number, kind: 'wait' | 'retry' | 'scheduleToClose', nodeId = 'a') {
  const a = r.state.activations[nodeId]!;
  return interpret(p,r.state,{kind:'timer',nodeId,operationId: (kind === 'scheduleToClose' ? a.scheduleOperationId : a.operationId)!,timerKind:kind,now});
}
const failure = (p: GraphPlan,r: GraphResult,now: number,error: unknown = {code:'DOWNSTREAM_BUSY'}) => interpret(p,r.state,{kind:'failed',nodeId:'a',error,now});
test('fixed ISO durations are bounded at 30 days and malformed/calendar durations are refused', () => {
  for (const [v,n] of [['PT0S',0],['PT0.001S',1],['P1W',604800000],['P30D',MAX_DURATION_MS],['P1DT2H3M4S',93784000]] as const) assert.equal(duration(v),n);
  for (const v of ['', 'P', 'PT', 'P1DT', '1s', 'P1M', 'P1Y', '-PT1S', 'P31D', 'P5W', 'PTNaNS', null, 3]) assert.throws(() => duration(v,MAX_DURATION_MS));
});
test('wait publication checks literals and expressions; dynamic values are checked at node start', () => {
  for (const v of ['P31D','P1M','nope','${bad(}']) assert.throws(() => plan({id:'a',type:'wait',duration:v}));
  const p = plan({id:'a',type:'wait',duration:'${input.delay}'});
  for (const delay of ['P31D',12,null,'not-time']) assert.equal(start(p,1000,{delay}).state.error?.code,'INVALID_EXPRESSION');
  const r = start(p,1000,{delay:'PT1S'});
  assert.equal(graphView('r',r).executionStatus,'waiting');
  const before = structuredClone(r);
  assert.deepEqual(fire(p,r,1999,'wait'), {...r,commands:[],events:[]});
  const finished = fire(p,r,2000,'wait');
  assert.equal(finished.state.status,'succeeded'); assert.deepEqual(r,before);
  assert.deepEqual(fire(p,finished,3000,'wait').commands,[]);
});
test('one wait per parallel branch joins once and ignores obsolete occurrence timers', () => {
  const p = plan({id:'p',type:'parallel',branches:['a','b']},{id:'a',type:'wait',duration:'PT1S'},{id:'b',type:'wait',duration:'PT2S'});
  let r = start(p); r = fire(p,r,2000,'wait','a'); assert.equal(r.state.status,'running');
  assert.equal(graphView('r',r).executionStatus,'waiting');
  r = fire(p,r,3000,'wait','b'); assert.equal(r.state.status,'succeeded'); assert.deepEqual(r.state.output,{a:null,b:null});
  const reused = plan({id:'s',type:'sequence',steps:['a','a']},{id:'a',type:'wait',duration:'PT1S'});
  let x = start(reused); const old = x.state.activations.a!.operationId!;
  x = fire(reused,x,2000,'wait');
  assert.notEqual(x.state.activations.a!.operationId,old);
  assert.deepEqual(interpret(reused,x.state,{kind:'timer',nodeId:'a',operationId:old,timerKind:'wait',now:5000}).state,x.state);
});
test('retry validation bounds policies, uses Falcone names and rejects unknown fields', () => {
  for (const p of [{maxAttempts:0},{maxAttempts:21},{maxAttempts:1.5},{initialInterval:'bad'},{backoffCoefficient:0.9},{backoffCoefficient:Infinity},{nonRetryableErrors:[2]},{retryAmbiguous:'yes'},{surprise:1},{timeouts:[]},{timeouts:{scheduleToStart:'PT1S'}},{timeouts:{heartbeat:'PT2S',startToClose:'PT1S'}},{timeouts:{startToClose:'PT0S'}}]) assert.throws(() => plan(task('a',p as RetryPolicy)));
  assert.doesNotThrow(() => plan(task('a',{maximumInterval:'P31D',maxAttempts:20,retryAmbiguous:true,initialInterval:'PT0S',timeouts:{startToClose:'P30D'}})));
});
test('only passing errors or explicit retryable true retry; forbidden codes and explicit false win', () => {
  const p = {maxAttempts:20};
  for (const code of PASSING_ERRORS) { assert(retryable(p,1,{code})); assert(!retryable(p,1,{code,retryable:false})); }
  for (const code of ['AMBIGUOUS_INVOKE','AUTHORIZATION_FAILED']) assert(!retryable({...p,retryAmbiguous:true},1,{code,retryable:true}));
  assert(!retryable({...p,nonRetryableErrors:['BUSY']},1,{code:'BUSY',retryable:true}));
  assert(!retryable(p,1,{code:'UNKNOWN'})); assert(retryable(p,1,{code:'UNKNOWN',retryable:true}));
  assert(!retryable(undefined,1,{retryable:true})); assert(!retryable(p,20,{retryable:true}));
  assert(!retryable(p,1,{code:'LEASE_EXPIRED',retryable:true,ambiguous:true})); assert(retryable({...p,retryAmbiguous:true},1,{code:'LEASE_EXPIRED',retryable:true,ambiguous:true}));
  assert(retryable(p,1,{code:'LEASE_EXPIRED',retryable:true,ambiguous:false}));
  assert(!retryable(p,1,{code:'LEASE_EXPIRED',retryable:false,ambiguous:false}));
  assert(!retryable(p,1,{code:'TASK_TIMEOUT',timeout:'startToClose',retryable:false}));
  for (const timeout of ['heartbeat','scheduleToClose']) assert(!retryable(p,1,{code:'TASK_TIMEOUT',timeout,retryable:true}));
  assert(retryable(p,1,{code:'TASK_TIMEOUT',timeout:'startToClose',retryable:true}));
});
test('retry backoff is capped, attempts have distinct operation keys, and exhaustion settles the run', () => {
  const policy = {maxAttempts:4,initialInterval:'PT1S',backoffCoefficient:3,maximumInterval:'PT2S'};
  assert.deepEqual([1,2,3].map(n => retryDelay(policy,n)),[1000,2000,2000]);
  assert.equal(retryDelay({initialInterval:'PT0S',backoffCoefficient:1e308},20),0);
  assert.equal(retryDelay({initialInterval:'PT1S',backoffCoefficient:1e308},20),60000);
  const p = plan(task('a',policy)); let r = start(p); const operations = new Set([r.state.activations.a!.operationId]);
  let now = 1000;
  for (let attempt=1; attempt<=4; attempt++) {
    r = failure(p,r,now);
    if (attempt === 4) break;
    assert.equal(graphView('r',r).executionStatus,'waiting');
    const next = now + retryDelay(policy,attempt);
    assert(r.events.some(e => e.kind === 'task.retry_scheduled' && e.attempt === attempt+1 && e.nextAt === next));
    assert.equal(fire(p,r,next-1,'retry').commands.length,0);
    r = fire(p,r,next,'retry'); now = next;
    assert.equal(r.state.activations.a!.attempt,attempt+1); operations.add(r.state.activations.a!.operationId);
    assert.equal(graphView('r',r).executionStatus,'running');
  }
  assert.equal(operations.size,4); assert.equal(r.state.status,'failed'); assert.equal(r.state.error?.code,'DOWNSTREAM_BUSY');
  const once = plan(task()); assert.equal(failure(once,start(once),1000,{retryable:true}).state.status,'failed');
});
test('retry in one branch preserves a completed sibling; success rejoins the graph', () => {
  const p = plan({id:'p',type:'parallel',branches:['a','b']},task('a',{maxAttempts:2}),task('b'));
  let r = start(p); r = failure(p,r,1000);
  assert.equal(graphView('r',r).executionStatus,'running');
  r = interpret(p,r.state,{kind:'completed',nodeId:'b',output:42,now:1500});
  assert.equal(graphView('r',r).executionStatus,'waiting');
  r = fire(p,r,2000,'retry'); r = interpret(p,r.state,{kind:'completed',nodeId:'a',output:7,now:2100});
  assert.deepEqual(r.state.output,{a:7,b:42});
});
test('scheduleToClose spans attempts, bounds backoff, and stale attempt timers cannot time out a new attempt', () => {
  const p = plan(task('a',{maxAttempts:3,initialInterval:'PT1S',timeouts:{scheduleToClose:'PT3S'}}));
  let r = start(p); const old = r.state.activations.a!.operationId!;
  r = failure(p,r,2000); r = fire(p,r,3000,'retry');
  assert.equal(r.state.activations.a!.attempt,2);
  assert.deepEqual(interpret(p,r.state,{kind:'timer',nodeId:'a',operationId:old,timerKind:'startToClose',now:3500}).state,r.state);
  r = fire(p,r,4000,'scheduleToClose'); assert.equal(r.state.status,'failed'); assert.equal(r.state.error?.code,'TASK_TIMEOUT');
  let backoff = failure(p,start(p),3500); backoff = fire(p,backoff,4500,'retry');
  assert.equal(backoff.state.status,'failed');
});
test('attempt timeouts repeat only startToClose and evaluated input stays fixed across retries', () => {
  const p = plan(task('a',{maxAttempts:2,initialInterval:'PT0S'}));
  let r = start(p);
  r = interpret(p,r.state,{kind:'timer',nodeId:'a',operationId:'a',timerKind:'startToClose',now:2000});
  assert.equal(r.state.activations.a!.phase,'retry'); r = fire(p,r,2000,'retry');
  r = interpret(p,r.state,{kind:'timer',nodeId:'a',operationId:r.state.activations.a!.operationId!,timerKind:'startToClose',now:3000});
  assert.equal(r.state.status,'failed'); assert.equal(r.state.error?.code,'TASK_TIMEOUT');
  for (const timerKind of ['heartbeat','scheduleToClose'] as const) {
    const p = plan(task('a',{maxAttempts:3,timeouts:{scheduleToClose:'PT1S'}})); const r = start(p);
    assert.equal(interpret(p,r.state,{kind:'timer',nodeId:'a',operationId:'a',timerKind,now:2000}).state.status,'failed');
  }
  const q = plan({...task('a',{maxAttempts:2,initialInterval:'PT0S'}),input:{value:'${input.value}'}});
  let calls = 0;
  const evaluator = {expression(){return null;},value(){calls++; return {value:calls};}};
  let x = interpret(q,undefined,{kind:'start',input:{},now:0},evaluator);
  x = failure(q,x,0); x = interpret(q,x.state,{kind:'timer',nodeId:'a',operationId:'a',timerKind:'retry',now:0},evaluator);
  assert.equal(calls,1); assert(x.commands.some(c => c.kind === 'start_task' && (c.input as {value:number}).value === 1));
});
test('a sequence waiting on its last child is waiting; old graph states recover task phases', () => {
  const p = plan({id:'s',type:'sequence',steps:['a','b']},task(),{id:'b',type:'wait',duration:'PT1S'});
  let r = start(p); r = interpret(p,r.state,{kind:'completed',nodeId:'a',output:1,now:2000});
  assert.equal(graphView('r',r).executionStatus,'waiting');
  const q = plan({id:'p',type:'parallel',branches:['a','b']},task(),task('b'));
  const old = start(q).state;
  for (const a of Object.values(old.activations)) delete a.phase;
  const completed = interpret(q,old,{kind:'completed',nodeId:'a',output:1,now:2000});
  assert.equal(graphView('r',completed).executionStatus,'running');
});
