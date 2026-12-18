import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, checkObjects, parseArgs, RenderError, type RenderValues } from './render.js';

const digest = (c: string) => `registry.invalid/falcone/engine@sha256:${c.repeat(64)}`;
const good: RenderValues = {
  namespace: 'fw-alpha-test', engineImage: digest('a'), workerImage: digest('b').replace('engine', 'worker'),
  runtimeDbSecret: 'fw-db-runtime', migrationDbSecret: 'fw-db-migration', engineConfigmap: 'fw-engine-config', workerConfigmap: 'fw-worker-config',
  workerSigningSecret: 'fw-dispatch', workerSigningSecretKey: 'credential', invokeSecret: 'fw-invoke', invokeSecretKey: 'credential',
  facadeNamespace: 'falcone', facadePodName: 'falcone-facade', falconeNamespace: 'falcone', falconePodName: 'falcone-gateway', falconePort: '8080',
  databaseCidr: '10.0.0.5/32', databasePort: '5432',
};
const refused = (values: RenderValues, message: RegExp) => assert.throws(() => render(values), (e: unknown) => e instanceof RenderError && message.test(e.message));

test('a complete install renders digest-pinned, labelled, noticed objects without Secrets', () => {
  const { yaml, objects } = render(good);
  assert(objects.every(o => o.metadata.namespace === 'fw-alpha-test'));
  assert(objects.every(o => o.kind !== 'Secret'));
  assert.match(yaml, /NON-PRODUCTION ALPHA/);
  assert.equal(objects.filter(o => o.kind === 'NetworkPolicy').length, 5);
  assert(!/@@/.test(yaml));
});
test('render fails for an image given by tag, missing or off-limits namespace', () => {
  refused({ ...good, engineImage: 'registry.invalid/engine:latest' }, /digest/);
  refused({ ...good, workerImage: 'registry.invalid/worker:1.0@sha256:abc' }, /digest/);
  const { namespace: _omit, ...withoutNamespace } = good;
  refused(withoutNamespace, /missing value: namespace/);
  refused({ ...good, namespace: '' }, /missing value: namespace/);
  for (const ns of ['family-rentals-prod', 'musematic', 'musematic-prod', 'llmwiki-x', 'default', 'kube-system']) refused({ ...good, namespace: ns }, /off limits/);
  refused({ ...good, namespace: 'Not_Valid' }, /DNS label/);
});
test('the rendered pods meet Pod Security restricted and cannot be loosened unnoticed', () => {
  const { objects } = render(good);
  const pods = objects.filter(o => o.spec?.template?.spec);
  assert.equal(pods.length, 3);
  for (const o of pods) {
    const mutations: ((o: any) => void)[] = [
      o => { o.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem = false; },
      o => { delete o.spec.template.spec.containers[0].securityContext.capabilities; },
      o => { o.spec.template.spec.containers[0].securityContext.privileged = true; },
      o => { o.spec.template.spec.securityContext.runAsNonRoot = false; },
      o => { o.spec.template.spec.hostNetwork = true; },
      o => { o.spec.template.spec.containers[0].image = 'x:latest'; },
      o => { o.spec.template.spec.containers[0].env.push({ name: 'DB_PASSWORD', value: 'literal' }); },
      o => { o.metadata.namespace = 'other'; },
      o => { delete o.metadata.annotations; },
    ];
    for (const mutate of mutations) {
      const copy = structuredClone(objects); const target = copy.find(c => c.metadata.name === o.metadata.name && c.kind === o.kind)!;
      mutate(target);
      assert.throws(() => checkObjects(copy, 'fw-alpha-test'), RenderError);
    }
  }
  assert.throws(() => checkObjects([...objects, { apiVersion: 'v1', kind: 'Secret', metadata: { name: 's', namespace: 'fw-alpha-test', labels: { 'workflow.falcone.io/alpha': 'true' }, annotations: { 'workflow.falcone.io/notice': 'NON-PRODUCTION ALPHA: not for production use' } } }], 'fw-alpha-test'), /Secret/);
});
test('network policies admit only the facade and worker to the engine and limit worker egress', () => {
  const { objects } = render(good);
  const policy = (name: string) => objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name === name)!;
  const ingress = policy('fw-alpha-engine-ingress').spec.ingress;
  assert.equal(ingress.length, 1);
  assert.equal(ingress[0].from.length, 2);
  assert.equal(ingress[0].from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'], 'falcone');
  assert.equal(ingress[0].from[1].podSelector.matchLabels['workflow.falcone.io/role'], 'worker');
  const egress = policy('fw-alpha-worker-egress').spec.egress;
  assert.equal(egress.length, 3); // engine, Falcone, DNS
  assert(egress.every((e: any) => e.to.length === 1 && !e.to[0].ipBlock));
  assert.deepEqual(policy('fw-alpha-default-deny').spec.policyTypes, ['Ingress', 'Egress']);
});
test('argument parsing rejects unknown flags', () => {
  assert.throws(() => parseArgs(['--bogus', 'x']), RenderError);
  assert.equal(parseArgs(['--namespace', 'x', '--engine-image', 'y']).values.engineImage, 'y');
});

test('render refuses key material and pre-signed assertions in arbitrary fields', () => {
  for (const value of ['-----BEGIN PRIVATE KEY-----', 'abcdefghijk.abcdefghijk.abcdefghijk']) {
    const { objects } = render(good);
    objects[0]!.data = { unexpected: value };
    assert.throws(() => checkObjects(objects, 'fw-alpha-test'), /key material or assertions/);
  }
});
