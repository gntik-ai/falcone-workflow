import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { runtimePool, publishDefinition, startRun, getRun, createAlphaEngineBootstrap, startAlphaEngineHost, type ClaimedTask, type ConnectionSettings } from '@falcone-workflow/engine';
import { loadWorkerAssertionSigner } from './alpha-host.js';
import { executeTask, httpDispatch, createAlphaWorkerBootstrap, startAlphaWorkerHost } from './index.js';

// Reuse the engine's cluster namespace guard and migration owner checks. Resolve
// from the package entry so emitted test paths do not depend on the source tree.
const engineEntry = import.meta.resolve('@falcone-workflow/engine');
const { withNamespace, clusterApi } = await import(new URL('./persistence/harness.js', engineEntry).href) as typeof import('../../engine/dist/persistence/harness.js');
const { dropTestDatabase, observeTestPool } = await import(new URL('./persistence/test-cleanup.js', engineEntry).href) as typeof import('../../engine/dist/persistence/test-cleanup.js');
const { migrate } = await import(new URL('./persistence/migrate.js', engineEntry).href) as typeof import('../../engine/dist/persistence/migrate.js');
const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = async (server: Server) => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); };

test('two-node PostgreSQL run invokes Falcone with host-minted assertions and maps failures over signed HTTP', async t => {
  await withNamespace(clusterApi(), process.env, async () => {
    for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) if (!process.env[key]) throw new Error(`Missing database setting ${key}`);
    const settings: ConnectionSettings = { host: process.env.PGHOST!, port: Number(process.env.PGPORT), user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE!, max: 2 };
    const suffix = randomBytes(8).toString('hex');
    const database = `fw_test_${suffix}`, owner = `fw_m_${suffix}`, runtime = `fw_r_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = observeTestPool(runtimePool(settings));
    let pool: ReturnType<typeof runtimePool> | undefined;
    const servers: Server[] = [];
    try {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      await migrate({ ...settings, database, user: owner, password }, runtime);
      pool = observeTestPool(runtimePool({ ...settings, database, user: runtime, password }));
      const scope = { tenantId: 'worker-contract', workspaceId: 'workspace' };
      const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const payload = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ ...scope, exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
      const credential = payload + '.' + sign('RSA-SHA256', Buffer.from(payload), keys.privateKey).toString('base64url');
      const workerKeys = generateKeyPairSync('ed25519');
      const identity = { issuer: 'installation', audience: 'engine', caller: 'worker', keyId: 'worker-key', verificationKey: workerKeys.publicKey };
      const foreignCredential = async (tenantId = scope.tenantId, workspaceId = scope.workspaceId) => {
        const now = Math.floor(Date.now() / 1000);
        const data = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: identity.keyId })).toString('base64url') + '.' +
          Buffer.from(JSON.stringify({ iss: identity.issuer, aud: identity.audience, sub: identity.caller, tenantId, workspaceId, actorSubject: 'worker', iat: now, nbf: now, exp: now + 60 })).toString('base64url');
        return data + '.' + sign(null, Buffer.from(data), workerKeys.privateKey).toString('base64url');
      };
      const signingPem = workerKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const dispatchCredential = await loadWorkerAssertionSigner({ scope, engineOrigin: '', falconeOrigin: '', invokeRoute: {},
        serviceCredentialTrust: { issuer: '', audience: '', keyId: '', verificationKey: '' },
        workerIdentity: { issuer: identity.issuer, audience: identity.audience, caller: identity.caller, keyId: identity.keyId, actorSubject: 'worker' } },
        '/mounted/signing-key', Date.now, async () => signingPem);
      const engineOptions = { workerIdentity: identity, facadeIdentity: { ...identity, caller: 'facade' }, workerScope: scope,
        invokeRouteSecret: { name: 'invoke-service', key: 'token' }, valid: () => true };
      for (const setting of Object.keys(engineOptions)) {
        assert.throws(() => createAlphaEngineBootstrap(pool!, { ...engineOptions, [setting]: undefined }), /Invalid engine bootstrap/);
      }
      const { validFixtures } = await import(new URL('./config/fixtures.js', engineEntry).href) as typeof import('../../engine/dist/config/fixtures.js');
      const logs: string[] = [];
      const runtimeOptions = { env: { ...validFixtures.engine, FW_DB_RUNTIME_USER: runtime, FW_DB_RUNTIME_PASSWORD: password }, listen: false, log: (line: string) => { logs.push(line); } };
      assert.throws(() => startAlphaEngineHost(pool!, engineOptions, { ...runtimeOptions, env: {} }));
      const { server: engine } = startAlphaEngineHost(pool, engineOptions, runtimeOptions);
      servers.push(engine);
      const engineOrigin = await listen(engine);
      const dispatch = httpDispatch(engineOrigin, dispatchCredential);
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
      const unresponsiveEngine = createServer(() => {});
      servers.push(unresponsiveEngine);
      const unresponsiveOrigin = await listen(unresponsiveEngine);
      let secretReads = 0;
      const bootstrapOptions = { scope, engineOrigin, falconeOrigin: await listen(falcone),
        invokeRoute: { schemaVersion: 1, invokeRouteSecret: { name: 'invoke-service', key: 'token' } },
        dispatchCredential,
        async readSecret(reference: { name: string; key: string }) {
          secretReads++; assert.deepEqual(reference, { name: 'invoke-service', key: 'token' }); return credential;
        },
        async verifyServiceCredential(token: string) {
          const parts = token.split('.');
          return verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')), keys.publicKey, Buffer.from(parts[2]!, 'base64url'));
        },
      };
      for (const setting of Object.keys(bootstrapOptions)) {
        assert.throws(() => createAlphaWorkerBootstrap({ ...bootstrapOptions, [setting]: undefined }));
      }
      const stopped = new AbortController(); stopped.abort();
      await startAlphaWorkerHost(bootstrapOptions, stopped.signal);
      assert.equal(secretReads, 0);
      const options = createAlphaWorkerBootstrap(bootstrapOptions);
      const publication = await publishDefinition(pool, { ...scope, actorSubject: 'test' }, { flowRef: 'proof', definitionVersion: '1', definition: { apiVersion: 'v1.0', sequence: ['invoke', 'invoke2'].map(id => ({ id, type: 'functions.invoke', target: 'res_function', input: { kind: 'literal', value: { x: 21 } } })) } });
      if (!('compiledPlanHash' in publication.body)) throw new Error('Missing publication');
      for (outcome of ['completed', 'failed']) {
        const started = await startRun(pool, scope, { flowRef: 'proof', definitionVersion: '1', compiledPlanHash: publication.body.compiledPlanHash, idempotencyKey: outcome });
        if (!('runId' in started.body)) throw new Error('Missing run');
        const before = invokes;
        const claim = await dispatch.claim();
        assert.ok(claim && typeof claim === 'object' && 'attemptId' in claim);
        assert.equal(typeof claim.attemptId, 'string');
        const claimed = claim as ClaimedTask;
        // Each rejection goes through the concrete resolver and (where applicable)
        // the real PostgreSQL authority adapter, without terminalizing the good claim.
        const denials: [string, ClaimedTask, typeof bootstrapOptions][] = [
          ['foreign tenant', claimed, { ...bootstrapOptions, dispatchCredential: () => foreignCredential('foreign') }],
          ['foreign workspace', claimed, { ...bootstrapOptions, dispatchCredential: () => foreignCredential(scope.tenantId, 'foreign') }],
          ['other run', { ...claimed, runId: 'other', rootRunId: 'other' }, bootstrapOptions],
          ['other task', { ...claimed, operationId: 'other' }, bootstrapOptions],
          ['other attempt', { ...claimed, attemptId: randomBytes(16).toString('hex') }, bootstrapOptions],
          ['stale fence', { ...claimed, fencingToken: '999' }, bootstrapOptions],
          ['missing reference', (({ authorityReference: _reference, ...rest }) => rest)(claimed), bootstrapOptions],
          ['engine denial', { ...claimed, authorityReference: 'unknown' }, bootstrapOptions],
          ['engine timeout', claimed, { ...bootstrapOptions, engineOrigin: unresponsiveOrigin }],
          ['engine unreachable', claimed, { ...bootstrapOptions, engineOrigin: 'http://127.0.0.1:1' }],
          ['missing Secret', claimed, { ...bootstrapOptions, async readSecret() { throw new Error(credential); } }],
          ['service verification denial', claimed, { ...bootstrapOptions, async verifyServiceCredential() { return false; } }],
          ['reference override', { ...claimed, credential: { name: 'foreign', key: 'token' } }, bootstrapOptions],
        ];
        for (const [name, deniedClaim, settings] of denials) {
          await t.test(`${outcome}: ${name}`, async () => {
            const errors: unknown[] = [];
            let reads = 0;
            const deniedOptions = createAlphaWorkerBootstrap({ ...settings, timeoutMs: name === 'engine timeout' ? 100 : 5000,
              async readSecret(reference) { reads++; return settings.readSecret(reference); },
            });
            deniedOptions.dispatch.fail = async (_task, error) => { errors.push(error); };
            await executeTask(deniedClaim, deniedOptions);
            assert.deepEqual(errors, [{ code: 'AUTHORIZATION_FAILED', reason: 'Execution authorization failed' }], name);
            assert.equal(JSON.stringify(errors).includes(credential), false);
            assert.equal(invokes, before, name);
            assert.equal(reads, ['missing Secret', 'service verification denial'].includes(name) ? 1 : 0, name);
          });
        }
        const readsBefore: number = secretReads;
        await executeTask(claim, options);
        assert.equal(secretReads, readsBefore + 1);
        assert.equal(invokes, before + 1);
        if (outcome === 'completed') {
          const second = await dispatch.claim();
          assert.ok(second);
          await executeTask(second, options);
          assert.equal(invokes, before + 2);
        }
        const run = await getRun(pool, scope, started.body.runId);
        if (!('terminalOutcome' in run.body)) throw new Error('Missing run');
        assert.equal(run.body.terminalOutcome, outcome === 'completed' ? 'succeeded' : 'failed');
        if (outcome === 'completed') assert.deepEqual(run.body.output, { status: 'success', activationId: 'act_test', result: { x: 42 } });
        else assert.deepEqual(run.body.error, { code: 'FUNCTION_ERROR', reason: 'Function execution failed' });
      }
      assert.equal(await dispatch.claim(), null);
      assert.equal(logs.join('').includes(credential), false);
      for (const material of [signingPem, signingPem.split('\n')[1]!]) assert.equal(logs.join('').includes(material), false);
      // Scan every persisted application row as the database owner; do not print it.
      const ownerPool = observeTestPool(runtimePool({ ...settings, database, user: owner, password }));
      try {
        const tables = await ownerPool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public'");
        for (const { tablename } of tables.rows) {
          assert.match(tablename, /^[a-z_]+$/);
          const rows = await ownerPool.query(`SELECT row_to_json(t) AS row FROM "${tablename}" t`);
          assert.equal(JSON.stringify(rows.rows).includes(credential), false, 'credential absent from persisted rows');
          for (const material of [signingPem, signingPem.split('\n')[1]!]) assert.equal(JSON.stringify(rows.rows).includes(material), false, 'signing key absent from persisted rows');
        }
      } finally { await ownerPool.end(); }
    } finally {
      await Promise.allSettled(servers.map(close));
      await pool?.end();
      await dropTestDatabase(admin, database);
      await admin.query(`DROP ROLE IF EXISTS ${runtime}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
      await admin.end();
    }
  });
});
