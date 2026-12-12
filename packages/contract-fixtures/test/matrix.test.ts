import assert from "node:assert/strict";
import { test } from "node:test";
import { MatrixValidationError, createLoader, validateMatrix, INSPECTED_FALCONE_COMMIT, loadMatrix, MATRIX_VERSION, type CompatibilityMatrix } from "../src/loader.js";

function sample(): CompatibilityMatrix {
  return { schemaVersion: 1, matrixVersion: "test-only", inspectedFalconeCommit: INSPECTED_FALCONE_COMMIT,
    deployedBaseline: null, entries: [{ id: "synthetic", area: "route", classification: "preserved",
      evidence: { kind: "repository", commit: INSPECTED_FALCONE_COMMIT, path: "test/synthetic" },
      fixture: { tenantId: "<redacted:tenant>", workspace_id: "<redacted:workspace>", runId: "<redacted:run>", payload: "<redacted:payload>" } }] };
}
test("all shipped matrices validate; inspected pin matches documented source", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../../../docs/sources.md", import.meta.url), "utf8");
  assert.ok(source.includes(`Pinned inspected commit: [${INSPECTED_FALCONE_COMMIT}]`));
  assert.deepEqual(validateMatrix(loadMatrix(MATRIX_VERSION)).entries, []);
});
test("TypeScript loader selects id and version and isolates consumer mutations", () => {
  const matrix = sample();
  const loader = createLoader([matrix, { ...sample(), matrixVersion: "other" }]);
  const entry = loader.loadFixture("synthetic", "test-only");
  assert.equal(entry.id, "synthetic");
  entry.id = "changed";
  matrix.entries.length = 0;
  assert.equal(loader.loadFixture("synthetic", "test-only").id, "synthetic");
  assert.throws(() => loader.loadFixture("missing", "test-only"));
  assert.throws(() => loader.loadFixture("synthetic", "missing"));
  assert.throws(() => createLoader([sample(), sample()]));
});
test("classification is singular and blockers require nonempty owner and resolution", () => {
  for (const classification of [undefined, [], ["preserved", "migration blocker"], "unknown"]) {
    const matrix = sample();
    Object.assign(matrix.entries[0]!, { classification });
    assert.throws(() => validateMatrix(matrix));
  }
  for (const metadata of [{}, { owner: "team" }, { owner: "team", resolution: " " }]) {
    const matrix = sample();
    Object.assign(matrix.entries[0]!, { classification: "migration blocker", ...metadata });
    assert.throws(() => validateMatrix(matrix));
  }
  const matrix = sample();
  Object.assign(matrix.entries[0]!, { classification: "migration blocker", owner: "team", resolution: "Track resolution in issue" });
  assert.doesNotThrow(() => validateMatrix(matrix));
  matrix.entries[0]!.classification = "intentionally versioned";
  assert.throws(() => validateMatrix(matrix)); // blocker metadata cannot hide under another classification
});
test("evidence distinguishes inspected code from deployed observations", () => {
  const matrix = sample();
  matrix.entries[0]!.evidence = { kind: "deployed observation", baseline: "image@sha256:synthetic", observation: "Synthetic read-only check", readOnly: true };
  assert.throws(() => validateMatrix(matrix));
  matrix.deployedBaseline = "image@sha256:synthetic";
  assert.doesNotThrow(() => validateMatrix(matrix));
  Object.assign(matrix.entries[0]!.evidence, { readOnly: false });
  assert.throws(() => validateMatrix(matrix));
});
test("schema accepts supported areas and preserves invalid area diagnostics", () => {
  for (const area of ["route", "DSL", "error", "role", "schedule", "monitoring", "task envelope"]) {
    const matrix = sample();
    Object.assign(matrix.entries[0]!, { area });
    assert.equal(validateMatrix(matrix).entries[0]!.area, area);
  }
  for (const area of ["unknown", "dsl", "", null, undefined, 1, {}, ["route"]]) {
    const matrix = sample();
    Object.assign(matrix.entries[0]!, { area });
    assert.throws(() => validateMatrix(matrix), error => {
      assert.ok(error instanceof MatrixValidationError);
      assert.equal(error.code, "INVALID_AREA");
      assert.equal(error.message, "Invalid area");
      assert.equal(error.field, "area");
      assert.equal(error.entryIndex, 0);
      return true;
    });
  }
});
test("schema rejects unknown fields, areas, duplicate ids, and versions", () => {
  for (const change of [{ schemaVersion: 2 }, { unexpected: true }]) assert.throws(() => validateMatrix({ ...sample(), ...change }));
  const matrix = sample();
  matrix.entries.push(matrix.entries[0]!);
  assert.throws(() => validateMatrix(matrix));
  const badArea = sample(); Object.assign(badArea.entries[0]!, { area: "unknown" });
  assert.throws(() => validateMatrix(badArea));
});
test("loader rejects unredacted identities, credentials, bearer strings and payloads", () => {
  const unsafe = [
    { tenantId: "customer-example" }, { workspace_id: "customer-example" }, { run_id: "actual-run" },
    { nested: [{ access_token: "synthetic-sensitive-value" }] },
    { message: ["Bearer", "synthetic-value"].join(" ") },
    { payload: { email: "person@example.invalid" } }, { password: "synthetic-sensitive-value" }
  ];
  for (const fixture of unsafe) {
    const matrix = sample(); matrix.entries[0]!.fixture = fixture;
    assert.throws(() => createLoader([matrix]), /redaction|placeholder/);
  }
});

