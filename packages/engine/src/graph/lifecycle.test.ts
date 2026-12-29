import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret, validateGraph, type Graph, type GraphPlan, type Node } from './index.js';
const task = (id: string): Extract<Node,{type:'task'}> => ({id,type:'task',taskType:'http.request'});
const plan = (graph: Graph): GraphPlan => ({interpreterVersion:'beta-graph-v1',graph:validateGraph(graph)});
const start = (p: GraphPlan) => interpret(p,undefined,{kind:'start',input:{},now:1000});

test('run deadline wins at the exact completion instant; terminal states ignore later events',() => {
  const p = plan({timeout:'PT1S',nodes:[task('a')]}); const before = start(p);
  assert.equal(interpret(p,before.state,{kind:'completed',nodeId:'a',output:'ok',now:1999}).state.status,'succeeded');
  const end = interpret(p,before.state,{kind:'completed',nodeId:'a',output:'ok',now:2000});
  assert.equal(end.state.status,'failed'); assert.equal(end.state.error?.code,'RUN_TIMEOUT');
  assert.equal(end.commands.filter(c => c.kind === 'fail').length,1);
  assert.deepEqual(interpret(p,end.state,{kind:'completed',nodeId:'a',output:'late',now:2001}).commands,[]);
  assert.equal(before.state.status,'running');
});

test('zero timeout dispatches only the detached handler; its deadline includes retries',() => {
  const p = plan({timeout:'PT0S',nodes:[task('a')],onFailure:{...task('failure'),retryPolicy:{maxAttempts:3},input:{code:'${error.code}'}}});
  const r = start(p);
  assert.deepEqual(r.commands.filter(c => c.kind === 'start_task').map(c => c.nodeId),['failure']);
  assert.equal(r.state.originalError?.code,'RUN_TIMEOUT'); assert.equal(r.state.failureDeadline,601000);
  const end = interpret(p,r.state,{kind:'completed',nodeId:'failure',output:'too late',now:601000});
  assert.equal(end.state.status,'failed'); assert.equal(end.state.error?.code,'RUN_TIMEOUT');
  assert.deepEqual(end.state.nodes.failure?.output,{error:{code:'FAILURE_HANDLER_TIMEOUT'}});
});

test('invalid handler expression preserves original failure and does not recurse',() => {
  const p = plan({nodes:[task('a')],onFailure:{...task('failure'),input:{value:'${input.missing}'}}});
  const r = interpret(p,start(p).state,{kind:'failed',nodeId:'a',error:{code:'ORIGINAL'},now:2000});
  assert.equal(r.state.status,'failed'); assert.equal(r.state.error?.code,'ORIGINAL');
  assert.equal(r.events.filter(e => e.kind === 'node.started' && e.nodeId === 'failure').length,1);
  assert.equal(interpret(p,r.state,{kind:'failed',nodeId:'failure',error:{code:'AGAIN'},now:3000}).events.length,0);
});

test('handler sees input, prior nodes, and only the error code and node id',() => {
  const p = plan({nodes:[{...task('a'),next:'b'},task('b')],onFailure:{...task('failure'),input:{input:'${input}',nodes:'${nodes}',error:'${error}'}}});
  let r = interpret(p,undefined,{kind:'start',input:{x:1},now:1000});
  r = interpret(p,r.state,{kind:'completed',nodeId:'a',output:{a:2},now:2000});
  r = interpret(p,r.state,{kind:'failed',nodeId:'b',error:{code:'ORIGINAL',reason:'detail'},now:3000});
  assert.deepEqual(r.commands.find(c => c.kind === 'start_task')?.input,{input:{x:1},nodes:{a:{output:{a:2}}},error:{code:'ORIGINAL',nodeId:'b'}});
});

test('map item and retry operation identities reserve the detached handler id',() => {
  const handlerId = JSON.stringify(['map','m',0]);
  const p = plan({nodes:[{id:'m',type:'map',collection:'[1]',maxItems:1,maxConcurrency:1,failurePolicy:{mode:'fail-fast'},body:task('item')}],onFailure:task(handlerId)});
  const r = start(p); const work = r.commands.find(c => c.kind === 'start_task')!;
  assert.notEqual(work.nodeId,handlerId);
  const failed = interpret(p,r.state,{kind:'failed',nodeId:work.nodeId,error:{code:'ORIGINAL'},now:2000});
  assert.equal(failed.commands.find(c => c.kind === 'start_task')?.nodeId,handlerId);
  const retryHandlerId = JSON.stringify(['a',2]);
  const retryPlan = plan({nodes:[{...task('a'),retryPolicy:{maxAttempts:2,initialInterval:'PT0S'}}],onFailure:task(retryHandlerId)});
  let retry = interpret(retryPlan,start(retryPlan).state,{kind:'failed',nodeId:'a',error:{code:'DOWNSTREAM_BUSY'},now:2000});
  retry = interpret(retryPlan,retry.state,{kind:'timer',nodeId:'a',operationId:'a',timerKind:'retry',now:2000});
  assert.notEqual(retry.state.activations.a!.operationId,retryHandlerId);
});

test('lifecycle deadlines round upward to the persisted timer millisecond',() => {
  const p = plan({timeout:'PT1S',nodes:[task('a')],onFailure:task('failure')});
  const r = interpret(p,undefined,{kind:'start',input:{},now:1000.5});
  assert.equal(r.state.runDeadline,2001);
  const failed = interpret(p,r.state,{kind:'failed',nodeId:'a',error:{code:'ORIGINAL'},now:1500.5});
  assert.equal(failed.state.failureDeadline,601501);
  assert(failed.commands.some(c => c.kind === 'timer' && c.dueAt === failed.state.failureDeadline));
});

test('handler has a fresh expression budget after normal evaluation fails',() => {
  const p = plan({nodes:[task('a')],onFailure:task('failure')});
  const r = interpret(p,undefined,{kind:'start',input:{},now:1000},{expression() {throw Error('budget exhausted');},value() {throw Error('budget exhausted');}});
  assert.equal(r.state.status,'running'); assert.equal(r.state.error?.code,'INVALID_EXPRESSION');
  assert.equal(r.commands.find(c => c.kind === 'start_task')?.nodeId,'failure');
});
