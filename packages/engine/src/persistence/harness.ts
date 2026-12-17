import { KubeConfig, CoreV1Api, type V1ConfigMap } from '@kubernetes/client-node';
import { readFileSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { load } from 'js-yaml';
import { randomUUID } from 'node:crypto';
export interface NamespaceApi {
  createNamespace(name: string): Promise<void>;
  deleteNamespace(name: string): Promise<void>;
  createObject(namespace: string, name: string, run: string): Promise<void>;
  objectRun(namespace: string, name: string): Promise<string | undefined>;
  deleteObject(namespace: string, name: string): Promise<void>;
}
/** client-node omits kubeconfig's standard user.tokenFile field. */
export function loadTokenFileReferences(config: KubeConfig, text: string, filename: string): void {
  const raw = load(text) as { users?: { name: string; user?: { tokenFile?: string } }[] };
  for (const entry of raw.users ?? []) {
    const index = config.getUsers().findIndex(user => user.name === entry.name);
    const user = config.getUsers()[index];
    if (user && entry.user?.tokenFile && !user.token && !user.exec && !user.authProvider) {
      config.getUsers()[index] = { ...user, authProvider: { name: 'tokenFile', config: { tokenFile: resolve(dirname(filename), entry.user.tokenFile) } } };
    }
  }
}
export function clusterApi(): NamespaceApi {
  const config = new KubeConfig(); config.loadFromDefault();
  for (const filename of process.env.KUBECONFIG?.split(delimiter) ?? []) {
    loadTokenFileReferences(config, readFileSync(filename, 'utf8'), filename);
  }
  const api = config.makeApiClient(CoreV1Api);
  return {
    async createNamespace(name) { await api.createNamespace({body:{metadata:{name}}}); },
    async deleteNamespace(name) { await api.deleteNamespace({name}); },
    async createObject(namespace, name, run) { await api.createNamespacedConfigMap({namespace, body:{metadata:{name, labels:{'falcone.test/run':run}}} as V1ConfigMap}); },
    async objectRun(namespace, name) { return (await api.readNamespacedConfigMap({namespace,name})).metadata?.labels?.['falcone.test/run']; },
    async deleteObject(namespace, name) { await api.deleteNamespacedConfigMap({namespace,name}); }
  };
}
export async function withNamespace<T>(api: NamespaceApi, env: NodeJS.ProcessEnv, work: () => Promise<T>, run: string = randomUUID()): Promise<T> {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(run)) throw new Error('Invalid test run id');
  const mode = env.FW_TEST_NAMESPACE_MODE ?? 'create';
  if (mode !== 'create' && mode !== 'shared') throw new Error('Invalid FW_TEST_NAMESPACE_MODE');
  const namespace = mode === 'create' ? `fw-test-${run}` : env.FW_TEST_NAMESPACE;
  if (!namespace || (mode === 'shared' && namespace !== 'in-falcone-staging' && !namespace.startsWith('fw-test-'))) throw new Error('FW_TEST_NAMESPACE must name an authorized test namespace');
  if (mode === 'create') {
    try { await api.createNamespace(namespace); }
    catch { throw new Error('Namespace creation denied; use FW_TEST_NAMESPACE_MODE=shared with FW_TEST_NAMESPACE'); }
  }
  const name = `fw-test-${run}`;
  let created = false;
  try { await api.createObject(namespace, name, run); created = true; return await work(); }
  finally {
    try { if (created && await api.objectRun(namespace, name) === run) await api.deleteObject(namespace,name); }
    finally { if (mode === 'create') await api.deleteNamespace(namespace); }
  }
}
