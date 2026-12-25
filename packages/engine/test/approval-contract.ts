import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import pg from 'pg';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createEngineApi } from '../src/api/index.js';
import { loadContractValidator } from '../src/alpha/validator.js';
import { publishDefinition } from '../src/definitions/index.js';
import { startRun, getRun, cancelRun, getRunNodes, getRunEvents, decideNode } from '../src/runs/index.js';
import { fireDueTimer } from '../src/graph/timers.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import type { Node } from '../src/graph/types.js';

/** Real migrated PostgreSQL, runtime role and public route; no optional database skip. */
export async function approvalContract(settings: ConnectionSettings) {
  const scope = {tenantId:'approvals',workspaceId:'w',actorSubject:'reviewer'};
  let pool = new pg.Pool(settings);
  let serial = 0;
  const launch = async (...nodes: Node[]) => {
    const flowRef = `approval-${++serial}`;
    const p = await publishDefinition(pool,scope,{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes}}});
    assert.equal(p.status,201); assert('compiledPlanHash' in p.body);
    const r = await startRun(pool,scope,{flowRef,definitionVersion:'1',compiledPlanHash:p.body.compiledPlanHash,idempotencyKey:'start'});
    assert.equal(r.status,201); assert('runId' in r.body); return r.body.runId;
  };
  const view = async (id:string) => {const r = await getRun(pool,scope,id); assert('executionStatus' in r.body); return r.body;};
  const answer = (id:string,approved=true,key='decision') => decideNode(pool,scope,id,'a',{idempotencyKey:key,approved,comment:'private comment',decidedBy:scope.actorSubject});
  try {
    const valid = await loadContractValidator(resolve('../engine-api/contracts'));
    for (const approved of [true,false]) {
      const id = await launch({id:'a',type:'approval',next:'b'}, {id:'b',type:'branch',arms:[{when:'nodes.a.output.approved',next:'yes'}],default:'no'}, {id:'yes',type:'wait',duration:'PT0S'}, {id:'no',type:'wait',duration:'PT0S'});
      assert.equal((await view(id)).executionStatus,'waiting');
      const waiting = await getRunNodes(pool,scope,id); assert('nodes' in waiting.body); assert.equal(waiting.body.nodes[0]?.status,'waiting');
      // Drop every database connection before reading the persisted wait again.
      await pool.end(); pool = new pg.Pool(settings);
      const api = createEngineApi(pool,{valid,async authenticate() {return scope;}});
      const request = {method:'POST',path:`/runs/${id}/nodes/a/decision`,body:{idempotencyKey:'decision',approved,comment:'private comment',decidedBy:scope.actorSubject}};
      const invalid = await api({...request, body:{...request.body, comment:'bad\u0000comment'}},undefined);
      assert.deepEqual(invalid,{status:400,body:{reason:'invalid_request'}});
      assert.equal((await view(id)).executionStatus,'waiting');
      const decided = await api(request,undefined); assert.equal(decided.status,200);
      assert.deepEqual(await answer(id,!approved),decided);
      const conflict = await answer(id,!approved,'other'); assert.equal(conflict.status,409); assert.equal(conflict.body.reason,'already_decided'); assert.equal(conflict.body.decidedBy,'reviewer'); assert.equal(conflict.body.decidedAt,(decided.body as Record<string,unknown>).decidedAt);
      const nodes = await api({method:'GET',path:`/runs/${id}/nodes`},undefined); assert.equal(nodes.status,200); assert(!JSON.stringify(nodes).includes('private comment'));
      const data = await api({method:'GET',path:`/runs/${id}/nodes?include=data`},undefined); assert(JSON.stringify(data).includes('private comment'));
      const events = await api({method:'GET',path:`/runs/${id}/events`},undefined); assert(!JSON.stringify(events).includes('private comment')); assert(JSON.stringify(events).includes('node.decided')); assert(JSON.stringify(events).includes('reviewer'));
      assert(JSON.stringify(await getRunEvents(pool,scope,id,{include:'data'})).includes('private comment'));
      await transaction(pool,scope,async c => {const rows = await c.query('SELECT payload FROM timers WHERE run_id=$1',[id]); assert.equal(rows.rows[0].payload.nodeId,approved?'yes':'no');});
      assert(await fireDueTimer(pool,scope)); assert.equal((await view(id)).terminalOutcome,'succeeded');
    }
    const child = fork(new URL('./approval-start-process.js',import.meta.url),[],{stdio:['ignore','ignore','ignore','ipc']});
    let restarted: string;
    try {
      const message = once(child,'message'); const exited = once(child,'exit');
      child.send({settings,scope});
      [restarted] = await message as [string]; assert.equal(typeof restarted,'string');
      await exited;
    } finally {child.kill();}
    assert.equal((await view(restarted)).executionStatus,'waiting');
    assert.equal((await answer(restarted)).status,200);
    assert.equal((await view(restarted)).terminalOutcome,'succeeded');
    let id = await launch({id:'a',type:'approval'});
    const decisions = await Promise.all([answer(id,true,'one'),answer(id,false,'two')]);
    assert.deepEqual(decisions.map(r=>r.status).sort(),[200,409]);
    for (const foreign of [{...scope,tenantId:'other'},{...scope,workspaceId:'sibling'}]) assert.equal((await decideNode(pool,foreign,id,'a',{idempotencyKey:'x',approved:true,decidedBy:'reviewer'})).status,404);
    assert.equal((await decideNode(pool,scope,id,'unknown',{idempotencyKey:'x',approved:true,decidedBy:'reviewer'})).status,404);
    assert.equal((await decideNode(pool,scope,id,'a',{idempotencyKey:'x',approved:true,decidedBy:'forged'})).status,400);
    id = await launch({id:'a',type:'wait',duration:'P1D'}); assert.equal((await answer(id)).body.reason,'not_waiting');
    await cancelRun(pool,scope,id,{idempotencyKey:'cancel'});
    id = await launch({id:'a',type:'approval'});
    await transaction(pool,scope,async c => { assert.equal((await c.query('SELECT 1 FROM tasks WHERE run_id=$1',[id])).rowCount,0); assert.equal((await c.query('SELECT 1 FROM timers WHERE run_id=$1',[id])).rowCount,0); });
    assert.equal((await cancelRun(pool,scope,id,{idempotencyKey:'cancel'})).status,200);
    assert.equal((await view(id)).terminalOutcome,'cancelled'); assert.equal((await answer(id)).status,409);
    id = await launch({id:'a',type:'approval'});
    const race = await Promise.all([cancelRun(pool,scope,id,{idempotencyKey:'cancel'}),answer(id)]);
    assert.equal(race.filter(r=>r.status===200).length,1); assert.equal((await view(id)).executionStatus,'terminal');
    assert.equal((await answer(id,true,'late')).status,409);
    for (const onTimeout of ['fail','reject'] as const) {
      id = await launch({id:'a',type:'approval',timeout:'PT0S',onTimeout});
      await Promise.all([fireDueTimer(pool,scope),answer(id)]);
      const v = await view(id); assert.equal(v.terminalOutcome,onTimeout === 'fail'?'failed':'succeeded');
      if (onTimeout === 'fail') assert.equal((v.error as {code:string}).code,'APPROVAL_TIMEOUT');
      else assert.deepEqual(v.output,{approved:false,comment:null,decidedBy:null,decidedAt:(v.output as {decidedAt:string}).decidedAt});
      assert.equal((await answer(id)).status,409);
    }
    // Decide before a positive deadline, then deliver that timer after its deadline.
    id = await launch({id:'a',type:'approval',timeout:'PT2S'});
    const timer = await transaction(pool,scope,async c => (await c.query('SELECT id,due_at,payload FROM timers WHERE run_id=$1',[id])).rows[0]);
    const decided = await answer(id); assert.equal(decided.status,200);
    const completed = await view(id); assert.equal(completed.terminalOutcome,'succeeded');
    await new Promise(resolve => setTimeout(resolve,Math.max(0,new Date(timer.due_at).getTime()-Date.now()+25)));
    // Simulate a stale delivery despite normal completion deleting the timer.
    await transaction(pool,scope,async c => {await c.query('INSERT INTO timers (tenant_id,workspace_id,run_id,id,due_at,payload) VALUES ($1,$2,$3,$4,$5,$6)',[scope.tenantId,scope.workspaceId,id,timer.id,timer.due_at,JSON.stringify(timer.payload)]);});
    assert(await fireDueTimer(pool,scope));
    assert.deepEqual(await view(id),completed);
    assert.deepEqual(completed.output,decided.body);
    const history = await getRunEvents(pool,scope,id,{}); assert('events' in history.body);
    assert.equal(history.body.events.filter(event => event.kind === 'node.decided').length,1);
    id = await launch({id:'p',type:'parallel',branches:['a','other']},{id:'a',type:'approval'},{id:'other',type:'wait',duration:'PT0S'});
    assert(await fireDueTimer(pool,scope)); assert.equal((await view(id)).executionStatus,'waiting');
    assert.equal((await answer(id)).status,200); assert.equal((await view(id)).terminalOutcome,'succeeded');
    id = await launch({id:'a',type:'approval',timeout:'P120D'}); assert.equal((await view(id)).executionStatus,'waiting'); await cancelRun(pool,scope,id,{idempotencyKey:'cancel'});
  } finally {await pool.end();}
}
