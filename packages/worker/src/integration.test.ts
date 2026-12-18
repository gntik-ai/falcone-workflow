import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { runtimePool, publishDefinition, startRun, getRun, createEngineHttpHandler, type ConnectionSettings } from '@falcone-workflow/engine';
import { executeTask, httpDispatch, type WorkerOptions } from './index.js';

// Reuse the engine's cluster namespace guard and migration owner checks. Resolve
// from the package entry so emitted test paths do not depend on the source tree.
const engineEntry = import.meta.resolve('@falcone-workflow/engine');
const { withNamespace, clusterApi } = await import(new URL('./persistence/harness.js', engineEntry).href) as typeof import('../../engine/dist/persistence/harness.js');
const { migrate } = await import(new URL('./persistence/migrate.js', engineEntry).href) as typeof import('../../engine/dist/persistence/migrate.js');
const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = async (server: Server) => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); };

test('claimed PostgreSQL task invokes Falcone once and commits success or mapped failure over signed HTTP', async () => {
  await withNamespace(clusterApi(), process.env, async () => {
    for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) if (!process.env[key]) throw new Error(`Missing database setting ${key}`);
    const settings: ConnectionSettings = { host: process.env.PGHOST!, port: Number(process.env.PGPORT), user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE!, max: 2 };
    const suffix = randomBytes(8).toString('hex');
    const database = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = runtimePool(settings);
    let pool: ReturnType<typeof runtimePool> | undefined;
    const servers: Server[] = [];
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      await migrate({ ...settings, database, user: owner, password }, runtime);
      pool = runtimePool({ ...settings, database, user: runtime, password });
      const scope = { tenantId: 'worker-contract', workspaceId: 'workspace' };
      const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const payload = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ ...scope, exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
      const credential = payload + '.' + sign('RSA-SHA256', Buffer.from(payload), keys.privateKey).toString('base64url');
      const engine = createServer(createEngineHttpHandler(pool, {
        async authenticate() { return undefined; },
        valid: () => true,
        tasks: { alpha: true, async authenticateWorker(request) {
          const token = request.headers.authorization?.slice(7);
          if (!token || token !== credential) return undefined;
          const parts = token.split('.');
          if (!verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')), keys.publicKey, Buffer.from(parts[2]!, 'base64url'))) return undefined;
          return { ...scope, actorSubject: 'signed-worker' };
        },
        async credentialForRun(lineage) { assert.deepEqual({ tenantId: lineage.tenantId, workspaceId: lineage.workspaceId }, scope); return { name: 'invoke-service', key: 'token' }; } },
      }));
      servers.push(engine);
      const dispatch = httpDispatch(await listen(engine), async () => credential);
      let invokes = 0;
      let outcome = 'completed';
      const falcone = createServer(async (req, res) => {
        assert.ok(req.headers.authorization === `Bearer ${credential}`, 'signed scoped credential required');
        assert.equal(req.headers['x-api-version'], '2026-03-26');
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST') {
          invokes++;
          const chunks = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
          assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { parameters: { x: 21 }, responseMode: 'wait_for_result', idempotencyScope: 'request' });
          res.statusCode = 202;
          res.end(JSON.stringify({ invocationId: 'act_test', resourceId: 'res_function', status: outcome }));
        } else res.end(JSON.stringify({ activationId: 'act_test', status: 'available', result: { x: 42 } }));
      });
      servers.push(falcone);
      const options: WorkerOptions = { alpha: true, scope, falconeOrigin: await listen(falcone), dispatch,
        async resolveCredential(reference, lineage) { assert.deepEqual(reference, { name: 'invoke-service', key: 'token' }); assert.equal(lineage.rootRunId, lineage.runId); return credential; } };
      const publication = await publishDefinition(pool, { ...scope, actorSubject: 'test' }, { flowRef: 'proof', definitionVersion: '1', definition: { apiVersion: 'v1.0', sequence: [{ id: 'invoke', type: 'functions.invoke', target: 'res_function', input: { kind: 'literal', value: { x: 21 } } }] } });
      if (!('compiledPlanHash' in publication.body)) throw new Error('Missing publication');
      for (outcome of ['completed', 'failed']) {
        const started = await startRun(pool, scope, { flowRef: 'proof', definitionVersion: '1', compiledPlanHash: publication.body.compiledPlanHash, idempotencyKey: outcome });
        if (!('runId' in started.body)) throw new Error('Missing run');
        const before = invokes;
        const claim = await dispatch.claim();
        assert.ok(claim && typeof claim === 'object' && 'attemptId' in claim);
        assert.equal(typeof claim.attemptId, 'string');
        await executeTask(claim, options);
        assert.equal(invokes, before + 1);
        const run = await getRun(pool, scope, started.body.runId);
        if (!('terminalOutcome' in run.body)) throw new Error('Missing run');
        assert.equal(run.body.terminalOutcome, outcome === 'completed' ? 'succeeded' : 'failed');
        if (outcome === 'completed') assert.deepEqual(run.body.output, { status: 'success', activationId: 'act_test', result: { x: 42 } });
        else assert.deepEqual(run.body.error, { code: 'FUNCTION_ERROR', reason: 'Function execution failed' });
      }
      assert.equal(await dispatch.claim(), null);
    } finally {
      await Promise.allSettled(servers.map(close));
      await pool?.end();
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});
