import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCon02AdditionsMatrix, con02AdditionsMatrix } from "../src/matrix/con-02-additions.js";
import { loadRunsMatrix } from "../src/matrix/runs.js";

const matrix = loadCon02AdditionsMatrix(new URL("../../fixtures/con-02-additions/", import.meta.url));
const inventory = loadRunsMatrix(new URL("../../fixtures/runs/", import.meta.url));
type Entry = typeof matrix.entries[number];
const fixture = (e: Entry): Record<string, any> => e.fixture as Record<string, any>;

// Validator for the deliberately small JSON Schema subset used by these artifacts.
// Reject unknown keywords so an unsupported constraint cannot silently pass replay.
function validate(schema: any, value: any): void {
  assert.ok(schema && typeof schema === "object" && Object.keys(schema).length > 0);
  for (const key of Object.keys(schema)) assert.ok(["type", "required", "properties", "additionalProperties", "const", "enum", "minLength", "minimum", "pattern"].includes(key), key);
  if (Object.hasOwn(schema, "const")) assert.deepEqual(value, schema.const);
  if (schema.enum) assert.ok(schema.enum.includes(value));
  if (schema.type === "null") assert.equal(value, null);
  if (schema.type === "string") {
    assert.equal(typeof value, "string");
    if (schema.minLength) assert.ok(value.length >= schema.minLength);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern));
  }
  if (schema.type === "integer") {
    assert.ok(Number.isInteger(value));
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum);
  }
  if (schema.type === "object") {
    assert.ok(value && typeof value === "object" && !Array.isArray(value));
    for (const key of schema.required ?? []) assert.ok(Object.hasOwn(value, key), key);
    for (const [key, child] of Object.entries(value)) {
      if (schema.properties?.[key]) validate(schema.properties[key], child);
      else assert.notEqual(schema.additionalProperties, false, key);
    }
  }
}
const required = ["method", "route", "requestSchema", "responseSchemas", "statusCodes", "errorEnvelope", "examples", "extends", "implementingStory", "inventorySource", "deviations"];
function check(entries: Entry[]) {
  con02AdditionsMatrix(entries);
  assert.deepEqual(entries.map(e => e.id).sort(), ["backend-unavailable", "business-id", "cancel", "idempotency", "retry", "terminate"].map(id => `con-02.${id}.v1`).sort());
  for (const entry of entries) {
    const f = structuredClone(fixture(entry));
    for (const key of ["requestSchema", "responseSchemas", "errorEnvelope"]) if (f[key]) f[key] = JSON.parse(f[key]);
    for (const key of required) assert.ok(f[key] && Object.keys(Object(f[key])).length, `${entry.id}: ${key}`);
    assert.equal(entry.classification, "intentionally versioned");
    assert.equal(f.normative, true);
    assert.equal(f.matrixVersion, "1");
    assert.equal(f.implementingStory, "CON-02");
    assert.equal(f.implementingRepository, "gntik-ai/falcone");
    assert.equal(f.method, "POST");
    for (const id of f.extends) {
      const source = inventory.entries.find(e => e.id === id);
      assert.ok(source, `${entry.id}: inventoried behavior ${id}`);
      assert.deepEqual(entry.evidence, source.evidence.kind === "repository" && source.id !== "runs.child-on-parent-cancel" ? source.evidence : inventory.entries.find(e => e.id === "runs.start")!.evidence);
    }
    const start = fixture(inventory.entries.find(e => e.id === "runs.start")!);
    const source = inventory.entries.find(e => e.id === f.inventorySource);
    assert.ok(source && f.extends.includes(source.id), `${entry.id}: inventorySource`);
    const inherited = fixture(source);
    // Existing-run requests accept the legacy cancellation identifier convention.
    const identifierSource = f.requestSchema.properties.path.properties.executionId
      ? fixture(inventory.entries.find(e => e.id === "runs.cancel")!) : inherited;
    assert.deepEqual(f.identifierFormat, identifierSource.identifierFormat);
    assert.equal(f.route, entry.id === "con-02.terminate.v1"
      ? inherited.route.replace("/cancellations", "/terminations") : inherited.route);
    assert.deepEqual(f.deviations.omittedRequiredFields, []);
    assert.deepEqual(f.deviations.successStatusCodes, entry.id === "con-02.retry.v1" ? [202] : []);
    for (const [status, schema] of Object.entries(f.responseSchemas) as [string, any][]) {
      if (Number(status) >= 300) continue;
      assert.ok(inherited.statusCodes.success.includes(Number(status))
        || f.deviations.successStatusCodes.includes(Number(status))
        || entry.id === "con-02.business-id.v1" && status === "200");
      for (const field of inherited.responseSchema.required) {
        assert.ok(schema.required.includes(field) && schema.properties[field],
          `${entry.id}: inherited response field ${field}`);
      }
    }
    // Translate the inventory's schema notation to JSON Schema without changing its envelope.
    const observed = start.errorEnvelope;
    const envelope = { type: observed.type, required: observed.required, properties: Object.fromEntries(Object.entries(observed.properties).map(([k, v]) => [k, { type: v }])) };
    assert.deepEqual(f.errorEnvelope.required, observed.required);
    assert.deepEqual(f.statusCodes.map(String).sort(), Object.keys(f.responseSchemas).sort());
    for (const status of f.statusCodes) {
      assert.ok(f.examples.some((p: any) => p.response.status === status), `${entry.id}: example for ${status}`);
      if (status >= 400) {
        const properties = f.responseSchemas[status].properties;
        assert.ok(properties.code.const && typeof properties.code.const === "string");
        const example = { code: properties.code.const, message: "Example error" };
        validate(f.errorEnvelope, example);
        validate(envelope, example);
      }
    }
    for (const pair of f.examples) {
      validate(f.requestSchema, pair.request);
      for (const parameter of f.route.matchAll(/\{([^}]+)\}/g)) assert.ok(pair.request.path[parameter[1]!]);
      assert.ok(f.statusCodes.includes(pair.response.status));
      validate(f.responseSchemas[pair.response.status], pair.response.parameters);
      if (pair.response.status >= 400) {
        validate(f.errorEnvelope, pair.response.parameters);
        validate(envelope, pair.response.parameters);
      }
    }
  }
}

