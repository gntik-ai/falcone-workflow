// Render check for the NON-PRODUCTION alpha manifest set (deploy/alpha/manifests).
// Substitutes install-time values, refuses unsafe input, and verifies the Pod Security
// "restricted" fields of every rendered pod. It never reads, takes or prints a secret value.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';

export const ALPHA_LABEL = 'workflow.falcone.io/alpha';
export const ALPHA_NOTICE = 'NON-PRODUCTION ALPHA: not for production use';
export const OFF_LIMITS_EXACT = ['family-rentals-prod', 'default', 'kube-system', 'kube-public', 'kube-node-lease'];
export const OFF_LIMITS_PREFIX = ['musematic', 'llmwiki', 'kube-'];

/** Install-time values. Secrets and ConfigMaps are named, never carried. */
export const VALUE_FLAGS = {
  namespace: 'NAMESPACE', engineImage: 'ENGINE_IMAGE', workerImage: 'WORKER_IMAGE',
  runtimeDbSecret: 'RUNTIME_DB_SECRET', migrationDbSecret: 'MIGRATION_DB_SECRET',
  engineConfigmap: 'ENGINE_CONFIGMAP', workerConfigmap: 'WORKER_CONFIGMAP',
  workerSigningSecret: 'WORKER_SIGNING_SECRET', workerSigningSecretKey: 'WORKER_SIGNING_SECRET_KEY',
  invokeSecret: 'INVOKE_SECRET', invokeSecretKey: 'INVOKE_SECRET_KEY',
  facadeNamespace: 'FACADE_NAMESPACE', facadePodName: 'FACADE_POD_NAME',
  falconeNamespace: 'FALCONE_NAMESPACE', falconePodName: 'FALCONE_POD_NAME', falconePort: 'FALCONE_PORT',
  databaseCidr: 'DATABASE_CIDR', databasePort: 'DATABASE_PORT',
} as const;
export type RenderValues = { [K in keyof typeof VALUE_FLAGS]?: string };
export class RenderError extends Error { constructor(message: string) { super(message); this.name = 'RenderError'; } }

const dnsLabel = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const dnsName = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/;
const digestImage = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;
const keyName = /^[A-Za-z0-9._-]{1,253}$/;
const cidr = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$|^[0-9a-f:]+\/\d{1,3}$/i;

export function isOffLimitsNamespace(ns: string): boolean {
  return OFF_LIMITS_EXACT.includes(ns) || OFF_LIMITS_PREFIX.some(p => ns.startsWith(p));
}
function validateValues(values: RenderValues): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [flag, token] of Object.entries(VALUE_FLAGS)) {
    const v = values[flag as keyof RenderValues];
    if (v === undefined || v === '') throw new RenderError(`missing value: ${flag}`);
    out[token] = v;
  }
  const ns = out.NAMESPACE!;
  if (!dnsLabel.test(ns)) throw new RenderError('namespace is not a valid DNS label');
  if (isOffLimitsNamespace(ns)) throw new RenderError('namespace is off limits for this project');
  for (const flag of ['engineImage', 'workerImage'] as const)
    if (!digestImage.test(values[flag]!)) throw new RenderError(`${flag} must be an image reference by sha256 digest, never a tag`);
  for (const flag of ['runtimeDbSecret', 'migrationDbSecret', 'engineConfigmap', 'workerConfigmap', 'workerSigningSecret', 'invokeSecret'] as const)
    if (!dnsName.test(values[flag]!)) throw new RenderError(`${flag} is not a valid object name`);
  for (const flag of ['workerSigningSecretKey', 'invokeSecretKey'] as const)
    if (!keyName.test(values[flag]!)) throw new RenderError(`${flag} is not a valid key`);
  for (const flag of ['facadeNamespace', 'falconeNamespace'] as const)
    if (!dnsLabel.test(values[flag]!)) throw new RenderError(`${flag} is not a valid namespace name`);
  for (const flag of ['facadePodName', 'falconePodName'] as const)
    if (!dnsName.test(values[flag]!)) throw new RenderError(`${flag} is not a valid label value`);
  for (const flag of ['falconePort', 'databasePort'] as const) {
    const n = Number(values[flag]);
    if (!/^\d+$/.test(values[flag]!) || n < 1 || n > 65535) throw new RenderError(`${flag} is not a port`);
  }
  if (!cidr.test(values.databaseCidr!)) throw new RenderError('databaseCidr is not a CIDR');
  return out;
}
type Obj = Record<string, any>;
const podSpecs = (o: Obj): Obj[] => o.kind === 'Pod' ? [o.spec] : o.spec?.template?.spec ? [o.spec.template.spec] : [];

