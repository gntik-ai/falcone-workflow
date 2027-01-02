import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type pg from 'pg';
import { createAlphaIdentityVerifier, createAlphaEngineApi } from '../index.js';

// Synthetic material remains in memory, exclusively in this test compilation.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const config = { issuer: 'test-issuer', audience: 'test-engine', caller: 'test-facade', keyId: 'test-key', verificationKey: publicKey };
const now = Math.floor(Date.now() / 1000);
const claims = { iss: config.issuer, aud: config.audience, sub: config.caller, tenantId: 'tenant', workspaceId: 'workspace', actorSubject: 'actor', iat: now, nbf: now, exp: now + 60 };
const header = { alg: 'EdDSA', typ: 'JWT', kid: config.keyId };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(c: unknown = claims, h: unknown = header, key = privateKey) {
  return rawToken(JSON.stringify(c), JSON.stringify(h), key);
}
function rawToken(c: string, h = JSON.stringify(header), key = privateKey) {
  const data = `${Buffer.from(h).toString('base64url')}.${Buffer.from(c).toString('base64url')}`;
  return `Bearer ${data}.${sign(null, Buffer.from(data), key).toString('base64url')}`;
}
const context = (value?: string, extra: string[] = []) => ({ rawHeaders: [...(value === undefined ? [] : ['Authorization', value]), ...extra] }) as IncomingMessage;
const verify = createAlphaIdentityVerifier(config);

test('actual verifier returns only signed scope and exact timing boundaries', () => {
  assert.deepEqual(verify(context(token()), now), { tenantId: 'tenant', workspaceId: 'workspace', actorSubject: 'actor' });
  assert.ok(verify(context(token()), now - 5));
  assert.equal(verify(context(token()), now - 5.001), undefined);
  assert.ok(verify(context(token()), now + 64.999));
  assert.equal(verify(context(token()), now + 65), undefined);
  assert.ok(verify(context(token({ ...claims, exp: now + 1 })), now));
});

const invalid: (string | undefined)[] = [undefined, '', 'Bearer bad', token(claims, { ...header, alg: 'none' }),
  token(claims, { ...header, alg: 'HS256' }), token(claims, { ...header, kid: 'other' }),
  token(claims, { ...header, jwk: {} }), token({ ...claims, aud: [config.audience] }),
  token({ ...claims, extra: true }), token({ ...claims, exp: now - 5, iat: now - 65, nbf: now - 65 }),
  token({ ...claims, exp: now + 61 }), token({ ...claims, exp: now }), token({ ...claims, nbf: now + 1 }),
  token({ ...claims, iat: now + 600, nbf: now + 600, exp: now + 660 }), token({ ...claims, iat: now + 0.1 }),
  token(claims, header, generateKeyPairSync('ed25519').privateKey),
  rawToken(JSON.stringify(claims).replace('"tenantId":"tenant"', '"tenantId":"other","tenantId":"tenant"')),
  rawToken(JSON.stringify(claims), '{"alg":"none","alg":"EdDSA","typ":"JWT","kid":"test-key"}')];
for (const name of Object.keys(claims)) {
  const c: Record<string, unknown> = { ...claims }; delete c[name]; invalid.push(token(c));
}
for (const name of ['iss', 'aud', 'sub', 'tenantId', 'workspaceId', 'actorSubject']) {
  invalid.push(token({ ...claims, [name]: '' }), token({ ...claims, [name]: '  ' }));
}
for (const name of ['iss', 'aud', 'sub']) invalid.push(token({ ...claims, [name]: 'wrong' }));
const parts = token().split('.'); parts[1] = encode({ ...claims, tenantId: 'altered' }); invalid.push(parts.join('.'));
invalid.push(token() + '=', token().replace('Bearer ', 'bearer '));

test('all assertion refusals happen before any handler validation or store access', async () => {
  let calls = 0;
  const pool = { connect: async () => { calls++; throw new Error('Unexpected SQL'); } } as unknown as pg.Pool;
  const api = createAlphaEngineApi(pool, { identity: config, valid: () => { calls++; return true; } });
  for (const carrier of invalid) {
    assert.equal(verify(context(carrier), now), undefined);
    for (const request of [{ method: 'POST', path: '/definitions', body: {} }, { method: 'POST', path: '/runs', body: {} }, { method: 'POST', path: '/messages', body: {} }, { method: 'GET', path: '/runs/run' }]) {
      assert.equal((await api(request, context(carrier))).status, 401);
    }
  }
  assert.equal((await api({ method: 'GET', path: '/runs/run' }, context(token(), ['authorization', token()]))).status, 401);
  assert.equal(calls, 0);
});

test('configuration fails closed and cannot select private or non Ed25519 keys', () => {
  for (const c of [undefined, { ...config, issuer: '' }, { ...config, verificationKey: privateKey },
    { ...config, verificationKey: 'invalid' }, { ...config, verificationKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey }]) {
    assert.equal(createAlphaIdentityVerifier(c)(context(token()), now), undefined);
  }
});

test('adapter rejects alternate scope carriers, denies unspecified operations, propagates signed SQL scope', async () => {
  const queries: { sql: string; values: unknown[] }[] = [];
  const pool = { connect: async () => Object.assign(new EventEmitter(), { query: async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values }); return { rows: [] };
  }, release() {} }) } as unknown as pg.Pool;
  const api = createAlphaEngineApi(pool, { identity: config, valid: () => true });
  for (const field of ['tenantId', 'workspaceId', 'actorSubject', 'scope']) {
    assert.equal((await api({ method: 'POST', path: '/runs', body: { [field]: 'other' } }, context(token()))).status, 400);
    assert.equal((await api({ method: 'POST', path: '/messages', body: { idempotencyKey:'k',message:'m',key:'k',payload:null,[field]:'other' } }, context(token()))).status,400);
  }
  assert.equal((await api({ method: 'GET', path: '/runs/id' }, context(token(), ['x-tenant-id', 'other']))).status, 400);
  for (const path of ['/worker/tasks', '/runs/id/terminate', '/unknown']) {
    assert.equal((await api({ method: 'POST', path }, context(token()))).status, 404);
  }
  assert.equal(queries.length, 0);
  assert.equal((await api({ method: 'GET', path: '/runs/id' }, context(token()))).status, 404);
  assert.deepEqual(queries[1]!.values, ['tenant', 'workspace']);
  assert.deepEqual(queries[2]!.values, ['tenant', 'workspace', 'id']);
});

test('exported HTTP bootstrap authenticates before JSON parsing with no configuration bypass', async () => {
  const { createServer } = await import('node:http');
  const { createAlphaEngineHttpHandler } = await import('../index.js');
  let calls = 0;
  const pool = { connect: async () => { calls++; throw new Error('Unexpected SQL'); } } as unknown as pg.Pool;
  for (const identity of [undefined, config]) {
    const server = createServer(createAlphaEngineHttpHandler(pool, { ...(identity ? { identity } : {}), valid: () => { calls++; return true; } }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as import('node:net').AddressInfo;
      const result = await fetch(`http://127.0.0.1:${address.port}/runs`, { method: 'POST', body: 'invalid JSON' });
      assert.equal(result.status, 401);
      assert.deepEqual(await result.json(), { reason: 'identity_required' });
      if (!identity) {
        const signed = await fetch(`http://127.0.0.1:${address.port}/runs/id`, { headers: { authorization: token() } });
        assert.equal(signed.status, 401);
      }
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }
  assert.equal(calls, 0);
});
