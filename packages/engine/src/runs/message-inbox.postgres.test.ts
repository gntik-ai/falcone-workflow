import { getRun } from './index.js';
import { claimTask } from '../tasks/index.js';
import { completeTask, failTask } from './completion.js';
import { fireDueTimer, startTimerLoop } from '../graph/timers.js';
import { graphStateId, saveGraph } from '../graph/persistence.js';
import type { GraphState } from '../graph/types.js';
import { engineMetrics } from '../metrics/registry.js';
import { ENGINE_METRICS } from '../metrics/catalogue.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { createEngineApi, createHttpTransport } from '../api/index.js';
import { loadContractValidator } from '../alpha/validator.js';
import { migrate } from '../persistence/migrate.js';
import { transaction } from '../persistence/index.js';
import { clusterApi, withNamespace } from '../persistence/harness.js';
import { dropTestDatabase } from '../persistence/test-cleanup.js';
import { checkMessageRequest, MAX_MESSAGE_PAYLOAD_DEPTH } from './message-request.js';
import { acceptMessageInbox, expireMessageInbox, lockMessageWorkspace, takeMessageInbox } from './message-inbox.js';

test('message inbox PostgreSQL contracts', {timeout:90_000}, async t => {
  for (const name of ['PGHOST','PGPORT','PGUSER','PGPASSWORD','PGDATABASE']) if (!process.env[name]) throw Error(`Missing database setting ${name}`);
  await withNamespace(clusterApi(),process.env,async () => {
    const suffix = randomBytes(8).toString('hex');
    const database = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const settings = {host:process.env.PGHOST!,port:Number(process.env.PGPORT),user:process.env.PGUSER!,password:process.env.PGPASSWORD!,database:process.env.PGDATABASE!,max:2};
    const admin = new pg.Client(settings); await admin.connect();
    let pool: pg.Pool | undefined;
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      await migrate({...settings,database,user:owner,password},runtime);
      pool = new pg.Pool({...settings,database,user:runtime,password,max:2});
      const db = pool;
      const scope = {tenantId:'tenant',workspaceId:'workspace'};
      const accept = (id: string, fields: Record<string,unknown> = {}, target = scope) => transaction(db,target,c =>
        acceptMessageInbox(c,target,checkMessageRequest({idempotencyKey:id,message:'order.ready',key:'order',payload:{answer:42},...fields})!,async () => undefined));
      const take = (flowRef: string, target = scope) => transaction(db,target,async c => {
        await lockMessageWorkspace(c,target);
        return takeMessageInbox(c,target,'order.ready','order',flowRef);
      });
      const reset = () => transaction(db,scope,async c => {
        await c.query('DELETE FROM workflow_messages'); await c.query('DELETE FROM message_idempotency');
      });
      await t.test('status redaction uses indexed run trees and graph primary keys', async () => {
        const target = {...scope,workspaceId:'status-plan'};
        await transaction(db,target,async c => {
          await c.query(`INSERT INTO runs (tenant_id,workspace_id,id,root_id,state,plan_hash,interpreter_version)
            SELECT $1,$2,'plan-'||i,'plan-'||i,'{"output":1}', 'plan','v1' FROM generate_series(1,5000) i`,[target.tenantId,target.workspaceId]);
          await c.query(`INSERT INTO node_occurrences (tenant_id,workspace_id,id,run_id,state)
            SELECT $1,$2,'step-'||i,'plan-'||((i-1)%5000+1),'{"output":1}' FROM generate_series(1,20000) i`,[target.tenantId,target.workspaceId]);
          await c.query(`INSERT INTO node_occurrences (tenant_id,workspace_id,id,run_id,state)
            VALUES ($1,$2,$3,'plan-1','{"activations":{"m":{"message":"ready"}}}')`,[target.tenantId,target.workspaceId,graphStateId('plan-1')]);
        });
        const migrationClient = new pg.Client({...settings,database,user:owner,password});
        await migrationClient.connect();
        try { await migrationClient.query('ANALYZE runs'); await migrationClient.query('ANALYZE node_occurrences'); }
        finally { await migrationClient.end(); }
        let checked = false;
        const explained = {async connect() {
          const client = await db.connect();
          return {on:client.on.bind(client),off:client.off.bind(client),release:client.release.bind(client),async query(sql:string,values?:unknown[]) {
            if (sql.startsWith('WITH RECURSIVE lineage')) {
              const plan = (await client.query('EXPLAIN (ANALYZE, FORMAT JSON) '+sql,values)).rows[0]['QUERY PLAN'];
              const visit = (node:Record<string,any>):void => {
                if (['runs','node_occurrences'].includes(node['Relation Name'])) assert.notEqual(node['Node Type'],'Seq Scan',JSON.stringify(plan));
                for (const child of node.Plans ?? []) visit(child);
              };
              visit(plan[0].Plan); checked=true;
            }
            return client.query(sql,values);
          }};
        }} as unknown as pg.Pool;
        const hidden = await getRun(explained,target,'plan-1',false);
        assert.equal(hidden.status,200); assert.equal((hidden.body as {output:unknown}).output,null);
        assert(checked);
        const ordinary = await getRun(explained,target,'plan-2',false);
        assert.equal((ordinary.body as {output:unknown}).output,1);
      });
      await t.test('production API delivers before, during and after waits, respecting flowRef and replay', async t => {
        const valid = await loadContractValidator(resolve('../engine-api/contracts'));
        let serial = 0;
        const replicaDb = new pg.Pool({...settings,database,user:runtime,password,max:2});
        t.after(() => replicaDb.end());
        const replicas = [db,replicaDb].map(replica => createEngineApi(replica,{valid,async authenticate() { return {...scope,actorSubject:'operator'}; }}));
        const call = (method:string,path:string,body?:unknown,replica=0) => replicas[replica]!({method,path,body},undefined);
        const publish = async (flowRef:string,nodes:unknown[]) => {
          const p = await call('POST','/definitions',{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes}}});
          assert.equal(p.status,201);
          return {flowRef,definitionVersion:'1',compiledPlanHash:(p.body as {compiledPlanHash:string}).compiledPlanHash};
        };
        const wait = (key:string,id='m',extra:object={}) => ({id,type:'message-wait',message:'order.ready',key:JSON.stringify(key),timeout:'P1D',...extra});
        const start = async (ref:object) => {
          const r = await call('POST','/runs',{...ref,idempotencyKey:`production-start-${++serial}`});
          assert.equal(r.status,201); return (r.body as {runId:string}).runId;
        };
        const send = (key:string,extra:object={},replica=0) => call('POST','/messages',{idempotencyKey:`production-send-${++serial}`,message:'order.ready',key,payload:{answer:42},...extra},replica);
        const output = async (runId:string) => {
          const r = await call('GET',`/runs/${runId}/nodes?include=data`);
          assert.equal(r.status,200); return (r.body as {nodes:{nodeId:string;output?:unknown;status:string}[]}).nodes;
        };
        // Kept payload at the nesting boundary must traverse the real interpreter,
        // graph persistence and public include=data projection.
        let deep:unknown = {answer:42}; for (let i=1;i<MAX_MESSAGE_PAYLOAD_DEPTH;i++) deep=[deep];
        assert.equal((await send('before',{payload:deep})).status,202);
        const before = await start(await publish('production-before',[wait('before')]));
        assert.deepEqual(((await output(before))[0]!.output as {payload:unknown}).payload,deep);
        const beforeHidden = await call('GET',`/runs/${before}/nodes`);
        assert(!JSON.stringify(beforeHidden.body).includes('answer'));
        const hiddenRun = await call('GET',`/runs/${before}`);
        assert.equal((hiddenRun.body as {output:unknown}).output,null);
        const visibleRun = await call('GET',`/runs/${before}?include=data`);
        assert.deepEqual(((visibleRun.body as {output:{payload:unknown}}).output).payload,deep);
        const during = await start(await publish('production-during',[wait('during')]));
        const totals = (await db.query('SELECT public.workflow_metrics_totals() AS totals')).rows[0].totals;
        assert.equal(totals.waiting.signal,1);

        const body = {idempotencyKey:'production-replay',message:'order.ready',key:'during',payload:{answer:42}};
        const first = await call('POST','/messages',body);
        assert.equal(first.status,202); assert.equal((first.body as {runId:string}).runId,during);
        assert.deepEqual(await call('POST','/messages',body),first);
        assert.equal((await call('POST','/messages',{...body,flowRef:'other'})).status,409);
        assert.equal((await send('during')).status,202);
        const second = await start(await publish('production-after',[wait('during')]));
        assert.equal((await output(second))[0]!.status,'done');
        // Only one of two early messages can finish a step; FIFO leaves the other.
        await send('two-early',{payload:'first'}); await send('two-early',{payload:'second'});
        const earlyRef = await publish('production-two-early',[wait('two-early')]);
        const early1 = await start(earlyRef), early2 = await start(earlyRef);
        assert.equal(((await output(early1))[0]!.output as {payload:unknown}).payload,'first');
        assert.equal(((await output(early2))[0]!.output as {payload:unknown}).payload,'second');
        // Activation from an approval and from a durable timer drains the inbox.
        for (const kind of ['approval','wait']) {
          await send(`activate-${kind}`);
          const gating = kind === 'approval' ? {id:'gate',type:'approval',next:'m'} : {id:'gate',type:'wait',duration:'PT0S',next:'m'};
          const gatedRun = await start(await publish(`production-gate-${kind}`,[gating,wait(`activate-${kind}`)]));
          if (kind === 'approval') assert.equal((await call('POST',`/runs/${gatedRun}/nodes/gate/decision`,{idempotencyKey:'gate-decision',approved:true,decidedBy:'operator'})).status,200);
          else assert.equal(await fireDueTimer(db,scope),true);
          assert.equal((await output(gatedRun)).find(n => n.nodeId === 'm')!.status,'done');
        }
        const olderRef = await publish('production-older',[wait('shared')]);
        const newerRef = await publish('production-newer',[wait('shared')]);
        const older = await start(olderRef), newer = await start(newerRef);
        const targeted = await send('shared',{flowRef:'production-newer'});
        assert.equal((targeted.body as {runId:string}).runId,newer);
        assert.equal((await output(older))[0]!.status,'waiting');
        assert.equal((await send('shared')).body && (await output(older))[0]!.status,'done');
        assert.equal((await send('restricted',{flowRef:'production-target'})).status,202);
        const wrong = await start(await publish('production-wrong',[wait('restricted')]));
        const right = await start(await publish('production-target',[wait('restricted')]));
        assert.equal((await output(wrong))[0]!.status,'waiting'); assert.equal((await output(right))[0]!.status,'done');
        await call('POST',`/runs/${wrong}/cancel`,{idempotencyKey:'cleanup-wrong'});
        const pair = await start(await publish('production-pair',[wait('pair','a',{next:'b'}),wait('pair','b')]));
        assert.equal((await send('pair')).status,202);
        assert.equal((await output(pair)).filter(n => n.status === 'waiting').length,1);
        assert.equal((await send('pair')).status,202);
        assert.equal((await output(pair)).every(n => n.status === 'done'),true);
        const containers = await publish('production-containers',[
          {id:'p',type:'parallel',branches:['sequence','branch']},
          {id:'sequence',type:'sequence',steps:['a']},wait('container-a','a'),
          {id:'branch',type:'branch',arms:[{when:'true',next:'b'}]},wait('container-b','b'),
        ]);
        const containerRun = await start(containers);
        assert.equal((await send('container-a')).status,202); assert.equal((await send('container-b')).status,202);
        assert.equal((await output(containerRun)).filter(n => n.status === 'waiting').length,0);
        // A continuation reuses the successful child's result from the old tree.
        const childRef = await publish('continued-message-child',[wait('continued-child')]);
        const parentRef = await publish('continued-message-parent',[
          {id:'p',type:'parallel',branches:['c','work']},
          {id:'c',type:'sub-flow',...childRef}, {id:'work',type:'task',taskType:'http.request'},
        ]);
        const parentRun = await start(parentRef);
        while (await fireDueTimer(db,scope));
        assert.equal((await send('continued-child',{payload:'SECRET'})).status,202);
        while (await fireDueTimer(db,scope));
        const parentTask = await claimTask(db,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun():Promise<never> { throw Error('unused'); }},['http.request']);
        assert(parentTask); assert.equal(parentTask.runId,parentRun);
        assert.equal((await failTask(db,scope,{...parentTask,expectedRevision:BigInt(parentTask.expectedRevision),error:{code:'INTENTIONAL',retryable:false}})).status,'committed');
        const continuation = await call('POST',`/runs/${parentRun}/rerun`,{idempotencyKey:'continue-child-message',from:'failed'});
        assert.equal(continuation.status,201);
        const continuationId = (continuation.body as {runId:string}).runId;
        const resumedTask = await claimTask(db,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun():Promise<never> { throw Error('unused'); }},['http.request']);
        assert(resumedTask); assert.equal(resumedTask.runId,continuationId);
        assert.equal((await completeTask(db,scope,{...resumedTask,expectedRevision:BigInt(resumedTask.expectedRevision),result:{status:'completed',output:1}})).status,'committed');
        const hiddenContinuation = await call('GET',`/runs/${continuationId}`);
        assert.equal((hiddenContinuation.body as {terminalOutcome:string}).terminalOutcome,'succeeded');
        assert.equal((hiddenContinuation.body as {output:unknown}).output,null);
        const visibleContinuation = await call('GET',`/runs/${continuationId}?include=data`);
        assert.equal((visibleContinuation.body as {output:{c:{payload:string}}}).output.c.payload,'SECRET');

        const interruptedRef = await publish('interrupted-message',[
          {id:'p',type:'parallel',branches:['m','work']},wait('interrupted'),
          {id:'work',type:'task',taskType:'http.request'},
        ]);
        const interrupted = await start(interruptedRef);
        const interruptedTask = await claimTask(db,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun():Promise<never> { throw Error('unused'); }},['http.request']);
        assert(interruptedTask); assert.equal(interruptedTask.runId,interrupted);
        assert.equal((await failTask(db,scope,{...interruptedTask,expectedRevision:BigInt(interruptedTask.expectedRevision),error:{code:'INTENTIONAL',retryable:false}})).status,'committed');
        const continuedWait = await call('POST',`/runs/${interrupted}/rerun`,{idempotencyKey:'continue-interrupted-message',from:'failed'});
        assert.equal(continuedWait.status,201);
        const continuedWaitId = (continuedWait.body as {runId:string}).runId;
        assert.equal((await output(continuedWaitId)).find(n => n.nodeId==='m')!.status,'waiting');
        assert.equal((await call('POST',`/runs/${continuedWaitId}/cancel`,{idempotencyKey:'cleanup-interrupted'})).status,200);

        // Force the workspace/descendant inversion rather than depending on timing.
        // This graph writer holds the same child row as a decision or completion.
        const lockingChildRef = await publish('locking-message-child',[
          {id:'p',type:'parallel',branches:['gate','m']},{id:'gate',type:'approval'},wait('locking-child'),
        ]);
        const lockingParentRef = await publish('locking-message-parent',[
          {id:'p',type:'parallel',branches:['m','c']},wait('locking-parent','m',{next:'bad'}),
          {id:'bad',type:'task',taskType:'http.request',input:{x:'${input.missing}'}},
          {id:'c',type:'sub-flow',...lockingChildRef},
        ]);
        const lockingParent = await start(lockingParentRef);
        while (await fireDueTimer(db,scope));
        const childId = await transaction(db,scope,async c => (await c.query<{id:string}>('SELECT id FROM runs WHERE parent_id=$1',[lockingParent])).rows[0]!.id);
        let locked!: () => void, proceed!: () => void;
        const hasLock = new Promise<void>(resolve => { locked=resolve; });
        const canProceed = new Promise<void>(resolve => { proceed=resolve; });
        const childWriter = transaction(db,scope,async c => {
          const row = (await c.query<{state:{executionStatus:string}}>('SELECT state FROM runs WHERE id=$1 FOR UPDATE',[childId])).rows[0]!;
          locked(); await canProceed;
          if (row.state.executionStatus === 'terminal') return;
          const graph = (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE id=$1',[graphStateId(childId)])).rows[0]!.state;
          await saveGraph(c,scope,childId,graph);
        });
        await hasLock;
        const contention = () => Number(engineMetrics.render(0).split('\n').find(line => line.startsWith(ENGINE_METRICS.databaseContention.name+'{operation=\"transition\"}'))!.split(' ')[1]);
        const contentionBefore = contention();
        const delivery = send('locking-parent',{},1);
        try {
          let arbitrationHeld = false;
          for (let i=0;i<200;i++) {
            arbitrationHeld = (await admin.query<{held:boolean}>(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted
              AND database=(SELECT oid FROM pg_database WHERE datname=$1)) AS held`,[database])).rows[0]!.held;
            if (arbitrationHeld) break;
            await new Promise(resolve => setTimeout(resolve,10));
          }
          assert(arbitrationHeld,'delivery must hold workspace arbitration before the child saves');
        } finally { proceed(); }
        const [cancellingDelivery] = await Promise.all([delivery,childWriter]);
        assert.equal(cancellingDelivery.status,202);
        assert(contention() > contentionBefore,'the forced deadlock must have been retried');
        assert.equal((await call('GET',`/runs/${lockingParent}`)).status,200);
        assert.equal((await output(childId)).every(n => n.status === 'cancelled'),true);

        const failureRef = await publish('production-continue',[
          wait('continue','m',{next:'work'}),{id:'work',type:'task',taskType:'http.request'},
        ]);
        const failedRun = await start(failureRef);
        assert.equal((await send('continue',{payload:'retained-message'})).status,202);
        const claimed = await claimTask(db,scope,{alpha:true,omitInvokeReferences:true,async credentialForRun():Promise<never> { throw Error('unused'); }},['http.request']);
        assert(claimed); assert.equal(claimed.runId,failedRun);
        assert.equal((await failTask(db,scope,{...claimed,expectedRevision:BigInt(claimed.expectedRevision),error:{code:'INTENTIONAL',retryable:false}})).status,'committed');
        const continued = await call('POST',`/runs/${failedRun}/rerun`,{idempotencyKey:'continue-message',from:'failed'});
        assert.equal(continued.status,201);
        const continuedId = (continued.body as {runId:string}).runId;
        assert.equal(((await output(continuedId)).find(n => n.nodeId === 'm')!.output as {payload:unknown}).payload,'retained-message');
        await call('POST',`/runs/${continuedId}/cancel`,{idempotencyKey:'cleanup-continuation'});
        const rerun = await call('POST',`/runs/${failedRun}/rerun`,{idempotencyKey:'rerun-message'});
        assert.equal(rerun.status,201); const rerunId = (rerun.body as {runId:string}).runId;
        assert.equal((await output(rerunId)).find(n => n.nodeId === 'm')!.status,'waiting');
        await call('POST',`/runs/${rerunId}/cancel`,{idempotencyKey:'cleanup-rerun'});
        const raceRef = await publish('production-race',[wait('race-start')]);
        const [raceRun,raceMessage] = await Promise.all([start(raceRef),send('race-start',{},1)]);
        assert.equal(raceMessage.status,202); assert.equal((await output(raceRun))[0]!.status,'done');
        const many = await publish('production-many',[wait('many')]);
        const runIds:string[]=[];
        for (let i=0;i<50;i++) {
          const r = await call('POST','/runs',{...many,idempotencyKey:`many-${i}`,input:{}});
          assert.equal(r.status,201); runIds.push((r.body as {runId:string}).runId);
        }
        const delivered = await Promise.all(runIds.map((_,i) => send('many',{},i%2)));
        assert(delivered.every(r => r.status === 202));
        assert.equal(new Set(delivered.map(r => (r.body as {runId:string}).runId)).size,50);
        for (const id of runIds) assert.equal((await output(id))[0]!.status,'done');
        // The losing side of the timeout race retains the message for another run.
        const expiredPublication = await call('POST','/definitions',{flowRef:'expired-run',definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{timeout:'PT0S',nodes:[wait('run-limit')]}}});
        assert.equal(expiredPublication.status,201);
        const expiredRun = await start({flowRef:'expired-run',definitionVersion:'1',compiledPlanHash:(expiredPublication.body as {compiledPlanHash:string}).compiledPlanHash});
        const liveRun = await start(await publish('live-run',[wait('run-limit')]));
        const liveDelivery = await send('run-limit');
        assert.equal((liveDelivery.body as {runId:string}).runId,liveRun);
        await call('POST',`/runs/${expiredRun}/cancel`,{idempotencyKey:'cleanup-expired'});
        const timeoutRef = await publish('production-timeout',[wait('timeout','m',{timeout:'PT0S',onTimeout:'continue'})]);
        const timeoutRun = await start(timeoutRef);
        const errors:string[]=[];
        const [timed,message] = await Promise.all([fireDueTimer(db,scope,e => errors.push(e)),send('timeout',{},1)]);
        assert.equal(timed,true); assert.equal(message.status,202); assert.deepEqual(errors,[]);
        assert.equal(((await output(timeoutRun))[0]!.output as {received:boolean}).received,false);
        const nextRun = await start(await publish('production-after-timeout',[wait('timeout')]));
        assert.equal(((await output(nextRun))[0]!.output as {received:boolean}).received,true);
        // A locked run cannot deadlock the workspace arbiter. The caller receives
        // a retryable refusal, with no acceptance receipt, and can retry the key.
        const lockRun = await start(await publish('production-locked',[wait('locked')]));
        let release!:() => void, acquired!:() => void;
        const held = new Promise<void>(r => { acquired=r; });
        const releaseLock = new Promise<void>(r => { release=r; });
        const locking = transaction(replicaDb,scope,async c => {
          await c.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[lockRun]); acquired(); await releaseLock;
        });
        await held;
        try { assert.equal((await send('locked',{idempotencyKey:'locked-retry'})).status,503); }
        finally { release(); await locking; }
        assert.equal((await send('locked',{idempotencyKey:'locked-retry'})).status,202);
        for (const other of [{...scope,workspaceId:'foreign-workspace'}, {...scope,tenantId:'foreign-tenant'}]) {
          const foreignApi = createEngineApi(replicaDb,{valid,async authenticate() { return {...other,actorSubject:'operator'}; }});
          const isolatedKey = `isolated-${++serial}`;
          const isolatedRun = await start(await publish(isolatedKey,[wait(isolatedKey)]));
          const accepted = await foreignApi({method:'POST',path:'/messages',body:{idempotencyKey:'foreign',message:'order.ready',key:isolatedKey,payload:'foreign-private'}},undefined);
          assert.equal(accepted.status,202); assert.equal((accepted.body as {delivered:boolean}).delivered,false);
          assert.equal((await output(isolatedRun))[0]!.status,'waiting');
          const foreignRead = await foreignApi({method:'GET',path:`/runs/${isolatedRun}/nodes?include=data`},undefined);
          assert.equal(foreignRead.status,404);
          await call('POST',`/runs/${isolatedRun}/cancel`,{idempotencyKey:'cleanup-isolation'});
        }
        // Exercise the HTTP adapter, including its actual response header.
        const server = createServer(createHttpTransport((r) => replicas[0]!(r,undefined)));
        await new Promise<void>(r => server.listen(0,'127.0.0.1',r));
        try {
          const address = server.address(); assert(address && typeof address !== 'string');
          const post = (body:unknown) => fetch(`http://127.0.0.1:${address.port}/messages`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
          await reset();
          await transaction(db,scope,c => c.query(`INSERT INTO workflow_messages (tenant_id,workspace_id,id,message,key,payload,payload_bytes)
            SELECT $1,$2,'capacity-'||i,'capacity','capacity','null'::jsonb,4 FROM generate_series(1,1000) i`,[scope.tenantId,scope.workspaceId]));
          const httpBody = {idempotencyKey:'http-capacity',message:'order.ready',key:'http',payload:{private:'payload'}};
          const full = await post(httpBody); assert.equal(full.status,429); assert.equal(full.headers.get('retry-after'),'60');
          assert.deepEqual(await full.json(),{reason:'message_capacity'});
          await transaction(db,scope,c => c.query("DELETE FROM workflow_messages WHERE id='capacity-1'"));
          const retry = await post(httpBody); assert.equal(retry.status,202); const original = await retry.json();
          await transaction(db,scope,c => c.query("UPDATE workflow_messages SET expires_at=clock_timestamp()-interval '1 second'"));
          const replay = await post(httpBody); assert.equal(replay.status,202); assert.deepEqual(await replay.json(),original);
          assert.equal((await post({...httpBody,payload:'different'})).status,409);
          assert.equal((await post({...httpBody,idempotencyKey:'oversized',payload:'x'.repeat(256*1024)})).status,400);
          const boundary = await post({...httpBody,idempotencyKey:'boundary',payload:'x'.repeat(256*1024-2)});
          assert.equal(boundary.status,202);
          await reset();
          await transaction(db,scope,c => c.query(`INSERT INTO workflow_messages (tenant_id,workspace_id,id,message,key,payload,payload_bytes)
            SELECT $1,$2,'bytes-'||i,'capacity','capacity',$3::jsonb,262144 FROM generate_series(1,200) i`,
            [scope.tenantId,scope.workspaceId,JSON.stringify('x'.repeat(262142))]));
          const fullBytes = await post({...httpBody,idempotencyKey:'http-bytes'});
          assert.equal(fullBytes.status,429); assert.equal(fullBytes.headers.get('retry-after'),'60');
          await transaction(db,scope,c => c.query("DELETE FROM workflow_messages WHERE id='bytes-1'"));
          assert.equal((await post({...httpBody,idempotencyKey:'http-bytes'})).status,202);

        } finally { await new Promise<void>((r,j) => server.close(e => e ? j(e) : r())); }
        for (const invalid of ['\u0000','\ud800']) {
          const r = await send('invalid',{payload:invalid}); assert.equal(r.status,400);
          assert(!JSON.stringify(r.body).includes(invalid));
        }
        await reset();
      });
      await t.test('HTTP publication and node listing expose a waiting message with its pinned key', async () => {
        const valid = await loadContractValidator(resolve('../engine-api/contracts'));
        const api = createEngineApi(db, {valid, async authenticate() { return {...scope,actorSubject:'operator'}; }});
        const call = (method: string, path: string, body?: unknown) => api({method,path,body}, undefined);
        const publication = await call('POST','/definitions', {flowRef:'message-flow',definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{
          inputs:{key:{type:'string',required:true}},nodes:[{id:'m',type:'message-wait',message:'order.ready',key:'input.key',timeout:'P1D'}],
        }}});
        assert.equal(publication.status,201);
        const body = publication.body as {compiledPlanHash:string};
        assert.equal(valid('definition','Publication',publication.body),true);
        const started = await call('POST','/runs',{flowRef:'message-flow',definitionVersion:'1',compiledPlanHash:body.compiledPlanHash,idempotencyKey:'start-message',input:{key:'pinned-order'}});
        assert.equal(started.status,201);
        const runId = (started.body as {runId:string}).runId;
        for (const suffix of ['', '?include=data']) {
          const nodes = await call('GET',`/runs/${runId}/nodes${suffix}`);
          assert.equal(nodes.status,200);
          assert.equal(valid('run','RunNodes',nodes.body),true);
          const node = (nodes.body as {nodes:Record<string,unknown>[]}).nodes[0]!;
          assert.equal(node.status,'waiting');
          assert.equal(node.message,'order.ready');
          assert.equal(node.key,'pinned-order');
          assert.equal(Object.hasOwn(node,'output'),false);
        }
        const registered = await transaction(db,scope,async c => {
          const first = (await c.query('SELECT * FROM message_waits WHERE run_id=$1',[runId])).rows;
          assert.equal(first.length,1);
          assert.equal(first[0].key,'pinned-order');
          assert.equal(first[0].flow_ref,'message-flow');
          const graph = (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE id=$1',[graphStateId(runId)])).rows[0]!.state;
          await saveGraph(c,scope,runId,graph);
          assert.deepEqual((await c.query('SELECT * FROM message_waits WHERE run_id=$1',[runId])).rows,first);
          return first;
        });
        assert.equal(registered.length,1);
        for (const other of [{...scope,workspaceId:'other'}, {...scope,tenantId:'other'}]) {
          await transaction(db,other,async c => {
            assert.equal((await c.query('SELECT * FROM message_waits')).rowCount,0);
            assert.equal((await c.query('DELETE FROM message_waits WHERE run_id=$1',[runId])).rowCount,0);
            await assert.rejects(c.query(`INSERT INTO message_waits
              (tenant_id,workspace_id,run_id,operation_id,node_id,message,key,flow_ref,deadline)
              VALUES ($1,$2,$3,'forged','m','order.ready','forged','message-flow',clock_timestamp())`,
              [scope.tenantId,scope.workspaceId,runId]),{code:'42501'});
          });
        }

        assert.equal((await call('POST',`/runs/${runId}/cancel`,{idempotencyKey:'cancel-message'})).status,200);
        const cancelled = await call('GET',`/runs/${runId}/nodes`);
        assert.equal((cancelled.body as {nodes:{status:string}[]}).nodes[0]!.status,'cancelled');
        assert.equal(await transaction(db,scope,async c => (await c.query('SELECT * FROM message_waits WHERE run_id=$1',[runId])).rowCount),0);
        const rerun = await call('POST',`/runs/${runId}/rerun`,{idempotencyKey:'wait-anew'});
        assert.equal(rerun.status,201);
        const newRunId = (rerun.body as {runId:string}).runId;
        await transaction(db,scope,async c => {
          const waits = (await c.query('SELECT * FROM message_waits WHERE run_id=$1',[newRunId])).rows;
          assert.equal(waits.length,1);
          assert.equal(waits[0].key,'pinned-order');
          assert(waits[0].started_at >= registered[0].started_at);
          assert.notEqual(waits[0].run_id,runId);
        });
        assert.equal((await call('POST',`/runs/${newRunId}/cancel`,{idempotencyKey:'cleanup'})).status,200);
      });
      await t.test('durable message deadlines fail, continue and route onError without closing a sibling wait', async () => {
        const valid = await loadContractValidator(resolve('../engine-api/contracts'));
        const api = createEngineApi(db, {valid, async authenticate() { return {...scope,actorSubject:'operator'}; }});
        const call = (method: string, path: string, body?: unknown) => api({method,path,body}, undefined);
        for (const mode of ['fail','continue','caught'] as const) {
          const wait = {id:'m',type:'message-wait',message:'order.ready',key:'"deadline"',timeout:'PT0S',
            ...(mode === 'continue' ? {onTimeout:'continue'} : mode === 'caught' ? {onError:{next:'recover'}} : {})};
          const nodes = mode === 'caught' ? [
            {id:'p',type:'parallel',branches:['m','other']}, wait,
            {id:'other',type:'message-wait',message:'order.ready',key:'"deadline"',timeout:'P1D'},
            {id:'recover',type:'wait',duration:'PT0S'},
          ] : [wait];
          const publication = await call('POST','/definitions',{flowRef:`deadline-${mode}`,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes}}});
          assert.equal(publication.status,201);
          const started = await call('POST','/runs',{flowRef:`deadline-${mode}`,definitionVersion:'1',compiledPlanHash:(publication.body as {compiledPlanHash:string}).compiledPlanHash,idempotencyKey:`deadline-${mode}`});
          assert.equal(started.status,201);
          const runId = (started.body as {runId:string}).runId;
          const errors: string[] = [];
          assert.equal(await fireDueTimer(db,scope,code => errors.push(code)),true);
          assert.deepEqual(errors,[]);
          await transaction(db,scope,async c => {
            const graph = (await c.query<{state:GraphState}>('SELECT state FROM node_occurrences WHERE id=$1',[graphStateId(runId)])).rows[0]!.state;
            const waits = (await c.query('SELECT * FROM message_waits WHERE run_id=$1',[runId])).rows;
            if (mode === 'caught') {
              assert.equal(graph.status,'running');
              assert.equal(graph.nodes.m?.error?.code,'MESSAGE_TIMEOUT');
              assert.deepEqual(waits.map(row => row.node_id),['other']);
            } else {
              assert.equal(graph.status,mode === 'fail' ? 'failed' : 'succeeded');
              assert.equal(waits.length,0);
              if (mode === 'fail') assert.equal(graph.error?.code,'MESSAGE_TIMEOUT');
              else assert.deepEqual(graph.output,{received:false,payload:null,receivedAt:null});
            }
          });
          if (mode === 'caught') assert.equal((await call('POST',`/runs/${runId}/cancel`,{idempotencyKey:'cleanup'})).status,200);
        }
      });
      await t.test('timer discovery expires inbox and receipts even with no open runs', async () => {
        const target = {...scope,workspaceId:'expiry-only'};
        assert.equal((await accept('expiry-loop',{},target)).status,202);
        const metricValue = (name: string) => Number(engineMetrics.render(0).split('\n').find(line => line.startsWith(name+' '))!.split(' ')[1]);
        const before = metricValue(ENGINE_METRICS.messagesExpired.name);
        await transaction(db,target,async c => {
          await c.query("UPDATE workflow_messages SET expires_at=clock_timestamp()-interval '1 second'");
          await c.query("UPDATE message_idempotency SET expires_at=clock_timestamp()-interval '1 second'");
        });
        const scopes = (await db.query('SELECT * FROM public.due_graph_timer_scopes()')).rows;
        assert(scopes.some(row => row.tenant_id===target.tenantId && row.workspace_id===target.workspaceId));
        const errors: string[] = [];
        const stop = startTimerLoop(db,code => errors.push(code));
        try {
          for (let attempt=0;attempt<100;attempt++) {
            const remaining = await transaction(db,target,async c => Number((await c.query('SELECT count(*) FROM message_idempotency')).rows[0].count));
            if (remaining === 0) break;
            await new Promise(resolve => setTimeout(resolve,20));
          }
        } finally { await stop(); }
        assert.deepEqual(errors,[]);
        await transaction(db,target,async c => {
          assert.equal((await c.query('SELECT * FROM workflow_messages')).rowCount,0);
          assert.equal((await c.query('SELECT * FROM message_idempotency')).rowCount,0);
        });
        assert.equal(metricValue(ENGINE_METRICS.messagesExpired.name),before+1);
      });
      await t.test('message counters count committed retention and expiry only', async () => {
        const target = {...scope,workspaceId:'metric-rollback'};
        const count = (name: string) => Number(engineMetrics.render(0).split('\n').find(line => line.startsWith(name+' '))!.split(' ')[1]);
        const kept = count(ENGINE_METRICS.messagesKept.name);
        const expired = count(ENGINE_METRICS.messagesExpired.name);
        await assert.rejects(transaction(db,target,async c => {
          await acceptMessageInbox(c,target,checkMessageRequest({idempotencyKey:'aborted',message:'order.ready',key:'order',payload:null})!,async () => undefined);
          throw Error('rollback');
        }),/rollback/);
        assert.equal(count(ENGINE_METRICS.messagesKept.name),kept);
        assert.equal((await accept('committed',{},target)).status,202);
        assert.equal((await accept('committed',{},target)).status,202);
        assert.equal(count(ENGINE_METRICS.messagesKept.name),kept+1);
        await transaction(db,target,c => c.query("UPDATE workflow_messages SET expires_at=clock_timestamp()-interval '1 second'"));
        await assert.rejects(transaction(db,target,async c => {
          await lockMessageWorkspace(c,target);
          assert.equal(await expireMessageInbox(c,target),1);
          throw Error('rollback');
        }),/rollback/);
        assert.equal(count(ENGINE_METRICS.messagesExpired.name),expired);
        await transaction(db,target,async c => {
          await lockMessageWorkspace(c,target);
          assert.equal(await expireMessageInbox(c,target),1);
          assert.equal(await expireMessageInbox(c,target),0);
        });
        assert.equal(count(ENGINE_METRICS.messagesExpired.name),expired+1);
      });
      await t.test('maximum-depth payload survives jsonb storage and graph-state serialization', async () => {
        let payload: unknown = {answer:42};
        for (let i=1;i<MAX_MESSAGE_PAYLOAD_DEPTH;i++) payload = [payload];
        assert.equal((await accept('maximum-depth',{payload})).status,202);
        const received = await take('orders');
        assert(received);
        assert.deepEqual(received.payload,payload);
        // Graph persistence wraps received data in its state before JSON.stringify.
        const output = {received:true,...received};
        await transaction(db,scope,async c => {
          const state = {activations:{message:{output}}};
          const saved = (await c.query<{state:unknown}>('SELECT $1::jsonb AS state',[JSON.stringify(state)])).rows[0]!.state;
          assert.deepEqual(saved,state);
        });
        assert.equal(await take('orders'),undefined);
      });
      await t.test('flowRef boundary is enforced by the database', async () => {
        await reset();
        assert.equal((await accept('bounded-flow',{flowRef:'x'.repeat(256)})).status,202);
        await assert.rejects(transaction(db,scope,c => c.query(`INSERT INTO workflow_messages
          (tenant_id,workspace_id,id,message,key,flow_ref,payload,payload_bytes) VALUES ($1,$2,'overlong-flow','m','k',$3,'1',1)`,
          [scope.tenantId,scope.workspaceId,'x'.repeat(257)])), {code:'23514'});
      });
      await t.test('flow restriction, FIFO, payload-free receipts and immutable first answer',async () => {
        const restricted = await accept('restricted',{flowRef:'orders',payload:'restricted'});
        assert.equal(restricted.status,202);
        assert.equal(await take('other'),undefined);
        const general = await accept('general',{payload:'general'});
        assert.equal((await take('other'))?.payload,'general');
        assert.equal((await take('orders'))?.payload,'restricted');
        assert.equal(await take('orders'),undefined);
        assert.deepEqual(await accept('restricted',{flowRef:'orders',payload:'restricted'}),restricted);
        assert.equal((await accept('restricted',{flowRef:'other',payload:'restricted'})).status,409);
        assert.equal((await accept('restricted',{flowRef:'orders',payload:'different'})).status,409);
        assert.equal(general.status,202);
        await transaction(db,scope,async c => {
          const receipt = (await c.query('SELECT * FROM message_idempotency WHERE key=$1',['restricted'])).rows[0]!;
          assert(!Object.hasOwn(receipt,'payload'));
          assert.deepEqual(Object.keys(receipt.answer).sort(),['delivered','messageId']);
          assert.equal(receipt.answer.delivered,false);
        });
        await reset();
        await accept('old',{payload:1}); await accept('new',{payload:2});
        assert.equal((await take('orders'))?.payload,1);
        assert.equal((await take('orders'))?.payload,2);
      });
      await t.test('database-clock expiry excludes stale messages and preserves receipts for thirty days',async () => {
        await reset();
        const first = await accept('expiry');
        await transaction(db,scope,c => c.query("UPDATE workflow_messages SET expires_at=clock_timestamp()-interval '1 second'"));
        assert.equal(await take('orders'),undefined);
        assert.deepEqual(await accept('expiry'),first);
        await transaction(db,scope,async c => {
          assert.equal((await c.query('SELECT count(*) FROM workflow_messages')).rows[0].count,'0');
          await c.query("UPDATE message_idempotency SET expires_at=clock_timestamp()-interval '1 second'");
          assert.equal(await expireMessageInbox(c,scope),0);
        });
        const next = await accept('expiry');
        assert.notDeepEqual(next,first);
      });
      await t.test('delivered receipts repeat the first answer without delivering twice or storing payload',async () => {
        await reset();
        let deliveries = 0;
        const checked = checkMessageRequest({idempotencyKey:'delivered',message:'order.ready',key:'order',payload:{private:'answer'}})!;
        const deliver = async () => { deliveries++; return 'winning-run'; };
        const first = await transaction(db,scope,c => acceptMessageInbox(c,scope,checked,deliver));
        assert(first.status === 202);
        assert.equal(first.body.delivered,true);
        assert.equal(first.body.runId,'winning-run');
        assert.deepEqual(await transaction(db,scope,c => acceptMessageInbox(c,scope,checked,deliver)),first);
        assert.equal(deliveries,1);
        await transaction(db,scope,async c => {
          assert.equal((await c.query('SELECT count(*) FROM workflow_messages')).rows[0].count,'0');
          assert(!JSON.stringify((await c.query('SELECT * FROM message_idempotency')).rows).includes('private'));
        });
      });
      await t.test('tenant and workspace row policies protect reads and mutations',async () => {
        await reset(); await accept('scoped');
        for (const other of [{tenantId:'other',workspaceId:scope.workspaceId},{tenantId:scope.tenantId,workspaceId:'other'}]) {
          assert.equal(await take('orders',other),undefined);
          await transaction(db,other,async c => {
            assert.equal((await c.query('SELECT * FROM workflow_messages')).rowCount,0);
            assert.equal((await c.query('SELECT * FROM message_idempotency')).rowCount,0);
            assert.equal((await c.query('DELETE FROM workflow_messages')).rowCount,0);
            await assert.rejects(c.query(`INSERT INTO workflow_messages (tenant_id,workspace_id,id,message,key,payload,payload_bytes)
              VALUES ($1,$2,'forged','order.ready','order','null',4)`,[scope.tenantId,scope.workspaceId]),{code:'42501'});
          });
        }
        assert((await take('orders')));
      });
      await t.test('one thousand kept messages refuse without reserving the idempotency key',async () => {
        await reset();
        await transaction(db,scope,c => c.query(`INSERT INTO workflow_messages (tenant_id,workspace_id,id,message,key,payload,payload_bytes)
          SELECT $1,$2,'seed-'||i,'order.ready','order','null',4 FROM generate_series(1,1000) i`,[scope.tenantId,scope.workspaceId]));
        assert.deepEqual(await accept('retry'),{status:429,body:{reason:'message_capacity'},retryAfter:60});
        await take('orders');
        assert.equal((await accept('retry')).status,202);
        assert.equal((await accept('retry')).status,202);
      });
      await t.test('fifty MiB capacity and retry after room is available',async () => {
        await reset();
        const payload = JSON.stringify('x'.repeat(262142));
        await transaction(db,scope,c => c.query(`INSERT INTO workflow_messages (tenant_id,workspace_id,id,message,key,payload,payload_bytes)
          SELECT $1,$2,'seed-'||i,'order.ready','order',$3::jsonb,262144 FROM generate_series(1,200) i`,[scope.tenantId,scope.workspaceId,payload]));
        assert.equal((await accept('bytes')).status,429);
        await take('orders'); assert.equal((await accept('bytes')).status,202);
      });
      await t.test('two database connections accept and take fifty messages exactly once',async () => {
        await reset();
        const accepted = await Promise.all(Array.from({length:50},(_,i) => accept(`race-${i}`,{payload:i})));
        assert(accepted.every(r => r.status === 202));
        const receipts = await Promise.all(Array.from({length:50},(_,i) => accept(`race-${i}`,{payload:i})));
        assert.deepEqual(receipts,accepted);
        const taken = await Promise.all(Array.from({length:50},() => take('orders')));
        assert.equal(new Set(taken.map(r => r?.payload)).size,50);
        assert(taken.every(Boolean));
        assert.equal(await take('orders'),undefined);
      });
      await t.test('rollback restores taken messages and drops acceptance and receipts',async () => {
        await reset(); await accept('rollback');
        await assert.rejects(transaction(db,scope,async c => {
          await lockMessageWorkspace(c,scope);
          assert(await takeMessageInbox(c,scope,'order.ready','order','orders'));
          throw Error('rollback');
        }),/rollback/);
        assert(await take('orders'));
        await assert.rejects(transaction(db,scope,async c => {
          await acceptMessageInbox(c,scope,checkMessageRequest({idempotencyKey:'aborted',message:'order.ready',key:'order',payload:null})!,async () => undefined);
          throw Error('rollback');
        }),/rollback/);
        assert.equal(await take('orders'),undefined);
        assert.equal((await accept('aborted')).status,202);
      });
    } finally {
      await pool?.end();
      await dropTestDatabase(admin,database);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});