/** Throws on the first violation. Exported so tests can mutate objects. */
export function checkObjects(objects: readonly Obj[], namespace: string): void {
  if (!objects.length) throw new RenderError('no objects rendered');
  for (const o of objects) {
    const serialized = JSON.stringify(o);
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(serialized))
      throw new RenderError('manifest must not carry key material or assertions');
    const id = `${o.kind}/${o.metadata?.name}`;
    if (o.metadata?.namespace !== namespace) throw new RenderError(`${id}: namespace must be ${namespace}`);
    if (o.kind === 'Secret') throw new RenderError(`${id}: the manifest set must not carry a Secret`);
    if (o.metadata?.labels?.[ALPHA_LABEL] !== 'true') throw new RenderError(`${id}: missing alpha label`);
    if (o.metadata?.annotations?.['workflow.falcone.io/notice'] !== ALPHA_NOTICE) throw new RenderError(`${id}: missing non-production notice`);
    if (['Deployment', 'StatefulSet'].includes(o.kind) && o.spec.replicas !== 1) throw new RenderError(`${id}: alpha runs a single replica`);
    for (const spec of podSpecs(o)) {
      if (spec.hostNetwork || spec.hostPID || spec.hostIPC || spec.volumes?.some((v: Obj) => v.hostPath)) throw new RenderError(`${id}: host access is not allowed`);
      if (spec.securityContext?.runAsNonRoot !== true || spec.securityContext?.seccompProfile?.type !== 'RuntimeDefault') throw new RenderError(`${id}: pod must be non-root with RuntimeDefault seccomp`);
      if (spec.automountServiceAccountToken !== false) throw new RenderError(`${id}: service account token must not be mounted`);
      for (const v of spec.volumes ?? []) if (!v.secret && !v.configMap && !v.emptyDir) throw new RenderError(`${id}: volume type not allowed by restricted`);
      for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
        const sc = c.securityContext ?? {};
        if (sc.allowPrivilegeEscalation !== false || sc.readOnlyRootFilesystem !== true || sc.runAsNonRoot !== true || sc.privileged ||
          sc.runAsUser === 0 || JSON.stringify(sc.capabilities?.drop) !== '["ALL"]' || sc.capabilities?.add?.length) throw new RenderError(`${id}/${c.name}: container is not restricted`);
        if (!digestImage.test(c.image ?? '')) throw new RenderError(`${id}/${c.name}: image must be by digest`);
        for (const e of c.env ?? []) if (e.value !== undefined && /PASSWORD|TOKEN|SECRET|CREDENTIAL|PRIVATE|_URL$/i.test(e.name) && !/_FILE$/.test(e.name)) throw new RenderError(`${id}/${c.name}: ${e.name} must come from a Secret reference`);
      }
    }
  }
}
export function render(values: RenderValues, manifestDir = defaultManifestDir()): { yaml: string; objects: Obj[] } {
  const tokens = validateValues(values);
  const files = readdirSync(manifestDir).filter(f => f.endsWith('.yaml')).sort();
  const documents: string[] = [];
  const objects: Obj[] = [];
  for (const file of files) {
    const text = readFileSync(join(manifestDir, file), 'utf8').replace(/@@([A-Z_]+)@@/g, (_m, name: string) => {
      const value = tokens[name]; if (value === undefined) throw new RenderError(`unknown token ${name} in ${file}`); return value;
    });
    if (/@@/.test(text)) throw new RenderError(`unreplaced token in ${file}`);
    if (!/^# NOTICE: NON-PRODUCTION ALPHA/.test(text)) throw new RenderError(`${file}: missing non-production notice header`);
    documents.push(text.trimEnd());
    for (const doc of yaml.loadAll(text)) if (doc) objects.push(doc as Obj);
  }
  checkObjects(objects, tokens.NAMESPACE!);
  return { yaml: documents.join('\n---\n') + '\n', objects };
}
export function defaultManifestDir(): string {
  // dist/alpha, dist/test-build/src/alpha and the image all sit below a directory holding deploy/alpha/manifests.
  let dir = fileURLToPath(new URL('.', import.meta.url));
  for (let i = 0; i < 8; i++, dir = join(dir, '..')) if (existsSync(join(dir, 'deploy/alpha/manifests'))) return join(dir, 'deploy/alpha/manifests');
  throw new RenderError('manifest directory not found');
}

export function parseArgs(argv: readonly string[]): { values: RenderValues; manifests?: string } {
  const values: Record<string, string> = {}; let manifests: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!, value = argv[i + 1];
    if (!flag.startsWith('--') || value === undefined) throw new RenderError(`bad argument ${flag}`);
    const key = flag.slice(2).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    if (key === 'manifests') manifests = value;
    else if (key in VALUE_FLAGS) values[key] = value;
    else throw new RenderError(`unknown flag ${flag}`);
  }
  return { values, ...(manifests ? { manifests } : {}) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { const { values, manifests } = parseArgs(process.argv.slice(2)); process.stdout.write(render(values, manifests).yaml); }
  catch (error) { console.error(error instanceof RenderError ? `render refused: ${error.message}` : 'render failed'); process.exitCode = 1; }
}
