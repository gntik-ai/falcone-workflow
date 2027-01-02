import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateGraph } from './validate.js';
import { evaluation } from './expressions.js';
import { advanceApprovalNotices, invalidApprovalNotices, startApprovalNotices, type ApprovalNotices, type ApprovalNoticeState, type NoticeAction } from './approval-notices.js';

const config: ApprovalNotices = {task:{taskType:'email.send',input:{message:'${input.message}'}},onStart:true,remindAfter:'PT5M',repeatEvery:'PT5M',maxReminders:10};
const context = {input:{message:'private content'}};
const start = (overrides: Partial<ApprovalNotices> = {}, timeoutAt?: number) => startApprovalNotices({...config,...overrides},{nodeId:'approval',operationId:'["approval",2]',now:0,...(timeoutAt === undefined ? {} : {timeoutAt})},context,evaluation());
const advance = (state: ApprovalNoticeState, action: NoticeAction) => advanceApprovalNotices(config,JSON.parse(JSON.stringify(state)) as ApprovalNoticeState,action,context,evaluation());

test('notice validation returns paths and never includes input values', () => {
  assert.equal(invalidApprovalNotices(config),undefined);
  assert.equal(invalidApprovalNotices(config,'PT5M0.001S'),undefined);
  for (const [value,path] of [
    [null,'notices'],[{},'notices.task'],[{...config,extra:true},'notices'],
    [{...config,task:{taskType:'unsupported'}},'notices.task.taskType'],
    [{...config,task:{taskType:'email.send',retryPolicy:{}}},'notices.task'],
    [{...config,task:{taskType:'email.send',input:'private'}},'notices.task.input'],
    [{...config,task:{taskType:'email.send',input:{message:'${private +}'}}},'notices.task.input'],
    [{...config,task:{taskType:'email.send',input:{message:'x'.repeat(1024*1024)}}},'notices.task.input'],
    [{...config,onStart:'yes'},'notices.onStart'],
    [{...config,maxReminders:0},'notices.maxReminders'],[{...config,maxReminders:11},'notices.maxReminders'],
    [{...config,maxReminders:undefined},'notices.maxReminders'],
    [{...config,maxReminders:1},'notices.maxReminders'],
    [{...config,maxReminders:1.5},'notices.maxReminders'],
    [{...config,remindAfter:'PT299.999S'},'notices.remindAfter'],
    [{...config,repeatEvery:'PT0S'},'notices.repeatEvery'],[{...config,repeatEvery:'private'},'notices.repeatEvery'],
    [{...config,remindAfter:undefined},'notices.remindAfter'],[{...config,repeatEvery:undefined},'notices.repeatEvery'],
  ] as const) assert.equal(invalidApprovalNotices(value),path);
  assert.equal(invalidApprovalNotices(config,'PT5M'),'notices.remindAfter');
  assert.equal(invalidApprovalNotices(config,'PT4M'),'notices.remindAfter');
  assert.equal(invalidApprovalNotices({task:{taskType:'http.request'},onStart:true}),undefined);
});

test('requested notice has engine metadata, stable identity and a one minute deadline', () => {
  const result = start({task:{taskType:'email.send',input:{notice:'untrusted',message:'${input.message}'}}});
  assert.equal(result.tasks.length,1);
  assert.deepEqual(result.tasks[0]!.input,{message:'private content',notice:{kind:'requested',number:0,nodeId:'approval',startedAt:'1970-01-01T00:00:00.000Z',dueAt:'1970-01-01T00:00:00.000Z'}});
  assert.equal(result.tasks[0]!.deadline,60_000);
  assert.equal(result.tasks[0]!.attempt,1);
  assert.equal(result.state.nextReminderAt,300_000);
  assert.equal(start({onStart:false}).tasks.length,0);
  assert.equal(startApprovalNotices({task:config.task},{nodeId:'approval',operationId:'approval',now:0},context,evaluation()).tasks.length,0);
  assert.deepEqual(start().tasks[0]!.operationId,result.tasks[0]!.operationId);
});

test('ten reminders survive JSON restart and overdue intervals coalesce', () => {
  let state = start({onStart:false}).state;
  assert.deepEqual(advance(state,{kind:'tick',now:299_999}).state,state);
  const late = advance(state,{kind:'tick',now:1_200_000});
  assert.equal(late.tasks.length,1);
  assert.equal(late.state.remindersSent,1);
  assert.equal(late.state.nextReminderAt,1_500_000);
  assert.equal((late.tasks[0]!.input.notice as {dueAt:string}).dueAt,'1970-01-01T00:05:00.000Z');
  assert.equal(advance(late.state,{kind:'tick',now:1_200_000}).tasks.length,0);
  state = late.state;
  const operations = new Set([late.tasks[0]!.operationId]);
  for (let number = 2; number <= 10; number++) {
    const result = advance(state,{kind:'tick',now:state.nextReminderAt!});
    assert.equal(result.tasks.length,1);
    assert.equal(result.state.remindersSent,number);
    operations.add(result.tasks[0]!.operationId);
    state = result.state;
  }
  assert.equal(operations.size,10);
  assert.equal(state.nextReminderAt,undefined);
  assert.equal(advance(state,{kind:'tick',now:1e9}).tasks.length,0);
});