test("CON-02 normative examples replay against their schemas and pinned inventory", () => check(matrix.entries));
test("every required artifact and source/story link is mandatory", () => {
  for (const entry of matrix.entries) for (const key of required) {
    const entries = structuredClone(matrix.entries);
    delete fixture(entries.find(e => e.id === entry.id)!)[key];
    assert.throws(() => check(entries), new RegExp(`${entry.id}: ${key}`));
  }
  for (const key of ["extends", "implementingStory"]) {
    const entries = structuredClone(matrix.entries);
    fixture(entries[0]!)[key] = key === "extends" ? ["runs.nonexistent"] : "CON-99";
    assert.throws(() => check(entries));
  }
});
test("invalid requests, responses and envelopes fail replay", () => {
  for (const entry of matrix.entries) for (const target of ["request", "response"]) {
    const entries = structuredClone(matrix.entries);
    const pair = fixture(entries.find(e => e.id === entry.id)!).examples[0];
    if (target === "request") delete pair.request.path.workspaceId;
    else pair.response.parameters = { code: 123 };
    assert.throws(() => check(entries));
  }
});
test("business-ID examples cover every closed-state reuse decision", () => {
  const f = fixture(matrix.entries.find(e => e.id === "con-02.business-id.v1")!);
  for (const state of ["Running", "Completed", "Failed", "Cancelled", "Terminated"]) {
    for (const policy of ["allow", "allow-if-failed", "reject"]) {
      const pair = f.examples.find((p: any) => p.preconditions?.existingStatus === state && p.request.parameters.reuseAfterClose === policy && p.request.parameters.conflictPolicy === "fail");
      assert.ok(pair, `${state}: ${policy}`);
      const allowed = state !== "Running" && (policy === "allow" || policy === "allow-if-failed" && state === "Failed");
      assert.equal(pair.response.status, allowed ? 201 : 409);
    }
  }
});
test("control operations acknowledge acceptance separately from completion", () => {
  for (const operation of ["cancel", "terminate", "retry"] as const) {
    const f = fixture(matrix.entries.find(e => e.id === `con-02.${operation}.v1`)!);
    const pair = f.examples.find((p: any) => p.response.status === 202);
    assert.equal(pair.response.parameters.accepted, true);
    assert.equal(pair.response.parameters.terminalOutcome, null);
    assert.equal(pair.response.parameters.status, { cancel: "Cancelling", terminate: "Terminating", retry: "Running" }[operation]);
    if (operation === "terminate") assert.ok(JSON.parse(f.requestSchema).properties.parameters.required.includes("reason"));
    if (operation === "retry") assert.equal(pair.response.parameters.retriedFrom, pair.request.path.executionId);
  }
});


test("inherited response fields and declared status departures cannot silently drift", () => {
  for (const entry of matrix.entries) {
    const schemas = JSON.parse(fixture(entry).responseSchemas);
    for (const [status, schema] of Object.entries(schemas) as [string, any][]) {
      if (Number(status) >= 300) continue;
      const source = fixture(inventory.entries.find(e => e.id === fixture(entry).inventorySource)!);
      for (const field of source.responseSchema.required) {
        const entries = structuredClone(matrix.entries);
        const f = fixture(entries.find(e => e.id === entry.id)!);
        const changed = JSON.parse(f.responseSchemas);
        changed[status].required = schema.required.filter((key: string) => key !== field);
        f.responseSchemas = JSON.stringify(changed);
        assert.throws(() => check(entries), /inherited response field/);
      }
    }
  }
  const entries = structuredClone(matrix.entries);
  fixture(entries.find(e => e.id === "con-02.retry.v1")!).deviations.successStatusCodes = [];
  assert.throws(() => check(entries));
});
