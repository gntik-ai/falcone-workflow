// Offline executable contract oracle. No transport, persistence or authentication.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
export const contractVersion = 'ctr-engine-definition-api/v1';
export const schema = JSON.parse(readFileSync(new URL('./schema.json', import.meta.url)));
const ajv = new Ajv({ strict: false });
ajv.addSchema(schema);
export const valid = (name, value) => ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);
export function canonical(value) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('Non-JSON value');
    return encoded;
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
export const digest = value => 'sha256:' + createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const refusal = reason => ({ reason });
export function compile(scope, request) {
  if (!valid('Scope', scope)) return refusal('identity_required');
  if (request?.definition?.apiVersion !== undefined && request.definition.apiVersion !== 'v1.0') return refusal('unsupported_version');
  if (Array.isArray(request?.definition?.sequence) && request.definition.sequence.some(n => n?.type !== 'functions.invoke')) return refusal('unsupported_node');
  if (!valid('PublishRequest', request)) return refusal('invalid_request');
  const tasks = request.definition.sequence;
  if (new Set(tasks.map(n => n.id)).size !== tasks.length || tasks[0].input.kind === 'previous_output') return refusal('invalid_sequence');
  const plan = { interpreterVersion: 'alpha-sequence-v1', nodes: tasks.map((n, i) => ({ operationId: n.id, dependencies: i ? [tasks[i - 1].id] : [], type: n.type, target: n.target, input: n.input })) };
  const identity = { contractVersion, tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: request.flowRef, definitionVersion: request.definitionVersion };
  return { ...request, definitionHash: digest({ ...identity, definition: request.definition }), compiledPlanHash: digest({ ...identity, plan }), plan };
}
// A record is oracle input, never a body supplied by a caller.
function verifyRecord(record) {
  if (!valid('Scope', record.scope) || !valid('Publication', record.publication)) throw new Error('Invalid stored publication');
  const p = record.publication;
  const recomputed = compile(record.scope, { flowRef: p.flowRef, definitionVersion: p.definitionVersion, definition: p.definition });
  if (canonical(recomputed) !== canonical(p)) throw new Error('Corrupt stored publication');
  return p;
}
const sameScope = (a, b) => a.tenantId === b.tenantId && a.workspaceId === b.workspaceId;
export function publicationOutcome(scope, request, record) {
  const next = compile(scope, request);
  if ('reason' in next) return { status: next.reason === 'identity_required' ? 401 : next.reason === 'invalid_request' ? 400 : 422, body: next };
  const prior = record && sameScope(scope, record.scope) && record.publication.flowRef === request.flowRef && record.publication.definitionVersion === request.definitionVersion ? verifyRecord(record) : undefined;
  if (prior && canonical(prior) !== canonical(next)) return { status: 409, body: refusal('immutable_version_conflict') };
  return { status: prior ? 200 : 201, body: next };
}
export function getOutcome(scope, request, record) {
  if (!valid('Scope', scope)) return { status: 401, body: refusal('identity_required') };
  if (!valid('GetRequest', request)) return { status: 400, body: refusal('invalid_request') };
  if (record && sameScope(scope, record.scope) && record.publication.flowRef === request.flowRef && record.publication.compiledPlanHash === request.compiledPlanHash) return { status: 200, body: verifyRecord(record) };
  return { status: 404, body: refusal('not_found') };
}
