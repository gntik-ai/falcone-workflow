import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withNamespace, type NamespaceApi } from './harness.js';
function stub(denied = false, foreign = false) {
  const calls: string[] = [];
  const api: NamespaceApi = {
    async createNamespace(n) { calls.push(`create namespace ${n}`); if (denied) throw Error(); },
    async deleteNamespace(n) { calls.push(`delete namespace ${n}`); },
    async createObject(n,name,run) { calls.push(`create ${n} ${name} falcone.test/run=${run}`); },
    async objectRun() { return foreign ? 'other' : 'run'; },
    async deleteObject() { calls.push('delete object'); }
  }; return {api,calls};
}
for (const fails of [false,true]) test(`create namespace cleanup failure=${fails}`, async () => {
  const {api,calls} = stub();
  await withNamespace(api,{},async () => { if (fails) throw Error('work'); },'run').catch(e => { if (!fails) throw e; });
  assert.equal(calls[0], 'create namespace fw-test-run');
  assert.equal(calls.at(-1), 'delete namespace fw-test-run');
});
test('denied create makes no later calls', async () => {
  const {api,calls} = stub(true); await assert.rejects(withNamespace(api,{},async()=>{},'run'), /FW_TEST_NAMESPACE_MODE/); assert.equal(calls.length,1);
});
test('shared owns only labelled objects', async () => {
  for (const foreign of [false,true]) {
    const {api,calls} = stub(false,foreign);
    await withNamespace(api,{FW_TEST_NAMESPACE_MODE:'shared',FW_TEST_NAMESPACE:'in-falcone-staging'},async()=>{},'run');
    assert.equal(calls.some(c=>c.includes('namespace')),false);
    assert.match(calls[0]!, /fw-test-run falcone.test\/run=run/);
    assert.equal(calls.includes('delete object'),!foreign);
  }
});
test('missing shared namespace fails', async()=> { await assert.rejects(withNamespace(stub().api,{FW_TEST_NAMESPACE_MODE:'shared'},async()=>{}), /FW_TEST_NAMESPACE/); });
test('invalid namespace settings fail before any API call', async()=> {
  for (const env of [
    { FW_TEST_NAMESPACE_MODE: 'invalid' },
    { FW_TEST_NAMESPACE_MODE: 'shared', FW_TEST_NAMESPACE: 'family-rentals-prod' },
  ]) {
    const {api,calls} = stub();
    await assert.rejects(withNamespace(api,env,async()=>{},'run'), /FW_TEST_NAMESPACE/);
    assert.deepEqual(calls, []);
  }
});
test('shared failure cleans up its own object without namespace mutations', async()=> {
  const {api,calls} = stub();
  await assert.rejects(withNamespace(api,{FW_TEST_NAMESPACE_MODE:'shared',FW_TEST_NAMESPACE:'in-falcone-staging'},async()=>{throw Error('work');},'run'), /work/);
  assert.equal(calls.at(-1),'delete object');
  assert.equal(calls.some(c=>c.includes('namespace')),false);
});
test('kubeconfig tokenFile uses file authentication without reading credentials', async()=> {
  const { KubeConfig } = await import('@kubernetes/client-node');
  const { loadTokenFileReferences } = await import('./harness.js');
  const config = new KubeConfig();
  const text = 'users:\n- name: test\n  user:\n    tokenFile: credentials\n';
  config.loadFromString(text);
  loadTokenFileReferences(config,text,'/config/kubeconfig');
  assert.equal(config.getUsers()[0]?.token,undefined);
  assert.equal(config.getUsers()[0]?.authProvider.config.tokenFile,'/config/credentials');
});
