import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { orderMoves, renderPlan, CATEGORIES, type Plan } from "../../src/classification/plan.js";
const root = new URL("../../../../../", import.meta.url);
const load = (): Plan => JSON.parse(readFileSync(new URL("packages/migration-harness/classification-v1.json", root), "utf8"));
const inventory = JSON.parse(readFileSync(new URL("packages/contract-fixtures/inventory/temporal-callers.json", root), "utf8"));
const ids: string[] = [...inventory.callers.map((e: { path: string }) => `temporal.${e.path}`), ...inventory.drainItems.map((e: { id: string }) => e.id), ...inventory.reviewedNonCallers.map((e: { path: string }) => `reviewed.${e.path}`)];
test("published classification covers inventory and orders every move after its prerequisites", () => {
  const plan = load(), moves = orderMoves(plan, ids);
  for (const [i, move] of moves.entries()) for (const id of move.predecessors!) assert.ok(moves.findIndex(e => e.id === id) < i);
  for (const category of CATEGORIES) assert.ok(plan.entries.some(e => e.category === category));
  assert.ok(moves.findIndex(e => e.id === "definitions") < moves.findIndex(e => e.id === "schedules"));
  assert.ok(moves.findIndex(e => e.id === "schedules") < moves.findIndex(e => e.id === "trigger-epoch-handover"));
  assert.equal(renderPlan(plan, ids), renderPlan({ ...plan, entries: [...plan.entries] }, ids));
});
test("every inventoried dependency needs an explicit disposition", () => {
  for (const id of ids) {
    const plan = load(); plan.entries = plan.entries.filter(e => e.id !== id);
    assert.throws(() => orderMoves(plan, ids), /Missing disposition/);
  }
  assert.throws(() => orderMoves(load(), [...ids, "newly-inventoried-item"]), /Missing disposition/);
});
test("open runs and closed history can never move", () => {
  for (const category of ["open-runs", "closed-run-history"]) {
    const plan = load(); const entry = plan.entries.find(e => e.category === category)!;
    entry.disposition = "move"; entry.target = "invalid"; entry.predecessors = [];
    assert.throws(() => orderMoves(plan, ids), /cannot move/);
  }
});
test("cycles, missing predecessors and non-move predecessors fail closed", () => {
  for (const predecessor of ["schedules", "unknown", "closed-run-history"]) {
    const plan = load(); plan.entries.find(e => e.id === "definitions")!.predecessors = [predecessor];
    assert.throws(() => orderMoves(plan, ids), /cycle|Missing move predecessor/);
  }
});
test("invalid dispositions, duplicate identities and missing move metadata fail", () => {
  const plan = load(); plan.entries.push(plan.entries[0]!);
  assert.throws(() => orderMoves(plan, ids), /duplicate/);
  for (const patch of [{ disposition: "unknown" }, { target: "" }, { predecessors: undefined }]) {
    const plan = load(); Object.assign(plan.entries.find(e => e.id === "definitions")!, patch);
    assert.throws(() => orderMoves(plan, ids));
  }
});
test("migration documentation contains the current rendered classification", () => {
  const doc = readFileSync(new URL("docs/migration.md", root), "utf8");
  const start = "<!-- temporal-classification:start -->", end = "<!-- temporal-classification:end -->";
  const actual = doc.slice(doc.indexOf(start), doc.indexOf(end) + end.length);
  assert.equal(actual, renderPlan(load(), ids), "Run python3 tools/build_docs.py");
});
test("all required data and configuration categories need dispositions", () => {
  for (const category of CATEGORIES) {
    const plan = load(); plan.entries = plan.entries.filter(e => e.category !== category);
    assert.throws(() => orderMoves(plan, ids), /Missing category/);
  }
});
