import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { Ajv } from "ajv";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const ajv = new Ajv({ strict: false });
const schemas = ["legacy-v1", "native-v1"].map(v => read(`contracts/approvals/${v}.schema.json`));
for (const schema of schemas) ajv.addSchema(schema);
const manifest = read("test/approvals/fixtures/legacy/manifest.json");
const legacy = manifest.fixtures.map((f: { file: string }) => read(`test/approvals/fixtures/legacy/${f.file}`));
const native: Record<string, unknown>[] = read("test/approvals/fixtures/native-v1.json");
function validate(version: string, value: unknown): boolean {
  const validator = ajv.getSchema(version);
  return validator ? validator(value) === true : false;
}
// Contract oracle only: no runtime converter. Context is independently verified,
// tenant/run/occurrence-bound evidence supplied by a trusted runtime, never input.
function conversionEvidence(value: Record<string, unknown>, context: Record<string, unknown>) {
  const decision = value.timedOut ? undefined : value.approved ? "approved" : "rejected";
  const required = ["actorSubject", "actorDisplayName", "decidedAt", "comment", "decisionRevision", "source", "kind", "decision"];
  const missing = required.filter(k => !(k === "decision" && decision) && !Object.hasOwn(context, k));
  if (missing.length) return { status: "insufficient-evidence", missing };
  const candidate = { ...context, decision: decision ?? context.decision };
  return validate("falcone.approval.native-v1", candidate)
    ? { status: "eligible" } : { status: "invalid-context" };
}
test("approval legacy fixture hashes and pinned provenance are immutable", () => {
  assert.equal(manifest.commit, "47674add95223e6ccd7f6f0dcd11106469a0a30e");
  assert.equal(manifest.repository, "gntik-ai/falcone");
  assert.equal(manifest.path, "apps/workflow-worker/src/workflows/DslInterpreterWorkflow.ts");
  assert.equal(manifest.blob, "5e39e80fda0985f5e49ae2f435fd021861d0c244");
  assert.deepEqual(manifest.lines, [345, 373]);
  assert.equal(manifest.fixtures.length, 4);
  for (const f of manifest.fixtures) {
    assert.equal(f.schema, "falcone.approval.legacy-v1");
    assert.deepEqual(f.identityFieldsStripped, []);
    assert.equal(createHash("sha256").update(readFileSync(new URL(`test/approvals/fixtures/legacy/${f.file}`, root))).digest("hex"), f.sha256);
  }
});
test("explicit version selection rejects cross-schema, unknown and absent versions", () => {
  for (const value of legacy) {
    assert.ok(validate("falcone.approval.legacy-v1", value));
    assert.equal(validate("falcone.approval.native-v1", value), false);
  }
  for (const value of native) {
    assert.ok(validate("falcone.approval.native-v1", value));
    assert.equal(validate("falcone.approval.legacy-v1", value), false);
  }
  for (const version of ["", "v1.0", "native-v2"]) assert.equal(validate(version, native[0]), false);
});
test("all seven native fields and kind are required; legacy rejects malformed outcomes", () => {
  for (const value of native) for (const field of schemas[1].required) {
    const copy = { ...value }; delete copy[field];
    assert.equal(validate("falcone.approval.native-v1", copy), false, field);
  }
  for (const value of [{ approved: true }, { timedOut: false }, { approved: "true", timedOut: false }, { approved: true, timedOut: true }, { approved: true, timedOut: false, actor: null }])
    assert.equal(validate("falcone.approval.legacy-v1", value), false);
});
test("native rejection, default timeout, no-default timeout and cancellation retain distinct errors", () => {
  for (const value of native) {
    for (const errorType of ["approval.rejected", "approval.timeout", "unknown", undefined]) {
      const copy: Record<string, unknown> = { ...value, errorType };
      if (errorType === undefined) delete copy.errorType;
      assert.equal(validate("falcone.approval.native-v1", copy), errorType === value.errorType);
    }
    if (value.defaultDecision) assert.equal(validate("falcone.approval.native-v1", { ...value, decision: value.decision === "approved" ? "rejected" : "approved" }), false);
  }
});
test("legacy actor never supplies authenticated identity; missing evidence is reported without mutation", () => {
  for (const value of legacy) {
    const before = JSON.stringify(value);
    const result = conversionEvidence(value, {});
    assert.equal(result.status, "insufficient-evidence");
    for (const key of ["actorSubject", "actorDisplayName", "decidedAt", "comment", "decisionRevision", "source"]) assert.ok(result.missing?.includes(key));
    assert.equal(JSON.stringify(value), before);
  }
  assert.equal(conversionEvidence(legacy[0], native[0]!).status, "eligible");
  for (const key of ["actorSubject", "actorDisplayName", "decidedAt", "comment", "decisionRevision", "source", "kind"]) {
    const context = { ...native[0] }; delete context[key];
    assert.equal(conversionEvidence(legacy[0], context).status, "insufficient-evidence");
  }
  assert.equal(conversionEvidence(legacy[0], { ...native[0], source: "user-input" }).status, "invalid-context");
});
