import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServiceCredentialVerifier, main, parseWorkerConfig } from './alpha-host.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const trust = { issuer: 'falcone', audience: 'functions', keyId: 'k1', verificationKey: pem };
const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const token = (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'EdDSA', kid: 'k1' }) => {
  const input = `${enc(header)}.${enc(claims)}`; return `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
};
const exp = Math.floor(Date.now() / 1000) + 300;

test('service credential verifier checks signature, key id, issuer, audience and expiry', async () => {
  const verify = createServiceCredentialVerifier(trust);
  assert.equal(await verify(token({ iss: 'falcone', aud: 'functions', exp })), true);
  assert.equal(await verify(token({ iss: 'falcone', aud: ['x', 'functions'], exp })), true);
  for (const bad of [token({ iss: 'other', aud: 'functions', exp }), token({ iss: 'falcone', aud: 'other', exp }),
    token({ iss: 'falcone', aud: 'functions', exp: 1 }), token({ iss: 'falcone', aud: 'functions' }),
    token({ iss: 'falcone', aud: 'functions', exp }, { alg: 'EdDSA', kid: 'other' }), token({ iss: 'falcone', aud: 'functions', exp }, { alg: 'none', kid: 'k1' }),
    token({ iss: 'falcone', aud: 'functions', exp }).replace(/(\.[A-Za-z0-9_-]{10})(.)/, (_m, a: string, c: string) => a + (c === 'A' ? 'B' : 'A')), 'garbage', '']) assert.equal(await verify(bad), false);
  assert.equal(await createServiceCredentialVerifier({ ...trust, verificationKey: 'nope' })(token({ iss: 'falcone', aud: 'functions', exp })), false);
});
test('worker host refuses to start without its switch or files, and starts ready with them', async () => {
  await assert.rejects(main({}), /ALPHA_DISABLED/);
  await assert.rejects(main({ FW_ALPHA_FUNCTIONS_INVOKE: 'true' }), /ALPHA_CONFIG_REQUIRED/);
  assert.throws(() => parseWorkerConfig('{}'), /ALPHA_CONFIG_INVALID/);
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-'));
  try {
    const config = join(dir, 'worker.json'), dispatch = join(dir, 'dispatch'), invoke = join(dir, 'invoke');
    await writeFile(config, JSON.stringify({ scope: { tenantId: 't', workspaceId: 'w' }, engineOrigin: 'http://127.0.0.1:9', falconeOrigin: 'http://127.0.0.1:9',
      invokeRoute: { schemaVersion: 1, invokeRouteSecret: { name: 'invoke', key: 'credential' } }, serviceCredentialTrust: trust }));
    await writeFile(dispatch, 'unused'); await writeFile(invoke, 'unused');
    const started = await main({ FW_ALPHA_FUNCTIONS_INVOKE: 'true', FW_HEALTH_PORT: '0', FWA_WORKER_CONFIG_FILE: config, FWA_DISPATCH_CREDENTIAL_FILE: dispatch, FWA_INVOKE_SECRET_FILE: invoke });
    try {
      await new Promise(r => started.server.listening ? r(null) : started.server.once('listening', r));
      const address = started.server.address() as { port: number };
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/readyz`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/other`)).status, 404);
    } finally { started.stop(); await started.done; }
  } finally { await rm(dir, { recursive: true }); }
});