test("schema diagnostics locate failures without disclosing rejected values or keys", () => {
  const marker = "synthetic-sensitive-marker";
  const deployed = { kind: "deployed observation", baseline: marker, observation: "synthetic", readOnly: true };
  const cases: [string, string, (matrix: any) => unknown, number?][] = [
    ["EXPECTED_OBJECT", "matrix", () => marker],
    ["SCHEMA_FIELDS", "matrix", m => ({ ...m, [marker]: marker })],
    ["SCHEMA_VERSION", "schemaVersion", m => ({ ...m, schemaVersion: marker })],
    ["EXPECTED_NONEMPTY_STRING", "matrixVersion", m => ({ ...m, matrixVersion: { [marker]: marker } })],
    ["INSPECTED_COMMIT", "inspectedFalconeCommit", m => ({ ...m, inspectedFalconeCommit: marker })],
    ["EXPECTED_NONEMPTY_STRING", "deployedBaseline", m => ({ ...m, deployedBaseline: false })],
    ["EXPECTED_ENTRIES", "entries", m => ({ ...m, entries: marker })],
    ["EXPECTED_OBJECT", "entry", m => { m.entries[1] = marker; return m; }, 1],
    ["SCHEMA_FIELDS", "entry", m => { Object.assign(m.entries[1], { classification: "migration blocker", resolution: marker }); return m; }, 1],
    ["SCHEMA_FIELDS", "entry", m => { m.entries[1][marker] = marker; return m; }, 1],
    ["EXPECTED_NONEMPTY_STRING", "id", m => { m.entries[1].id = false; return m; }, 1],
    ["DUPLICATE_ID", "id", m => { m.entries[1].id = m.entries[0].id; return m; }, 1],
    ["INVALID_AREA", "area", m => { m.entries[1].area = marker; return m; }, 1],
    ["INVALID_CLASSIFICATION", "classification", m => { m.entries[1].classification = marker; return m; }, 1],
    ...["owner", "resolution"].map((field): [string, string, (m: any) => unknown, number] => [
      "EXPECTED_NONEMPTY_STRING", field, m => { Object.assign(m.entries[1], { classification: "migration blocker", owner: marker, resolution: marker, [field]: false }); return m; }, 1
    ]),
    ["EXPECTED_OBJECT", "evidence", m => { m.entries[1].evidence = marker; return m; }, 1],
    ["SCHEMA_FIELDS", "evidence", m => { m.entries[1].evidence[marker] = marker; return m; }, 1],
    ["INVALID_EVIDENCE_KIND", "evidence.kind", m => { m.entries[1].evidence.kind = marker; return m; }, 1],
    ["EVIDENCE_COMMIT", "evidence.commit", m => { m.entries[1].evidence.commit = marker; return m; }, 1],
    ["EXPECTED_NONEMPTY_STRING", "evidence.path", m => { m.entries[1].evidence.path = false; return m; }, 1],
    ["EVIDENCE_PATH", "evidence.path", m => { m.entries[1].evidence.path = `../${marker}`; return m; }, 1],
    ["EVIDENCE_BASELINE", "evidence.baseline", m => { m.entries[1].evidence = deployed; return m; }, 1],
    ["EVIDENCE_BASELINE", "evidence.readOnly", m => { m.deployedBaseline = marker; m.entries[1].evidence = { ...deployed, readOnly: false }; return m; }, 1],
    ...["baseline", "observation"].map((field): [string, string, (m: any) => unknown, number] => [
      "EXPECTED_NONEMPTY_STRING", `evidence.${field}`, m => { m.entries[1].evidence = { ...deployed, [field]: false }; return m; }, 1
    ]),
    ["EXPECTED_OBJECT", "fixture", m => { m.entries[1].fixture = { [marker]: undefined }; return m; }, 1],
    ["REDACTION", "matrix", m => { m.entries[1].fixture = { password: marker }; return m; }]
  ];
  for (const [code, field, change, entryIndex] of cases) {
    const matrix = sample();
    matrix.entries.push({ ...structuredClone(matrix.entries[0]!), id: "second" });
    const invalid = change(matrix);
    for (const throughLoader of [false, true]) {
      assert.throws(() => throughLoader ? createLoader([sample(), invalid]) : validateMatrix(invalid), error => {
        assert.ok(error instanceof MatrixValidationError);
        assert.ok(error instanceof Error);
        assert.equal(error.code, code);
        assert.equal(error.field, field);
        assert.equal(error.entryIndex, entryIndex);
        assert.equal(error.inputIndex, throughLoader ? 1 : undefined);
        assert.ok(!`${error.message}${error.stack}${JSON.stringify(error)}`.includes(marker));
        return true;
      });
    }
  }
  assert.throws(() => createLoader([sample(), sample()]), error => {
    assert.ok(error instanceof MatrixValidationError);
    assert.equal(error.code, "DUPLICATE_VERSION");
    assert.equal(error.inputIndex, 1);
    assert.equal(error.field, "matrixVersion");
    return true;
  });
});
