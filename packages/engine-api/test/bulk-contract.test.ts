import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  bulkOperations, bulkOutcomes, bulkBatchStates,
  validateCreateBulkBatchRequest as create, validateCancelBulkBatchRequest as cancel,
} from "../src/operations/bulk.js";

const valid = { operation: "pause", rateLimitPerSecond: 10, reason: "Operator request", filter: {} };

test("bulk-contract: create accepts every operation and rejects unknown operations", () => {
  for (const operation of bulkOperations) assert.equal(create({ ...valid, operation }).operation, operation);
  for (const operation of ["repair", undefined, null, 1]) assert.throws(() => create({ ...valid, operation }));
});
test("bulk-contract: create and cancel require a non-blank reason", () => {
  assert.deepEqual(cancel({ reason: "Stop batch" }), { reason: "Stop batch" });
  for (const reason of [undefined, "", " \t\n", null, 42]) {
    assert.throws(() => create({ ...valid, reason }));
    assert.throws(() => cancel({ reason }));
  }
});
test("bulk-contract: rate limit must be a positive integer", () => {
  for (const rateLimitPerSecond of [undefined, 0, -1, 0.5, NaN, Infinity, "1"]) {
    assert.throws(() => create({ ...valid, rateLimitPerSecond }));
  }
});
test("bulk-contract: scope is rejected recursively and unknown top-level fields are rejected", () => {
  for (const field of ["tenantId", "workspaceId"]) {
    assert.throws(() => create({ ...valid, [field]: "spoof" }));
    assert.throws(() => cancel({ reason: "Stop", [field]: "spoof" }));
    for (const filter of [{ [field]: "spoof" }, { nested: [{ deep: { [field]: "spoof" } }] }]) {
      assert.throws(() => create({ ...valid, filter }), /verified service context/);
      assert.throws(() => cancel({ reason: "Stop", filter }), /verified service context/);
    }
  }
  for (const field of ["actor", "extra"]) {
    assert.throws(() => create({ ...valid, [field]: "unknown" }), /Unknown field/);
    assert.throws(() => cancel({ reason: "Stop", [field]: "unknown" }), /Unknown field/);
  }
  for (const value of [null, [], "request"]) {
    assert.throws(() => create(value));
    assert.throws(() => cancel(value));
  }
  for (const filter of [undefined, null, [], "filter"]) assert.throws(() => create({ ...valid, filter }));
});

const yaml = readFileSync(new URL("../../openapi/operations.yaml", import.meta.url), "utf8");
function schema(name: string): string {
  const match = yaml.match(new RegExp(`^    ${name}:\\n([\\s\\S]*?)(?=^    \\w|$(?![\\s\\S]))`, "m"));
  assert.ok(match, `Missing schema ${name}`);
  return match[1]!;
}
function enumValues(block: string): string[] {
  const match = block.match(/enum: \[([^\]]+)\]/);
  assert.ok(match);
  return match[1]!.split(", ");
}
test("bulk-contract: OpenAPI declares batch paths, enums and required paginated audit response", () => {
  for (const [path, method] of [["/operator/batches", "post"], ["/operator/batches/{batchId}", "get"], ["/operator/batches/{batchId}/cancel", "post"]]) {
    const block = yaml.split(`  ${path}:\n`)[1]?.split(/^  \//m)[0];
    assert.ok(block);
    assert.doesNotMatch(block, /tenantId|workspaceId/);
    assert.match(block, new RegExp(`^    ${method}:`, "m"));
  }
  for (const name of ["CreateBulkBatchRequest", "CancelBulkBatchRequest", "BulkReason", "BulkOutcome", "BulkBatchState", "BulkBatch", "BulkRunOutcome"]) {
    assert.doesNotMatch(schema(name), /tenantId|workspaceId/);
  }
  assert.deepEqual(enumValues(schema("CreateBulkBatchRequest")), [...bulkOperations]);
  assert.deepEqual(enumValues(schema("BulkOutcome")), [...bulkOutcomes]);
  assert.deepEqual(enumValues(schema("BulkBatchState")), [...bulkBatchStates]);
  assert.match(yaml, /operationId: getBulkBatch[\s\S]*?\$ref: '#\/components\/schemas\/BulkBatch'/);
  const required = schema("BulkBatch").match(/required: \[([^\]]+)\]/)![1]!.split(", ");
  for (const field of ["auditRecordId", "items", "nextPageToken"]) assert.ok(required.includes(field));
  for (const name of ["CreateBulkBatchRequest", "CancelBulkBatchRequest", "BulkBatch", "BulkRunOutcome"]) {
    assert.match(schema(name), /additionalProperties: false/);
  }
});
