import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { assertDefinitionProvenance, definitionFixtures, definitionsMatrix, loadDefinitionsMatrix } from "../src/matrix/definitions.js";

const directory = new URL("../../fixtures/", import.meta.url);
const matrix = loadDefinitionsMatrix(directory);
const get = (id: string) => {
  const entry = matrix.entries.find(e => e.id === id);
  assert.ok(entry, id);
  return entry.fixture as Record<string, any>;
};
const pinnedDiagnostics = [
  {
    "code": "FLW-E001",
    "rule": "Node IDs MUST be unique within the flow document",
    "kind": "graph",
    "seam": null
  },
  {
    "code": "FLW-E002",
    "rule": "The node graph MUST be acyclic (no cycle reachable via next, branches, steps, or arm edges)",
    "kind": "graph",
    "seam": null
  },
  {
    "code": "FLW-E003",
    "rule": "Every node ID referenced in an edge MUST exist in the nodes array",
    "kind": "graph",
    "seam": null
  },
  {
    "code": "FLW-E004",
    "rule": "Every sub-flow node's flowId + flowVersion reference MUST be resolvable at validation time when a resolver is provided",
    "kind": "reference",
    "seam": "resolveSubFlow"
  },
  {
    "code": "FLW-E005",
    "rule": "Expression strings MUST be parseable by the configured expression engine",
    "kind": "expression",
    "seam": "expressionEngine"
  },
  {
    "code": "FLW-E006",
    "rule": "Every taskType value MUST exist in the task-type catalog provided to the validator",
    "kind": "catalog",
    "seam": "taskTypeCatalog"
  },
  {
    "code": "FLW-E007",
    "rule": "A cron trigger schedule field MUST be a valid POSIX cron expression (5 or 6 fields)",
    "kind": "trigger",
    "seam": null
  },
  {
    "code": "FLW-E008",
    "rule": "A wait node's duration field MUST be a valid ISO 8601 duration string",
    "kind": "node",
    "seam": null
  },
  {
    "code": "FLW-E009",
    "rule": "A branch node MUST have at least two condition arms or one condition arm plus a default arm",
    "kind": "node",
    "seam": null
  }
];
test("definition and catalog operations include request/response contracts", () => {
  const methods = { create: "POST", read: "GET", update: "PATCH", delete: "DELETE", list: "GET", publish: "POST", validate: "POST", catalog: "GET" };
  for (const [operation, method] of Object.entries(methods)) {
    const f = get(operation === "catalog" ? "catalog.catalog" : "definitions." + operation);
    assert.equal(f.operation, operation);
    assert.equal(f.method, method);
    assert.equal(f.statusCode, ["create", "publish"].includes(operation) ? 201 : 200);
    assert.equal(f.route, operation === "catalog" ? "/v1/flows/workspaces/{workspaceId}/task-types" :
      "/v1/flows/workspaces/{workspaceId}/flows" +
      (["create", "list"].includes(operation) ? "" : "/{flowId}" + (operation === "publish" ? "/versions" : operation === "validate" ? "/validate" : "")));
    for (const key of ["request", "response", "responseSchema", "errorEnvelope", "roleOutcome", "identifiers"]) assert.ok(f[key], operation + ": " + key);
    assertDefinitionProvenance(f);
    if (["create", "update", "delete", "publish"].includes(operation)) {
      assert.deepEqual(f.writeCapableRoles, ["tenant_owner", "tenant_admin", "workspace_owner", "workspace_admin", "platform_admin", "superadmin"]);
      assert.match(f.roleOutcome, /403 for API-key identity/);
    }
  }
});
test("diagnostic codes, rules and kinds equal the pinned normative entries", () => {
  assert.deepEqual(get("definitions.diagnostics").diagnostics, pinnedDiagnostics);
  assert.equal(new Set(pinnedDiagnostics.map(d => d.code)).size, 9);
  for (const field of ["code", "rule", "kind"]) {
    const changed = structuredClone(get("definitions.diagnostics").diagnostics);
    changed[0][field] = changed[1][field] + "-changed";
    assert.notDeepEqual(changed, pinnedDiagnostics);
  }
});
test("v1 schema is pinned without structural drift", () => {
  const schema = get("definitions.schema-v1").schema;
  assert.deepEqual(schema.properties.apiVersion.enum, ["v1.0"]);
  assert.equal(createHash("sha256").update(JSON.stringify(schema)).digest("hex"), "8dc89267517bde8bb66cd0a4ac1ef40260f69853820895007120b8acc1a593c3");
});
test("matrix and disk inventory are bijective, with fallback blocked", () => {
  const disk = ["definitions", "catalog"].flatMap(dir => readdirSync(new URL(dir + "/", directory))
    .filter(name => name.endsWith(".json")).map(name => dir + "/" + name)).sort();
  assert.deepEqual(definitionFixtures.map(e => e.file).sort(), disk);
  assert.equal(new Set(definitionFixtures.map(e => e.id)).size, disk.length);
  assert.equal(matrix.entries.find(e => e.id === "catalog.echo-fallback")?.classification, "migration blocker");
  assert.deepEqual(get("catalog.registry").registry.map((r: any) => r.taskType).sort(),
    ["largeTask.run", "db.query", "storage.put", "storage.get", "functions.invoke", "events.publish", "http.request", "email.send", "llm.complete", "llm.batch"].sort());
  assert.throws(() => definitionsMatrix([...matrix.entries, matrix.entries[0]]));
  const changed = structuredClone(matrix.entries);
  delete (changed[0] as any).classification;
  assert.throws(() => definitionsMatrix(changed));
});
test("provenance and capture boundaries reject invalid samples", () => {
  const f = get("definitions.read");
  assert.throws(() => assertDefinitionProvenance({ ...f, provenance: undefined }));
  assert.throws(() => assertDefinitionProvenance({ ...f, provenance: { ...f.provenance, commit: "wrong" } }));
  const observed = { ...f, provenance: { kind: "staging-observed", method: "GET", namespace: "in-falcone-staging", route: f.route, capturedAt: "2026-10-22T00:00:00Z", request: { headers: { accept: "application/json" } } } };
  assertDefinitionProvenance(observed);
  for (const method of ["POST", "PATCH", "DELETE", "PUT"]) assert.throws(() => assertDefinitionProvenance({ ...observed, method, provenance: { ...observed.provenance, method } }));
  assert.throws(() => assertDefinitionProvenance({ ...observed, provenance: { ...observed.provenance, namespace: "other" } }));
  for (const operation of ["create", "update", "delete", "publish"]) assert.throws(() => assertDefinitionProvenance({ ...observed, operation }));
  for (const header of ["Authorization", "Cookie", "Set-Cookie", "X-Unknown"]) {
    assert.throws(() => assertDefinitionProvenance({ ...observed, provenance: { ...observed.provenance, request: { headers: { [header]: "synthetic" } } } }));
  }
});
test("credential scanning rejects planted synthetic values without exposing them", () => {
  const f = get("definitions.read");
  for (const header of ["Authorization", "Cookie", "Set-Cookie"]) assert.throws(() => assertDefinitionProvenance({ ...f, headers: { [header]: "synthetic" } }));
  // Assemble deliberately invalid samples at runtime; no credential is stored.
  for (const value of ["Bearer" + " " + "synthetic", ["aaa", "bbb", "ccc"].join(".")]) assert.throws(() => assertDefinitionProvenance({ ...f, sample: value }));
});