test('decision and timeout close pending notices and accept late reports without effects', () => {
  for (const state of [advance(start().state,{kind:'close'}).state,advance(start({},300_000).state,{kind:'tick',now:300_000}).state]) {
    assert.equal(state.closed,true);
    assert.equal(state.nextReminderAt,undefined);
    assert.equal(state.attempts[0]!.status,'dropped');
    assert.equal(state.attempts[0]!.input,undefined);
    const late = advance(state,{kind:'report',operationId:state.attempts[0]!.operationId,now:1,outcome:'completed'});
    assert.deepEqual(late,{state,tasks:[],events:[]});
    assert.deepEqual(advance(state,{kind:'tick',now:1e9}),{state,tasks:[],events:[]});
  }
  assert.equal(start({},0).tasks.length,0);
  const state = start({},600_000).state;
  const reminder = advance(state,{kind:'tick',now:300_000});
  assert.equal(reminder.tasks.length,1);
  assert.equal(reminder.state.nextReminderAt,undefined);
});

test('only retryable known failures and expired unstarted reservations get at most three tries', () => {
  for (const kind of ['report','expired'] as const) {
    let state = start().state;
    const operations = new Set<string>();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const current = state.attempts.at(-1)!;
      operations.add(current.operationId);
      const result = advance(state,kind === 'report'
        ? {kind,operationId:current.operationId,now:attempt,outcome:'failed',retryable:true}
        : {kind,operationId:current.operationId,now:current.deadline,began:false});
      assert.equal(result.tasks.length,attempt === 3 ? 0 : 1);
      assert.equal(result.events.length,attempt === 3 ? 1 : 0);
      assert.equal(current.attempt,attempt);
      state = result.state;
    }
    assert.equal(operations.size,3);
    assert.equal(state.attempts.length,3);
    assert(state.attempts.every(a=>a.input === undefined));
  }
  const state = start().state;
  for (const action of [
    {kind:'expired',operationId:state.attempts[0]!.operationId,now:60_000,began:true},
    {kind:'report',operationId:state.attempts[0]!.operationId,now:1,outcome:'failed',retryable:true,ambiguous:true},
    {kind:'report',operationId:state.attempts[0]!.operationId,now:1,outcome:'failed',retryable:false},
    {kind:'report',operationId:state.attempts[0]!.operationId,now:60_000,outcome:'completed'},
  ] satisfies NoticeAction[]) {
    const result = advance(state,action);
    assert.equal(result.tasks.length,0);
    assert.equal(result.events[0]!.kind,'notice.failed');
    assert.equal(result.state.attempts[0]!.status,'failed');
  }
});

test('success, duplicates, stale attempts and early expiration have no extra effects', () => {
  const state = start().state;
  const operationId = state.attempts[0]!.operationId;
  assert.deepEqual(advance(state,{kind:'expired',operationId,now:59_999,began:false}),{state,tasks:[],events:[]});
  assert.deepEqual(advance(state,{kind:'report',operationId:'missing',now:1,outcome:'completed'}),{state,tasks:[],events:[]});
  const sent = advance(state,{kind:'report',operationId,now:1,outcome:'completed'});
  assert.deepEqual(sent.events,[{kind:'notice.sent',nodeId:'approval',number:0,noticeKind:'requested'}]);
  assert.equal(sent.state.attempts[0]!.input,undefined);
  assert.deepEqual(advance(sent.state,{kind:'report',operationId,now:2,outcome:'completed'}),{state:sent.state,tasks:[],events:[]});
  const retry = advance(state,{kind:'expired',operationId,now:60_000,began:false});
  assert.deepEqual(advance(retry.state,{kind:'report',operationId,now:60_001,outcome:'completed'}),{state:retry.state,tasks:[],events:[]});
});

test('expression failures create sanitized failed notices without throwing or disabling reminders', () => {
  const result = start({task:{taskType:'email.send',input:{message:'${input.privateMissing.field}'}}});
  assert.equal(result.tasks.length,0);
  assert.deepEqual(result.events,[{kind:'notice.failed',nodeId:'approval',number:0,noticeKind:'requested',code:'INVALID_EXPRESSION'}]);
  assert.equal(result.state.attempts[0]!.status,'failed');
  assert.equal(result.state.nextReminderAt,300_000);
  assert.equal(JSON.stringify(result).includes('privateMissing'),false);
  assert.equal(JSON.stringify(result.events).includes('private content'),false);
});


