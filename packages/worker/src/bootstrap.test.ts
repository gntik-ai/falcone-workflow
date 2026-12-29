import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { AuthorizationFailure, createAlphaWorkerBootstrap } from './index.js';

test('a sub-flow child is authorized by the engine decision, not by its place in the lineage', async () => {
  let status = 'resolved';
  const server = createServer((request, response) => {
    request.resume();
    response.end(JSON.stringify(status === 'resolved'
      ? { status, binding: { tenantId: 't', workspaceId: 'w', runId: 'child', reference: 'authority' } }
      : { status, reason: 'execution_authority_denied' }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    // Shaped like a signed credential; no key or signer is involved.
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signed = `${part({ alg: 'EdDSA' })}.${part({ exp: Math.floor(Date.now() / 1000) + 60 })}.synthetic`;
    let reads = 0;
    const reference = { name: 'invoke', key: 'token' };
    const options = createAlphaWorkerBootstrap({ scope: { tenantId: 't', workspaceId: 'w' }, engineOrigin: `http://127.0.0.1:${address.port}`,
      falconeOrigin: 'http://127.0.0.1:1', invokeRoute: { schemaVersion: 1, invokeRouteSecret: reference },
      async dispatchCredential() { return signed; }, async readSecret() { reads++; return signed; }, async verifyServiceCredential() { return true; } });
    const lineage = { tenantId: 't', workspaceId: 'w', runId: 'child', rootRunId: 'root', operationId: 'o', attemptId: 'a', fencingToken: '1', authorityReference: 'authority' };
    assert.equal(await options.resolveCredential(reference, lineage), signed);
    status = 'denied';
    await assert.rejects(options.resolveCredential(reference, lineage), AuthorizationFailure);
    assert.equal(reads, 1);
  } finally { server.close(); server.closeAllConnections(); }
});
