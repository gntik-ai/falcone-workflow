import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

// Parsed contract checks intentionally walk references and every request location.
const contract = parse(readFileSync(new URL("../../openapi/runs.yaml", import.meta.url), "utf8"));
function checkScope(doc: typeof contract) {
  const seen = new Set<object>();
  function walk(value: any): void {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (value.$ref) {
      let target = doc;
      for (const token of value.$ref.slice(2).split("/")) target = target[token.replace(/~1/g, "/").replace(/~0/g, "~")];
      assert.ok(target, `Missing ${value.$ref}`);
      walk(target);
    }
    for (const name of [...Object.keys(value.properties ?? {}), ...(value.name ? [value.name] : [])]) {
      assert.doesNotMatch(name, /tenant|workspace|actor/i);
    }
    for (const child of Object.values(value)) walk(child);
  }
  for (const path of Object.values(doc.paths) as any[]) {
    walk(path.parameters);
    for (const method of ["post", "get"]) {
      const op = path[method];
      if (op) { walk(op.parameters); walk(op.requestBody); }
    }
  }
}
function checkStart(doc: typeof contract) {
  const start = doc.paths['/runs'].post;
  assert.equal(start.requestBody.required, true);
  assert.equal(start.requestBody.content['application/json'].schema.$ref, '#/components/schemas/StartRunRequest');
  const request = doc.components.schemas.StartRunRequest;
  assert.deepEqual([...request.required].sort(), ['idempotencyKey', 'flowRef', 'definitionVersion', 'compiledPlanHash'].sort());
  for (const field of request.required) assert.ok(request.properties[field]);
  assert.equal(request.additionalProperties, false);
  assert.deepEqual(Object.values(start.responses).map((r: any) => r['x-start-variant']).sort(), ['acknowledged', 'idempotent_replay', 'idempotency_conflict', 'retryable_unavailable', 'unknown_plan_or_unsupported_version'].sort());
  assert.deepEqual(doc.components.schemas.StartRejection.properties.reason.enum, ['unknown_plan', 'unsupported_version', 'invalid_input', 'start_expired']);
  assert.deepEqual(start.responses['201']['x-commit-boundary'], {
    database: 'PostgreSQL', transaction: 'single', beforeAcknowledgement: true,
    records: ['run', 'pinned_plan', 'first_ready_work', 'audit_event', 'idempotency_record'],
  });
}
test('start and get exclude caller-supplied tenant, workspace and actor everywhere in requests', () => {
  checkScope(contract);
  for (const field of ['tenantId', 'workspace', 'actor']) {
    const copy = structuredClone(contract);
    copy.components.schemas.StartRunRequest.properties[field] = { type: 'string' };
    assert.throws(() => checkScope(copy));
    const header = structuredClone(contract);
    header.paths['/runs/{runId}'].get.parameters.push({ name: field, in: 'header', schema: { type: 'string' } });
    assert.throws(() => checkScope(header));
  }
});
test('start requires all pinned request fields, five response variants and the atomic commit boundary', () => {
  checkStart(contract);
  for (const status of Object.keys(contract.paths['/runs'].post.responses)) {
    const copy = structuredClone(contract);
    delete copy.paths['/runs'].post.responses[status];
    assert.throws(() => checkStart(copy));
  }
  for (const record of contract.paths['/runs'].post.responses['201']['x-commit-boundary'].records) {
    const copy = structuredClone(contract);
    copy.paths['/runs'].post.responses['201']['x-commit-boundary'].records = copy.paths['/runs'].post.responses['201']['x-commit-boundary'].records.filter((r: string) => r !== record);
    assert.throws(() => checkStart(copy));
  }
  for (const field of contract.components.schemas.StartRunRequest.required) {
    const copy = structuredClone(contract);
    copy.components.schemas.StartRunRequest.required = copy.components.schemas.StartRunRequest.required.filter((f: string) => f !== field);
    assert.throws(() => checkStart(copy));
  }
});
test('get takes a required run ID and separates acceptance from terminal outcome', () => {
  assert.deepEqual(contract.paths['/runs/{runId}'].get.parameters, [{ name: 'runId', in: 'path', required: true, schema: { type: 'string', minLength: 1 } }]);
  const view = contract.components.schemas.RunView;
  assert.ok(view.required.includes('acceptance'));
  assert.ok(view.required.includes('terminalOutcome'));
  assert.deepEqual(view.properties.acceptance.enum, ['accepted']);
});

test('beta input is optional JSON data and invalid input names its field', () => {
  const request = contract.components.schemas.StartRunRequest;
  assert.equal(request.required.includes('input'), false);
  assert.deepEqual(request.properties.input, { type: 'object', additionalProperties: {} });
  assert.deepEqual(contract.components.schemas.StartRejection.properties.field, { type: 'string', minLength: 1 });
});
