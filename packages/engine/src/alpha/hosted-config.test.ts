import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAlphaEngineConfig } from './host.js';

test('config loader permits the optional hosted identity and refuses unknown entries', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fw-hosted-config-'));
  const path = join(directory, 'config.json');
  // Shape-only fixtures contain no credentials or key material. Bootstrap
  // separately validates the identity values before any listener starts.
  const base = { facadeIdentity: {}, workerIdentity: {}, workerScope: {}, invokeRouteSecret: {} };
  try {
    for (const config of [base, { ...base, hostedWorkerIdentity: {} }]) {
      writeFileSync(path, JSON.stringify(config));
      assert.deepEqual(readAlphaEngineConfig(path), config);
      writeFileSync(path, JSON.stringify({ ...config, unknown: {} }));
      assert.throws(() => readAlphaEngineConfig(path), /ALPHA_CONFIG_INVALID/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
