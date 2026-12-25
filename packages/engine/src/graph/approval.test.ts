import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret, validateGraph, type GraphPlan } from './index.js';

const plan = (onTimeout?: 'fail' | 'reject'): GraphPlan => ({interpreterVersion:'beta-graph-v1',graph:validateGraph({nodes:[{id:'a',type:'approval',timeout:'P120D',...(onTimeout ? {onTimeout} : {})}]})});
test('approval waits have no task and default timeout fails at its durable deadline', () => {
  const p = plan(); const start = interpret(p,undefined,{kind:'start',input:{},now:10});
  assert.equal(start.state.activations.a!.phase,'approval');
  assert.equal(start.commands.length,1); assert.equal(start.commands[0]!.kind,'timer');
  const due = start.state.activations.a!.nextAt!;
  const event = {kind:'timer',nodeId:'a',operationId:'a',timerKind:'approval'} as const;
  assert.deepEqual(interpret(p,start.state,{...event,now:due-1}).state,start.state);
  assert.deepEqual(interpret(p,start.state,{...event,operationId:'stale',now:due}).state,start.state);
  const timedOut = interpret(p,start.state,{...event,now:due});
  assert.equal(timedOut.state.status,'failed'); assert.equal(timedOut.state.error!.code,'APPROVAL_TIMEOUT');
});
test('approval rejects on timeout with the database time and no human actor', () => {
  const p = plan('reject'); const start = interpret(p,undefined,{kind:'start',input:{},now:10});
  const now = start.state.activations.a!.nextAt!;
  const end = interpret(p,start.state,{kind:'timer',nodeId:'a',operationId:'a',timerKind:'approval',now});
  assert.equal(end.state.status,'succeeded');
  assert.deepEqual(end.state.nodes.a!.output,{approved:false,comment:null,decidedBy:null,decidedAt:new Date(now).toISOString()});
});
test('approval definition validation and indefinite waiting', () => {
  for (const fields of [{timeout:'invalid'},{timeout:1},{onTimeout:'approve'},{duration:'PT1S'},{next:'missing'}]) assert.throws(()=>validateGraph({nodes:[{id:'a',type:'approval',...fields}]}));
  const graph = validateGraph({nodes:[{id:'a',type:'approval'}]});
  const result = interpret({interpreterVersion:'beta-graph-v1',graph},undefined,{kind:'start',input:{}});
  assert.equal(result.state.status,'running'); assert.deepEqual(result.commands,[]);
  assert(result.events.some(e=>e.kind === 'node.waiting'));
});
