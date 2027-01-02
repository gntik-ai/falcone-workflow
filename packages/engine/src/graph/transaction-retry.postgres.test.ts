import { dropTestDatabase } from '../persistence/test-cleanup.js';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../persistence/migrate.js';
import { clusterApi, withNamespace } from '../persistence/harness.js';
import assert from 'node:assert/strict';
import { publishDefinition } from '../definitions/index.js';
import { startRun, getRun } from '../runs/index.js';
import { fireDueTimer } from './timers.js';
import { transaction } from '../persistence/index.js';

test('graph workers survive transaction retries after evaluation', {timeout:60_000}, async () => {
  for (const name of ['PGHOST','PGPORT','PGUSER','PGPASSWORD','PGDATABASE'])
    if (!process.env[name]) throw Error(`Missing database setting ${name}`);
  await withNamespace(clusterApi(),process.env,async () => {
    const settings = {host:process.env.PGHOST!,port:Number(process.env.PGPORT),user:process.env.PGUSER!,password:process.env.PGPASSWORD!,database:process.env.PGDATABASE!,max:2};
    const suffix = randomBytes(8).toString('hex');
    const database = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = new pg.Client(settings); await admin.connect();
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      const testSettings = {...settings,database,user:owner,password};
      await migrate(testSettings,runtime);
      const pool = new pg.Pool({...testSettings,user:runtime});
      try {
        const scope = {tenantId:'retry',workspaceId:'workspace',actorSubject:'test'};
        for (const code of ['40P01','55P03']) {
          const flowRef = `retry-${code}`;
          const publication = await publishDefinition(pool,scope,{flowRef,definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[
            {id:'message',type:'message-wait',message:'ready',key:'"key"',timeout:'PT0S',onTimeout:'continue'},
          ]}}});
          assert.equal(publication.status,201); assert('compiledPlanHash' in publication.body);
          // Raise a genuine database error once after the interpreter released its
          // worker. The switch lives outside rollback, like a competing writer.
          let failures = 0;
          const failingPool = (always = false) => {
            let injected = false;
            return new Proxy(pool,{get(target,key) {
              if (key === 'connect') return async () => {
                const client = await target.connect();
                return new Proxy(client,{get(c,field) {
                  if (field === 'query') return (sql:string,values?:unknown[]) => {
                    if ((always || !injected) && sql.startsWith('UPDATE runs SET state=')) {
                      injected = true; failures++;
                      return c.query(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='${code}', MESSAGE='test contention'; END $$`);
                    }
                    return c.query(sql,values);
                  };
                  const value = Reflect.get(c,field);
                  return typeof value === 'function' ? value.bind(c) : value;
                }});
              };
              const value = Reflect.get(target,key);
              return typeof value === 'function' ? value.bind(target) : value;
            }});
          };
          const started = await startRun(failingPool(),scope,{flowRef,definitionVersion:'1',compiledPlanHash:publication.body.compiledPlanHash,idempotencyKey:'start'});
          assert.equal(started.status,201); assert('runId' in started.body);
          const runId = started.body.runId;
          const notifications:string[] = [];
          // Exhausted contention retries must leave the durable timer try intact.
          await assert.rejects(fireDueTimer(failingPool(true),scope,c => notifications.push(c)),{code});
          await transaction(pool,scope,async c => {
            assert.deepEqual((await c.query('SELECT failure_count,retry_at FROM timers WHERE run_id=$1',[runId])).rows,[{failure_count:0,retry_at:null}]);
          });
          assert.equal(await fireDueTimer(failingPool(),scope,c => notifications.push(c)),true);
          assert.equal(failures,6);
          assert.deepEqual(notifications,[]);
          const run = await getRun(pool,scope,started.body.runId);
          assert.equal(run.status,200); assert('terminalOutcome' in run.body);
          assert.equal(run.body.terminalOutcome,'succeeded');
          await transaction(pool,scope,async c => {
            assert.equal((await c.query('SELECT count(*)::int AS count FROM timers WHERE run_id=$1',[runId])).rows[0].count,0);
            assert.equal((await c.query('SELECT count(*)::int AS count FROM runs WHERE flow_ref=$1',[flowRef])).rows[0].count,1);
          });
        }
      } finally { await pool.end(); }
    } finally {
      await dropTestDatabase(admin, database);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});
