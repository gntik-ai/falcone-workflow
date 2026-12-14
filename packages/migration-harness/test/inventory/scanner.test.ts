import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { scanInventory, type ScanOptions } from "../../src/inventory/scanner.js";
import { KINDS, REPOSITORIES, validateRecord } from "../../src/inventory/schema.js";

// Synthetic markers are generated at runtime; these are not credentials.
function fixture() {
  const root = mkdtempSync(join(process.cwd(), ".inventory-test-"));
  const sentinels = Array.from({ length: 6 }, () => `sentinel-${randomUUID()}`);
  const trees = Object.fromEntries(REPOSITORIES.map(repo => [repo, join(root, repo.split("/")[1]!)])) as ScanOptions["trees"];
  const commits: Record<string, string> = {};
  const source = [
    'import { Connection } from "@temporalio/client";',
    'defineWorkflow("example");',
    'Worker.create({ activities: {} });',
    'registerTaskAdapter("example");',
    'patched("version-one");',
    `Connection.connect({ apiKey: "${sentinels[0]}" });`,
  ].join("\n");
  const manifest = [
    'apiVersion: v1',
    'kind: Pod',
    'spec:',
    '  containers:',
    '    - name: runner',
    '      env:',
    '        - name: TEMPORAL_ADDRESS',
    `          value: "temporal://user:${sentinels[1]}@temporal.internal:7233/path?key=discard"`,
    '        - name: AUTH',
    '          valueFrom:',
    '            secretKeyRef:',
    '              name: temporal-auth',
    '              key: api-key',
    '        - name: OTHER',
    `          value: "${sentinels[2]}"`,
    '---',
    'kind: Secret',
    'metadata:',
    '  name: ignored-secret',
    'data:',
    `  token: ${sentinels[3]}`,
    'stringData:',
    `  password: ${sentinels[4]}`,
    '  pem: |',
    '    -----BEGIN PRIVATE KEY-----',
    `    ${sentinels[5]}`,
    '    -----END PRIVATE KEY-----',
  ].join("\n");
  for (const repo of REPOSITORIES) {
    const tree = trees[repo]; mkdirSync(tree);
    const git = (...args: string[]) => execFileSync("git", ["-C", tree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init");
    writeFileSync(join(tree, repo === REPOSITORIES[0] ? "source.ts" : repo === REPOSITORIES[1] ? "manifest.yaml" : "empty.json"), repo === REPOSITORIES[0] ? source : repo === REPOSITORIES[1] ? manifest : "{}");
    if (repo === REPOSITORIES[2]) symlinkSync("../falcone/source.ts", join(tree, "ignored-link.ts"));
    git("add", ".");
    git("-c", "user.name=Inventory Test", "-c", "user.email=inventory@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    commits[repo] = git("rev-parse", "HEAD");
  }
  // Use the delivered ctr-contract-fixtures example, not a bespoke pin format.
  const matrix = join(root, "matrix.json");
  const delivered = JSON.parse(readFileSync(new URL("../../../../contract-fixtures/examples/repository.json", import.meta.url), "utf8"));
  delivered.inspectedFalconeCommit = commits[REPOSITORIES[0]];
  delivered.entries = [];
  writeFileSync(matrix, JSON.stringify(delivered));
  const options = { matrix, trees };
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL("../../src/inventory/cli.js", import.meta.url)), matrix, ...REPOSITORIES.map(r => trees[r])], { encoding: "utf8" });
  return { root, sentinels, commits, options, cli, delivered, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("one record per item, exact source locations, commits, provenance and v1 schema", () => {
  const f = fixture();
  try {
    const records = scanInventory(f.options);
    assert.equal(records.length, KINDS.length);
    assert.deepEqual(new Set(records.map(r => r.kind)), new Set(KINDS));
    for (const [i, record] of records.entries()) {
      assert.equal(validateRecord(record), record);
      assert.equal(record.provenance, "repository-inspection");
      assert.equal(record.commit, f.commits[record.repository]);
      assert.equal(record.inspectedFalconeCommit, f.delivered.inspectedFalconeCommit);
      assert.equal(record.location.path, i < 6 ? "source.ts" : "manifest.yaml");
      assert.equal(record.location.line, i < 6 ? i + 1 : i === 6 ? 8 : 12);
    }
    const result = f.cli(); assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), records);
  } finally { f.cleanup(); }
});

