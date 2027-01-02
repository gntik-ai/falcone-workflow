import { dropTestDatabase, observeTestPool } from './test-cleanup.js';
import { startBeforeContract } from '../../test/start-before-contract.js';
import { mapContract } from '../../test/map-contract.js';
import { approvalContract } from '../../test/approval-contract.js';
import { hostedWorkerContract } from '../../test/runs/hosted-worker-contract.js';
import { graphTimeContract } from '../../test/graph-time-contract.js';
import { runControlsContract } from '../../test/run-controls-contract.js';
import { graphContract } from '../../test/graph-contract.js';
import { authorityContract } from '../../test/runs/authority-contract.js';
import { claimsContract } from '../../test/runs/claims-contract.js';
import { publicationContract } from '../../test/publication-contract.js';
import { definitionContract } from '../../test/definitions-contract.js';
import { completionContract } from '../../test/runs/completion-contract.js';
import { runContract } from '../../test/runs/contract.js';
import { transitionContract } from '../../test/transitions/contract.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { migrate } from './migrate.js';
import { transaction, type ConnectionSettings } from './index.js';
import { clusterApi, withNamespace } from './harness.js';
const tables = ['runs','node_occurrences','tasks','attempts','run_events','start_idempotency','audit_records'];
export function databaseSettings(env: NodeJS.ProcessEnv): ConnectionSettings {
  for (const name of ['PGHOST','PGPORT','PGUSER','PGPASSWORD','PGDATABASE']) if (!env[name]) throw new Error(`Missing database setting ${name}`);
  return {host:env.PGHOST!,port:Number(env.PGPORT),user:env.PGUSER!,password:env.PGPASSWORD!,database:env.PGDATABASE!,max:2};
}
test('database settings fail closed',()=> { assert.throws(()=>databaseSettings({}),/PGHOST/); });
test('PostgreSQL migrations, RLS, roles, uniqueness and checked-revision transitions', async t => {
  const adminSettings = databaseSettings(process.env);
  await withNamespace(clusterApi(),process.env,async()=> {
    const suffix = randomBytes(8).toString('hex');
    const db = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = new pg.Client(adminSettings); await admin.connect();
    let pool: pg.Pool | undefined;
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${db} OWNER ${owner}`);
      const settings = {...adminSettings,database:db,user:owner,password};
      assert.equal(await migrate(settings,runtime),12);
      assert.equal(await migrate(settings,runtime),0);
      await assert.rejects(migrate({...settings,user:runtime},runtime),/must differ/);
      pool = observeTestPool(new pg.Pool({...settings,user:runtime}));
      const permissions = await pool.query(`SELECT
        has_function_privilege($1,'public.due_graph_timer_scopes()','EXECUTE') AS runtime,
        has_function_privilege('pg_signal_backend','public.due_graph_timer_scopes()','EXECUTE') AS unrelated,
        EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
          WHERE p.oid='public.due_graph_timer_scopes()'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS public`,[runtime]);
      assert.deepEqual(permissions.rows,[{runtime:true,unrelated:false,public:false}]);
      await definitionContract(pool);
      await t.test('RC1 startBefore through the pinned API', () => startBeforeContract({...settings,user:runtime}));
      await t.test('RC1 durable bounded map tasks', mapTests => mapContract({...settings,user:runtime}, mapTests));
      await t.test('beta approvals, races, restart, scope and redaction', () => approvalContract({...settings,user:runtime}));
      await t.test('hosted worker signed request scopes and cross-tenant fencing', () => hostedWorkerContract(pool!));
      await t.test('beta durable graph timers, retries, deadlines, restart and competing processes', () => graphTimeContract({...settings,user:runtime}));
      await t.test('beta graph HTTP, claims, restart and parallel process completions', () => graphContract({...settings,user:runtime}));
      await t.test('beta run history, list, nodes, cancel and rerun', () => runControlsContract({...settings,user:runtime}, settings));
      await t.test('HTTP publication to terminal without seeded plans, with crash recovery',
        () => publicationContract(pool!, {...settings,user:runtime}));
      // NON-PRODUCTION outbox boundary fixture: no shared-module durability claim.
      const fixture = new pg.Client({...adminSettings,database:db});
      await fixture.connect();
      try {
        await fixture.query(`INSERT INTO pinned_plans (tenant_id,workspace_id,flow_id,hash,definition_version,interpreter_version,plan) VALUES ('a','w','flow','published','v1','v1','{"nodes":[{"operationId":"first","dependencies":[]},{"operationId":"later","dependencies":["first"]}]}')`);
        await fixture.query('INSERT INTO pinned_plans (tenant_id,workspace_id,flow_id,hash,definition_version,interpreter_version,plan) VALUES ($1,$2,$3,$4,$5,$6,$7)', ['a','w','sequence','sequence','v1','v1', JSON.stringify({ nodes: [{ operationId: 'one', dependencies: [] }, { operationId: 'two', dependencies: ['one'], input: { kind: 'previous_output' } }, { operationId: 'three', dependencies: ['two'], input: { kind: 'literal', value: 'literal' } }] })]);
        await assert.rejects(fixture.query('UPDATE pinned_plans SET plan=plan'), {code:'55000'});
        await assert.rejects(fixture.query('DELETE FROM pinned_plans'), {code:'55000'});
        await fixture.query('CREATE TABLE test_outbox_simulator (tenant_id text NOT NULL, workspace_id text NOT NULL, run_id text NOT NULL, id text NOT NULL, payload jsonb NOT NULL, PRIMARY KEY (tenant_id,workspace_id,id))');
        await fixture.query(`GRANT SELECT, INSERT ON test_outbox_simulator TO ${runtime}`);
      } finally { await fixture.end(); }

      for (const tenantId of ['a','b']) await transaction(pool,{tenantId,workspaceId:'w'},async c=> {
        await c.query("INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version) VALUES ($1,'w','r','{}','hash','v1')",[tenantId]);
        await c.query("INSERT INTO node_occurrences VALUES ($1,'w','n','r','{}')",[tenantId]);
        await c.query("INSERT INTO tasks VALUES ($1,'w','t','r','op',0)",[tenantId]);
        await c.query("INSERT INTO attempts VALUES ($1,'w','a','t',0)",[tenantId]);
        await c.query("INSERT INTO run_events VALUES ($1,'w','r',1,'{}')",[tenantId]);
        await c.query("INSERT INTO start_idempotency VALUES ($1,'w','flow','key','r')",[tenantId]);
        await c.query("INSERT INTO audit_records VALUES ($1,'w','audit','r','{}')",[tenantId]);
      });
      for (const table of tables) {
        const protection: pg.QueryResult<{ relrowsecurity: boolean; relforcerowsecurity: boolean; owner: string }> = await pool.query(
          "SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = $1::regclass",
          [table],
        );
        assert.deepEqual(protection.rows, [{ relrowsecurity: true, relforcerowsecurity: true, owner }]);
        assert.equal((await pool.query(`SELECT * FROM ${table}`)).rowCount,0);
        await transaction(pool,{tenantId:'a',workspaceId:'w'},async c=> {
          assert.equal((await c.query(`SELECT * FROM ${table}`)).rowCount,1);
        });
        const c = await pool.connect();
        try {
          await c.query('SET row_security = off');
          await assert.rejects(c.query(`SELECT * FROM ${table}`),{code:'42501'});
        } finally { await c.query('RESET row_security'); c.release(); }
        for (const sql of [`ALTER TABLE ${table} ADD COLUMN forbidden text`,`DROP TABLE ${table}`,`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`,`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`]) await assert.rejects(pool.query(sql),{code:'42501'});
      }
      for (const sql of ['CREATE TABLE public.forbidden (id text)', 'CREATE TEMP TABLE forbidden (id text)', 'CREATE SCHEMA forbidden'])
        await assert.rejects(pool.query(sql),{code:'42501'});
      await assert.rejects(transaction(pool,undefined,async()=>{throw Error('must not execute');}),/scope is required/);
      for (const sql of ["INSERT INTO run_events VALUES ('a','w','r',1,'{}')", "INSERT INTO tasks VALUES ('a','w','t2','r','op',0)", "INSERT INTO start_idempotency VALUES ('a','w','flow','key','r')"])
        await assert.rejects(transaction(pool,{tenantId:'a',workspaceId:'w'},c=>c.query(sql)),{code:'23505'});
      for (const table of ['run_events','audit_records']) for (const action of ['UPDATE','DELETE'])
        await assert.rejects(pool.query(action === 'UPDATE' ? `UPDATE ${table} SET payload='{}'` : `DELETE FROM ${table}`),{code:'42501'});
      await transitionContract(pool, {...settings,user:runtime});
      await runContract(pool, {...settings,user:runtime});
      await completionContract(pool, {...settings,user:runtime});
      await t.test('execution authority commit and lease gate', () => authorityContract(pool!));
      await t.test('alpha claims, fencing and ambiguous recovery', () => claimsContract(pool!));
    } finally {
      await pool?.end();
      await dropTestDatabase(admin, db);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});

test('migration 008 upgrades a populated version 7 database once and keeps unknown history unknown', async () => {
  const adminSettings = databaseSettings(process.env);
  await withNamespace(clusterApi(),process.env,async()=> {
    const suffix = randomBytes(8).toString('hex');
    const db = `fw_up_${suffix}`, owner = `fw_um_${suffix}`, runtime = `fw_ur_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = new pg.Client(adminSettings); await admin.connect();
    try {
      for (const role of [owner, runtime]) await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${db} OWNER ${owner}`);
      const settings = {...adminSettings,database:db,user:owner,password};
      // Schema as of migration 007, with rows written before 008.
      const old = new pg.Client(settings); await old.connect();
      const scoped = async (c: pg.Client) => { await c.query("SELECT set_config('fw.tenant','t',false), set_config('fw.workspace','w',false)"); };
      try {
        await old.query('CREATE TABLE public.engine_migrations (version integer PRIMARY KEY)');
        for (const [version, file] of [[1,'001_initial'],[2,'002_transitions'],[3,'003_run_start'],[4,'004_definition_publication'],[5,'005_execution_authority'],[6,'006_graph_timers'],[7,'007_timer_dispatch']] as const) {
          await old.query(await readFile(new URL(`../../migrations/${file}.sql`, import.meta.url), 'utf8').catch(() => readFile(new URL(`../../../../migrations/${file}.sql`, import.meta.url), 'utf8')));
          await old.query('INSERT INTO public.engine_migrations VALUES ($1)', [version]);
        }
        await scoped(old);
        for (const id of ['r1','r2','r3']) {
          await old.query("INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version) VALUES ('t','w',$1,'{}','h','v1')", [id]);
          await old.query("INSERT INTO run_events (tenant_id,workspace_id,run_id,sequence,payload) VALUES ('t','w',$1,1,'{\"kind\":\"run.started\"}')", [id]);
        }
      } finally { await old.end(); }
      assert.equal(await migrate(settings,runtime),5);
      assert.equal(await migrate(settings,runtime),0);
      const check = new pg.Client(settings); await check.connect(); await scoped(check);
      try {
        assert.deepEqual((await check.query('SELECT version FROM engine_migrations ORDER BY version')).rows.map(r => r.version), [1,2,3,4,5,6,7,8,9,10,11,12]);
        assert.equal((await check.query("SELECT has_table_privilege($1,'public.run_control_idempotency','SELECT,INSERT') AS ok",[runtime])).rows[0].ok, true);
        assert.equal((await check.query('SELECT count(*)::int AS n FROM runs WHERE created_at IS NOT NULL')).rows[0].n, 0, 'old runs keep no invented start time');
        assert.equal((await check.query('SELECT count(*)::int AS n FROM run_events WHERE at IS NOT NULL')).rows[0].n, 0, 'old events keep no invented time');
        await check.query("INSERT INTO runs (tenant_id,workspace_id,id,state,plan_hash,interpreter_version) VALUES ('t','w','r4','{}','h','v1')");
        await check.query("INSERT INTO run_events (tenant_id,workspace_id,run_id,sequence,payload) VALUES ('t','w','r4',1,'{}')");
        assert.equal((await check.query("SELECT count(*)::int AS n FROM runs WHERE id='r4' AND created_at IS NOT NULL")).rows[0].n, 1, 'new runs get a database time');
        assert.equal((await check.query("SELECT count(*)::int AS n FROM run_events WHERE run_id='r4' AND at IS NOT NULL")).rows[0].n, 1, 'new events get a database time');
      } finally { await check.end(); }
    } finally {
      await dropTestDatabase(admin, db).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`).catch(() => undefined);
      await admin.end();
    }
  });
});
