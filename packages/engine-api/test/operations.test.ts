import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

type Schema = {
  $ref?: string;
  type?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  allOf?: Schema[];
  enum?: string[];
  minItems?: number;
  minProperties?: number;
  additionalProperties?: Schema;
};
type Operation = {
  operationId: string;
  requestBody: { required: boolean; content: { "application/json": { schema: Schema } } };
  responses: { "200": { content: { "application/json": { schema: Schema } } } };
};
type Contract = {
  openapi: string;
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
};
const contract = parse(readFileSync(new URL("../../openapi/operations.yaml", import.meta.url), "utf8")) as Contract;
const reasons = [
  "UNMAPPED_ACTIVE_TASK", "UNMAPPED_TIMER", "UNMAPPED_APPROVAL",
  "NODE_TYPE_CHANGED", "SCOPE_CHANGED", "STALE_REVISION",
  "TARGET_NOT_PUBLISHED_SAME_FLOW", "RUN_NOT_WAITING_OR_RUNNING", "NOT_NATIVE_RUN",
];
const operations = (doc: Contract) => Object.entries(doc.paths).filter(([path]) => path.startsWith("/operator/migrations/")).flatMap(([, methods]) => Object.values(methods));
function resolve(doc: Contract, schema: Schema): Schema {
  if (schema.$ref) {
    assert.match(schema.$ref, /^#\/components\/schemas\//);
    const target = doc.components.schemas[schema.$ref.split("/").at(-1)!];
    assert.ok(target, `Missing reference ${schema.$ref}`);
    return resolve(doc, target);
  }
  if (schema.allOf) {
    const parts = schema.allOf.map((part) => resolve(doc, part));
    return {
      required: parts.flatMap((part) => part.required ?? []),
      properties: Object.assign({}, ...parts.map((part) => part.properties ?? {})),
    };
  }
  return schema;
}
function requires(schema: Schema, names: string[]) {
  for (const name of names) assert.ok(schema.required?.includes(name), `Missing required field ${name}`);
}
function checkRequests(doc: Contract) {
  for (const operation of operations(doc)) {
    assert.equal(operation.requestBody.required, true);
    const request = resolve(doc, operation.requestBody.content["application/json"].schema);
    requires(request, ["runIds", "targetDefinitionVersion", "mapping", "actor", "reason", "expectedRevisions"]);
    assert.equal(request.properties?.runIds?.minItems, 1);
    assert.equal(request.properties?.expectedRevisions?.type, "object");
    assert.equal(request.properties?.expectedRevisions?.additionalProperties?.type, "integer");
    const mapping = request.properties?.mapping;
    assert.equal(mapping?.type, "array");
    assert.ok(mapping.items);
    requires(resolve(doc, mapping.items), ["sourceOccurrence", "targetNodeId"]);
  }
}
function checkRejections(doc: Contract) {
  for (const operation of operations(doc)) {
    const response = resolve(doc, operation.responses["200"].content["application/json"].schema);
    assert.equal(response.type, "array");
    assert.ok(response.items);
    const result = resolve(doc, response.items);
    const rejections = result.properties?.rejections;
    assert.equal(rejections?.type, "array");
    assert.ok(rejections.items);
    const rejection = resolve(doc, rejections.items);
    requires(rejection, ["reason"]);
    assert.ok(rejection.properties?.reason);
    assert.deepEqual([...(resolve(doc, rejection.properties.reason).enum ?? [])].sort(), [...reasons].sort());
  }
}

test("operator contract parses as OpenAPI 3.1 with exactly one dry-run and apply operation", () => {
  assert.match(contract.openapi, /^3\.1\.\d+$/);
  assert.deepEqual(operations(contract).map((op) => op.operationId).sort(), ["migrateRunsApply", "migrateRunsDryRun"]);
});
test("migration requests require selection, mapping, actor, reason and expected revisions", () => {
  checkRequests(contract);
});
test("per-run migration results require mapped occurrences and rejections with apply outcome", () => {
  for (const operation of operations(contract)) {
    const response = resolve(contract, operation.responses["200"].content["application/json"].schema);
    assert.ok(response.items);
    const result = resolve(contract, response.items);
    requires(result, ["runId", "mappedOccurrences", "rejections"]);
    assert.equal(result.properties?.mappedOccurrences?.type, "array");
    assert.ok(result.properties?.mappedOccurrences?.items);
    requires(resolve(contract, result.properties.mappedOccurrences.items), ["sourceOccurrence", "targetNodeId"]);
    if (operation.operationId === "migrateRunsApply") {
      requires(result, ["outcome"]);
      assert.deepEqual([...(result.properties?.outcome?.enum ?? [])].sort(), ["applied", "rejected"]);
    }
  }
});
test("migration rejection reasons contain exactly the nine supported reasons", () => {
  checkRejections(contract);
});
test("contract checks detect missing actor and UNMAPPED_TIMER in mutated copies", () => {
  const missingActor = structuredClone(contract);
  const request = resolve(missingActor, operations(missingActor)[0]!.requestBody.content["application/json"].schema);
  request.required = request.required!.filter((field) => field !== "actor");
  assert.throws(() => checkRequests(missingActor), /Missing required field actor/);
  const missingTimer = structuredClone(contract);
  missingTimer.components.schemas.RejectionReason!.enum = reasons.filter((reason) => reason !== "UNMAPPED_TIMER");
  assert.throws(() => checkRejections(missingTimer), /UNMAPPED_TIMER/);
});
