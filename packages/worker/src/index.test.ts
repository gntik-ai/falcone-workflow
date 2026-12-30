import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { ClaimedTask } from '@falcone-workflow/engine';
import { executeTask, runWorker, type WorkerOptions, requireSignedCredential } from './index.js';
import { main } from './main.js';

const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
function task(): ClaimedTask { return { ...scope, runId: 'run', rootRunId: 'run', operationId: 'one', type: 'functions.invoke', target: 'res_function', input: { x: 21 }, expectedRevision: '1', fencingToken: '1', attemptId: 'synthetic-attempt', leaseUntil: new Date(Date.now() + 60_000).toISOString(), credential: { name: 'invoke-service', key: 'token' }, authorityReference: 'synthetic-authority', ambiguous: false }; }
// Ephemeral signed fixture, never persisted or printed.
function signedFixture() {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const data = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ ...scope, exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), keys.privateKey).toString('base64url');
}
function options(url = 'http://127.0.0.1:1') {
  const calls: unknown[] = [];
  const config: WorkerOptions = { alpha: true, scope, falconeOrigin: url,
    async resolveCredential(reference, lineage) { calls.push(['credential', reference, lineage]); return signedFixture(); },
    dispatch: {
      async claim() { calls.push('claim'); return null; },
      async begin() { calls.push('begin'); return true; },
      async complete(_task, result) { calls.push(['complete', result]); },
      async fail(_task, error) { calls.push(['fail', error]); },
    },
  }; return { config, calls };
}
for (const outcome of ['completed', 'failed', 'http404', 'http500', 'disconnect', 'accepted', 'bad-result', 'credential-echo']) {
  test(`Falcone stub: ${outcome}`, async () => {
    let invokes = 0, reads = 0; const requests: { path: string; body: unknown; auth: boolean; key: unknown }[] = [];
    const server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString();
      requests.push({ path: req.url!, body: body ? JSON.parse(body) : undefined, auth: req.headers.authorization?.startsWith('Bearer ') === true, key: req.headers['idempotency-key'] });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
        invokes++;
        if (outcome === 'disconnect') { req.socket.destroy(); return; }
        if (outcome.startsWith('http')) { res.statusCode = Number(outcome.slice(4)); res.end('{}'); return; }
        res.statusCode = 202;
        res.end(JSON.stringify({ invocationId: 'act_test', resourceId: 'res_function', status: ['bad-result', 'credential-echo'].includes(outcome) ? 'completed' : outcome }));
      } else {
        reads++;
        res.end(JSON.stringify(outcome === 'bad-result' ? {} : { activationId: 'act_test', status: 'available', result: outcome === 'credential-echo' ? req.headers.authorization?.slice(7) : { x: 42 } }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { config, calls } = options(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await executeTask(task(), config);
      assert.equal(invokes, 1);
      assert.deepEqual(requests[0]!.body, { parameters: { x: 21 }, responseMode: 'wait_for_result', idempotencyScope: 'request' });
      assert.equal(requests[0]!.auth, true);
      assert.match(String(requests[0]!.key), /^[0-9a-f]{64}$/);
      if (outcome === 'completed') {
        assert.equal(reads, 1);
        assert.deepEqual(calls.at(-1), ['complete', { status: 'success', activationId: 'act_test', result: { x: 42 } }]);
      } else {
        const last = calls.at(-1) as [string, { code: string }];
        assert.equal(last[0], 'fail');
        assert.equal(last[1].code, outcome === 'failed' ? 'FUNCTION_ERROR' : outcome === 'http404' ? 'FUNCTION_NOT_FOUND' : outcome === 'credential-echo' ? 'FUNCTION_INVOKE_REJECTED' : 'AMBIGUOUS_INVOKE');
      }
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });
}
test('invalid or cross-scope tasks refuse before any I/O', async () => {
  for (const change of [{ type: 'http.request' }, { tenantId: 'another' }, { workspaceId: 'another' }, { credential: null }, { credential: undefined }, { target: '' }, { fencingToken: '0' }, { leaseUntil: 'invalid' }, { input: [] }]) {
    const { config, calls } = options();
    if ('tenantId' in change || 'workspaceId' in change || 'fencingToken' in change) {
      await assert.rejects(executeTask({ ...task(), ...change }, config), /Execution authorization failed/);
      assert.deepEqual(calls, []);
    } else {
      await executeTask({ ...task(), ...change }, config);
      assert.deepEqual(calls, [['fail', { code: 'INVALID_TASK', reason: 'Invalid or unauthorized functions.invoke task' }]]);
    }
  }
});
test('disabled alpha polls nothing, resolves no credentials and needs no bootstrap', async () => {
  const { config, calls } = options(); config.alpha = false;
  await executeTask(task(), config);
  await runWorker(config, new AbortController().signal);
  await main({ FW_ALPHA_FUNCTIONS_INVOKE: 'false' });
  assert.deepEqual(calls, []);
});
test('ambiguous reclaim fails before resolving credentials; refused begin never invokes', async () => {
  const { config, calls } = options();
  await executeTask({ ...task(), ambiguous: true }, config);
  assert.equal(calls.length, 1);
  assert.equal((calls[0] as [string])[0], 'fail');
  calls.length = 0;
  config.dispatch.begin = async () => false;
  await executeTask(task(), config);
  assert.equal(calls.length, 1);
});
test('missing or unsigned credentials fail closed', async () => {
  for (const credential of ['', 'unsigned', Buffer.from('{"alg":"none"}').toString('base64url') + '.e30.signature']) {
    assert.throws(() => requireSignedCredential(credential));
    const { config, calls } = options(); config.resolveCredential = async () => credential;
    await executeTask(task(), config);
    assert.deepEqual(calls, [['fail', { code: 'AUTHORIZATION_FAILED', reason: 'Execution authorization failed' }]]);
  }
});
test('poll loop executes a claimed task and stops on shutdown', async () => {
  const { config, calls } = options(); const controller = new AbortController();
  config.dispatch.claim = async () => { controller.abort(); return { ...task(), ambiguous: true }; };
  await runWorker(config, controller.signal);
  assert.equal((calls[0] as [string])[0], 'fail');
});
test('reporting errors propagate without invoking or reporting twice', async () => {
  const { config, calls } = options();
  config.dispatch.fail = async () => { calls.push('report'); throw new Error('dispatch unavailable'); };
  await assert.rejects(executeTask({ ...task(), ambiguous: true }, config), /dispatch unavailable/);
  assert.deepEqual(calls, ['report']);
});
test('worker manifest declares no Temporal dependencies', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.equal(Object.keys(manifest[key] ?? {}).some(name => /temporal/i.test(name)), false);
  }
});

test('invalid claims fail without credentials and polling continues', async () => {
  const { config, calls } = options();
  const controller = new AbortController();
  const invalid = [{ target: 'unsupported' }, { input: 42 }, { input: null }, { type: 'http.request' }];
  let claims = 0;
  config.dispatch.claim = async () => {
    const change = invalid[claims++];
    if (!change) { controller.abort(); return null; }
    return { ...task(), ...change };
  };
  await runWorker(config, controller.signal);
  assert.equal(claims, 5);
  assert.deepEqual(calls, invalid.map(() => ['fail', { code: 'INVALID_TASK', reason: 'Invalid or unauthorized functions.invoke task' }]));
});
test('claim transport errors back off and polling resumes', async () => {
  const { config } = options();
  const controller = new AbortController();
  let claims = 0;
  config.dispatch.claim = async () => {
    if (++claims === 1) throw new Error('temporarily unavailable');
    controller.abort(); return null;
  };
  const started = Date.now();
  await runWorker(config, controller.signal);
  assert.equal(claims, 2);
  assert.ok(Date.now() - started >= 900);
});

test('resolver identity comes exclusively from the claimed record', async () => {
  const { config } = options();
  const claimed = { ...task(), authorityReference: 'committed-reference', input: {
    tenantId: 'foreign', runId: 'foreign', operationId: 'foreign', attemptId: 'foreign',
    fencingToken: '999', authorityReference: 'foreign', credential: { name: 'foreign', key: 'foreign' },
  } };
  let seen: unknown;
  config.resolveCredential = async (reference, lineage) => {
    seen = { reference, lineage };
    throw new Error('denied');
  };
  await executeTask(claimed, config);
  assert.deepEqual(seen, { reference: claimed.credential, lineage: { ...scope,
    runId: claimed.runId, rootRunId: claimed.rootRunId, operationId: claimed.operationId,
    attemptId: claimed.attemptId, fencingToken: claimed.fencingToken,
    authorityReference: claimed.authorityReference } });
});

test('enabled standalone host refuses an absent bootstrap module', async () => {
  await assert.rejects(main({ FW_ALPHA_FUNCTIONS_INVOKE: 'true' }), /Approved worker bootstrap module required/);
});

for (const outcome of ['complete', 'fail'] as const) test(`retries ${outcome} report without repeating invocation`, async () => {
  let invokes = 0, reports = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') {
      invokes++;
      res.end(JSON.stringify({ invocationId: 'act_test', resourceId: 'res_function', status: outcome === 'fail' ? 'failed' : 'completed' }));
    } else res.end(JSON.stringify({ activationId: 'act_test', status: 'available', result: 42 }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { config } = options(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    config.dispatch[outcome] = async () => { if (++reports < 3) throw new Error('engine unavailable'); };
    await executeTask(task(), config);
    assert.equal(reports, 3);
    assert.equal(invokes, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

for (const stop of ['lease', 'shutdown'] as const) test(`report retries stop at ${stop}`, async () => {
  const { config } = options();
  let reports = 0;
  const controller = new AbortController();
  config.dispatch.fail = async () => { reports++; if (stop === 'shutdown') controller.abort(); throw new Error('offline'); };
  const claim = task();
  claim.leaseUntil = new Date(Date.now() + 1500).toISOString();
  await executeTask(claim, config, controller.signal);
  assert.ok(reports >= 1);
  if (stop === 'shutdown') assert.equal(reports, 1);
});
