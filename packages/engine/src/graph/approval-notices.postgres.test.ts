import { dropTestDatabase } from '../persistence/test-cleanup.js';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../persistence/migrate.js';
import { clusterApi, withNamespace } from '../persistence/harness.js';
import { approvalNoticesContract } from '../../test/approval-notices-contract.js';
import { noticeUpdatePostgresContract } from '../../test/notice-update-postgres-contract.js';
import { approvalContract } from '../../test/approval-contract.js';

test('RC2 PostgreSQL approval forms and durable notice lifecycle', async t => {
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
      await t.test('notice updates use the ready index and skip runs without notices', () => noticeUpdatePostgresContract(testSettings,{...testSettings,user:runtime}));
      await t.test('approval form decisions', () => approvalContract({...testSettings,user:runtime}));
      await t.test('durable notices', () => approvalNoticesContract({...testSettings,user:runtime}));
    } finally {
      await dropTestDatabase(admin, database);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});
