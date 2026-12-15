import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { collectDeployed, NAMESPACE, type DeployedRecord, type DeployedSource } from "../../src/deployed/index.js";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type ReadMethods = "readComponent" | "readDefinitions" | "readOpenExecutions" | "readSchedules" | "readTaskAdapters";
type PortContract = Assert<Equal<keyof DeployedSource, ReadMethods>>;
// @ts-expect-error An extra port member must fail the exact contract.
type WiderPort = Assert<Equal<keyof (DeployedSource & { write(): void }), ReadMethods>>;
// @ts-expect-error Deployed evidence cannot claim repository provenance.
const wrongProvenance: DeployedRecord["provenance"] = "repository-inspection";

const digest = `sha256:${"a".repeat(64)}`;
const revision = "b".repeat(40);
class RecordingSource implements DeployedSource {
  calls: { method: ReadMethods; namespace: string; selector?: string }[] = [];
  component: unknown = { imageReference: "registry.example/worker:v2", imageDigest: digest, sourceRevision: revision };
  definitions: unknown = [{ identifier: "order", version: "2" }];
  executions: unknown = [{ workflowType: "order", version: "2", count: 7 }, { workflowType: "order", patchMarker: "patch-a", count: 0 }];
  schedules: unknown = [{ identifier: "nightly", owningComponent: "scheduler" }];
  adapters: unknown = [{ identifier: "http" }];
  failSchedules = false;
  async readComponent(namespace: typeof NAMESPACE, selector: string) { this.calls.push({ method: "readComponent", namespace, selector }); return this.component; }
  async readDefinitions(namespace: typeof NAMESPACE) { this.calls.push({ method: "readDefinitions", namespace }); return this.definitions; }
  async readOpenExecutions(namespace: typeof NAMESPACE) { this.calls.push({ method: "readOpenExecutions", namespace }); return this.executions; }
  async readSchedules(namespace: typeof NAMESPACE) { this.calls.push({ method: "readSchedules", namespace }); if (this.failSchedules) throw new Error("untrusted error text"); return this.schedules; }
  async readTaskAdapters(namespace: typeof NAMESPACE) { this.calls.push({ method: "readTaskAdapters", namespace }); return this.adapters; }
}
const options = { namespace: NAMESPACE, componentSelectors: ["app=worker"] };

test("records deployed versions and all four inventories through staging reads only", async () => {
  const source = new RecordingSource();
  const before = Date.now();
  const result = await collectDeployed(source, options);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.records.map(record => record.values), [source.component, ...(source.definitions as unknown[]), ...(source.executions as unknown[]), ...(source.schedules as unknown[]), ...(source.adapters as unknown[])]);
  for (const record of result.records) {
    assert.equal(record.provenance, "deployed-observation");
    if (record.kind === "component") {
      assert.equal(record.values.imageDigest, digest);
      assert.equal(record.values.sourceRevision, revision);
    }
    assert.equal(record.namespace, NAMESPACE);
    assert.ok(Date.parse(record.collectedAt) >= before && Date.parse(record.collectedAt) <= Date.now());
  }
  assert.deepEqual(source.calls, [
    { method: "readComponent", namespace: NAMESPACE, selector: "app=worker" },
    ...(["readDefinitions", "readOpenExecutions", "readSchedules", "readTaskAdapters"] as const).map(method => ({ method, namespace: NAMESPACE })),
  ]);
});

test("missing revisions and schedule owners are gaps without invented fields", async () => {
  const source = new RecordingSource();
  source.component = { imageReference: "registry.example/worker:v2", imageDigest: digest };
  source.schedules = [{ identifier: "nightly" }];
  const result = await collectDeployed(source, options);
  assert.deepEqual(result.gaps, [
    { location: "component/0", field: "sourceRevision", reason: "missing" },
    { location: "schedule/0", field: "owningComponent", reason: "missing" },
  ]);
  assert.deepEqual(result.records[0]?.values, source.component);
  assert.deepEqual(result.records.find(r => r.kind === "schedule")?.values, { identifier: "nightly" });
  assert.equal(JSON.stringify(result).includes(revision), false);
  assert.equal(JSON.stringify(result).includes("47674add95223e6ccd7f6f0dcd11106469a0a30e"), false);
});

