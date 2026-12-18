import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngineApi, type runtimePool } from '@falcone-workflow/engine';

test('worker routes require worker service identity; public routes refuse workers', async () => {
  const scope = { tenantId: 'tenant', workspaceId: 'workspace', actorSubject: 'identity' };
  // No database operation is authorized by any request in this test.
  const pool = {} as ReturnType<typeof runtimePool>;
  const api = createEngineApi(pool, {
    authenticate: async () => scope,
    valid: () => true,
    tasks: {
      alpha: false,
      authenticateWorker: async (identity: string) => identity === 'worker' ? scope : undefined,
      credentialForRun: async () => { throw new Error('must not resolve'); },
    },
  });
  for (const path of ['/worker/claim', '/worker/begin', '/worker/complete', '/worker/fail']) {
    assert.equal((await api({ method: 'POST', path }, 'ordinary')).status, 401);
    assert.equal((await api({ method: 'POST', path }, 'worker')).status, 409);
  }
  for (const path of ['/definitions', '/runs']) {
    assert.equal((await api({ method: 'POST', path }, 'worker')).status, 401);
  }
});
