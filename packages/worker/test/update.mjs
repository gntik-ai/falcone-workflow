// Deliberately separate from the default test suite. No network checkout/install.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { RestartHarness, invoke, until } from '../dist/test-build/restart-harness.js';
import { token } from '../dist/test-build/restart-process.js';
import { runtimePool, transaction } from '@falcone-workflow/engine';
import { migrate } from '../../engine/dist/persistence/migrate.js';
import { contentCases } from './update-content.mjs';
import { findHistory, RC1_COMMIT } from './update-history.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const inventorySQL=(await readFile(join(root,'docs/update-and-way-back.md'),'utf8')).match(/```sql\n([\s\S]*?)```/)?.[1];
assert(inventorySQL,'administrator SQL documented');
const oldCommit = RC1_COMMIT;
const source = findHistory([process.env.FLOW_RC1_SOURCE, root, join(process.env.PROVIDED ?? '/workspace/.provided', 'falcone-workflow-history')]);
if (!source) { console.log('skipped: history missing'); process.exit(0); }
const directory = await mkdtemp(join(tmpdir(), 'fw-update-'));
const h = new RestartHarness();
const log = (stage, details) => console.log(JSON.stringify({stage,...details}));
const command = (cmd, args, cwd) => execFileSync(cmd, args, {cwd, timeout:120_000, stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024});
let stage = 'build-old';
let runtimeStart;
const oldEntry = pathToFileURL(join(directory, 'packages/worker/dist/test-build/restart-process.js'));
const newEntry = h.processEntry;
const started = [];
const terminal = new Map();
const terminalStates=new Map();
const observedRuns=new Set();
const observations=[];
const taskOutput={status:'success',activationId:'act_test',result:{ok:true}};
let cleanupPromise;
function cleanup() {
  return cleanupPromise ??= (async()=>{
    try { await h.close(); } finally { await rm(directory,{recursive:true,force:true}); }
    const audit=runtimePool({host:process.env.PGHOST,port:Number(process.env.PGPORT),user:process.env.PGUSER,password:process.env.PGPASSWORD,database:process.env.PGDATABASE,max:1});
    try {
      assert.equal((await audit.query('SELECT 1 FROM pg_database WHERE datname=$1',[h.database])).rowCount,0,'test database removed');
      assert.equal((await audit.query('SELECT 1 FROM pg_roles WHERE rolname=ANY($1)',[[h.owner,h.runtime]])).rowCount,0,'test roles removed');
    } finally { await audit.end(); }
    assert(h.children.every(p=>p.exitCode!==null || p.signalCode!==null),'all children reaped');
    await assert.rejects(stat(directory),e=>e.code==='ENOENT');
    log('cleanup',{databases:0,roles:0,children:0,archiveRemoved:true});
  })();
}
for(const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{
  console.error(`FAIL stage=${stage}: interrupted by ${signal}`);
  void cleanup().finally(()=>process.exit(1));
});
const ownerSettings = () => ({...h.installation.settings,host:process.env.PGHOST,port:Number(process.env.PGPORT),user:h.owner});
async function worker(path, body, port=h.ports.find(Boolean)) {
  const response = await fetch(`http://127.0.0.1:${port}/worker/${path}`, {method:'POST',headers:{authorization:`Bearer ${token(h.installation,'worker')}`,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});
  assert.equal(response.status,200,`worker/${path}`); return response.json();
}
async function start(name, graph, outcome='succeeded') {
  const r = await h.start(name,{apiVersion:'v1.0',graph}); started.push({...r,outcome}); return r.run.runId;
}
async function newRun(name, nodes, port) {
  const definition={apiVersion:'v1.0',graph:{nodes}};
  const p=await h.api('/definitions',{flowRef:name,definitionVersion:'1',definition},port);
  const request={flowRef:name,definitionVersion:'1',compiledPlanHash:p.compiledPlanHash,idempotencyKey:'one'};
  const run=await h.api('/runs',request,port); started.push({run,request}); return run.runId;
}
async function assertInventory(entry,id,phase) {
  const results=await h.control.query(inventorySQL);
  assert(results.flatMap(r=>r.rows).some(r=>r.id===id || r.run_id===id),`${entry.name}: documented inventory finds live content at ${phase}`);
}
async function assertLegacyAbsent(ids,phase) {
  const results=await h.control.query(inventorySQL);
  const listed=new Set(results.flatMap(r=>r.rows).flatMap(r=>[r.id,r.run_id]));
  for(const id of ids) assert(!listed.has(id),`legacy ${id}: inventory excludes old content at ${phase}`);
}
async function content(phase, newPort) {
  for (const entry of contentCases) {
    const ctx={h,worker,transaction,until,due,oldPort:h.ports[0],newPort,
      launch:(nodes)=>newRun(`${phase}-${entry.name}`,nodes,newPort)};
    const value=await entry.make(ctx);
    observedRuns.add(value);
    await assertInventory(entry,value,phase);
    const result=await entry.old(ctx,value,phase);
    // Each entry asserts an exact result; exceptions are never converted to findings.
    observations.push({phase,content:entry.name,...result});
    log('content',{phase,content:entry.name,...result});
  }
}
async function finish(id,outcome='succeeded') { const view=await h.end(id,outcome); terminal.set(id,await h.snapshot(id)); return view; }
async function check(label) {
  const list = await h.api('/runs?limit=200'); assert(Array.isArray(list.runs));
  for (const r of started) {
    const id=r.run.runId;
    assert.equal((await h.api('/runs',r.request)).runId,id,'stable start key');
    const view=await h.api(`/runs/${id}`); await h.api(`/runs/${id}/nodes`); await h.api(`/runs/${id}/events`);
    await h.api(`/definitions/${r.request.flowRef}/plans/${r.request.compiledPlanHash}`);
    if (terminal.has(id)) assert.deepEqual(await h.snapshot(id),terminal.get(id),'terminal history unchanged');
    else if(view.terminalOutcome!=='none') terminal.set(id,await h.snapshot(id));
    const ends=(await h.snapshot(id)).filter(e=>e.payload.kind==='node.ended');
    assert.equal(new Set(ends.map(e=>e.payload.nodeId)).size,ends.length,'one ending per node occurrence');
  }
  for(const id of observedRuns) { await h.api(`/runs/${id}`); await h.api(`/runs/${id}/nodes`); await h.api(`/runs/${id}/events`); }
  for(const row of (await h.control.query("SELECT id,state,revision FROM runs WHERE state->>'terminalOutcome'<>'none'")).rows) {
    if(terminalStates.has(row.id)) assert.deepEqual(row,terminalStates.get(row.id),'terminal result and revision remain unchanged');
    else terminalStates.set(row.id,row);
    if(terminal.has(row.id)) assert.deepEqual(await h.snapshot(row.id),terminal.get(row.id),'all terminal histories remain unchanged');
    else terminal.set(row.id,await h.snapshot(row.id));
  }
  assert.equal((await h.control.query("SELECT run_id,payload->>'nodeId' FROM run_events WHERE payload->>'kind'='node.ended' GROUP BY run_id,payload->>'nodeId' HAVING count(*)>1")).rowCount,0,'all node occurrences end at most once');
  assert([...h.calls.values()].every(n=>n===1),'no repeated outside effect');
  const inventory=label==='old' ? [] : await h.control.query(inventorySQL);
  const counts=(await h.control.query("SELECT state->>'executionStatus' AS status,state->>'terminalOutcome' AS outcome,count(*)::int AS count FROM runs GROUP BY 1,2 ORDER BY 1,2")).rows;
  log(label,{counts,effects:h.calls.size,inventoryRows:inventory.map(r=>r.rowCount),elapsedMs:Math.round(performance.now()-runtimeStart)});
  if(process.env.FW_UPDATE_FAIL_AT===label) throw new Error(`Injected cleanup test failure at ${label}`);
}
async function replace(index,entry) {
  await h.kill('worker',index); await h.kill('engine',index);
  h.processEntry=entry; await h.startEngine(index); await h.startWorker(index);
}
async function due(id,node,kind='wait') {
  await transaction(h.pool,h.scope,async c=>{
    await c.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[id]);
    await c.query("UPDATE node_occurrences SET state=jsonb_set(state,ARRAY['activations',$2,'nextAt'],to_jsonb(1::bigint)) WHERE run_id=$1 AND state ? 'activations'",[id,node]);
    await c.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'=$2",[id,kind]);
  });
}
try {
  const buildStart=performance.now();
  command('git',['-C',source,'archive',oldCommit,'--output',join(directory,'old.tar')],root);
  command('tar',['-xf',join(directory,'old.tar'),'-C',directory],root);
  assert.equal(await readFile(join(directory,'pnpm-lock.yaml'),'utf8'),await readFile(join(root,'pnpm-lock.yaml'),'utf8'),'reuse installed packages only with the archived lockfile');
  for(const name of ['engine','worker']) {
    const archived=JSON.parse(await readFile(join(directory,`packages/${name}/package.json`),'utf8'));
    const current=JSON.parse(await readFile(join(root,`packages/${name}/package.json`),'utf8'));
    for(const field of ['dependencies','devDependencies']) assert.deepEqual(archived[field],current[field],`${name}: archived dependency manifest matches installed packages`);
  }
  await symlink(join(root,'node_modules'),join(directory,'node_modules'));
  await symlink(join(root,'packages/engine/node_modules'),join(directory,'packages/engine/node_modules'));
  // Keep the archived worker's workspace link pointing at the archived engine.
  const modules=join(directory,'packages/worker/node_modules'); await mkdir(join(modules,'@falcone-workflow'),{recursive:true});
  for (const name of await readdir(join(root,'packages/worker/node_modules'))) {
    if (name!=='@falcone-workflow') await symlink(join(root,'packages/worker/node_modules',name),join(modules,name));
  }
  await symlink(join(directory,'packages/engine'),join(modules,'@falcone-workflow/engine'));
  const tsc=join(root,'packages/worker/node_modules/typescript/bin/tsc');
  command(process.execPath,[tsc,'-p','tsconfig.json'],join(directory,'packages/engine'));
  command(process.execPath,[tsc,'-p','tsconfig.test.json'],join(directory,'packages/worker'));
  log(stage,{commit:command('git',['-C',source,'rev-parse',oldCommit],root).toString().trim(),currentCommit:command('git',['rev-parse','HEAD'],root).toString().trim(),buildMs:Math.round(performance.now()-buildStart)});
  runtimeStart=performance.now();
  stage='old'; h.processEntry=oldEntry;
  const old=await import(pathToFileURL(join(directory,'packages/engine/dist/persistence/migrate.js')));
  await h.init({migrate:old.migrate,workers:false});
  assert.equal((await h.control.query('SELECT max(version) AS n FROM engine_migrations')).rows[0].n,10);
  const task=invoke().graph.nodes[0];
  await h.startWorker(0);
  const effect=await start('completed-effect',{nodes:[task]}); assert.deepEqual((await finish(effect)).output,taskOutput); await h.kill('worker',0);
  const finished=await start('completed',{nodes:[{id:'done',type:'wait',duration:'PT0S'}]}); await finish(finished);
  const failed=await start('failed',{timeout:'PT0S',nodes:[{id:'pause',type:'wait',duration:'P2D'}]},'failed'); await finish(failed,'failed');
  const cancelled=await start('cancelled',{nodes:[{id:'pause',type:'wait',duration:'P2D'}]},'cancelled');
  await h.api(`/runs/${cancelled}/cancel`,{idempotencyKey:'cancel'}); await finish(cancelled,'cancelled');
  // Two independent cohorts stay live until new-only and old-only respectively.
  const cohorts=[];
  const reserved=[];
  for (const name of ['upgrade','rollback']) {
    const wait=await start(`${name}-timer`,{nodes:[{id:'pause',type:'wait',duration:'P2D',next:'work'},task]});
    const approval=await start(`${name}-approval`,{nodes:[{id:'approve',type:'approval',next:'work'},task]});
    const child=await h.definition(`${name}-child`,{apiVersion:'v1.0',graph:{nodes:[{id:'approve',type:'approval',next:'work'},task]}});
    const sub=await start(`${name}-subflow`,{nodes:[{id:'child',type:'sub-flow',...child}]});
    const loop=await start(`${name}-loop`,{nodes:[{id:'each',type:'map',collection:'[1,2,3,4]',maxItems:4,maxConcurrency:1,failurePolicy:{mode:'fail-fast'},body:{...task,input:{actionId:'res_function',params:{item:'${item}'}}}}]});
    const parallel=await start(`${name}-parallel`,{nodes:[{id:'both',type:'parallel',branches:['work','approve']},task,{id:'approve',type:'approval'}]});
    cohorts.push({wait,approval,sub,loop,parallel});
  }
  // Drive the real old worker HTTP boundary, reserving unrelated work so that
  // each loop is exactly half committed at the migration boundary.
  for (const cohort of cohorts) {
      await until('two loop passes',async()=>{
        const events=await h.snapshot(cohort.loop);
        if(events.filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId!=='each').length>=2) return true;
        const held=reserved.findIndex(c=>c.runId===cohort.loop || c.runId===cohort.parallel);
        const c=held>=0 ? reserved.splice(held,1)[0] : await worker('claim',{}); assert(c,'ready work exists');
        if(c.runId!==cohort.loop && c.runId!==cohort.parallel) { reserved.push(c); return false; }
        assert.equal((await worker('begin',c)).accepted,true);
        assert.equal((await worker('complete',{...c,output:taskOutput})).status,'committed');
        return false;
      });
    assert.equal((await h.snapshot(cohort.loop)).filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId!=='each').length,2);
  }
  for(let i=reserved.length-1;i>=0;i--) {
    const c=reserved[i];
    if(cohorts.some(cohort=>cohort.parallel===c.runId)) {
      assert.equal((await worker('begin',c)).accepted,true);
      assert.equal((await worker('complete',{...c,output:taskOutput})).status,'committed');
      reserved.splice(i,1);
    }
  }
  // A retry is persisted by the old API, then left on a long timer.
  const retry=await start('retry',{nodes:[{...task,retryPolicy:{maxAttempts:2,initialInterval:'P1D'}}]});
  const rollbackRetry=await start('rollback-retry',{nodes:[{...task,retryPolicy:{maxAttempts:2,initialInterval:'P1D'}}]});
  const retryPending=new Set([retry,rollbackRetry]);
  // Other ready tasks are deliberately reserved before selecting retry.
  let c;
  while(retryPending.size && (c=await worker('claim',{}))) {
    if(retryPending.has(c.runId)) { assert.equal((await worker('begin',c)).accepted,true); assert.equal((await worker('fail',{...c,error:{code:'UPDATE_TEST_RETRY',retryable:true}})).status,'committed'); retryPending.delete(c.runId); continue; }
    if(cohorts.some(cohort=>cohort.parallel===c.runId)) {
      assert.equal((await worker('begin',c)).accepted,true);
      assert.equal((await worker('complete',{...c,output:taskOutput})).status,'committed');
    } else reserved.push(c);
  }
  assert.equal(retryPending.size,0,'both retries were claimed');
  for(const id of [retry,rollbackRetry]) assert((await h.snapshot(id)).some(e=>e.payload.kind==='task.retry_scheduled'));
  for(const cohort of cohorts) {
    assert.equal((await h.snapshot(cohort.loop)).filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId!=='each').length,2);
    assert.equal((await h.snapshot(cohort.parallel)).filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId==='work').length,1);
  }
  await h.startWorker(0); await h.startWorker(1);
  await check(stage);
  stage='migrate-live';
  h.holdCalls=true;
  const migrationWork=[];
  for(let i=0;i<4;i++) migrationWork.push(await start(`migration-work-${i}`,{nodes:[task]}));
  await until('old workers have real calls in flight during migration',()=>h.calls.size>=3);
  const versions=(await readdir(join(root,'packages/engine/migrations'))).filter(n=>/^\d+_.*\.sql$/.test(n)).map(n=>Number(n.split('_')[0])).sort((a,b)=>a-b);
  if(versions.includes(13)) assert(contentCases.some(c=>c.name==='flow-limit'),'migration 013 needs the #499 flow-limit compatibility entry');
  assert.equal(await migrate(ownerSettings(),h.runtime),versions.length-10);
  assert.deepEqual((await h.control.query('SELECT version FROM engine_migrations ORDER BY version')).rows.map(r=>r.version),versions);
  assert.equal(await migrate(ownerSettings(),h.runtime),0);
  assert(h.engines.every(p=>p.exitCode===null)); assert(h.workers.every(p=>p.exitCode===null));
  h.release(); for(const id of migrationWork) await finish(id);
  await assertLegacyAbsent(started.map(r=>r.run.runId),stage);
  await check(stage);
  stage='mixed'; await replace(1,newEntry);
  const claimOffset=h.claims.length;
  h.callDelayMs=150;
  const mixed=[]; for(let i=0;i<12;i++) mixed.push(await start(`mixed-work-${i}`,{nodes:[task]}));
  for(const id of mixed) await finish(id);
  assert.deepEqual([...new Set(h.claims.slice(claimOffset).filter(c=>c.bothEnginesUp).map(c=>c.engine))].sort(),[0,1],'old and new workers both dispatch through their live engines');
  h.callDelayMs=0;
  await content('mixed',h.ports[1]); await check(stage);
  stage='new-only'; await replace(0,newEntry);
  for (const r of reserved.filter(r=>r.runId!==cohorts[1].loop)) await h.expire(r);
  await due(retry,'work','retry'); await finish(retry);
  async function release(cohort) {
    await due(cohort.wait,'pause');
    for(const id of [cohort.approval,cohort.parallel]) await h.api(`/runs/${id}/nodes/approve/decision`,{idempotencyKey:'approve',approved:true,decidedBy:'test'});
    const child=(await h.control.query('SELECT id FROM runs WHERE parent_id=$1',[cohort.sub])).rows[0].id;
    await h.api(`/runs/${child}/nodes/approve/decision`,{idempotencyKey:'approve',approved:true,decidedBy:'test'});
    for(const id of Object.values(cohort)) await finish(id);
    assert.deepEqual((await h.api(`/runs/${cohort.loop}`)).output,{items:Array.from({length:4},()=>taskOutput)});
    for(const id of [cohort.wait,cohort.approval]) assert.deepEqual((await h.api(`/runs/${id}`)).output,taskOutput);
    assert.equal((await h.snapshot(cohort.loop)).filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId!=='each').length,4);
  }
  await release(cohorts[0]); await check(stage);
  assert.equal((await h.snapshot(cohorts[1].loop)).filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId!=='each').length,2,'rollback loop is still half committed');
  // Create the second set before stopping the last new engine.
  const pending=[];
  for(const entry of contentCases) {
    const ctx={h,worker,transaction,until,due,oldPort:h.ports[0],newPort:h.ports[1],launch:nodes=>newRun(`rollback-${entry.name}`,nodes,h.ports[1])};
    pending.push({entry,value:await entry.make(ctx)});
    observedRuns.add(pending.at(-1).value);
    await assertInventory(entry,pending.at(-1).value,'before rollback');
  }
  await assertLegacyAbsent([...Object.values(cohorts[1]),rollbackRetry],'before rollback');
  const keptBefore=(await h.control.query('SELECT * FROM workflow_messages ORDER BY id')).rows;
  const receiptsBefore=(await h.control.query('SELECT * FROM message_idempotency ORDER BY key')).rows;
  assert(keptBefore.length>0,'kept message exists at rollback');
  stage='rollback';
  for(let i=0;i<2;i++) { await h.kill('worker',i); await h.kill('engine',i); }
  assert(h.engines.every(p=>p===undefined) && h.workers.every(p=>p===undefined),'all new processes stop before old ones start');
  h.processEntry=oldEntry;
  for(let i=0;i<2;i++) { await h.startEngine(i); await h.startWorker(i); }
  assert.equal((await h.snapshot(cohorts[1].loop)).filter(e=>e.payload.kind==='node.ended' && e.payload.nodeId!=='each').length,2,'rollback starts with a half committed loop');
  for (const r of reserved.filter(r=>r.runId===cohorts[1].loop)) await h.expire(r);
  await due(rollbackRetry,'work','retry'); await finish(rollbackRetry);
  for(const {entry,value} of pending) {
    const ctx={h,worker,transaction,until,due,oldPort:h.ports[0]};
    await assertInventory(entry,value,'rollback');
    const result=await entry.old(ctx,value,'rollback');
    observations.push({phase:'rollback',content:entry.name,...result}); log('content',{phase:'rollback',content:entry.name,...result});
  }
  await release(cohorts[1]);
  assert.deepEqual((await h.control.query('SELECT * FROM workflow_messages ORDER BY id')).rows,keptBefore,'old engines retain kept messages');
  assert.deepEqual((await h.control.query('SELECT * FROM message_idempotency ORDER BY key')).rows,receiptsBefore,'old engines retain message receipts');
  assert.equal(await migrate(ownerSettings(),h.runtime),0);
  await check(stage);
  assert(performance.now()-runtimeStart<=300_000,'runtime exceeds five minutes');
  log('PASS',{runtimeMs:Math.round(performance.now()-runtimeStart),skipped:0,expectedFailures:observations.filter(o=>o.result==='breaks').length});
} catch(error) {
  console.error(`FAIL stage=${stage}: ${error.stack ?? error}`);
  // Child adapters log fixed diagnostic codes, never connection settings.
  console.error(h.logs.join('').slice(-8000)); process.exitCode=1;
} finally {
  await cleanup();
}