test('publication accepts notices and reports invalid paths', () => {
  for (const [notices, path] of [
    [{...config,remindAfter:'PT1M'},'notices.remindAfter'],
    [{...config,task:{taskType:'private unknown type'}},'notices.task.taskType'],
  ] as const) {
    assert.throws(() => validateGraph({nodes:[{id:'approval',type:'approval',notices}]}), error => (error as {node:string}).node === `approval.${path}`);
  }
  assert.doesNotThrow(() => validateGraph({nodes:[{id:'approval',type:'approval',notices:config}]}));
  const old = {nodes:[{id:'approval',type:'approval'}]};
  const before = JSON.stringify(old);
  assert.equal(validateGraph(old),old);
  assert.equal(JSON.stringify(old),before);
});

test('retries retain evaluated input; later reminders evaluate their own input', () => {
  const first = start();
  const changedContext = {input:{message:'changed content'}};
  const retry = advanceApprovalNotices(config,first.state,{kind:'expired',operationId:first.tasks[0]!.operationId,now:60_000,began:false},changedContext,evaluation());
  assert.equal(retry.tasks[0]!.input.message,'private content');
  const reminder = advanceApprovalNotices(config,retry.state,{kind:'tick',now:300_000},changedContext,evaluation());
  assert.equal(reminder.tasks[0]!.input.message,'changed content');
  assert.equal(first.state.attempts.length,1);
  assert.equal(first.state.attempts[0]!.status,'pending');
  assert.equal(first.state.remindersSent,0);
});

test('notice operations remain disjoint from arbitrary definition ids', async () => {
  const {interpret} = await import('./index.js');
  const collision = JSON.stringify(['approval-notice','a','requested',0,1]);
  const graph = validateGraph({nodes:[{id:'a',type:'approval',notices:{task:{taskType:'email.send'},onStart:true},next:collision},{id:collision,type:'task',taskType:'email.send'}]});
  const p = {interpreterVersion:'beta-graph-v1' as const,graph};
  const start = interpret(p,undefined,{kind:'start',input:{},now:0});
  const notice = start.commands.find(c=>c.kind==='start_task'); assert(notice?.kind==='start_task');
  assert.notEqual(notice.operationId,collision);
  const end = interpret(p,start.state,{kind:'completed',nodeId:'a',output:{approved:true},now:1});
  assert(end.state.activations.a!.notices!.closed);
  assert(end.commands.some(c=>c.kind==='start_task' && c.nodeId===collision));
});

test('notice expressions have a separate budget from concurrent workflow steps', async () => {
  const {interpret} = await import('./index.js');
  const graph = validateGraph({nodes:[{id:'p',type:'parallel',branches:['a','b']},{id:'a',type:'approval',notices:{task:{taskType:'email.send',input:{message:'${input.missing.private}'}},onStart:true}},{id:'b',type:'task',taskType:'email.send',input:{message:'ok'}}]});
  const start = interpret({interpreterVersion:'beta-graph-v1',graph},undefined,{kind:'start',input:{},now:0});
  assert.equal(start.state.status,'running');
  assert(start.events.some(e=>e.kind==='notice.failed'));
  assert(start.commands.some(c=>c.kind==='start_task' && c.nodeId==='b'));
});

test('legacy approval publication retains its definition and plan hashes', async () => {
  const {compileDefinition} = await import('../definitions/index.js');
  const definition = {apiVersion:'v1.0',graph:{nodes:[{id:'a',type:'approval',timeout:'P120D',onTimeout:'reject'}]}};
  const published = compileDefinition({tenantId:'hash-compat',workspaceId:'w',actorSubject:'reviewer'}, {flowRef:'legacy-approval',definitionVersion:'1',definition});
  assert.deepEqual(published.definition,definition);
  assert.equal(published.definitionHash,'sha256:cd00bb8afedf993900be144391762ebb0313acc449f6e8c392fc70856abf4764');
  assert.equal(published.compiledPlanHash,'sha256:40a29c3cb0572846482d09ad2786361f245151d7d4807edf09fc693b4b95f7ce');
});


test('notice inputs reject PostgreSQL-incompatible nested text, keys and invocation targets', () => {
  for (const text of ['bad\u0000text', '\ud800', '\udc00']) {
    for (const task of [
      {taskType:'email.send' as const,input:{nested:[{message:'${input.message}'}]}},
      {taskType:'email.send' as const,input:{nested:'${input.object}'}},
      {taskType:'functions.invoke' as const,input:{actionId:'${input.message}',params:{}}},
    ]) {
      const result = startApprovalNotices({task,onStart:true},
        {nodeId:'a',operationId:'a',now:0},
        {input:{message:text,object:{[text]:'safe'}}},evaluation());
      assert.deepEqual(result.tasks,[]);
      assert.deepEqual(result.events,[{kind:'notice.failed',nodeId:'a',number:0,noticeKind:'requested',code:'INVALID_EXPRESSION'}]);
      assert.equal(result.state.attempts[0]!.input,undefined);
      assert.equal(JSON.stringify(result).includes('bad'),false);
    }
  }
  assert.equal(startApprovalNotices({task:{taskType:'email.send',input:{message:'😀'}},onStart:true},
    {nodeId:'a',operationId:'a',now:0},{},evaluation()).tasks.length,1);
});
