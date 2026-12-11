import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { Ajv2020 } from "ajv/dist/2020.js";

const contract = parse(readFileSync(new URL("../../../openapi/operations.yaml", import.meta.url), "utf8"));
const ids = ["pauseRun", "resumeRun", "retryNodeOccurrence", "skipNode", "setRunVariables", "rerunFromNode", "previewRepairSideEffects", "acknowledgeReconciliation", "resolveIncident"];
const operations = Object.entries(contract.paths)
  .filter(([path]) => path.startsWith("/operator/runs/{runId}/"))
  .map(([, path]) => (path as any).post);
const ajv = new Ajv2020({ strict: true });
// Translate OpenAPI component pointers to JSON Schema definitions for Ajv.
const definitions = JSON.parse(JSON.stringify(contract.components.schemas).replaceAll("#/components/schemas/", "#/$defs/"));
ajv.addSchema({ $id: "urn:falcone:repair", $defs: definitions });
function schema(op: string, response = false, status = "200") {
  const operation = operations.find((item) => item.operationId === op);
  assert.ok(operation, op);
  const result = (response ? operation.responses[status] : operation.requestBody).content["application/json"].schema;
  assert.match(result.$ref, /^#\/components\/schemas\/[^/]+$/);
  assert.ok(contract.components.schemas[result.$ref.split("/").at(-1)]);
  return ajv.compile({ $ref: `urn:falcone:repair${result.$ref.replace("#/components/schemas/", "#/$defs/")}` });
}
const common = { tenantId: "tenant", workspaceId: "workspace", actor: "operator", reason: "Repair incident", expectedRevision: 0 };
const fixtures: Record<string, Record<string, unknown>> = {
  pauseRun: common,
  resumeRun: common,
  retryNodeOccurrence: { ...common, nodeOccurrenceId: "failed-occurrence" },
  skipNode: { ...common, nodeId: "node", output: null },
  setRunVariables: { ...common, variables: { answer: 42 } },
  rerunFromNode: { ...common, nodeId: "node", versionSelection: { mode: "original" } },
  previewRepairSideEffects: { tenantId: "tenant", workspaceId: "workspace", runId: "run", operation: "retryNodeOccurrence", expectedRevision: 0 },
  acknowledgeReconciliation: { ...common, incidentId: "incident" },
  resolveIncident: { ...common, incidentId: "incident" },
};
function missing(op: string, field: string, response = false, fixture = fixtures[op]!) {
  const value = { ...fixture };
  delete value[field];
  assert.equal(schema(op, response)(value), false, `${op} must require ${field}`);
}
test("repair contract parses as OpenAPI 3.1 and declares exactly the nine repair operations", () => {
  assert.match(contract.openapi, /^3\.1\.\d+$/);
  assert.deepEqual(operations.map((op) => op.operationId).sort(), [...ids].sort());
  for (const id of ids) {
    schema(id);
    schema(id, true);
    assert.equal(operations.find((op) => op.operationId === id).requestBody.required, true);
  }
});
for (const id of ids.filter((id) => id !== "previewRepairSideEffects")) {
  test(`${id} requires scoped identity, reason and revision and forbids unknown fields`, () => {
    const validate = schema(id);
    assert.equal(validate(fixtures[id]), true, JSON.stringify(validate.errors));
    for (const field of Object.keys(common)) missing(id, field);
    for (const patch of [{ reason: "" }, { reason: "   " }, { expectedRevision: -1 }, { expectedRevision: 0.5 }, { extra: true }]) {
      assert.equal(validate({ ...fixtures[id], ...patch }), false);
    }
  });
}
test("repair-specific required inputs and variable content are validated", () => {
  missing("retryNodeOccurrence", "nodeOccurrenceId");
  missing("skipNode", "nodeId");
  missing("skipNode", "output");
  assert.equal(schema("setRunVariables")({ ...fixtures.setRunVariables, variables: {} }), false);
});
test("rerun selects a pinned compatible version and reports lineage", () => {
  missing("rerunFromNode", "versionSelection");
  const validate = schema("rerunFromNode");
  assert.equal(validate({ ...fixtures.rerunFromNode, versionSelection: { mode: "explicit" } }), false);
  assert.equal(validate({ ...fixtures.rerunFromNode, versionSelection: { mode: "explicit", workflowVersion: "v2" } }), true);
  assert.equal(validate({ ...fixtures.rerunFromNode, versionSelection: { mode: "other" } }), false);
  const error = schema("rerunFromNode", true, "422");
  assert.equal(error({ code: "incompatible-workflow-version" }), true);
  assert.equal(error({ code: "other" }), false);
  const lineage = { newRunId: "new", sourceRunId: "source", sourceNodeId: "node", pinnedWorkflowVersion: "v1" };
  assert.equal(schema("rerunFromNode", true)(lineage), true);
  for (const field of Object.keys(lineage)) missing("rerunFromNode", field, true, lineage);
});
test("preview requires scope, run, operation and revision and classifies connector occurrences", () => {
  assert.equal(schema("previewRepairSideEffects")(fixtures.previewRepairSideEffects), true);
  for (const field of ["tenantId", "workspaceId", "runId", "operation", "expectedRevision"]) missing("previewRepairSideEffects", field);
  const validate = schema("previewRepairSideEffects", true);
  const item = { nodeOccurrenceId: "occurrence", connectorId: "connector", idempotencyClass: "idempotent-by-key" };
  for (const idempotencyClass of ["idempotent-by-key", "reconcilable", "non-idempotent"]) {
    assert.equal(validate({ items: [{ ...item, idempotencyClass }] }), true);
  }
  assert.equal(validate({ items: [{ ...item, idempotencyClass: "unknown" }] }), false);
  for (const field of Object.keys(item)) {
    const incomplete: Record<string, unknown> = { ...item };
    delete incomplete[field];
    assert.equal(validate({ items: [incomplete] }), false);
  }
});
