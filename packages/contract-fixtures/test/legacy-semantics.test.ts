import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { loadLegacySemanticsMatrix, legacySemanticsMatrix } from "../src/matrix/legacy-semantics.js";
import { INSPECTED_FALCONE_COMMIT } from "../src/matrix-schema.js";

const directory = new URL("../../fixtures/legacy-semantics/", import.meta.url);
const matrix = loadLegacySemanticsMatrix(directory);
const fixtures = matrix.entries.map(e => e.fixture as Record<string, any>);

test("legacy fixtures have one classified matrix entry each and pinned line evidence", () => {
  const names = readdirSync(directory).filter(n => n.endsWith(".json"));
  assert.equal(matrix.entries.length, names.length);
  assert.deepEqual(matrix.entries.map(e => `${e.id.replace("legacy-semantics.", "")}.json`).sort(), names.sort());
  for (const entry of matrix.entries) {
    assert.ok(["preserved", "intentionally versioned", "migration blocker"].includes(entry.classification));
    assert.equal(entry.evidence.kind, "repository");
    const f = entry.fixture as Record<string, any>;
    assert.equal(f.apiVersion, "v1.0");
    assert.equal(f.sourceOnly, true);
    assert.ok(f.citations.length > 0);
    for (const c of f.citations) {
      assert.equal(c.commit, INSPECTED_FALCONE_COMMIT);
      assert.equal(typeof c.path, "string");
      assert.ok(c.path.trim().length > 0);
      assert.equal(c.lines.length, 2);
      assert.ok(Number.isInteger(c.lines[0]) && c.lines[0] > 0);
      assert.ok(Number.isInteger(c.lines[1]) && c.lines[1] >= c.lines[0]);
    }
  }
  assert.deepEqual([...new Set(fixtures.map(f => f.category))].sort(), [
    "start-or-signal-and-key-derivation", "retry-meaning", "flow-input-required-default",
    "task-input-references", "overlap-alias-normalisation", "absent-policy-retry-timeout-defaults",
  ].sort());
});

test("exactly eight overlap names have individually cited observed canonical values", () => {
  const expected: Record<string, string> = {
    skip: "SKIP", allow: "ALLOW_ALL", allow_all: "ALLOW_ALL", buffer: "BUFFER_ONE",
    buffer_one: "BUFFER_ONE", buffer_all: "BUFFER_ALL", cancel_other: "CANCEL_OTHER", terminate_other: "TERMINATE_OTHER",
  };
  const aliases = matrix.entries.filter(e => (e.fixture as Record<string, any>).overlapName !== undefined);
  assert.deepEqual(aliases.map(e => (e.fixture as Record<string, any>).overlapName).sort(), Object.keys(expected).sort());
  for (const e of aliases) {
    const f = e.fixture as Record<string, any>;
    if (e.classification !== "migration blocker") assert.equal(f.canonical, expected[f.overlapName]);
    if (f.canonical !== undefined) {
      assert.equal(f.canonical, expected[f.overlapName]);
      assert.ok(f.citations.some((c: any) => c.path.endsWith("flow-trigger-registry.mjs") && c.lines[0] >= 65 && c.lines[1] <= 72));
    }
  }
  const defaults = fixtures.filter(f => f.absentOverlap);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0]!.effectiveDefault, "skip");
  assert.equal(defaults[0]!.canonical, "SKIP");
});

test("observations retain lineage, literal inputs, absent policy and unresolved contract gaps", () => {
  const get = (name: string) => fixtures.find(f => f.category === name)!;
  assert.equal(get("retry-meaning").lineage, "linked new run");
  assert.equal(get("retry-meaning").inputRestored, false);
  assert.deepEqual(get("task-input-references").examples[0].params, { value: "${state.previous}" });
  assert.deepEqual(get("flow-input-required-default").examples[0].interpreterState, {});
  const policy = get("absent-policy-retry-timeout-defaults");
  assert.equal(policy.retry, "SDK default (option omitted)");
  assert.equal(policy.startToCloseTimeout, "1 minute");
  assert.equal(policy.scheduleToCloseTimeout, null);
  assert.equal(policy.heartbeatTimeout, null);
  for (const id of ["triggers", "flow-inputs", "task-inputs"]) {
    assert.equal(matrix.entries.find(e => e.id === `legacy-semantics.${id}`)!.classification, "migration blocker");
  }
});

test("predecessor matrix validation rejects missing or unsupported classifications and orphan evidence", () => {
  for (const entry of matrix.entries) {
    for (const change of [{ classification: undefined }, { classification: "unknown" }, { evidence: { ...entry.evidence, path: "" } }, { evidence: { ...entry.evidence, commit: "wrong" } }]) {
      assert.throws(() => legacySemanticsMatrix([{ ...entry, ...change }]));
    }
    assert.throws(() => legacySemanticsMatrix([entry, entry]));
  }
});
