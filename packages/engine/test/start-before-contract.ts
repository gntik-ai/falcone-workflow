import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import pg from 'pg';
import { createEngineApi } from '../src/api/index.js';
import { loadContractValidator } from '../src/alpha/validator.js';
import { transaction, type ConnectionSettings } from '../src/persistence/index.js';
import { publishDefinition } from '../src/definitions/index.js';

export async function startBeforeContract(settings: ConnectionSettings) {
  const pool = new pg.Pool({...settings,max:2});
  const scope = {tenantId:'deadline',workspaceId:'w',actorSubject:'test'};
  const api = createEngineApi(pool,{valid:await loadContractValidator(resolve('../engine-api/contracts')),async authenticate(){return scope;}});
  const send = (body: unknown) => api({method:'POST',path:'/runs',body},undefined);
  const time = async (interval = '0 seconds') => (await pool.query("SELECT to_char((clock_timestamp()+$1::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS t",[interval])).rows[0].t as string;
  try {
    for (const kind of ['alpha','beta-graph-v1']) {
      const hash = `sha256:${(kind === 'alpha' ? 'a' : 'b').repeat(64)}`;
      if (kind === 'alpha') await transaction(pool,scope,c => c.query('INSERT INTO pinned_plans (tenant_id,workspace_id,flow_id,hash,definition_version,interpreter_version,plan) VALUES ($1,$2,$3,$4,$5,$6,$7)',[scope.tenantId,scope.workspaceId,kind,hash,'1','v1',JSON.stringify({nodes:[{operationId:'first',dependencies:[]}]})]));
      const publication = kind === 'alpha' ? undefined : await publishDefinition(pool,scope,{flowRef:kind,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'task',type:'task',taskType:'http.request'}]}}});
      if (publication) {assert.equal(publication.status,201); assert('compiledPlanHash' in publication.body);}
      const base = {flowRef:kind,definitionVersion:'1',compiledPlanHash:publication && 'compiledPlanHash' in publication.body ? publication.body.compiledPlanHash : hash,idempotencyKey:'accepted'};
      for (const startBefore of [null,1,true,{},[],'','2026-01-01','2026-01-01T00:00:00','2026-02-30T00:00:00Z','2026-01-01T24:00:00Z','2026-01-01T00:00:00+24:00']) assert.equal((await send({...base,startBefore})).status,400);
      const request = {...base,startBefore:await time('1 second')};
      const answers = await Promise.all([send(request),send(request)]);
      assert.deepEqual(answers.map(a=>a.status).sort(),[200,201]); assert.deepEqual(answers[0]!.body,answers[1]!.body);
      await pool.query('SELECT pg_sleep(1.05)');
      assert.deepEqual(await send(request),{status:200,body:answers[0]!.body});
      assert.equal((await send({...request,startBefore:request.startBefore.replace('Z','+00:00')})).status,409);
      const id = (answers[0]!.body as {runId:string}).runId;
      const rerun = await api({method:'POST',path:`/runs/${id}/rerun`,body:{idempotencyKey:'rerun'}},undefined); assert.equal(rerun.status,201);
      await transaction(pool,scope,async c=> {const rows=await c.query('SELECT request FROM runs WHERE id=$1',[(rerun.body as {runId:string}).runId]);assert.equal(Object.hasOwn(rows.rows[0].request,'startBefore'),false);});
      const counts = () => transaction(pool,scope,async c => {const result: unknown[]=[];for(const table of ['runs','tasks','run_events','start_idempotency','audit_records','execution_authorities','node_occurrences','timers'])result.push((await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);return result;});
      const before = await counts();
      for (const startBefore of [await time(),await time('-1 second'),'0000-02-29T00:00:00Z','2000-01-01t00:00:00z','2000-01-01T00:00:00+23:59']) {
        const expired={...base,idempotencyKey:'expired',startBefore};
        assert.deepEqual(await send(expired),{status:422,body:{reason:'start_expired'}});
        assert.deepEqual(await send(expired),{status:422,body:{reason:'start_expired'}});
      }
      assert.deepEqual(await counts(),before);
      const blocker = await pool.connect();
      try {
        await blocker.query('BEGIN');
        const key='blocked';
        await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([scope.tenantId,scope.workspaceId,kind,key])]);
        const deadline=await time('1 second');
        const pending=send({...base,idempotencyKey:key,startBefore:deadline});
        // Observe an actual advisory lock waiter before allowing the deadline to pass.
        for(let i=0;;i++) {
          const waiting=await blocker.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted");
          if(waiting.rows[0].n>0)break;
          assert(i<200,'start must wait on advisory lock'); await blocker.query('SELECT pg_sleep(0.01)');
        }
        await blocker.query('SELECT pg_sleep(1.05)'); await blocker.query('COMMIT');
        assert.deepEqual(await pending,{status:422,body:{reason:'start_expired'}});
      } finally {await blocker.query('ROLLBACK');blocker.release();}
      assert.deepEqual(await counts(),before);
      const legacy={...base,idempotencyKey:'legacy'};assert.equal((await send(legacy)).status,201);
      await transaction(pool,scope,async c=>assert.deepEqual((await c.query('SELECT request FROM start_idempotency WHERE flow_id=$1 AND key=$2',[kind,'legacy'])).rows[0].request,legacy));
    }
  } finally {await pool.end();}
}
