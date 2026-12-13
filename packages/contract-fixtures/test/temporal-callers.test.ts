import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { INSPECTED_FALCONE_COMMIT } from "../src/matrix-schema.js";
import {
  loadMigrationItemsMatrix, migrationItemsMatrix,
  type TemporalInventory, type TemporalScan,
} from "../src/matrix/migration-items.js";

const directory = new URL("../../inventory/", import.meta.url);
const inventory = JSON.parse(readFileSync(new URL("temporal-callers.json", directory), "utf8")) as TemporalInventory;
const scan = JSON.parse(readFileSync(new URL("temporal-scan.json", directory), "utf8")) as TemporalScan;

test("every pinned scan candidate is a migration blocker or a reviewed non-caller", () => {
  const matrix = loadMigrationItemsMatrix(directory);
  assert.equal(scan.commit, INSPECTED_FALCONE_COMMIT);
  assert.equal(scan.scannedFiles, 2806);
  assert.equal(scan.candidates.length, 58);
  assert.equal(inventory.callers.length, 39);
  assert.equal(inventory.reviewedNonCallers.length, 19);
  assert.equal(matrix.entries.length, 41);
  assert.equal(matrix.deployedBaseline, null);
  for (const candidate of scan.candidates) {
    assert.match(candidate.blob, /^[a-f0-9]{40}$/);
    assert.ok(Object.values(candidate.hits).flat().every(line => line > 0));
  }
  for (const entry of matrix.entries) {
    assert.equal(entry.classification, "migration blocker");
    assert.ok(entry.classification === "migration blocker" && entry.owner.trim() && entry.resolution.trim());
    assert.equal(entry.evidence.kind, "repository");
    const fixture = entry.fixture as Record<string, unknown>;
    assert.equal(fixture.provenance, "source-derived");
    assert.match(String(fixture.scope), /Raw Temporal SDK and server compatibility is out of scope/);
    assert.equal(fixture.adr, "docs/adr/0001-native-falcone-workflow.md");
    assert.match(String(fixture.openQuestion), /unverified.*MIG-01/);
  }
  for (const path of [
    "apps/control-plane-executor/src/runtime/flow-monitoring-executor.mjs",
    "apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs",
    "apps/workflow-worker/src/shared/mapping.ts",
    "tests/env/workflow-worker/_harness.mjs",
    "spikes/add-mcp-workflows-as-tools/spike-flow-task.mjs",
  ]) assert.ok(inventory.callers.some(item => item.path === path), path);
});

test("coverage fails for each omitted caller and for a newly discovered caller", () => {
  for (const item of inventory.callers) {
    const copy = structuredClone(inventory);
    copy.callers = copy.callers.filter(entry => entry.path !== item.path);
    assert.throws(() => migrationItemsMatrix(copy, scan), /coverage/);
  }
  const extra = structuredClone(scan);
  extra.candidates.push({ path: "apps/new-direct-client.mjs", blob: "a".repeat(40), hits: { sdk: [1] } });
  assert.throws(() => migrationItemsMatrix(inventory, extra), /coverage/);
  const copy = structuredClone(inventory);
  copy.reviewedNonCallers[0]!.reason = "";
  assert.throws(() => migrationItemsMatrix(copy, scan), /rationale/);
});

test("blockers require owners and resolutions, pinned provenance and explicit scope", () => {
  for (const key of ["owner", "resolution"] as const) {
    const copy = structuredClone(inventory);
    copy.callers[0]![key] = "";
    assert.throws(() => migrationItemsMatrix(copy, scan));
  }
  for (const change of [{ commit: "0".repeat(40) }, { deployedBaseline: "unverified" }, { scope: "compatible" }, { adr: "" }]) {
    assert.throws(() => migrationItemsMatrix({ ...inventory, ...change } as TemporalInventory, scan));
  }
  const copy = structuredClone(inventory);
  copy.callers[0]!.resolutionKind = "approved exception";
  assert.throws(() => migrationItemsMatrix(copy, scan), /No Temporal exceptions approved/);
});

test("serverless function and job activities remain explicit design-derived drain obligations", () => {
  assert.deepEqual(inventory.drainItems.map(item => item.id), ["serverless.functions", "serverless.jobs"]);
  for (const item of inventory.drainItems) {
    assert.equal(item.resolutionKind, "drain");
    assert.match(item.owner, /gntik-ai\/falcone-serverless/);
    assert.match(item.resolution, /while Temporal serves existing runs/);
    assert.match(item.note, /design-derived.*not a scan of falcone-serverless/);
    assert.ok(item.designReferences?.includes("docs/design.md#operator-decisions-2026-10-30"));
  }
});

test("scanner detects SDK imports, split package resolution, injected APIs and gRPC endpoints", () => {
  // Exercise the real scanner offline on an in-memory archive; no upstream code is executed.
  const script = fileURLToPath(new URL("../../../../tools/scan_temporal_callers.py", import.meta.url));
  const sources = {
    "apps/import.ts": "import {\n Client\n} from '@temporalio/client';",
    "apps/type.ts": "import type { Duration } from '@temporalio/common';",
    "tests/harness.mjs": "require(resolve('node_modules', '@temporalio', 'client'));",
    "apps/injected.mjs": "client.workflow.getHandle(id); c.schedule.create(options); client.workflowService.registerNamespace({});",
    "apps/grpc.go": "temporal.api.workflowservice.v1.WorkflowService",
    "apps/connect.mjs": "const c = await NativeConnection.connect({ address });",
    "tools/health.sh": "temporal operator cluster health --address temporal:7233",
    "apps/ordinary.ts": "// @temporalio/client comment only\nconst x = 1;",
    "pnpm-lock.yaml": "'@temporalio/client': {}",
  };
  const output = execFileSync("python3", ["-c", `
import io, json, runpy, sys, tarfile
scanner = runpy.run_path(sys.argv[1])
buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode='w') as archive:
    for path, content in json.load(sys.stdin).items():
        data = content.encode()
        member = tarfile.TarInfo('falcone-' + scanner['COMMIT'] + '/' + path)
        member.size = len(data)
        archive.addfile(member, io.BytesIO(data))
buffer.seek(0)
with tarfile.open(fileobj=buffer) as archive:
    print(json.dumps(scanner['scan'](archive)))
`, script], { input: JSON.stringify(sources), encoding: "utf8" });
  const result = JSON.parse(output) as TemporalScan;
  assert.equal(result.scannedFiles, 8);
  assert.deepEqual(result.candidates.map(item => item.path), Object.keys(sources).filter(path => !["apps/ordinary.ts", "pnpm-lock.yaml"].includes(path)).sort());
  assert.deepEqual(result.candidates.find(item => item.path === "apps/import.ts")!.hits.sdk, [3]);
  assert.deepEqual(result.candidates.find(item => item.path === "apps/injected.mjs")!.hits.api, [1]);
});
