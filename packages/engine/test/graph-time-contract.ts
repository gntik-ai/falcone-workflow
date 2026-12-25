import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import pg from 'pg';
import { publishDefinition } from '../src/definitions/index.js';
import { getRun, startRun, completeTask, failTask } from '../src/runs/index.js';
import { claimTask, beginTaskInvoke, heartbeatTask, type HostedClaimedTask } from '../src/tasks/index.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { fireDueTimer, startTimerLoop } from '../src/graph/timers.js';
import { GraphWorkerError } from '../src/graph/host.js';
import { graphStateId } from '../src/graph/persistence.js';
import type { Node, RetryPolicy } from '../src/graph/types.js';

/** No skips: exercises the migrated schema and unprivileged runtime role. */
export async function graphTimeContract(settings: ConnectionSettings) {
  let scope = {tenantId:'graph-time',workspaceId:'w',actorSubject:'test'};
  let pool = new pg.Pool(settings);
  let flow = 0;
  const launch = async (...nodes: Node[]) => {
    const flowRef = `time-${++flow}`;
    const published = await publishDefinition(pool,scope,{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes}}});
    assert.equal(published.status,201); assert('compiledPlanHash' in published.body);
    const result = await startRun(pool,scope,{flowRef,definitionVersion:'1',compiledPlanHash:published.body.compiledPlanHash,idempotencyKey:'one'});
    assert.equal(result.status,201); assert('runId' in result.body); return result.body.runId;
  };
  const task = (id = 'a',retryPolicy?: RetryPolicy): Node => ({id,type:'task',taskType:'http.request',...(retryPolicy ? {retryPolicy} : {})});
  const view = async (id: string) => {const result = await getRun(pool,scope,id); assert.equal(result.status,200); assert('executionStatus' in result.body); return result.body;};
  const claim = async () => {
    const c = await claimTask(pool,scope,{alpha:true,async credentialForRun(lineage) {assert.equal(lineage.tenantId,scope.tenantId); return {name:'test-invoke',key:'token'};}},['http.request']);
    assert(c && c.type === 'http.request'); return c;
  };
  const identity = (c: HostedClaimedTask) => ({...c,expectedRevision:BigInt(c.expectedRevision)});
  const complete = (c: HostedClaimedTask,output: unknown = 'ok') => completeTask(pool,scope,{...identity(c),result:{status:'completed',output}});
  const fail = (c: HostedClaimedTask,error: unknown = {code:'DOWNSTREAM_BUSY'}) => failTask(pool,scope,{...identity(c),error});
  const drain = async () => {for (let i=0;i<100;i++) if (!await fireDueTimer(pool,scope)) return; throw new Error('timer drain did not settle');};
  const pause = async () => { await pool.query('SELECT pg_sleep(0.15)'); };
  try {
    // A real idle database never obtains a worker. Infrastructure errors preserve tries.
    let prepared = 0;
    assert.equal(await fireDueTimer(pool,scope,undefined,async () => { prepared++; throw new GraphWorkerError(); }),false);
    assert.equal(prepared,0);
    const infrastructure = await launch({id:'a',type:'wait',duration:'PT0S'});
    for (const error of [new GraphWorkerError(),Object.assign(new Error('deadlock'),{code:'40P01'})]) {
      await assert.rejects(fireDueTimer(pool,scope,undefined,async () => { throw error; }));
      if (!(error instanceof GraphWorkerError)) await assert.rejects(fireDueTimer(pool,scope,undefined,async () => ({async transition() {throw error;},async close() {}})));
      await transaction(pool,scope,async c => {
        assert.deepEqual((await c.query('SELECT failure_count,retry_at FROM timers WHERE run_id=$1',[infrastructure])).rows,[{failure_count:0,retry_at:null}]);
      });
    }
    // A real PostgreSQL transaction error after evaluation also rolls back the try.
    const databaseFailurePool = new Proxy(pool,{get(target,key) {
      if (key === 'connect') return async () => {
        const client = await target.connect();
        return new Proxy(client,{get(c,field) {
          if (field === 'query') return (sql: string, values?: unknown[]) => {
            if (sql.startsWith('UPDATE runs SET state=')) return c.query("DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='40P01', MESSAGE='test deadlock'; END $$");
            return c.query(sql,values);
          };
          const value = Reflect.get(c,field);
          return typeof value === 'function' ? value.bind(c) : value;
        }});
      };
      const value = Reflect.get(target,key);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
    await assert.rejects(fireDueTimer(databaseFailurePool,scope),{code:'40P01'});
    await transaction(pool,scope,async c => {
      assert.deepEqual((await c.query('SELECT failure_count,retry_at FROM timers WHERE run_id=$1',[infrastructure])).rows,[{failure_count:0,retry_at:null}]);
    });
    await drain(); assert.equal((await view(infrastructure)).terminalOutcome,'succeeded');
    // Corrupt stored state on the last try cannot obstruct a healthy timer.
    const corrupt = await launch({id:'a',type:'wait',duration:'PT0S'});
    const afterCorrupt = await launch({id:'a',type:'wait',duration:'PT0S'});
    await transaction(pool,scope,async c => {
      await c.query("UPDATE node_occurrences SET state=state-'activations' WHERE run_id=$1 AND id=$2",[corrupt,graphStateId(corrupt)]);
      await c.query('UPDATE timers SET failure_count=4 WHERE run_id=$1',[corrupt]);
    });
    const notices: string[] = [];
    assert(await fireDueTimer(pool,scope,code => notices.push(code)));
    assert.deepEqual(notices,['TIMER_TRANSITION_FAILED']);
    assert.equal((await view(corrupt)).terminalOutcome,'failed');
    await drain(); assert.equal((await view(afterCorrupt)).terminalOutcome,'succeeded');
    // Even a database refusal of terminal settlement leaves a durable later retry.
    const blockedSettlement = await launch({id:'a',type:'wait',duration:'PT0S'});
    const besideSettlement = await launch({id:'a',type:'wait',duration:'PT0S'});
    await transaction(pool,scope,async c => {
      await c.query("UPDATE node_occurrences SET state=state-'activations' WHERE id=$1",[graphStateId(blockedSettlement)]);
      await c.query('UPDATE timers SET failure_count=4 WHERE run_id=$1',[blockedSettlement]);
    });
    assert(await fireDueTimer(databaseFailurePool,scope,code => notices.push(code)));
    assert.equal(notices.at(-1),'TIMER_TRANSITION_DEFERRED');
    await transaction(pool,scope,async c => {
      assert.deepEqual((await c.query('SELECT failure_count,retry_at>clock_timestamp() AS deferred FROM timers WHERE run_id=$1',[blockedSettlement])).rows,[{failure_count:5,deferred:true}]);
    });
    await drain(); assert.equal((await view(besideSettlement)).terminalOutcome,'succeeded');
    await transaction(pool,scope,async c => {await c.query("UPDATE timers SET retry_at='2000-01-01' WHERE run_id=$1",[blockedSettlement]);});
    await drain(); assert.equal((await view(blockedSettlement)).terminalOutcome,'failed');
    // Permanent result persistence failures and worker crashes both consume tries.
    for (const kind of ['database','worker'] as const) {
      const originalScope = scope;
      const broken = await launch({id:'a',type:'wait',duration:'PT0S',next:'b'},
        {id:'b',type:'task',taskType:'http.request',input:{v:'${"\\u0000"}'}});
      const healthy = await launch({id:'a',type:'wait',duration:'PT0S'});
      scope = {...scope,tenantId:`timer-failure-${kind}`,workspaceId:'other'};
      const otherScope = scope;
      const other = await launch({id:'a',type:'wait',duration:'PT0S'});
      scope = originalScope;
      const fireBroken = () => kind === 'database' ? fireDueTimer(pool,scope) :
        fireDueTimer(pool,scope,undefined,async () => ({async transition() {throw new GraphWorkerError();},async close() {}}));
      let previousPause = 0;
      for (let attempt=1;attempt<=5;attempt++) {
        assert(await fireBroken());
        if (attempt === 5) break;
        await transaction(pool,scope,async c => {
          const row = (await c.query('SELECT failure_count,extract(epoch FROM retry_at-clock_timestamp())::float AS pause FROM timers WHERE run_id=$1',[broken])).rows[0];
          assert.equal(row.failure_count,attempt);
          assert(row.pause > previousPause);
          previousPause = row.pause;
        });
        if (attempt === 1) {
          await drain();
          assert.equal((await view(healthy)).terminalOutcome,'succeeded');
          scope = otherScope;
          await drain();
          assert.equal((await view(other)).terminalOutcome,'succeeded');
          scope = originalScope;
          // Reconnect between tries: the retry state belongs to PostgreSQL.
          await pool.end(); pool = new pg.Pool(settings);
        }
        await transaction(pool,scope,async c => {await c.query("UPDATE timers SET retry_at='2000-01-01' WHERE run_id=$1",[broken]);});
      }
      assert.equal((await view(broken)).terminalOutcome,'failed');
      assert.equal(((await view(broken)).error as {code:string}).code,'TIMER_TRANSITION_FAILED');
    }
    // A poisoned transition is durably deferred while both tenants continue.
    const firstScope = scope;
    const broken = await launch({id:'p',type:'parallel',branches:['a','b']},{id:'a',type:'wait',duration:'PT0S'},{id:'b',type:'wait',duration:'PT0S'});
    await transaction(pool,scope,async c => {
      // Deliberately corrupt a fixture plan so the worker transition always throws.
      await c.query(`INSERT INTO pinned_plans (tenant_id,workspace_id,flow_id,hash,definition_version,interpreter_version,plan)
        VALUES ($1,$2,'poison','poison-timer-plan','1','beta-graph-v1','{}')`,[scope.tenantId,scope.workspaceId]);
      await c.query("UPDATE runs SET plan_hash='poison-timer-plan' WHERE id=$1",[broken]);
    });
    const healthy = await launch({id:'a',type:'wait',duration:'PT0S'});
    scope = {...scope,tenantId:'graph-time-other',workspaceId:'other'};
    const otherScope = scope;
    const other = await launch({id:'a',type:'wait',duration:'PT0S'});
    const discovered = await pool.query('SELECT * FROM public.due_graph_timer_scopes()');
    assert.deepEqual(discovered.fields.map(f => f.name),['tenant_id','workspace_id']);
    assert(discovered.rows.some(r => r.tenant_id === otherScope.tenantId));
    assert.equal((await pool.query('SELECT * FROM timers')).rowCount,0);
    await transaction(pool,firstScope,async c => {
      assert.equal((await c.query('SELECT * FROM timers WHERE tenant_id=$1',[otherScope.tenantId])).rowCount,0);
    });
    const stops = [startTimerLoop(pool),startTimerLoop(pool)];
    try {
      for (let i=0;i<100 && (await view(other)).executionStatus !== 'terminal';i++) await pause();
      assert.equal((await view(other)).terminalOutcome,'succeeded');
      scope = firstScope;
      for (let i=0;i<100 && (await view(healthy)).executionStatus !== 'terminal';i++) await pause();
      assert.equal((await view(healthy)).terminalOutcome,'succeeded');
      for (const [runScope,id] of [[firstScope,healthy],[otherScope,other]] as const) await transaction(pool,runScope,async c => {
        assert.equal((await c.query("SELECT 1 FROM run_events WHERE run_id=$1 AND payload->>'kind'='node.ended'",[id])).rowCount,1);
      });
    } finally { await Promise.all(stops.map(stop => stop())); scope = firstScope; }
    const deferred = await transaction(pool,scope,async c => (await c.query(
      'SELECT failure_count, retry_at>due_at AS deferred FROM timers WHERE run_id=$1',[broken])).rows[0]);
    const failures = deferred.failure_count as number;
    assert.equal(deferred.deferred,true);
    assert(failures > 0);
    await pool.end(); pool = new pg.Pool(settings);
    await transaction(pool,scope,async c => { await c.query("UPDATE timers SET failure_count=4,retry_at='2000-01-01' WHERE run_id=$1",[broken]); });
    assert(await fireDueTimer(pool,scope,code => notices.push(code)));
    assert.equal((await view(broken)).terminalOutcome,'failed');
    assert.equal(((await view(broken)).error as {code:string}).code,'TIMER_TRANSITION_FAILED');
    await transaction(pool,scope,async c => {
      const state = (await c.query('SELECT state FROM node_occurrences WHERE id=$1',[graphStateId(broken)])).rows[0].state;
      assert(Object.values(state.activations).every(a => (a as {done:boolean}).done));
      assert.equal((await c.query("SELECT 1 FROM run_events WHERE run_id=$1 AND payload->>'kind'='node.ended'",[broken])).rowCount,3);
      assert.equal((await c.query('SELECT 1 FROM timers WHERE run_id=$1',[broken])).rowCount,0);
      assert.equal((await c.query("SELECT 1 FROM run_events WHERE run_id=$1 AND payload->>'kind'='task.failed' AND payload->'error'->>'code'='TIMER_TRANSITION_FAILED'",[broken])).rowCount,1);
    });
    // A full turn yields to the next workspace, then starts another round immediately.
    const busy: string[] = [];
    for (let i=0;i<12;i++) busy.push(await launch({id:'a',type:'wait',duration:'PT0S'}));
    scope = otherScope;
    const fairOther = await launch({id:'a',type:'wait',duration:'PT0S'});
    scope = firstScope;
    let rounds = 0;
    let inspect!: () => void;
    const inspected = new Promise<void>(resolve => {inspect = resolve;});
    let firstRound: number[] = [];
    const observedPool = new Proxy(pool, {get(target,key) {
      if (key === 'query') return async (sql: string) => {
        if (++rounds === 2) {
          firstRound = await Promise.all([[firstScope,busy],[otherScope,[fairOther]]].map(async ([s,ids]) =>
            transaction(pool,s as typeof scope,async c => (await c.query("SELECT 1 FROM runs WHERE id=ANY($1::text[]) AND state->>'terminalOutcome'='succeeded'",[ids])).rowCount!)));
          inspect();
        }
        return target.query(sql);
      };
      const value = Reflect.get(target,key);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
    const stopFair = startTimerLoop(observedPool);
    try {
      await Promise.race([inspected,new Promise((_,reject) => setTimeout(() => reject(new Error('no next timer round')),5000).unref())]);
      assert.deepEqual(firstRound,[10,1]);
      for (let i=0;i<100 && (await view(busy[11]!)).terminalOutcome !== 'succeeded';i++) await pause();
      assert.equal((await view(busy[11]!)).terminalOutcome,'succeeded');
    } finally {await stopFair();}
    // Two independent engine processes compete for one persisted, overdue timer.
    const run = await launch({id:'a',type:'wait',duration:'PT0S'});
    assert.equal((await view(run)).executionStatus,'waiting');
    const children = [0,1].map(() => fork(new URL('./graph-timer-process.js',import.meta.url),[],{stdio:['ignore','ignore','inherit','ipc']}));
    try {
      const ready = children.map(child => once(child,'message',{signal:AbortSignal.timeout(20000)}));
      children.forEach(child => child.send({settings,scope}));
      assert.deepEqual((await Promise.all(ready)).map(v => v[0]),['ready','ready']);
      const exits = children.map(child => once(child,'exit',{signal:AbortSignal.timeout(20000)}));
      const replies = children.map(child => once(child,'message',{signal:AbortSignal.timeout(20000)}));
      children.forEach(child => child.send('go'));
      assert.deepEqual((await Promise.all(replies)).map(v => v[0]).sort(),[false,true]);
      await Promise.all(exits);
    } finally {children.forEach(child => child.kill('SIGKILL'));}
    assert.equal((await view(run)).terminalOutcome,'succeeded');
    await transaction(pool,scope,async client => {
      assert.equal((await client.query("SELECT 1 FROM run_events WHERE run_id=$1 AND payload->>'kind'='node.ended'",[run])).rowCount,1);
      assert.equal((await client.query('SELECT 1 FROM timers WHERE run_id=$1',[run])).rowCount,0);
    });
    const overdue = await launch({id:'a',type:'wait',duration:'PT0S'});
    await pool.end(); pool = new pg.Pool(settings);
    await drain(); assert.equal((await view(overdue)).terminalOutcome,'succeeded');
    assert.equal(await fireDueTimer(pool,{...scope,tenantId:'other'}),false);
    assert.equal(await fireDueTimer(pool,{...scope,workspaceId:'other'}),false);
    // Both branches wait, then join; retrying one branch preserves the other's output.
    const parallelWait = await launch({id:'p',type:'parallel',branches:['a','b']},{id:'a',type:'wait',duration:'PT0S'},{id:'b',type:'wait',duration:'PT0S'});
    await drain(); assert.deepEqual((await view(parallelWait)).output,{a:null,b:null});
    const parallelRetry = await launch({id:'p',type:'parallel',branches:['a','b']},task('a',{maxAttempts:3,initialInterval:'PT0S'}),task('b'));
    const claims = [await claim(),await claim()]; const a = claims.find(c => c.nodeId === 'a')!, b = claims.find(c => c.nodeId === 'b')!;
    assert.equal((await fail(a)).status,'committed'); assert.equal((await view(parallelRetry)).executionStatus,'running');
    assert.equal((await complete(b,42)).status,'committed'); assert.equal((await view(parallelRetry)).executionStatus,'waiting');
    await pool.end(); pool = new pg.Pool(settings); await drain();
    const second = await claim(); assert.equal(second.attempt,2); assert.notEqual(second.operationId,a.operationId); assert.notEqual(second.attemptId,a.attemptId);
    assert.equal((await complete(a,'late')).status,'duplicate');
    await complete(second,7); assert.deepEqual((await view(parallelRetry)).output,{a:7,b:42});
    // Exhaustion and forbidden errors, including explicit false over the allowlist.
    const exhausted = await launch(task('a',{maxAttempts:3,initialInterval:'PT0S'}));
    const ids = new Set<string>(); const attempts = new Set<string>();
    for (let n=1;n<=3;n++) {const c = await claim(); assert.equal(c.attempt,n); ids.add(c.operationId); attempts.add(c.attemptId); await fail(c); await drain();}
    assert.equal(ids.size,3); assert.equal(attempts.size,3); assert.equal((await view(exhausted)).terminalOutcome,'failed');
    for (const error of [{code:'AMBIGUOUS_INVOKE',retryable:true},{code:'AUTHORIZATION_FAILED',retryable:true},{code:'CUSTOM',retryable:true},{code:'DOWNSTREAM_BUSY',retryable:false}]) {
      const id = await launch(task('a',{maxAttempts:3,initialInterval:'PT0S',nonRetryableErrors:['CUSTOM']}));
      await fail(await claim(),error); await drain(); assert.equal((await view(id)).terminalOutcome,'failed');
    }
    // Start-to-close begins at claim, not scheduling; expiration fences the original attempt.
    const timeoutRun = await launch(task('a',{maxAttempts:2,initialInterval:'PT0S',timeouts:{startToClose:'PT0.1S'}}));
    await pause(); await drain(); assert.equal((await view(timeoutRun)).executionStatus,'running');
    const first = await claim(); await pause();
    assert.equal((await complete(first,'too late before poll')).status,'stale');
    assert.equal((await heartbeatTask(pool,scope,first)).accepted,false);
    await drain(); assert.equal((await complete(first,'late after poll')).status,'stale');
    const retried = await claim(); assert.equal(retried.attempt,2); assert.notEqual(first.attemptId,retried.attemptId);
    await complete(retried); assert.equal((await view(timeoutRun)).terminalOutcome,'succeeded');
    // All-attempt deadline runs even while unclaimed or waiting for the next retry.
    const queued = await launch(task('a',{maxAttempts:3,timeouts:{scheduleToClose:'PT0.1S'}}));
    await pause(); assert.equal(await claimTask(pool,scope,{alpha:true,async credentialForRun(){throw new Error('expired task claimed');}},['http.request']),null);
    await drain(); assert.equal((await view(queued)).error && ((await view(queued)).error as {code:string}).code,'TASK_TIMEOUT');
    const deadline = await launch(task('a',{maxAttempts:3,initialInterval:'PT1S',timeouts:{scheduleToClose:'PT0.1S'}}));
    const scheduled = await claim(); await fail(scheduled); await pause(); await drain();
    assert.equal((await view(deadline)).terminalOutcome,'failed');
    const activeDeadline = await launch(task('a',{maxAttempts:3,timeouts:{scheduleToClose:'PT0.1S'}}));
    const activeClaim = await claim(); await pause();
    assert.equal((await complete(activeClaim)).status,'stale');
    await drain(); assert.equal((await view(activeDeadline)).terminalOutcome,'failed');
    assert.equal((await complete(activeClaim)).status,'stale');
    const timeoutExhausted = await launch(task('a',{maxAttempts:2,initialInterval:'PT0S',timeouts:{startToClose:'PT0.1S'}}));
    for (let n=1;n<=2;n++) { const c = await claim(); assert.equal(c.attempt,n); await pause(); await drain(); }
    assert.equal((await view(timeoutExhausted)).terminalOutcome,'failed');
    assert.equal(((await view(timeoutExhausted)).error as {code:string}).code,'TASK_TIMEOUT');
    // Heartbeats move the heartbeat/lease timers, but never start-to-close.
    const hb = await launch(task('a',{maxAttempts:3,timeouts:{heartbeat:'PT0.1S',startToClose:'PT1S'}}));
    const h = await claim();
    const timerDates = () => transaction(pool,scope,async client => Object.fromEntries((await client.query<{kind:string;due:string}>("SELECT payload->>'kind' AS kind,extract(epoch FROM due_at)::text AS due FROM timers WHERE run_id=$1",[hb])).rows.map(r => [r.kind,r.due])));
    const beforeHeartbeat = await timerDates();
    assert.equal((await heartbeatTask(pool,scope,h)).accepted,true);
    const afterHeartbeat = await timerDates();
    assert.equal(afterHeartbeat.startToClose,beforeHeartbeat.startToClose);
    assert(Number(afterHeartbeat.heartbeat) > Number(beforeHeartbeat.heartbeat));
    assert(Number(afterHeartbeat.lease) >= Number(beforeHeartbeat.lease));
    await pause(); await drain(); assert.equal((await view(hb)).terminalOutcome,'failed');
    assert.equal((await view(hb)).error && ((await view(hb)).error as {code:string}).code,'TASK_TIMEOUT');
    // Expired leases follow ambiguity policy; the fixture moves only this test's own lease/timer.
    for (const retryAmbiguous of [false,true]) {
      const id = await launch(task('a',{maxAttempts:2,initialInterval:'PT0S',retryAmbiguous}));
      const c = await claim(); assert(await beginTaskInvoke(pool,scope,c));
      await transaction(pool,scope,async client => {
        await client.query("UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE run_id=$1 AND id=$2",[id,JSON.stringify([id,c.operationId])]);
        await client.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='lease'",[id]);
      });
      await drain(); assert.equal((await complete(c,'late')).status,'stale');
      if (retryAmbiguous) {const next = await claim(); assert.equal(next.attempt,2); await complete(next); assert.equal((await view(id)).terminalOutcome,'succeeded');}
      else assert.equal((await view(id)).terminalOutcome,'failed');
    }
    // A stopped node's orphan timer is simply deleted, without another event/revision.
    const orphan = await launch({id:'a',type:'wait',duration:'PT0S'}); await drain();
    await transaction(pool,scope,async client => {
      await client.query("INSERT INTO timers (tenant_id,workspace_id,run_id,id,due_at,payload) VALUES ($1,$2,$3,'orphan',clock_timestamp(),$4)",[scope.tenantId,scope.workspaceId,orphan,JSON.stringify({nodeId:'a',operationId:'a',kind:'wait'})]);
    });
    const old = await view(orphan); await drain(); assert.deepEqual(await view(orphan),old);
    // The deployed loop consumes due timers and can be shut down before its pool closes.
    const loopRun = await launch({id:'a',type:'wait',duration:'PT0S'});
    const stop = startTimerLoop(pool,scope,() => assert.fail('timer loop failed'));
    try {for (let n=0;n<20 && (await view(loopRun)).executionStatus !== 'terminal';n++) await pool.query('SELECT pg_sleep(0.01)'); assert.equal((await view(loopRun)).terminalOutcome,'succeeded');}
    finally {await stop();}
  } finally {await pool.end();}
}
