import assert from 'node:assert/strict';
import pg from 'pg';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { publishDefinition } from '../src/definitions/index.js';
import { startRun, decideNode } from '../src/runs/index.js';
import { fireDueTimer } from '../src/graph/timers.js';
import type { Graph } from '../src/graph/types.js';

/** Capture the actual cancellation SQL from production transitions, under runtime RLS. */
export async function noticeUpdatePostgresContract(owner: ConnectionSettings, runtime: ConnectionSettings) {
  const scope = {tenantId:'notice-index',workspaceId:'w',actorSubject:'reviewer'};
  const setup = new pg.Pool(owner);
  try {
    await transaction(setup,scope,async c => {
      await c.query(`INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version)
        VALUES ($1,$2,'old-run','{}','history','beta-graph-v1')`,[scope.tenantId,scope.workspaceId]);
      await c.query(`INSERT INTO node_occurrences (tenant_id,workspace_id,run_id,id,state)
        SELECT $1,$2,'old-run','old-' || n,'{"status":"completed"}'::jsonb FROM generate_series(1,400000) n`,[scope.tenantId,scope.workspaceId]);
    });
    await setup.query('ANALYZE node_occurrences');
  } finally { await setup.end(); }

  const pool = new pg.Pool(runtime);
  const updates: {sql:string; plan:string}[] = [];
  pool.on('connect',client => {
    const query = client.query.bind(client);
    client.query = new Proxy(query, {apply(target,thisArg,args) {
      const [sql,values] = args;
      if (typeof sql === 'string' && /^UPDATE node_occurrences SET state=state \|\|/.test(sql) && sql.includes('cancelRequested')) {
        return (async () => {
          const result = await query('EXPLAIN (FORMAT JSON) ' + sql,values);
          updates.push({sql,plan:JSON.stringify(result.rows[0]['QUERY PLAN'])});
          return Reflect.apply(target,thisArg,args);
        })();
      }
      return Reflect.apply(target,thisArg,args);
    }});
  });
  let serial = 0;
  const launch = async (graph:Graph) => {
    const flowRef = `index-${++serial}`;
    const p = await publishDefinition(pool,scope,{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph}});
    assert.equal(p.status,201); assert('compiledPlanHash' in p.body);
    const r = await startRun(pool,scope,{flowRef,definitionVersion:'1',compiledPlanHash:p.body.compiledPlanHash,idempotencyKey:'start'});
    assert.equal(r.status,201); assert('runId' in r.body); return r.body.runId;
  };
  const notices = {task:{taskType:'email.send' as const,input:{}},onStart:true};
  try {
    await launch({nodes:[{id:'wait',type:'wait',duration:'PT1H'}]});
    assert.equal(updates.length,0,'A run without notices must issue no notice UPDATE');

    const id = await launch({nodes:[{id:'s',type:'sequence',steps:['a','a']},{id:'a',type:'approval',notices}]});
    const first = await transaction(pool,scope,async c => (await c.query("SELECT id FROM node_occurrences WHERE run_id=$1 AND state->>'notice'='true'",[id])).rows[0].id);
    assert.equal((await decideNode(pool,scope,id,'a',{idempotencyKey:'answer',approved:true,decidedBy:scope.actorSubject})).status,200);
    const rows = await transaction(pool,scope,async c => (await c.query("SELECT id,state FROM node_occurrences WHERE run_id=$1 AND state->>'notice'='true'",[id])).rows);
    assert.equal(rows.length,2);
    assert.equal(rows.find(r=>r.id===first)!.state.cancelRequested,true);
    assert.equal(rows.find(r=>r.id!==first)!.state.cancelRequested,undefined);

    const timed = await launch({timeout:'PT1H',nodes:[{id:'p',type:'parallel',branches:['a','t']},{id:'a',type:'approval',notices},{id:'t',type:'task',taskType:'email.send',input:{}}]});
    await transaction(pool,scope,async c => {
      await c.query("UPDATE node_occurrences SET state=jsonb_set(state,'{runDeadline}',to_jsonb((extract(epoch FROM clock_timestamp())*1000-1000)::bigint)) WHERE run_id=$1 AND state ? 'activations'",[timed]);
      await c.query("UPDATE timers SET due_at=clock_timestamp()-interval '1 second' WHERE run_id=$1 AND payload->>'kind'='runTimeout'",[timed]);
    });
    assert(await fireDueTimer(pool,scope));
    assert(updates.some(u=>u.sql.includes("state->>'notice'")),'Exercise notice cancellation');
    assert(updates.some(u=>u.sql.includes("state->>'graphNodeId'")),'Exercise aborted-node cancellation');
    for (const {sql,plan} of updates) {
      assert.match(plan,/metrics_ready_occurrences/,sql);
      assert.doesNotMatch(plan,/"Node Type":"Seq Scan"/,sql);
    }
  } finally { await pool.end(); }
}
