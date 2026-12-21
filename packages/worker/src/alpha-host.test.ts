import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServiceCredentialVerifier, main, parseWorkerConfig, loadWorkerAssertionSigner } from './alpha-host.js';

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
const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
for (const [algorithm, pair] of [['EdDSA', { publicKey, privateKey }], ['RS256', rsaPair]] as const) {
  const verificationKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pinnedTrust = { ...trust, verificationKey };
  const claims = { iss: 'falcone', aud: 'functions', exp: 1300, nbf: 1000 };
  const signed = (changes = {}, header = { alg: algorithm as string, kid: 'k1' }) => {
    const input = `${enc(header)}.${enc({ ...claims, ...changes })}`;
    return `${input}.${sign(algorithm === 'RS256' ? 'RSA-SHA256' : null, Buffer.from(input), pair.privateKey).toString('base64url')}`;
  };
  test(`service credential ${algorithm} accepts pinned key and validates claims`, async () => {
    const verify = createServiceCredentialVerifier(pinnedTrust, () => 1000000);
    assert.equal(await verify(signed()), true);
    assert.equal(await verify(signed({ aud: ['other', 'functions'] })), true);
    for (const changes of [{ exp: 1000 }, { iss: 'other' }, { aud: 'other' }, { aud: ['other'] },
      { nbf: 1006 }, { exp: undefined }]) {
      assert.equal(await verify(signed(changes)), false);
    }
    assert.equal(await verify(signed({}, { alg: algorithm, kid: 'other' })), false);
  });
  test(`service credential ${algorithm} refuses algorithm confusion`, async () => {
    const verify = createServiceCredentialVerifier(pinnedTrust, () => 1000000);
    for (const alg of ['EdDSA', 'RS256', 'RS384', 'RS512', 'ES256', 'none'].filter(alg => alg !== algorithm)) {
      assert.equal(await verify(signed({}, { alg, kid: 'k1' })), false);
    }
    const input = `${enc({ alg: 'HS256', kid: 'k1' })}.${enc(claims)}`;
    const hmac = createHmac('sha256', verificationKey).update(input).digest('base64url');
    assert.equal(await verify(`${input}.${hmac}`), false);
  });
}

test('worker configuration refuses 1024-bit RSA SPKI and accepts 2048-bit RSA SPKI', () => {
  const config = { scope: { tenantId: 't', workspaceId: 'w' }, engineOrigin: '', falconeOrigin: '',
    invokeRoute: {}, workerIdentity: {}, serviceCredentialTrust: trust };
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
  for (const [key, accepted] of [[weak, false], [rsaPair.publicKey, true]] as const) {
    const raw = JSON.stringify({ ...config, serviceCredentialTrust: { ...trust,
      verificationKey: key.export({ type: 'spki', format: 'pem' }).toString() } });
    if (accepted) assert.doesNotThrow(() => parseWorkerConfig(raw));
    else assert.throws(() => parseWorkerConfig(raw), /ALPHA_CONFIG_INVALID/);
  }
});

test('worker host refuses to start without its switch or files, and starts ready with them', async () => {
  await assert.rejects(main({}), /ALPHA_DISABLED/);
  await assert.rejects(main({ FW_ALPHA_FUNCTIONS_INVOKE: 'true' }), /ALPHA_CONFIG_REQUIRED/);
  assert.throws(() => parseWorkerConfig('{}'), /ALPHA_CONFIG_INVALID/);
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-'));
  try {
    const config = join(dir, 'worker.json'), dispatch = join(dir, 'dispatch'), invoke = join(dir, 'invoke');
    await writeFile(config, JSON.stringify({ scope: { tenantId: 't', workspaceId: 'w' }, engineOrigin: 'http://127.0.0.1:9', falconeOrigin: 'http://127.0.0.1:9',
      invokeRoute: { schemaVersion: 1, invokeRouteSecret: { name: 'invoke', key: 'credential' } }, serviceCredentialTrust: trust, workerIdentity: { issuer: 'installation', audience: 'engine', caller: 'worker', keyId: 'k1', actorSubject: 'worker' } }));
    await writeFile(invoke, 'unused');
    const env = { FW_ALPHA_FUNCTIONS_INVOKE: 'true', FW_HEALTH_PORT: '0', FWA_WORKER_CONFIG_FILE: config, FWA_WORKER_SIGNING_KEY_FILE: dispatch, FWA_INVOKE_SECRET_FILE: invoke };
    await assert.rejects(main(env), /ALPHA_WORKER_KEY_INVALID/);
    await assert.rejects(main({ ...env, FWA_WORKER_SIGNING_KEY_FILE: undefined }), /ALPHA_CONFIG_REQUIRED/);
    const started = await main(env, async () => privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    try {
      await new Promise(r => started.server.listening ? r(null) : started.server.once('listening', r));
      const address = started.server.address() as { port: number };
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/readyz`)).status, 200);
    } finally { started.stop(); await started.done; }

  } finally { await rm(dir, { recursive: true }); }
});

test('host signer renews assertions by clock and matches the unchanged engine verifier', async () => {
  const { createAlphaIdentityVerifier } = await import('@falcone-workflow/engine');
  const identity = { issuer: 'installation', audience: 'engine', caller: 'worker', keyId: 'k1', actorSubject: 'worker' };
  const config = { scope: { tenantId: 't', workspaceId: 'w' }, engineOrigin: '', falconeOrigin: '', invokeRoute: {}, serviceCredentialTrust: trust, workerIdentity: identity };
  let now = 1000000, reads = 0;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const signer = await loadWorkerAssertionSigner(config, '/mounted/key', () => now, async () => { reads++; return key; });
  const { actorSubject: _actor, ...verification } = identity;
  const verifier = createAlphaIdentityVerifier({ ...verification, verificationKey: publicKey });
  const request = (token: string) => ({ rawHeaders: ['Authorization', `Bearer ${token}`] });
  const first = await signer();
  assert.deepEqual(verifier(request(first), now / 1000), { ...config.scope, actorSubject: 'worker' });
  now += 120000;
  assert.equal(verifier(request(first), now / 1000), undefined);
  assert.ok(verifier(request(await signer()), now / 1000));
  assert.equal(reads, 1);
  for (const changes of [{ keyId: 'other' }, { verificationKey: generateKeyPairSync('ed25519').publicKey }]) {
    assert.equal(createAlphaIdentityVerifier({ ...verification, verificationKey: publicKey, ...changes })(request(await signer()), now / 1000), undefined);
  }
  const [header, payload] = (await signer()).split('.');
  const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
  const input = `${header}.${enc({ ...claims, exp: claims.iat + 61 })}`;
  assert.equal(verifier(request(`${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`), now / 1000), undefined);
  for (const path of [undefined, 'relative', '/missing']) await assert.rejects(loadWorkerAssertionSigner(config, path), /^Error: ALPHA_WORKER_KEY_INVALID$/);
  await assert.rejects(loadWorkerAssertionSigner(config, '/key', Date.now, async () => 'sensitive-invalid-key'), /^Error: ALPHA_WORKER_KEY_INVALID$/);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  await assert.rejects(loadWorkerAssertionSigner(config, '/key', Date.now, async () => rsa), /^Error: ALPHA_WORKER_KEY_INVALID$/);
});