test("manifest and direct-client output excludes all synthetic sensitive values", () => {
  const f = fixture();
  try {
    const records = scanInventory(f.options);
    const output = JSON.stringify(records);
    for (const marker of f.sentinels) assert.ok(!output.includes(marker));
    assert.ok(!output.includes("PRIVATE KEY"));
    assert.ok(!output.includes("discard"));
    assert.ok(records.some(r => r.kind === "direct-client-caller" && r.location.line === 6));
    assert.deepEqual(records.find(r => r.kind === "secret-reference")?.secret, { name: "temporal-auth", key: "api-key" });
    assert.deepEqual(records.find(r => r.kind === "temporal-endpoint")?.endpoint, { host: "temporal.internal", port: 7233 });
  } finally { f.cleanup(); }
});

for (const failure of ["missing pin", "unreadable pin", "no Falcone commit", "different Falcone commit", "undeterminable tree commit"] as const) {
  test(`${failure}: nonzero CLI exit and zero records`, () => {
    const f = fixture();
    try {
      if (failure === "missing pin") rmSync(f.options.matrix);
      if (failure === "unreadable pin") { rmSync(f.options.matrix); mkdirSync(f.options.matrix); }
      if (failure === "no Falcone commit") { delete f.delivered.inspectedFalconeCommit; writeFileSync(f.options.matrix, JSON.stringify(f.delivered)); }
      if (failure === "different Falcone commit") { f.delivered.inspectedFalconeCommit = "f".repeat(40); writeFileSync(f.options.matrix, JSON.stringify(f.delivered)); }
      if (failure === "undeterminable tree commit") rmSync(join(f.options.trees[REPOSITORIES[2]], ".git"), { recursive: true });
      assert.throws(() => scanInventory(f.options), /Repository inventory failed/);
      const result = f.cli();
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      for (const marker of f.sentinels) assert.ok(!result.stderr.includes(marker));
    } finally { f.cleanup(); }
  });
}

test("schema rejects unknown fields, traversal, excerpts and malformed endpoints", () => {
  const f = fixture();
  try {
    const r = scanInventory(f.options)[0]!;
    for (const invalid of [{ ...r, schemaVersion: 2 }, { ...r, source: "excerpt" }, { ...r, notes: "source text" }, { ...r, location: { path: "../escape", line: 1 } }, { ...r, kind: "temporal-endpoint", endpoint: { host: "user:password@host", port: 7233 } }]) assert.throws(() => validateRecord(invalid));
  } finally { f.cleanup(); }
});

test("scan committed blobs only; ignore symlinks and untracked changes", () => {
  const f = fixture();
  try {
    const expected = scanInventory(f.options);
    writeFileSync(join(f.options.trees[REPOSITORIES[0]], "source.ts"), "not the committed source");
    writeFileSync(join(f.options.trees[REPOSITORIES[0]], "untracked.ts"), "Connection.connect({});");
    assert.deepEqual(scanInventory(f.options), expected);
  } finally { f.cleanup(); }
});

test("aliases, shorthand activity registrations, Helm masking and value-free errors", () => {
  const f = fixture();
  try {
    const tree = f.options.trees[REPOSITORIES[2]];
    writeFileSync(join(tree, "aliases.ts"), [
      'import { Connection as C, patched as patch } from "@temporalio/client";',
      'C.connect({});',
      'patch("v2");',
      'Worker.create({ activities });',
      'workflowClient.workflow.start("name");',
    ].join("\n"));
    writeFileSync(join(tree, "helm.yaml"), [
      '{{- if .Values.enabled }}',
      'name: {{ .Release.Name }}',
      'env:',
      '  - name: TEMPORAL_ADDRESS',
      '    value: temporal.internal:7233',
      '  - name: TEMPORAL_OTHER_ADDRESS',
      '    value: {{ .Values.endpoint }}',
      '{{- end }}',
    ].join("\n"));
    const git = (...args: string[]) => execFileSync("git", ["-C", tree, ...args], { stdio: "pipe" });
    git("add", "."); git("-c", "user.name=Inventory Test", "-c", "user.email=inventory@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "more fixtures");
    const records = scanInventory(f.options).filter(r => r.repository === REPOSITORIES[2]);
    assert.deepEqual(records.map(r => [r.kind, r.location.line]), [["sdk-import", 1], ["direct-client-caller", 2], ["version-marker", 3], ["activity-registration", 4], ["direct-client-caller", 5], ["temporal-endpoint", 5]]);
    writeFileSync(join(tree, "invalid.yaml"), `invalid: [${f.sentinels[0]}`);
    git("add", "."); git("-c", "user.name=Inventory Test", "-c", "user.email=inventory@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "invalid fixture");
    const result = f.cli(); assert.equal(result.status, 1); assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(f.sentinels[0]!));
  } finally { f.cleanup(); }
});
