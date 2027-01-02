import assert from 'node:assert/strict';

const decision=(h,id,port,extra={})=>h.api(`/runs/${id}/nodes/a/decision`,{idempotencyKey:'answer',approved:true,decidedBy:'test',...extra},port);
const state=async(h,id)=>(await h.control.query("SELECT state FROM node_occurrences WHERE run_id=$1 AND state ? 'activations'",[id])).rows[0].state;
const http=(id,extra={})=>({id,type:'task',taskType:'http.request',...extra});
// Every new capability owns creation, the asserted old-engine outcome, and a
// live fixture checked against the documented administrator inventory.
// Add the flow limit here when #499 lands.
export const contentCases=[
  {
    name:'expression-field-format',
    make:async({launch,worker,newPort})=>{
      const id=await launch([http('a',{next:'gate'}),{id:'gate',type:'approval',next:'read'},http('read',{input:{value:'${nodes.a.output.format}'}})]);
      const c=await worker('claim',{taskTypes:['http.request']},newPort); assert.equal(c.runId,id);
      assert.equal((await worker('begin',c,newPort)).accepted,true);
      assert.equal((await worker('complete',{...c,output:{format:7}},newPort)).status,'committed');
      return id;
    },
    old:async({h,oldPort},id)=>{
      await h.api(`/runs/${id}/nodes/gate/decision`,{idempotencyKey:'answer',approved:true,decidedBy:'test'},oldPort);
      const v=await h.end(id,'failed'); assert.equal(v.error.code,'INVALID_EXPRESSION');
      assert.equal((await state(h,id)).error.nodeId,'read');
      return {result:'breaks',finding:'RC1-IDENTIFIER-FIELD-FORMAT',runState:'failed',error:v.error.code,node:'read'};
    },
  },
  {
    name:'error-exit',
    make:async({launch})=>launch([{...http('a',{onError:{next:'recover'}}),taskType:'storage.put'},{id:'recover',type:'wait',duration:'PT0S'}]),
    old:async({h,worker,oldPort},id)=>{
      const c=await worker('claim',{taskTypes:['storage.put']},oldPort); assert.equal(c.runId,id);
      assert.equal((await worker('begin',c,oldPort)).accepted,true);
      assert.equal((await worker('fail',{...c,error:{code:'UPDATE_TEST_FAILURE',retryable:false}},oldPort)).status,'committed');
      const v=await h.end(id,'failed'); assert.equal(v.error.code,'UPDATE_TEST_FAILURE');
      const s=await state(h,id); assert.equal(s.status,'failed'); assert.equal(s.activations.recover,undefined);
      return {result:'breaks',finding:'RC1-ERROR-EXIT',runState:'failed',error:v.error.code,recoveryActivated:false};
    },
  },
  {
    name:'form',
    make:async({launch})=>launch([{id:'a',type:'approval',form:[{name:'amount',label:'Amount',type:'number',required:true}],next:'use'},http('use',{input:{amount:'${nodes.a.output.values.amount}'}})]),
    old:async({h,oldPort},id)=>{
      await assert.rejects(decision(h,id,oldPort,{values:{amount:7}}),e=>e.status===400);
      assert.equal((await state(h,id)).activations.a.done,false);
      // The legacy request shape is accepted despite the required form field.
      await decision(h,id,oldPort);
      const v=await h.end(id,'failed'); assert.equal(v.error.code,'INVALID_EXPRESSION');
      const s=await state(h,id); assert.equal(s.nodes.a.output.values,undefined);
      return {result:'breaks',finding:'RC1-FORM-VALUES',runState:'failed',error:v.error.code,valuesRequest:400,valuesPersisted:false};
    },
  },
  ...[false,true].map(nested=>({
    name:nested ? 'future-map-nested-form' : 'future-subflow-form',
    make:async({h,launch,newPort})=>{
      const publish=async(name,nodes)=>{
        const flowRef=`future-${nested}-${newPort}-${name}`;
        const plan=await h.api('/definitions',{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes}}},newPort);
        return {flowRef,definitionVersion:'1',compiledPlanHash:plan.compiledPlanHash};
      };
      let child=await publish('leaf',[
        {id:'a',type:'approval',form:[{name:'amount',label:'Amount',type:'number',required:true}],next:'use'},
        http('use',{input:{amount:'${nodes.a.output.values.amount}'}}),
      ]);
      if(nested) child=await publish('middle',[{id:'each',type:'map',collection:'[1]',maxItems:1,maxConcurrency:1,failurePolicy:{mode:'fail-fast'},body:{id:'child',type:'sub-flow',...child}}]);
      const id=await launch([{id:'gate',type:'approval',next:'child'},{id:'child',type:'sub-flow',...child}]);
      assert.equal((await h.control.query('SELECT id FROM runs WHERE parent_id=$1',[id])).rowCount,0,'inventory fixture has no child run yet');
      return id;
    },
    old:async(ctx,id)=>{
      const {h,oldPort,until}=ctx;
      await h.api(`/runs/${id}/nodes/gate/decision`,{idempotencyKey:'open',approved:true,decidedBy:'test'},oldPort);
      let leaf;
      await until('old engine starts future form child',async()=>{
        const rows=(await h.control.query(`WITH RECURSIVE descendants AS (
          SELECT id FROM runs WHERE parent_id=$1
          UNION ALL SELECT r.id FROM runs r JOIN descendants d ON r.parent_id=d.id
        ) SELECT d.id FROM descendants d JOIN runs r ON r.id=d.id
          JOIN pinned_plans p ON (p.tenant_id,p.workspace_id,p.hash)=(r.tenant_id,r.workspace_id,r.plan_hash)
          WHERE p.plan::text LIKE '%"form"%'`,[id])).rows;
        leaf=rows[0]?.id; return Boolean(leaf);
      });
      const result=await contentCases.find(c=>c.name==='form').old(ctx,leaf);
      await h.end(id,'failed');
      return {...result,futureChild:true,nestedMap:nested,parentState:'failed'};
    },
  })),
  {
    name:'reminders',
    make:async({launch})=>launch([{id:'a',type:'approval',notices:{task:{taskType:'email.send',input:{message:'test'}},remindAfter:'PT5M',repeatEvery:'PT5M',maxReminders:2}}]),
    old:async({h,oldPort,transaction,until},id,phase)=>{
      if(phase==='rollback') {
        await transaction(h.pool,h.scope,async c=>{
          await c.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[id]);
          await c.query("UPDATE node_occurrences SET state=jsonb_set(state,'{activations,a,notices,nextReminderAt}',to_jsonb(1::bigint)) WHERE run_id=$1 AND state ? 'activations'",[id]);
          await c.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='notice'",[id]);
        });
        await until('old dispatcher consumes notice timer',async()=>!(await h.control.query("SELECT 1 FROM timers WHERE run_id=$1 AND payload->>'kind'='notice'",[id])).rowCount);
        const s=await state(h,id); assert.equal(s.activations.a.notices.remindersSent,0); assert.equal(s.activations.a.notices.nextReminderAt,1);
        assert.equal((await h.control.query("SELECT 1 FROM node_occurrences WHERE run_id=$1 AND state->>'notice'='true'",[id])).rowCount,0);
        assert.equal((await h.api(`/runs/${id}`)).executionStatus,'waiting');
        await decision(h,id,oldPort); await h.end(id);
        return {result:'breaks',finding:'RC1-REMINDER-TIMER',runState:'waiting-before-decision',timerRows:0,remindersSent:0,nextReminderAt:1,afterDecision:'succeeded'};
      }
      await decision(h,id,oldPort); await h.end(id);
      return {result:'finishes',runState:'succeeded'};
    },
  },
  {
    name:'notice-task',
    make:async({launch})=>launch([{id:'a',type:'approval',notices:{task:{taskType:'email.send',input:{message:'test'}},onStart:true,remindAfter:'PT5M',repeatEvery:'PT5M',maxReminders:2}}]),
    old:async({h,worker,oldPort},id)=>{
      const c=await worker('claim',{taskTypes:['email.send']},oldPort); assert.equal(c.runId,id);
      assert.equal((await worker('begin',c,oldPort)).accepted,true);
      assert.equal((await worker('complete',{...c,output:{notice:'sent'}},oldPort)).status,'committed');
      await h.end(id);
      const s=await state(h,id); assert.deepEqual(s.nodes.a.output,{notice:'sent'});
      assert.equal((await h.snapshot(id)).filter(e=>e.payload.kind==='node.decided').length,0);
      return {result:'breaks',finding:'RC1-NOTICE-APPROVAL',runState:'succeeded',approvalOutput:{notice:'sent'},decisions:0};
    },
  },
  {
    name:'continued',
    make:async({h,launch,worker,newPort})=>{
      const source=await launch([http('a',{next:'b'}),http('b')]);
      let c=await worker('claim',{taskTypes:['http.request']},newPort); assert.equal(c.runId,source);
      assert.equal((await worker('begin',c,newPort)).accepted,true);
      assert.equal((await worker('complete',{...c,output:{kept:7}},newPort)).status,'committed');
      c=await worker('claim',{taskTypes:['http.request']},newPort); assert.equal(c.runId,source);
      assert.equal((await worker('begin',c,newPort)).accepted,true);
      assert.equal((await worker('fail',{...c,error:{code:'UPDATE_TEST_FAILURE',retryable:false}},newPort)).status,'committed');
      await h.end(source,'failed');
      const r=await h.api(`/runs/${source}/rerun`,{idempotencyKey:'continue',from:'failed'},newPort);
      assert.deepEqual(r.resumedFrom,['b']); return r.runId;
    },
    old:async({h,worker,oldPort},id)=>{
      const c=await worker('claim',{taskTypes:['http.request']},oldPort); assert.equal(c.runId,id); assert.equal(c.nodeId,'b');
      assert.equal((await worker('begin',c,oldPort)).accepted,true);
      assert.equal((await worker('complete',{...c,output:{ok:true}},oldPort)).status,'committed');
      const v=await h.end(id); const s=await state(h,id); assert.equal(s.activations.a.reused,true); assert.deepEqual(s.nodes.a.output,{kept:7});
      assert.equal(v.resumedFrom,undefined); assert.equal(v.rerunOf,undefined);
      assert.deepEqual(s.continuation.resumedFrom,['b']);
      assert.equal((await h.api(`/runs/${id}/nodes`,undefined,oldPort)).nodes.find(n=>n.nodeId==='a').reused,undefined);
      return {result:'breaks',finding:'RC1-CONTINUATION-VIEW',runState:'succeeded',reused:'a',graphResumedFrom:['b'],runViewLineage:false,nodeViewReused:false};
    },
  },
  {
    name:'message',
    make:async({h,launch,newPort})=>{
      await h.api('/messages',{idempotencyKey:`kept-${newPort}`,message:'update.test',key:`kept-${newPort}`,payload:{kept:true}},newPort);
      return launch([{id:'m',type:'message-wait',message:'update.test',key:'"waiting"',timeout:'P1D'}]);
    },
    old:async({h,oldPort,due,until},id,phase)=>{
      await assert.rejects(h.api('/messages',{idempotencyKey:`old-${id}`,message:'update.test',key:'waiting',payload:{}},oldPort),e=>e.status===404);
      const s=await state(h,id); assert.equal(s.status,'running'); assert.equal(s.activations.m.phase,'message');
      assert.equal((await h.control.query('SELECT count(*)::int AS n FROM message_waits WHERE run_id=$1',[id])).rows[0].n,1);
      if(phase==='rollback') {
        await due(id,'m','message');
        await until('old dispatcher consumes message timeout',async()=>!(await h.control.query("SELECT 1 FROM timers WHERE run_id=$1 AND payload->>'kind'='message'",[id])).rowCount);
        assert.equal((await state(h,id)).activations.m.phase,'message');
        assert.equal((await h.api(`/runs/${id}`)).executionStatus,'waiting');
        return {result:'breaks',finding:'RC1-MESSAGE-TIMER',runState:'waiting',messageRoute:404,timerRows:0,activationPhase:'message',nextAt:1};
      }
      return {result:'leaves-alone',runState:'waiting',messageRoute:404};
    },
  },
  ...['ask','format','index','assign','trueish'].map(name=>({
    name:`expression-${name}`,
    make:async({launch})=>launch([{id:'a',type:'approval',next:name},{id:name,type:'approval',next:'read'},http('read',{input:{approved:'${nodes.'+name+'.output.approved}'}})]),
    old:async({h,oldPort,worker},id)=>{
      await decision(h,id,oldPort);
      await h.api(`/runs/${id}/nodes/${name}/decision`,{idempotencyKey:'second',approved:true,decidedBy:'test'},oldPort);
      if(name==='index') {
        const c=await worker('claim',{taskTypes:['http.request']},oldPort); assert.equal(c.runId,id); assert.equal(c.nodeId,'read'); assert.deepEqual(c.input,{approved:true});
        assert.equal((await worker('begin',c,oldPort)).accepted,true);
        assert.equal((await worker('complete',{...c,output:{approved:true}},oldPort)).status,'committed');
        await h.end(id); return {result:'finishes',runState:'succeeded',expression:name};
      }
      const v=await h.end(id,'failed'); assert.equal(v.error.code,'INVALID_EXPRESSION');
      const s=await state(h,id); assert.equal(s.error.code,'INVALID_EXPRESSION'); assert.equal(s.error.nodeId,'read');
      return {result:'breaks',finding:`RC1-IDENTIFIER-${name.toUpperCase()}`,runState:'failed',error:v.error.code,node:'read'};
    },
  })),
];
