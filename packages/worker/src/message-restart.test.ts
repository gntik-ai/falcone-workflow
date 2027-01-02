import assert from 'node:assert/strict';
import test from 'node:test';
import { transaction } from '@falcone-workflow/engine';
import { RestartHarness, invoke, until } from './restart-harness.js';
const entry = import.meta.resolve('@falcone-workflow/engine');
const { clusterApi, withNamespace } = await import(new URL('./persistence/harness.js',entry).href) as typeof import('../../engine/dist/persistence/harness.js');

test('messages across two engine processes survive acceptance before downstream dispatch and never enter logs', {timeout:90_000}, async () => {
  await withNamespace(clusterApi(),process.env,async () => {
    const h = new RestartHarness();
    const privateValue = 'message-payload-must-not-be-logged';
    try {
      await h.init({workers:false});
      const spec = await h.definition('replicas',{apiVersion:'v1.0',graph:{nodes:[
        {id:'m',type:'message-wait',message:'order.ready',key:'"shared"',timeout:'P1D'},
      ]}});
      const runs:string[]=[];
      for (let i=0;i<50;i++) runs.push((await h.api('/runs',{...spec,idempotencyKey:`replica-${i}`})).runId);
      const receipts = await Promise.all(runs.map((_,i) => h.api('/messages',{
        idempotencyKey:`replica-message-${i}`,message:'order.ready',key:'shared',payload:{privateValue,index:i},
      },h.ports[i%2])));
      assert.equal(new Set(receipts.map(r => r.runId)).size,50);
      assert(receipts.every(r => r.delivered === true && runs.includes(r.runId)));
      for (const id of runs) {
        const events = await h.snapshot(id);
        assert.equal(events.filter(e => e.payload.kind === 'node.ended' && e.payload.nodeId === 'm').length,1);
      }
      const inflight = await h.start('kill-inflight',{apiVersion:'v1.0',graph:{nodes:[
        {id:'m',type:'message-wait',message:'order.ready',key:'"inflight"',timeout:'P1D'},
      ]}});
      // Stop acceptance after it has written the graph, before its transaction
      // can commit the idempotency receipt. No partial delivery may survive.
      await h.control.query(`CREATE FUNCTION test_pause_message() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.key='kill-inflight' THEN PERFORM pg_advisory_xact_lock(497497); END IF; RETURN NEW; END $$`);
      await h.control.query('CREATE TRIGGER test_pause_message BEFORE INSERT ON message_idempotency FOR EACH ROW EXECUTE FUNCTION test_pause_message()');
      const blocker = await h.control.connect();
      const inflightBody = {idempotencyKey:'kill-inflight',message:'order.ready',key:'inflight',payload:{privateValue}};
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT pg_advisory_xact_lock(497497)');
        const accepting = h.api('/messages',inflightBody,h.ports[0]).then(() => false,() => true);
        await until('uncommitted message acceptance',async () => (await h.control.query(
          "SELECT pid FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event='advisory'",[h.database,h.runtime])).rowCount! > 0);
        await h.kill('engine',0);
        assert.equal(await accepting,true);
      } finally { await blocker.query('ROLLBACK'); blocker.release(); }
      await until('rollback of killed acceptance',async () => {
        const backend = await h.control.query("SELECT pid FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event='advisory'",[h.database,h.runtime]);
        return backend.rowCount === 0;
      });
      assert.equal((await h.api(`/runs/${inflight.run.runId}/nodes`)).nodes[0].status,'waiting');
      assert.equal((await h.api('/messages',inflightBody)).runId,inflight.run.runId);
      await h.control.query('DROP TRIGGER test_pause_message ON message_idempotency');
      await h.control.query('DROP FUNCTION test_pause_message()');
      await h.startEngine(0);
      const specWithWork = await h.definition('resume-after-kill',{apiVersion:'v1.0',graph:{nodes:[
        {id:'m',type:'message-wait',message:'order.ready',key:'"resume"',timeout:'P1D',next:'work'},
        invoke().graph.nodes[0],
      ]}});
      const run = await h.api('/runs',{...specWithWork,idempotencyKey:'resume'});
      const body = {idempotencyKey:'resume-message',message:'order.ready',key:'resume',payload:{privateValue}};
      const first = await h.api('/messages',body,h.ports[0]);
      assert.equal(first.runId,run.runId);
      // Workers are stopped: acceptance must already have persisted follow-up work.
      assert.equal(await transaction(h.pool,h.scope,async c => (await c.query('SELECT count(*) FROM tasks WHERE run_id=$1',[run.runId])).rows[0].count),'1');
      await h.kill('engine',0); await h.kill('engine',1);
      await h.startEngine(0); await h.startEngine(1);
      assert.deepEqual(await h.api('/messages',body),first);
      const nodes = await h.api(`/runs/${run.runId}/nodes`);
      const events = await h.api(`/runs/${run.runId}/events`);
      assert(!JSON.stringify([nodes,events]).includes(privateValue));
      const data = await h.api(`/runs/${run.runId}/nodes?include=data`);
      assert(JSON.stringify(data).includes(privateValue));
      await h.startWorker(0);
      await h.end(run.runId);
      assert.equal([...h.calls.values()].reduce((a,b) => a+b,0),1);
      // Completion of trusted work activates a wait and consumes an early message.
      await h.api('/messages',{idempotencyKey:'after-work-message',message:'order.ready',key:'after-work',payload:{privateValue}});
      const afterWork = await h.start('after-work',{apiVersion:'v1.0',graph:{nodes:[
        {...invoke().graph.nodes[0],next:'m'},
        {id:'m',type:'message-wait',message:'order.ready',key:'"after-work"',timeout:'P1D'},
      ]}});
      await h.end(afterWork.run.runId);
      // A child counts under its own flowRef, including an early restricted message.
      const child = await h.definition('message-child',{apiVersion:'v1.0',graph:{nodes:[
        {id:'m',type:'message-wait',message:'order.ready',key:'"child"',timeout:'P1D'},
      ]}});
      await h.api('/messages',{idempotencyKey:'child-message',message:'order.ready',key:'child',flowRef:'message-child',payload:{privateValue}});
      const parent = await h.start('message-parent',{apiVersion:'v1.0',graph:{nodes:[{id:'child',type:'sub-flow',...child}]}});
      await h.end(parent.run.runId);
      assert.equal((await h.api(`/runs/${parent.run.runId}`)).output,null);
      assert(JSON.stringify(await h.api(`/runs/${parent.run.runId}?include=data`)).includes(privateValue));
      assert(!h.logs.join('').includes(privateValue));
    } finally { await h.close(); }
  });
});
