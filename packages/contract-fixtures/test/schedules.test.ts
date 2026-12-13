import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSchedulesMatrix, schedulesMatrix } from "../src/matrix/schedules.js";
import { INSPECTED_FALCONE_COMMIT, assertRedacted } from "../src/loader.js";

const matrix = loadSchedulesMatrix(new URL("../../fixtures/schedules/", import.meta.url));
const get = (op: string) => {
  const entry = matrix.entries.find(e => e.id === `schedules.${op}`);
  assert.ok(entry, `missing ${op}`);
  return entry.fixture as Record<string, any>;
};
// Independently transcribed from pinned flow-trigger-registry.mjs:64–80,
// blob 906e534b2e65a8738890af1e589e4b6263deaaba. This is a source contract,
// not a test of a newly invented native normalization implementation.
const pinnedAliases = [
  { alias: "skip", normalized: "SKIP" },
  { alias: "allow", normalized: "ALLOW_ALL" },
  { alias: "allow_all", normalized: "ALLOW_ALL" },
  { alias: "buffer", normalized: "BUFFER_ONE" },
  { alias: "buffer_one", normalized: "BUFFER_ONE" },
  { alias: "buffer_all", normalized: "BUFFER_ALL" },
  { alias: "cancel_other", normalized: "CANCEL_OTHER" },
  { alias: "terminate_other", normalized: "TERMINATE_OTHER" },
];
const base = "/v1/flows/workspaces/{workspaceId}";
test("all schedule routes and lifecycle surfaces have classified pinned contracts", () => {
  assert.equal(matrix.entries.length, 10);
  for (const entry of matrix.entries) {
    assert.equal(entry.classification, "preserved");
    assert.equal(entry.evidence.kind, "repository");
    assert.equal(entry.evidence.kind === "repository" && entry.evidence.commit, INSPECTED_FALCONE_COMMIT);
    const f = entry.fixture as Record<string, any>;
    assert.ok(f.citations.length);
    for (const c of f.citations) {
      assert.equal(c.commit, INSPECTED_FALCONE_COMMIT);
      assert.ok(c.lines[0] > 0 && c.lines[1] >= c.lines[0]);
    }
    assertRedacted(entry);
  }
  for (const op of ["list", "get", "pause", "resume", "trigger", "create", "update"]) {
    const f = get(op);
    const publication = ["create", "update"].includes(op);
    assert.equal(f.method, ["list", "get"].includes(op) ? "GET" : "POST", op);
    assert.equal(f.route, base + (op === "list" ? "/schedules" : publication ? "/flows/{flowId}/versions" : "/flows/{flowId}/schedule" + (op === "get" ? "" : `/${op}`)), op);
    assert.deepEqual(f.statusCodes.success, [publication ? 201 : op === "trigger" ? 202 : 200], op);
    for (const key of ["roles", "identity", "identifierFormat", "responseSchema", "errorEnvelope", "behavior"]) assert.ok(f[key]?.length || Object.keys(f[key] ?? {}).length, `${op}: ${key}`);
    if (!publication) {
      const codes = f.statusCodes.errors.map((e: any) => e.code);
      for (const code of ["UNAUTHENTICATED", "CROSS_TENANT_VIOLATION", "FLOW_SCHEDULING_DISABLED", "TEMPORAL_UNAVAILABLE", "CONTROL_PLANE_ERROR"]) assert.ok(codes.includes(code), `${op}: ${code}`);
      assert.equal(codes.includes("SCHEDULE_NOT_FOUND"), op !== "list");
      assert.equal(codes.includes("QUOTA_EXCEEDED"), op === "trigger");
    }
  }
});
test("complete overlap alias table matches pinned registry including defaults and coercion", () => {
  const f = get("overlap-aliases");
  assert.deepEqual(f.aliases, pinnedAliases);
  assert.equal(f.default, "SKIP");
  assert.equal(f.catchupWindow, "1m");
  assert.equal(f.rules, "Case-insensitive aliases and SDK enum values; no whitespace trimming; unknown or non-string values yield SKIP.");
  assert.deepEqual(f.citations[0].lines, [55, 80]);
  for (let i = 0; i < pinnedAliases.length; i++) {
    const changed = structuredClone(f.aliases);
    changed[i]!.normalized = "CHANGED";
    assert.notDeepEqual(changed, pinnedAliases);
    assert.notDeepEqual(f.aliases.filter((_: unknown, n: number) => n !== i), pinnedAliases);
  }
});
test("original cron text, SDK fallback and documentation differences are retained", () => {
  assert.deepEqual(get("cron-text").examples, [
    { published: ["  */5 * * * *  "], sdk: ["0 * * * *"], expected: ["  */5 * * * *  "] },
    { published: [], sdk: ["0 * * * *"], expected: ["0 * * * *"] },
    { published: [], sdk: [], expected: [] },
  ]);
  assert.equal(get("cron-text").documentationDifferences.length, 2);
});
test("reconnect is the fixed source behavior, distinct from historical proposal", () => {
  const f = get("reconnect");
  assert.deepEqual(f.failure, { status: 503, code: "TEMPORAL_UNAVAILABLE", message: "Temporal is unavailable" });
  assert.match(f.behavior, /Share pending.*cache success.*clear rejected memo/);
  assert.match(f.historical, /already implements/);
});
test("schedule entries use the predecessor classification and provenance validation", () => {
  for (const entry of matrix.entries) {
    for (const change of [{ classification: undefined }, { classification: "unknown" }, { evidence: { ...entry.evidence, commit: "0".repeat(40) } }]) {
      const copy = structuredClone(matrix.entries);
      Object.assign(copy.find(e => e.id === entry.id)!, change);
      assert.throws(() => schedulesMatrix(copy));
    }
  }
});
