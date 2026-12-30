import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import pg from 'pg';
import { createEngineHttpHandler } from '../src/api/index.js';
import { loadContractValidator } from '../src/alpha/validator.js';
import { beginTaskInvoke } from '../src/tasks/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { graphStateId } from '../src/graph/persistence.js';
import { fireDueTimer } from '../src/graph/timers.js';

/** Real publication, task leases and transactional results, with fresh hosts between completions. */
export async function mapContract(settings: ConnectionSettings, t: TestContext) {
  const scope = { tenantId: 'map-contract', workspaceId: 'w', actorSubject: 'test' };
  const valid = await loadContractValidator(resolve('../engine-api/contracts'));
  let pool: pg.Pool, server: Server, origin: string;
  const stop = async () => {
    if (server) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
    if (pool) await pool.end();
  };
  const restart = async () => {
    await stop(); pool = new pg.Pool(settings);
    server = createServer(createEngineHttpHandler(pool, { valid, async authenticate(r) { return r.headers.worker ? undefined : scope; },
      tasks: { alpha: true, async authenticateWorker(r) { return r.headers.worker ? scope : undefined; }, async credentialForRun() { return {name:'fixture',key:'token'}; } } }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const addr = server.address(); assert(addr && typeof addr !== 'string'); origin = `http://127.0.0.1:${addr.port}`;
  };
  const call = async (path: string, body?: unknown, worker = false) => {
    const r = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers: {'content-type':'application/json', ...(worker ? {worker:'yes'} : {})}, ...(body === undefined ? {} : {body:JSON.stringify(body)}) });
    return {status:r.status, body:await r.json() as any};
  };
  const map = (id = 'each', extra: object = {}) => ({id,type:'map',collection:'input.list',maxItems:200,maxConcurrency:3,failurePolicy:{mode:'continue'},body:{id:'body',type:'task',taskType:'functions.invoke',input:{actionId:'echo',params:{item:'${item}',index:'${index}'}}}, ...extra});
  let serial = 0;
  const publish = async (nodes: unknown[]) => {
    const flowRef = `map-${++serial}`;
    const response = await call('/definitions', {flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{inputs:{list:{type:'array',required:true}},nodes}}});
    return {response, base:{flowRef,definitionVersion:'1',compiledPlanHash:response.body.compiledPlanHash}};
  };
  const begin = async (nodes: unknown[], list: unknown[]) => {
    const {response,base} = await publish(nodes); assert.equal(response.status,201,JSON.stringify(response.body));
    const r = await call('/runs',{...base,idempotencyKey:'start',input:{list}}); assert.equal(r.status,201); return r.body.runId as string;
  };
  const claim = async () => (await call('/worker/claim',{},true)).body;
  const complete = async (c: any, output: unknown) => (await call('/worker/complete',{...c,output},true)).body;
  const fail = async (c: any) => (await call('/worker/fail',{...c,error:{code:'ITEM_BROKEN',retryable:true}},true)).body;
  const view = async (id: string) => (await call(`/runs/${id}`)).body;
  await restart();
  try {
    await t.test('publication limits, invalid collections and empty lists', async () => {
      for (const extra of [{maxItems:201},{maxConcurrency:11},{body:{id:'bad',type:'map'}}, {body:{...map().body,next:'bad'}}]) assert.equal((await publish([map('each',extra)])).response.status,422);
      for (const [extra,list,code] of [[{collection:'1'},[1],'MAP_COLLECTION_NOT_LIST'],[{maxItems:1},[1,2],'MAP_MAX_ITEMS_EXCEEDED']] as const) {
        const id = await begin([map('each',extra)], [...list]); assert.equal((await view(id)).error.code,code); assert.equal(await claim(),null);
      }
      const empty = await begin([map()],[]); assert.deepEqual((await view(empty)).output,{items:[]});
    });
    await t.test('ordered reverse completions, restart and chained maps', async () => {
      // Reverse completion, restart, bounded dispatch, and a second map over ordered output.
      const id = await begin([map('each',{next:'second'}),map('second',{collection:'nodes.each.output.items'})],[0,1,2,3,4,5]);
      for (let pass = 0; pass < 2; pass++) {
        for (let batch = 0; batch < 2; batch++) {
          const tasks = [await claim(),await claim(),await claim()]; assert(tasks.every(Boolean)); assert.equal(await claim(),null);
          for (const c of tasks.reverse()) { assert.equal((await complete(c,c.input.item)).status,'committed'); await restart(); }
        }
      }
      assert.deepEqual((await view(id)).output,{items:[0,1,2,3,4,5]});
    });
    await t.test('continue preserves failed item positions', async () => {
      const continued = await begin([map()],[0,1,2,3]);
      const a = await claim(), b = await claim(), c = await claim();
      assert.equal((await fail(b)).status,'committed'); const d = await claim();
      for (const t of [c,d,a]) await complete(t,t.input.item);
      assert.deepEqual((await view(continued)).output,{items:[0,{error:{code:'ITEM_BROKEN'}},2,3]});
    });
    await t.test('fail-fast stops dispatch and fences outstanding items', async () => {
      const fast = await begin([map('each',{failurePolicy:{mode:'fail-fast'}})],[0,1,2,3]);
      const running = [await claim(),await claim(),await claim()];
      await fail(running[1]);
      const failed = await view(fast); assert.equal(failed.terminalOutcome,'failed'); assert.equal(failed.error.code,'ITEM_BROKEN'); assert.equal(failed.error.index,1); assert.equal(failed.error.nodeId,'each');
      assert.equal((await call(`/runs/${fast}/nodes`)).body.nodes.find((n: any)=>n.nodeId==='each').status,'failed');
      for (const t of [running[0],running[2]]) {
        assert.deepEqual((await call('/worker/heartbeat',t,true)).body,{accepted:false,cancelRequested:true});
        assert.equal((await complete(t,'late')).status,'stale');
      }
      assert.equal(await claim(),null);
      await transaction(pool!,scope,async db => {
        const state = (await db.query('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[scope.tenantId,scope.workspaceId,fast,graphStateId(fast)])).rows[0]!.state;
        assert.equal(state.status,'failed'); assert(Object.values(state.activations).every((a: any)=>a.done && a.aborted));
        assert.equal((await db.query("SELECT count(*)::int AS n FROM run_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload->>'kind'='task.failed'",[scope.tenantId,scope.workspaceId,fast])).rows[0]!.n,1);
    });
    });
    await t.test('cancellation stops further items', async () => {
      const cancelled = await begin([map()],[0,1,2,3,4,5]); const finished = await claim(); await complete(finished,0);
      const outstanding = [await claim(),await claim(),await claim()];
      assert.equal((await call(`/runs/${cancelled}/cancel`,{idempotencyKey:'cancel'})).status,200);
      assert.equal((await view(cancelled)).terminalOutcome,'cancelled');
      for (const t of outstanding) assert.equal((await complete(t,'late')).status,'stale'); assert.equal(await claim(),null);
    });
    await t.test('independent item retry', async () => {
      const retry = await begin([map('each',{maxConcurrency:2,body:{...map().body,retryPolicy:{maxAttempts:2,initialInterval:'PT0.01S'}}})],[0,1,2]);
      const first = await claim(), sibling = await claim(); await fail(first); assert.equal(await claim(),null);
      await complete(sibling,1); await complete(await claim(),2);
      await new Promise(r=>setTimeout(r,10)); assert.equal(await fireDueTimer(pool!,scope),true);
      const retried = await claim(); assert.deepEqual(retried.input,first.input); assert.notEqual(retried.operationId,first.operationId);
      await complete(retried,0); assert.deepEqual((await view(retry)).output,{items:[0,1,2]}); assert.equal(await claim(),null);
    });
    await t.test('map in parallel branches', async () => {
      const parallel = await begin([{id:'both',type:'parallel',branches:['left','right']},map('left'),map('right')],[0,1]);
      for (let i=0;i<4;i++) { const t=await claim(); await complete(t,t.input.item); }
      assert.deepEqual((await view(parallel)).output,{left:{items:[0,1]},right:{items:[0,1]}});
    });
    await t.test('synchronous input failures under both policies', async () => {
      // Evaluation errors are item failures, including synchronous failures of every item.
      for (const mode of ['continue','fail-fast']) {
        for (const input of [
          {},
          {actionId:''},
          {actionId:'echo',params:'${item.name}'},
          {actionId:'${item.name}'},
          {actionId:'echo',params:'${item.name + item.name}'},
        ]) {
          const oversized = 'x'.repeat(600 * 1024);
          // Large values come from a preceding task, keeping run input within its own limit.
          const source = {id:'source',type:'task',taskType:'functions.invoke',input:{actionId:'echo'},next:'each'};
          const run = await begin([source,map('each',{collection:'nodes.source.output',failurePolicy:{mode},body:{...map().body,input}})],[]);
          await complete(await claim(), input.params === '${item.name + item.name}' ? [{name:oversized}] : Array.from({length:200},()=>({})));
          const v = await view(run);
          if (mode === 'continue') assert.deepEqual(v.output,{items:Array.from({length:input.params === '${item.name + item.name}' ? 1 : 200},()=>({error:{code:'INVALID_EXPRESSION'}}))});
          else { assert.equal(v.error.code,'INVALID_EXPRESSION'); assert.equal(v.error.index,0); assert.equal(v.error.nodeId,'each'); }
          assert.equal(await claim(),null);
        }
        const run = await begin([map('each',{failurePolicy:{mode},body:{...map().body,input:{actionId:'echo',params:'${item.name}'}}})],[{name:'a'},{},{name:'c'}]);
        if (mode === 'continue') {
          for (let i=0;i<2;i++) { const t=await claim(); await complete(t,t.input); }
          assert.deepEqual((await view(run)).output,{items:['a',{error:{code:'INVALID_EXPRESSION'}},'c']});
        } else { assert.equal((await view(run)).error.index,1); assert.equal(await claim(),null); }
      }
    });
    await t.test('evaluation failures while replenishing slots', async () => {
      for (const mode of ['continue','fail-fast']) {
        const run = await begin([map('each',{maxConcurrency:1,failurePolicy:{mode},body:{...map().body,input:{actionId:'echo',params:'${item.name}'}}})],[{name:'a'},{},{name:'c'}]);
        await complete(await claim(),'a');
        if (mode === 'continue') {
          await complete(await claim(),'c'); assert.deepEqual((await view(run)).output,{items:['a',{error:{code:'INVALID_EXPRESSION'}},'c']});
        } else { const v=await view(run); assert.equal(v.error.index,1); assert.equal(v.error.nodeId,'each'); }
        assert.equal(await claim(),null);
      }
    });
    await t.test('per-item timeouts and leases', async () => {
      for (const kind of ['startToClose','scheduleToClose','lease']) {
        const retryPolicy = {maxAttempts:1,...(kind === 'lease' ? {} : {timeouts:{[kind]:'PT0.1S'}})};
        const run = await begin([map('each',{maxConcurrency:1,body:{...map().body,retryPolicy}})],[0,1]);
        const t = await claim();
        // Lease failure concerns a begun call. An unstarted reservation now
        // requeues without consuming this item's maxAttempts:1 budget.
        if (kind === 'lease') assert.equal(await beginTaskInvoke(pool!,scope,t),true);
        if (kind === 'lease') await transaction(pool!,scope,async db => {
          await db.query("UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE run_id=$1 AND id=$2",[run,JSON.stringify([run,t.operationId])]);
          await db.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='lease'",[run]);
        });
        else await new Promise(r=>setTimeout(r,150));
        for (let i=0;i<10 && await fireDueTimer(pool!,scope);i++) { /* drain item deadlines */ }
        assert.equal((await complete(t,'late')).status,'stale');
        const next = await claim(); assert(next); await complete(next,1);
        assert.deepEqual((await view(run)).output,{items:[{error:{code:kind==='lease'?'LEASE_EXPIRED':'TASK_TIMEOUT'}},1]});
      }
    });
    await t.test('200 items retain bounded durable state', async () => {
      const large = await begin([map('each',{maxConcurrency:10})],Array.from({length:200},(_,i)=>i));
      for (let i=0;i<200;i++) {
        const t=await claim(); assert(t); await complete(t,t.input.item);
        await transaction(pool!,scope,async db=> {
          const row = (await db.query('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[scope.tenantId,scope.workspaceId,large,graphStateId(large)])).rows[0]!;
          assert(Buffer.byteLength(JSON.stringify(row.state)) < 256*1024); assert(Object.keys(row.state.activations).length<=11);
        });
      }
      assert.deepEqual((await view(large)).output,{items:Array.from({length:200},(_,i)=>i)});
    });
    await t.test('oversized retained results commit terminal failure', async () => {
      // Permitted 1 MiB item outputs must commit a stable terminal failure, never wedge a completion.
      for (const mode of ['continue','fail-fast']) {
        const bounded = await begin([map('each',{maxConcurrency:10,failurePolicy:{mode}})],Array.from({length:200},(_,i)=>i));
        for (let i=0;i<2;i++) assert.equal((await complete(await claim(),'x'.repeat(1024*1024-100))).status,'committed');
        const v = await view(bounded); assert.equal(v.terminalOutcome,'failed'); assert.equal(v.error.code,'MAP_RESULT_TOO_LARGE');
        await restart(); assert.equal((await view(bounded)).error.code,'MAP_RESULT_TOO_LARGE'); assert.equal(await claim(),null);
        await transaction(pool!,scope,async db=> {
          const row = (await db.query('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4',[scope.tenantId,scope.workspaceId,bounded,graphStateId(bounded)])).rows[0]!;
          assert(Buffer.byteLength(JSON.stringify(row.state)) < 3*1024*1024);
        });
      }
    });
    await t.test('independent item budgets with large shared inputs', async () => {
      // Sibling input evaluation must not consume another item's budget.
      for (const mode of ['continue','fail-fast']) {
        for (const [bytes, concurrency] of [[450 * 1024,10],[900 * 1024,5]] as const) {
          const source = {id:'source',type:'task',taskType:'functions.invoke',input:{actionId:'echo'},next:'each'};
          const list = Array.from({length:concurrency},(_,i)=>i);
          const run = await begin([source,map('each',{maxConcurrency:concurrency,failurePolicy:{mode},body:{...map().body,input:{actionId:'echo',params:{i:'${item}',ctx:'${nodes.source.output}'}}}})],list);
          const shared = 'x'.repeat(bytes);
          assert.equal((await complete(await claim(),shared)).status,'committed');
          for (let offset=0;offset<list.length;offset+=concurrency) {
            const batch = [];
            for (let i=0;i<concurrency;i++) { const t=await claim(); assert(t); batch.push(t); }
            assert.equal(await claim(),null);
            for (const t of batch.reverse()) {
              assert.equal(t.input.ctx,shared);
              assert.equal((await complete(t,t.input.i)).status,'committed');
            }
          }
          assert.deepEqual((await view(run)).output,{items:list});
          assert.equal(await claim(),null);
        }
      }
    });
    await t.test('structured shared context schedules ten valid multi-expression inputs', async () => {
      const list = Array.from({length:200}, (_, id) => ({id, lines:Array.from({length:100}, (_, n) => ({n, label:'line', value:1.5}))}));
      const source = {id:'source',type:'task',taskType:'functions.invoke',input:{actionId:'echo'},next:'each'};
      const params = Object.fromEntries(Array.from({length:8}, (_, i) => [`field${i}`, '${item.id + index}']));
      const run = await begin([source,map('each',{collection:'nodes.source.output',maxConcurrency:10,body:{...map().body,input:{actionId:'echo',params}}})],[]);
      assert.equal((await complete(await claim(),list)).status,'committed');
      for (let i=0;i<10;i++) {
        const task = await claim(); assert(task);
        assert.deepEqual(task.input,Object.fromEntries(Array.from({length:8}, (_, n) => [`field${n}`, i*2])));
      }
      assert.equal(await claim(),null);
      assert.equal((await call(`/runs/${run}/cancel`,{idempotencyKey:'cancel'})).status,200);
    });
    for (const mode of ['continue','fail-fast']) await t.test(`structured collection evaluation commits under ${mode}`, async () => {
      const list = Array.from({length:200}, (_, id) => ({id, lines:Array.from({length:100}, (_, n) => ({n, label:'line', value:1.5}))}));
      assert(Buffer.byteLength(JSON.stringify(list)) < 1024*1024);
      const source = {id:'source',type:'task',taskType:'functions.invoke',input:{actionId:'echo'},next:'each'};
      const run = await begin([source,map('each',{collection:'nodes.source.output',maxConcurrency:10,failurePolicy:{mode},body:{...map().body,input:{actionId:'echo',params:{id:'${item.id}',index:'${index}',missing:'${item.missing}'}}}})],[]);
      assert.equal((await complete(await claim(),list)).status,'committed');
      const v = await view(run);
      if (mode === 'continue') {
        assert.equal(v.terminalOutcome,'succeeded');
        assert.deepEqual(v.output,{items:list.map(() => ({error:{code:'INVALID_EXPRESSION'}}))});
      } else {
        assert.equal(v.terminalOutcome,'failed');
        assert.equal(v.error.code,'INVALID_EXPRESSION'); assert.equal(v.error.index,0); assert.equal(v.error.nodeId,'each');
      }
      await restart(); assert.deepEqual(await view(run),v); assert.equal(await claim(),null);
    });
  } finally { await stop(); }
}