test("failed reads produce a gap and collection continues without copying errors", async () => {
  const source = new RecordingSource();
  source.failSchedules = true;
  const result = await collectDeployed(source, options);
  assert.deepEqual(result.gaps, [{ location: "schedule", field: "read", reason: "read-failed" }]);
  assert.ok(result.records.some(r => r.kind === "task-adapter"));
  assert.ok(!result.records.some(r => r.kind === "schedule"));
  assert.ok(!JSON.stringify(result).includes("untrusted error text"));
});

test("rejects all other namespaces before calling the source", async () => {
  for (const namespace of ["family-rentals-prod", "musematic-x", "llmwiki-x", "fw-test-x"]) {
    const source = new RecordingSource();
    await assert.rejects(collectDeployed(source, { ...options, namespace }), /in-falcone-staging/);
    assert.deepEqual(source.calls, []);
  }
});

test("per-record allowlists discard payloads, memo, search attributes, environment and tokens", async () => {
  const source = new RecordingSource();
  const sentinels = Array.from({ length: 5 }, () => randomUUID());
  const extra = { payload: sentinels[0], memo: sentinels[1], searchAttributes: { value: sentinels[2] }, environment: sentinels[3], token: sentinels[4] };
  source.component = { ...(source.component as object), ...extra };
  for (const field of ["definitions", "executions", "schedules", "adapters"] as const) source[field] = (source[field] as object[]).map(row => ({ ...row, ...extra }));
  const result = await collectDeployed(source, options);
  assert.deepEqual(result.gaps, []);
  for (const sentinel of sentinels) assert.ok(!JSON.stringify(result).includes(sentinel!));
});

test("image references with a tag and digest are retained", async () => {
  for (const imageReference of [`repo:tag@${digest}`, `registry.example/worker:v2@${digest}`]) {
    const source = new RecordingSource();
    source.component = { imageReference, imageDigest: digest, sourceRevision: revision };
    const result = await collectDeployed(source, options);
    assert.deepEqual(result.gaps, []);
    assert.deepEqual(result.records[0]?.values, source.component);
  }
});

test("credential-shaped allowed values become gaps and are never echoed", async () => {
  for (const reference of [
    (sentinel: string) => `https://user:${sentinel}@registry.example/worker`,
    (sentinel: string) => `user:${sentinel}@registry.example/worker`,
    (sentinel: string) => `user:${sentinel}@registry.example/worker:v2@${digest}`,
  ]) {
    const source = new RecordingSource();
    const sentinel = randomUUID();
    source.component = { imageReference: reference(sentinel), imageDigest: digest, sourceRevision: revision };
    const result = await collectDeployed(source, options);
    assert.deepEqual(result.gaps, [{ location: "component/0", field: "imageReference", reason: "credential-shaped" }]);
    assert.ok(!JSON.stringify(result).includes(sentinel));
    assert.deepEqual(result.records[0]?.values, { imageDigest: digest, sourceRevision: revision });
  }
});

test("omitted inventories and invalid scalars remain explicit gaps", async () => {
  const source = new RecordingSource();
  source.definitions = undefined;
  source.executions = [{ workflowType: "order", count: -1 }];
  source.component = { imageReference: { payload: randomUUID() }, imageDigest: "invalid", sourceRevision: null };
  const result = await collectDeployed(source, { ...options, componentSelectors: ["first", "second"] });
  assert.equal(result.gaps.filter(g => g.field === "sourceRevision").length, 2);
  assert.ok(result.gaps.some(g => g.location === "definition" && g.reason === "missing"));
  assert.ok(result.gaps.some(g => g.field === "count" && g.reason === "invalid"));
  assert.ok(result.gaps.some(g => g.field === "version-or-patchMarker"));
  assert.deepEqual(result.records[0]?.values, {});
  assert.ok(result.records.some(r => r.kind === "task-adapter"));
});

test("empty inventories are observed as empty, absent component selection is a gap", async () => {
  const source = new RecordingSource();
  source.definitions = source.executions = source.schedules = source.adapters = [];
  const result = await collectDeployed(source, { ...options, componentSelectors: [] });
  assert.deepEqual(result, { records: [], gaps: [{ location: "component", field: "selectors", reason: "missing" }] });
});
