import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { loadRunsMatrix, runsMatrix } from "../src/matrix/runs.js";
import { assertRedacted, INSPECTED_FALCONE_COMMIT } from "../src/loader.js";

const directory = new URL("../../fixtures/runs/", import.meta.url);
const matrix = loadRunsMatrix(directory);
const commit = "47674add95223e6ccd7f6f0dcd11106469a0a30e";
const flow = "apps/control-plane-executor/src/runtime/flow-executor.mjs";
const dsl = "apps/workflow-worker/src/workflows/DslInterpreterWorkflow.ts";
const server = "apps/control-plane-executor/src/runtime/server.mjs";
const http = "packages/internal-contracts/src/http-idempotency.mjs";
const base = "/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions";
const fresh = "^[^:]+:[^:]+:[^:]+:(?:[^:]+)$";
const existing = "^[^:]+:[^:]+:(?:[^:]+:.+|.+-workflow-.+)$";
// Independently transcribed from the pinned executor. HTTP methods/statuses are assigned
// by server.mjs, not flow-executor.mjs; retain both citations instead of inventing evidence.
const expectations = {
  start: { method: "POST", route: base, success: [201], errors: [401,404,429,500,503], pattern: fresh, lines: [909,963], httpLines: [803,804] },
  get: { method: "GET", route: `${base}/{executionId}`, success: [200], errors: [401,404,500,503], pattern: existing, lines: [1053,1089], httpLines: [813,814] },
  list: { method: "GET", route: base, success: [200], errors: [401,500,503], pattern: existing, lines: [996,1031], httpLines: [805,812] },
  cancel: { method: "POST", route: `${base}/{executionId}/cancellations`, success: [202], errors: [401,403,404,500,503], pattern: existing, lines: [1102,1117], httpLines: [815,816] },
  retry: { method: "POST", route: `${base}/{executionId}/retries`, success: [201], errors: [401,403,404,429,500,503], pattern: fresh, lines: [1119,1150], httpLines: [817,818] },
  signal: { method: "POST", route: `${base}/{executionId}/signals/{signalName}`, success: [202], errors: [401,403,404,409,422,429,500,503], pattern: existing, lines: [1152,1215], httpLines: [819,820] },
};
const duplicate = {
  sameKeySameInput: "Existing deterministic workflow ID: return existing execution with deduplicated=true; no second start.",
  sameKeyDifferentInput: "Existing deterministic workflow ID: return existing execution with deduplicated=true; input is not compared.",
};
const childOutcome = "Parent cancellation propagates to the child through CancellationScope.cancellable around awaited executeChild.";
const citation = (path: string, lines: number[]) => ({ commit, path, lines });
type Entry = ReturnType<typeof runsMatrix>["entries"][number];
function fixture(entry: Entry): Record<string, any> {
  return entry.fixture as Record<string, any>;
}
function nonempty(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0 && value.every(nonempty);
  if (value && typeof value === "object") return Object.keys(value).length > 0 && Object.values(value).every(nonempty);
  return typeof value === "number" && Number.isFinite(value);
}
const required = ["method", "route", "statusCodes", "responseSchema", "errorEnvelope", "identifierFormat", "scoping"];
function check(entries: Entry[]) {
  runsMatrix(entries); // Use the predecessor's classification/provenance schema unchanged.
  for (const [operation, expected] of Object.entries(expectations)) {
    assert.ok(entries.some(entry => fixture(entry).operation === operation), `missing operation ${operation}`);
    for (const entry of entries.filter(entry => fixture(entry).operation === operation)) {
      const f = fixture(entry);
      for (const field of required) assert.ok(nonempty(f[field]), `${entry.id}: ${field}`);
      assert.equal(f.method, expected.method, `${entry.id}: method`);
      assert.equal(f.route, expected.route, `${entry.id}: route`);
      assert.deepEqual(f.statusCodes.success, expected.success, `${entry.id}: success statuses`);
      assert.deepEqual(f.statusCodes.errors, expected.errors, `${entry.id}: error statuses`);
      assert.equal(f.identifierFormat.pattern, expected.pattern, `${entry.id}: identifier pattern`);
      assert.ok(f.citations.some((c: unknown) => JSON.stringify(c) === JSON.stringify(citation(flow, expected.lines))), `${entry.id}: executor citation`);
      assert.ok(f.citations.some((c: unknown) => JSON.stringify(c) === JSON.stringify(citation(server, expected.httpLines))), `${entry.id}: HTTP citation`);
    }
  }
  for (const entry of entries) {
    const f = fixture(entry);
    assert.equal(entry.evidence.kind, "repository", `${entry.id}: provenance`);
    assert.equal(entry.evidence.kind === "repository" && entry.evidence.commit, commit);
    const path = f.operation === "child-on-parent-cancel" ? dsl : flow;
    assert.equal(entry.evidence.kind === "repository" && entry.evidence.path, path, `${entry.id}: path`);
    assert.ok(Object.hasOwn(expectations, f.operation) || ["duplicate-start", "child-on-parent-cancel"].includes(f.operation), `${entry.id}: unknown operation`);
    for (const c of f.citations) {
      assert.equal(c.commit, commit, `${entry.id}: citation commit`);
      assert.ok([flow, dsl, server, http].includes(c.path), `${entry.id}: citation path`);
      assert.ok(c.lines.length === 2 && c.lines[0] > 0 && c.lines[1] >= c.lines[0], `${entry.id}: lines`);
    }
  }
  const dup = entries.find(entry => entry.id === "runs.duplicate-start");
  assert.ok(dup, "missing duplicate-start");
  for (const [field, outcome] of Object.entries(duplicate)) assert.equal(fixture(dup)[field], outcome, `${dup.id}: ${field}`);
  assert.deepEqual(fixture(dup).citations[0], citation(flow, [909,970]));
  assert.equal(fixture(dup).httpIdempotency.sameKeySameInput, "Completed replayable response: replay original status and response; in-progress or unavailable replay returns 409.");
  assert.equal(fixture(dup).httpIdempotency.sameKeyDifferentInput, "422 IDEMPOTENCY_KEY_MISMATCH; no executor invocation.");
  const child = entries.find(entry => entry.id === "runs.child-on-parent-cancel");
  assert.ok(child, "missing child-on-parent-cancel");
  assert.equal(fixture(child).childOutcome, childOutcome, `${child.id}: childOutcome`);
  assert.deepEqual(fixture(child).citations, [citation(dsl, [375,400])]);
}

