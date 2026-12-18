// Opt-in fw-test install test: FW_ALPHA_INSTALL_TEST=1. Server-side dry run only: nothing is persisted.
// create mode: a dedicated fw-test-* namespace labelled Pod Security "restricted" is created and deleted.
// shared mode: no namespace is created or deleted; the dry run targets FW_TEST_NAMESPACE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { render, type RenderValues } from './render.js';

const kubectl = (args: string[], input?: string) => spawnSync('kubectl', args, { encoding: 'utf8', ...(input === undefined ? {} : { input }) });
const reason = process.env.FW_ALPHA_INSTALL_TEST !== '1' ? 'set FW_ALPHA_INSTALL_TEST=1 and KUBECONFIG to run the alpha install test'
  : kubectl(['version', '--client']).error ? 'kubectl is not available' : undefined;

test('alpha manifests pass a server-side dry run (restricted Pod Security in create mode)', { skip: reason }, async () => {
  const mode = process.env.FW_TEST_NAMESPACE_MODE ?? 'create';
  const id = randomBytes(4).toString('hex');
  const namespace = mode === 'shared' ? process.env.FW_TEST_NAMESPACE : `fw-test-alpha-${id}`;
  assert(namespace, 'FW_TEST_NAMESPACE is required in shared mode');
  const d = 'c'.repeat(64);
  const values: RenderValues = { namespace, engineImage: `registry.invalid/engine@sha256:${d}`, workerImage: `registry.invalid/worker@sha256:${d}`,
    runtimeDbSecret: 'db-runtime', migrationDbSecret: 'db-migration', engineConfigmap: 'engine-config', workerConfigmap: 'worker-config',
    workerSigningSecret: 'dispatch', workerSigningSecretKey: 'credential', invokeSecret: 'invoke', invokeSecretKey: 'credential',
    facadeNamespace: 'falcone', facadePodName: 'facade', falconeNamespace: 'falcone', falconePodName: 'gateway', falconePort: '8080',
    databaseCidr: '10.0.0.5/32', databasePort: '5432' };
  const manifest = render(values).yaml;
  let created = false;
  try {
    if (mode !== 'shared') {
      const ns = kubectl(['create', 'namespace', namespace]);
      assert.equal(ns.status, 0, 'namespace creation denied: set FW_TEST_NAMESPACE_MODE=shared and FW_TEST_NAMESPACE to use an existing namespace');
      created = true;
      assert.equal(kubectl(['label', 'namespace', namespace, 'pod-security.kubernetes.io/enforce=restricted', 'falcone.test/run=' + id]).status, 0);
    }
    const result = kubectl(['create', '--dry-run=server', '-n', namespace, '-f', '-'], manifest);
    assert.equal(result.status, 0, result.stderr);
    assert(!/violate|forbidden/i.test(result.stderr), result.stderr);
  } finally {
    if (created) kubectl(['delete', 'namespace', namespace, '--wait=false']);
  }
});
