// Test installation adapter. All executable engine/worker code is imported from
// built programs; installation keys travel over IPC, never through fixture files.
import { createPrivateKey, sign } from 'node:crypto';
import { runtimePool, startAlphaEngineHost, type ConnectionSettings } from '@falcone-workflow/engine';
import { createAlphaWorkerBootstrap } from './bootstrap.js';
import { createServiceCredentialVerifier } from './alpha-host.js';
import { main as workerMain } from './main.js';
const entry = import.meta.resolve('@falcone-workflow/engine');
const { startTimerLoop } = await import(new URL('./graph/timers.js', entry).href) as typeof import('../../engine/dist/graph/timers.js');
const { validFixtures } = await import(new URL('./config/fixtures.js', entry).href) as typeof import('../../engine/dist/config/fixtures.js');
export interface Installation {
  role: 'engine' | 'worker'; settings: ConnectionSettings; publicKey: string; privateKey: string;
  scope: { tenantId: string; workspaceId: string }; engineOrigin: string; falconeOrigin: string;
}
let installation: Installation;
export const identity = (publicKey: string, caller: string) => ({ issuer: 'restart-test', audience: 'engine', caller, keyId: 'test-key', verificationKey: publicKey });
export function token(c: Installation, caller: string): string {
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'test-key' })}.${encode({ iss: 'restart-test', aud: 'engine', sub: caller, ...c.scope, actorSubject: 'test', iat: now, nbf: now, exp: now + 60 })}`;
  return `${input}.${sign(null, Buffer.from(input), createPrivateKey(c.privateKey)).toString('base64url')}`;
}
export async function configure() {
  return createAlphaWorkerBootstrap({ scope: installation.scope, engineOrigin: installation.engineOrigin,
    falconeOrigin: installation.falconeOrigin, invokeRoute: { schemaVersion: 1, invokeRouteSecret: { name: 'invoke', key: 'token' } },
    dispatchCredential: async () => token(installation, 'worker'), readSecret: async () => token(installation, 'service'),
    verifyServiceCredential: createServiceCredentialVerifier({ issuer: 'restart-test', audience: 'engine', keyId: 'test-key', verificationKey: installation.publicKey }), timeoutMs: 120_000 });
}
// Do not attach this handler when the parent imports the types/token helper.
if (process.send) process.once('message', async (c: Installation) => {
  installation = c;
  try {
    if (c.role === 'engine') {
      const pool = runtimePool(c.settings); pool.on('error', () => {});
      const { server } = startAlphaEngineHost(pool, { workerIdentity: identity(c.publicKey, 'worker'), facadeIdentity: identity(c.publicKey, 'facade'),
        workerScope: c.scope, invokeRouteSecret: { name: 'invoke', key: 'token' }, valid: () => true },
      { env: { ...validFixtures.engine, FW_METRICS_PORT: '0', FW_DB_RUNTIME_USER: c.settings.user, FW_DB_RUNTIME_PASSWORD: c.settings.password }, listen: false });
      startTimerLoop(pool, code => console.error(code));
      server.listen(0, '127.0.0.1', () => process.send?.({ port: (server.address() as { port: number }).port }));
    } else {
      process.send?.({ ready: true });
      await workerMain({ FW_ALPHA_FUNCTIONS_INVOKE: 'true', FW_WORKER_BOOTSTRAP_MODULE: new URL(import.meta.url).pathname });
    }
  } catch { console.error('TEST_INSTALLATION_FAILED'); process.exit(1); }
});
