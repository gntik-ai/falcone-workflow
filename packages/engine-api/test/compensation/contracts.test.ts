import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

type Schema = {
  type?: string;
  enum?: string[];
  const?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  "x-apiVersion"?: string;
  "x-append-only"?: boolean;
};
type Document = {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Schema> };
};
// Emitted under dist/test/compensation; source contracts stay at the package root.
const packageRoot = new URL("../../../", import.meta.url);
const documents = ["runs", "history"].map((name) =>
  JSON.parse(readFileSync(new URL(`openapi/${name}.yaml`, packageRoot), "utf8")) as Document,
);
const [runs, history] = documents as [Document, Document];
const marker = "compensation-placeholder";
const statuses = ["failed", "compensating", "compensated", "compensation-failed"];
const events = {
  CompensationScheduled: "compensation-scheduled",
  CompensationAttemptStarted: "compensation-attempt-started",
  CompensationCompleted: "compensation-completed",
  CompensationFailed: "compensation-failed",
  CompensationManualIntervention: "compensation-manual-intervention",
};
function* walk(value: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(value)) for (const child of value) yield* walk(child);
  else if (value !== null && typeof value === "object") {
    yield value as Record<string, unknown>;
    for (const child of Object.values(value)) yield* walk(child);
  }
}
function checkReferences(doc: Document) {
  assert.match(doc.openapi, /^3\./);
  for (const node of walk(doc)) {
    if (typeof node.$ref !== "string") continue;
    assert.ok(node.$ref.startsWith("#/"), `Unsupported reference ${node.$ref}`);
    let target: unknown = doc;
    for (const token of node.$ref.slice(2).split("/")) {
      assert.ok(target !== null && typeof target === "object", `Unresolved ${node.$ref}`);
      target = (target as Record<string, unknown>)[token.replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    assert.notEqual(target, undefined, `Unresolved ${node.$ref}`);
  }
}
function checkScope(doc: Document) {
  for (const [name, schema] of Object.entries(doc.components.schemas)) {
    // Generic run failure is also a base outcome; only compensation-specific
    // values identify an opt-in compensation schema.
    const hasStatus = [...walk(schema)].some((node) =>
      Array.isArray(node.enum) && node.enum.some((value) => statuses.filter((status) => status !== "failed").includes(String(value))),
    );
    if (hasStatus) assert.equal(schema["x-apiVersion"], marker, name);
  }
}
test("JSON-compatible OpenAPI documents resolve every reference and reject unresolved refs", () => {
  for (const doc of documents) checkReferences(doc);
  const fixture = structuredClone(runs);
  Object.assign(fixture.components.schemas, { Broken: { $ref: "#/components/schemas/Missing" } });
  assert.throws(() => checkReferences(fixture), /Unresolved/);
});
test("run and occurrence compensation statuses contain exactly the four distinct values", () => {
  for (const name of ["CompensationRunStatus", "CompensationOccurrenceStatus"]) {
    const schema = runs.components.schemas[name]!;
    assert.equal(schema.type, "string");
    assert.deepEqual([...(schema.enum ?? [])].sort(), [...statuses].sort());
    assert.equal(new Set(schema.enum).size, 4);
  }
});
test("compensation status enums require the opt-in apiVersion marker", () => {
  for (const doc of documents) checkScope(doc);
  const fixture = structuredClone(runs);
  delete fixture.components.schemas.CompensationRunStatus!["x-apiVersion"];
  assert.throws(() => checkScope(fixture), /CompensationRunStatus/);
  fixture.components.schemas.LegacyStatus = { type: "string", enum: ["compensated"] };
  delete fixture.components.schemas.CompensationRunStatus;
  assert.throws(() => checkScope(fixture), /LegacyStatus/);
});
test("compensation events require occurrence, attempt and stable sequence and are append-only", () => {
  for (const [name, type] of Object.entries(events)) {
    const schema = history.components.schemas[name]!;
    assert.equal(schema["x-apiVersion"], marker);
    assert.equal(schema["x-append-only"], true);
    assert.equal(schema.properties?.type?.const, type);
    for (const field of ["originalOccurrenceId", "attempt", "sequence", "tenant", "workspace", "runId", "apiVersion"]) {
      assert.ok(schema.required?.includes(field), `${name}.${field}`);
      assert.ok(schema.properties?.[field]);
    }
    assert.equal(schema.properties?.apiVersion?.const, marker);
  }
  for (const node of walk(history.paths)) {
    for (const method of ["put", "patch", "delete", "update"]) assert.ok(!(method in node), method);
  }
});
test("failure and manual intervention cannot overwrite the original occurrence status", () => {
  for (const name of ["CompensationFailed", "CompensationManualIntervention"]) {
    const schema = history.components.schemas[name]!;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(Object.keys(schema.properties!).sort(), [
      "apiVersion", "type", "tenant", "workspace", "runId", "originalOccurrenceId", "attempt", "sequence",
    ].sort());
  }
});
