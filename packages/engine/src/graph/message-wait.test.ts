import { graphTimers } from './persistence.js';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { loadContractValidator } from '../alpha/validator.js';
import { compileDefinition } from '../definitions/index.js';
import { continuation } from './resume.js';
import assert from 'node:assert/strict';
import { interpret, validateGraph, type GraphPlan } from './index.js';
const node = {id:'m',type:'message-wait',message:'order.ready',key:'input.key',timeout:'PT1S'} as const;
const plan = (extra: object = {}): GraphPlan => ({interpreterVersion:'beta-graph-v1',graph:validateGraph({nodes:[{...node,...extra}]})});
test('message wait pins its key and starts a fenced timeout', () => {
  const r = interpret(plan(),undefined,{kind:'start',input:{key:'order-1'},now:1000});
  assert.equal(r.state.status,'running');
  assert.deepEqual(r.state.activations.m?.message,{message:'order.ready',key:'order-1'});
  assert.equal(r.state.activations.m?.phase,'message');
  assert.deepEqual(r.commands,[{kind:'timer',id:'["m","message"]',dueAt:2000,payload:{nodeId:'m',operationId:'m',kind:'message'}}]);
  assert.ok(r.events.some(e => e.kind === 'node.waiting'));
});
test('timeout defaults to failure and continue has the documented empty result', () => {
  for (const onTimeout of ['fail','continue'] as const) {
    const p = plan({onTimeout});
    const r = interpret(p,undefined,{kind:'start',input:{key:'k'},now:1000});
    const event = {kind:'timer',nodeId:'m',operationId:'m',timerKind:'message'} as const;
    assert.deepEqual(interpret(p,r.state,{...event,now:1999}).state,r.state);
    assert.deepEqual(interpret(p,r.state,{...event,operationId:'old',now:2000}).state,r.state);
    const end = interpret(p,r.state,{...event,now:2000});
    assert.equal(end.state.status,onTimeout === 'fail' ? 'failed' : 'succeeded');
    if (onTimeout === 'fail') assert.equal(end.state.error?.code,'MESSAGE_TIMEOUT');
    else assert.deepEqual(end.state.output,{received:false,payload:null,receivedAt:null});
  }
});
test('a caught timeout leaves a parallel message wait open', () => {
  const p: GraphPlan = {interpreterVersion:'beta-graph-v1',graph:validateGraph({nodes:[
    {id:'p',type:'parallel',branches:['m','other']}, {...node,onError:{next:'recover'}},
    {...node,id:'other'}, {id:'recover',type:'wait',duration:'PT0S'}]})};
  const r = interpret(p,undefined,{kind:'start',input:{key:'k'},now:0});
  const end = interpret(p,r.state,{kind:'timer',nodeId:'m',operationId:'m',timerKind:'message',now:1000});
  assert.equal(end.state.nodes.m?.error?.code,'MESSAGE_TIMEOUT');
  assert.equal(end.state.activations.other?.done,false);
  assert.equal(end.state.status,'running');
});
test('publication refuses invalid message waits and names a map body', () => {
  for (const change of [{message:'Bad'}, {message:''}, {timeout:'P31D'}, {timeout:undefined}, {key:''}, {onTimeout:'reject'}]) {
    assert.throws(() => plan(change));
  }
  assert.throws(() => validateGraph({nodes:[{id:'map',type:'map',collection:'[]',maxItems:1,maxConcurrency:1,failurePolicy:{mode:'continue'},body:node}]}),
    (error: {node?: string}) => error.node === 'map.body');
});
test('invalid evaluated keys fail safely, and completed waits ignore their timeout', () => {
  for (const key of ['',42,'x'.repeat(201),'\u0000','\ud800']) {
    const r = interpret(plan(),undefined,{kind:'start',input:{key},now:0});
    assert.equal(r.state.error?.code,'INVALID_EXPRESSION');
    assert.equal(r.commands.some(c => c.kind === 'timer'),false);
  }
  const p = plan();
  const r = interpret(p,undefined,{kind:'start',input:{key:'k'},now:0});
  const output = {received:true,payload:{ok:true},receivedAt:'2027-01-02T00:00:00.000Z'};
  const done = interpret(p,r.state,{kind:'completed',nodeId:'m',output,now:500});
  assert.deepEqual(done.state.output,output);
  assert.deepEqual(interpret(p,done.state,{kind:'timer',nodeId:'m',operationId:'m',timerKind:'message',now:1000}).state,done.state);
});

test('runtime publication schema accepts message waits and preserves legacy definition hashes', async () => {
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  const scope = {tenantId:'tenant',workspaceId:'workspace',actorSubject:'operator'};
  const legacy = {flowRef:'legacy',definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'w',type:'wait',duration:'PT1S'}]}}};
  const before = compileDefinition(scope,legacy);
  assert.equal(before.definitionHash,'sha256:ee71699cf5d83e9597cc9baad1fb669fe513dd41913d4798eada1d8158158415');
  assert.equal(before.compiledPlanHash,'sha256:0f93b5bccf0e986abd371fac0d23e431b33b59eadb506fbdf507fc6a9a0c112f');
  const publication = compileDefinition(scope,{flowRef:'messages',definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[node]}}});
  assert.equal(valid('definition','Publication',publication),true);
  for (const change of [{message:'Bad'}, {key:''}, {timeout:undefined}, {onTimeout:'reject'}, {unknown:true}]) {
    const bad = structuredClone(publication);
    Object.assign((bad.definition as {graph:{nodes:object[]}}).graph.nodes[0]!,change);
    assert.equal(valid('definition','Publication',bad),false);
  }
  assert.deepEqual(compileDefinition(scope,legacy),before);
});
test('continuation from failed preserves a received message instead of opening the wait anew', () => {
  const p: GraphPlan = {interpreterVersion:'beta-graph-v1',graph:validateGraph({nodes:[
    {...node,next:'task'}, {id:'task',type:'task',taskType:'http.request'},
  ]})};
  let r = interpret(p,undefined,{kind:'start',input:{key:'k'},now:0});
  const output = {received:true,payload:{answer:42},receivedAt:'2027-01-02T00:00:00.000Z'};
  r = interpret(p,r.state,{kind:'completed',nodeId:'m',output,now:100});
  r = interpret(p,r.state,{kind:'failed',nodeId:'task',error:{code:'DEFINITIVE_FAILURE',retryable:false},now:200});
  const prepared = continuation(p,r.state);
  assert.ok(prepared);
  assert.deepEqual(prepared.resumedFrom,['task']);
  const resumed = interpret(p,prepared.state,{kind:'resume',containers:prepared.containers,resumedFrom:prepared.resumedFrom,now:300});
  assert.deepEqual(resumed.state.activations.m?.output,output);
  assert.equal(resumed.state.activations.m?.reused,true);
  assert.equal(resumed.commands.some(c => c.kind === 'timer' && c.payload.kind === 'message'),false);
});

test('message deadlines never fire early when the database clock has sub-millisecond precision', () => {
  const r = interpret(plan(),undefined,{kind:'start',input:{key:'k'},now:1000.75});
  const due = graphTimers(r)[0]!.dueAt.getTime();
  assert.equal(due,2001);
  assert(due >= r.state.activations.m!.nextAt!);
});