test("runs fixtures match separately authored source expectations", () => {
  assert.equal(INSPECTED_FALCONE_COMMIT, commit);
  check(matrix.entries);
});
test("deleting each operation names the missing operation", () => {
  for (const op of Object.keys(expectations)) assert.throws(() => check(matrix.entries.filter(e => fixture(e).operation !== op)), new RegExp(`missing operation ${op}`));
});
test("every required field rejects removal and names fixture and field", () => {
  for (const entry of matrix.entries.filter(e => Object.hasOwn(expectations, fixture(e).operation))) {
    for (const field of required) {
      const copy = structuredClone(matrix.entries);
      delete fixture(copy.find(e => e.id === entry.id)!)[field];
      assert.throws(() => check(copy), new RegExp(`${entry.id}: ${field}`));
    }
  }
});
test("valid-schema route, status and identifier mutations fail expectations", () => {
  for (const entry of matrix.entries.filter(e => Object.hasOwn(expectations, fixture(e).operation))) {
    for (const field of ["route", "success", "errors", "pattern"]) {
      const copy = structuredClone(matrix.entries);
      const f = fixture(copy.find(e => e.id === entry.id)!);
      if (field === "route") f.route += "/changed";
      else if (field === "pattern") f.identifierFormat.pattern = "^changed$";
      else f.statusCodes[field] = [418];
      assert.doesNotThrow(() => runsMatrix(copy));
      assert.throws(() => check(copy), new RegExp(entry.id));
    }
  }
});
test("duplicate-start and child cancellation outcome mutations fail", () => {
  for (const [id, fields] of [["runs.duplicate-start", Object.keys(duplicate)], ["runs.child-on-parent-cancel", ["childOutcome"]]] as const) {
    for (const field of fields) {
      const copy = structuredClone(matrix.entries);
      fixture(copy.find(e => e.id === id)!)[field] = "changed outcome";
      assert.doesNotThrow(() => runsMatrix(copy));
      assert.throws(() => check(copy), new RegExp(`${id}: ${field}`));
    }
  }
});
test("all entries reject unknown or absent classifications and unpinned provenance", () => {
  for (const entry of matrix.entries) {
    for (const change of [{ classification: "unknown" }, { classification: undefined },
      { evidence: { ...entry.evidence, kind: "source-derived" } },
      { evidence: { ...entry.evidence, commit: "0".repeat(40) } },
      { evidence: { ...entry.evidence, path: "other/file.ts" } }]) {
      const copy = structuredClone(matrix.entries);
      Object.assign(copy.find(e => e.id === entry.id)!, change);
      assert.throws(() => check(copy));
    }
  }
});
test("supplemental HTTP outcomes and all source citations reject mutations", () => {
  for (const field of ["sameKeySameInput", "sameKeyDifferentInput"]) {
    const copy = structuredClone(matrix.entries);
    fixture(copy.find(e => e.id === "runs.duplicate-start")!).httpIdempotency[field] = "changed";
    assert.doesNotThrow(() => runsMatrix(copy));
    assert.throws(() => check(copy));
  }
  for (const entry of matrix.entries) {
    for (const change of [{ commit: "0".repeat(40) }, { path: "other/file.ts" }]) {
      const copy = structuredClone(matrix.entries);
      Object.assign(fixture(copy.find(e => e.id === entry.id)!).citations[0], change);
      assert.throws(() => check(copy));
    }
  }
});
test("runs fixture files contain no captured secrets or secret references", () => {
  for (const name of readdirSync(directory).filter(name => name.endsWith(".json"))) {
    const text = readFileSync(new URL(name, directory), "utf8");
    assertRedacted(JSON.parse(text));
    assert.doesNotMatch(text, /bearer\s+\S+|(?:secret|credential|token)[-_ ]?(?:ref|value)|-----BEGIN|\b(?:sk|ghp|github_pat)[-_][A-Za-z0-9_-]{12,}/i, name);
  }
});
