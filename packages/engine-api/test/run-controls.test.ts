import assert from "node:assert/strict";
import { createHash } from 'node:crypto';
import { readFileSync } from "node:fs";
import test from "node:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import { Ajv } from "ajv";
import { parse } from "yaml";

const doc = parse(readFileSync(new URL("../../openapi/run-controls.yaml", import.meta.url), "utf8"));
const schema = JSON.parse(readFileSync(new URL("../../contracts/engine-run-controls-v1/schema.json", import.meta.url), "utf8"));
const pinned = JSON.parse(readFileSync(new URL("../../contracts/engine-run-v1/schema.json", import.meta.url), "utf8"));
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(schema);
const valid = (name: string, value: unknown) => ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);

test("run controls document is valid OpenAPI and adds only new routes", async () => {
  await SwaggerParser.validate(structuredClone(doc), { resolve: { external: false } });
  assert.deepEqual(Object.keys(doc.paths).sort(), ["/runs", "/runs/{runId}/cancel", "/runs/{runId}/events", "/runs/{runId}/nodes", "/runs/{runId}/nodes/{nodeId}/decision", "/runs/{runId}/rerun"]);
  const text = JSON.stringify(doc);
  assert.doesNotMatch(text.replace(/"description":"[^"]*"/g, ""), /tenant|workspace|actor/i);
});

test("the additive schema never redefines the pinned alpha contract", () => {
  for (const name of Object.keys(schema.definitions)) assert.equal(Object.hasOwn(pinned.definitions, name), false, name);
  for (const name of Object.keys(schema.definitions)) ajv.compile({ $ref: `${schema.$id}#/definitions/${name}` });
});

test("documented bounds and closed lists", () => {
  const param = (path: string, name: string) => doc.paths[path].get.parameters.find((p: any) => p.name === name).schema;
  assert.equal(param("/runs", "status").type, "array");
  assert.equal(param("/runs", "status").maxItems, 7);
  assert.equal(param("/runs", "status").items.enum.length, 8);
  for (const name of ["startedAfter", "startedBefore"]) assert.equal(param("/runs", name).format, "date-time");
  const status = doc.paths["/runs"].get.parameters.find((p: any) => p.name === "status");
  assert.equal(status.style, "form"); assert.equal(status.explode, true);
  assert.equal(param("/runs/{runId}/events", "limit").maximum, 500);
  assert.equal(param("/runs/{runId}/events", "wait").maximum, 20);
  assert.deepEqual(param("/runs/{runId}/events", "include").enum, ["data"]);
  assert.deepEqual(doc.components.schemas.RunNode.properties.status.enum, ["pending", "ready", "running", "waiting", "done", "failed", "skipped", "cancelled"]);
  assert.deepEqual(doc.components.schemas.RunEvent.properties.kind.enum, schema.definitions.RunEvent.properties.kind.enum);
  assert.match(doc.paths["/runs/{runId}/cancel"].post.description, /Work already sent out is NOT undone/);
  assert.deepEqual(Object.keys(doc.paths["/runs/{runId}/cancel"].post.responses).sort(), ["200", "400", "404", "409"]);
});

test("requests and responses", () => {
  assert.ok(valid("CancelRunRequest", { idempotencyKey: "k", reason: "why" }));
  for (const bad of [{}, { idempotencyKey: "" }, { idempotencyKey: "k", extra: 1 }, { idempotencyKey: "k", reason: 1 }, { idempotencyKey: "k", tenantId: "t" }]) assert.equal(valid("CancelRunRequest", bad), false);
  assert.ok(valid("RerunRequest", { idempotencyKey: "k" }));
  assert.equal(valid("RerunRequest", { idempotencyKey: "k", input: {} }), false);
  assert.ok(valid("AlreadyTerminal", { reason: "already_terminal", runId: "r", executionStatus: "terminal", terminalOutcome: "succeeded" }));
  assert.ok(valid("RunEvents", { events: [{ sequence: 1, at: "2026-12-24T10:00:00.000Z", kind: "node.started", nodeId: "a", attempt: 1, truncated: true, input: "x" }, { sequence: 2, kind: "unknown" }], nextAfter: 2, terminal: false }));
  assert.equal(valid("RunEvents", { events: [{ sequence: 1, kind: "invented" }], nextAfter: 1, terminal: false }), false);
  assert.ok(valid("RunList", { runs: [{ runId: "r", flowRef: "f", definitionVersion: "1", status: "terminal", outcome: "failed", startedAt: "2026-12-24T10:00:00.000Z", finishedAt: "2026-12-24T10:00:01.000Z", rerunOf: "q" }], nextCursor: "c" }));
  assert.equal(valid("RunList", { runs: [{ runId: "r", status: "terminal", outcome: "failed", input: {} }] }), false);
  assert.ok(valid("RunNodes", { runId: "r", nodes: [{ nodeId: "a", status: "waiting", attempt: 2, startedAt: "2026-12-24T10:00:00.000Z" }] }));
  assert.equal(valid("RunNodes", { runId: "r", nodes: [{ nodeId: "a", status: "paused" }] }), false);
  assert.ok(valid("RerunReceipt", { runId: "n", acceptance: "accepted", rerunOf: "r" }));
});


test("approval decisions validate against the published consumer contract", () => {
  const decision = {approved: true, comment: "reviewed", decidedBy: "reviewer", decidedAt: "2026-12-25T10:00:00.000Z"};
  assert.ok(valid("DecisionRequest", {idempotencyKey: "k", approved: true, decidedBy: "reviewer"}));
  assert.equal(valid("DecisionRequest", {idempotencyKey: "k", approved: true, decidedBy: "reviewer", comment: "bad\u0000comment"}), false);
  assert.ok(valid("DecisionReceipt", decision));
  assert.ok(valid("DecisionReceipt", {...decision, approved: false, decidedBy: null, comment: null}));
  assert.equal(valid("DecisionReceipt", {...decision, approved: "yes"}), false);
  assert.ok(valid("AlreadyDecided", {reason: "already_decided", decidedBy: null, decidedAt: decision.decidedAt}));
  assert.ok(valid("NotWaiting", {reason: "not_waiting"}));
  assert.ok(valid("RunNode", {nodeId: "a", status: "done", decision}));
  const {comment, ...redacted} = decision;
  assert.ok(valid("RunNode", {nodeId: "a", status: "done", decision: redacted}));
  for (const kind of ["node.waiting", "node.decided"]) assert.ok(valid("RunEvent", {sequence: 1, kind}));
  assert.deepEqual(doc.paths["/runs/{runId}/nodes"].get.parameters.find((p: any) => p.name === "include").schema.enum, ["data"]);
  for (const name of ["ApprovalDecision", "DecisionRequest", "DecisionReceipt", "AlreadyDecided", "NotWaiting"]) assert.ok(doc.components.schemas[name]);
});

 test("failure handler additions match the published OpenAPI", () => {
  for (const outcome of ["cancelled", "failed"]) assert.ok(valid("CancelReceipt", {runId:"r", executionStatus:"terminal", terminalOutcome:outcome}));
  assert.equal(valid("CancelReceipt", {runId:"r", executionStatus:"terminal", terminalOutcome:"succeeded"}), false);
  assert.ok(valid("RunNode", {nodeId:"failure", status:"done", output:{handled:true}}));
  for (const name of ["CancelReceipt", "RunNode"]) {
    const documented = JSON.parse(JSON.stringify(doc.components.schemas[name]).replaceAll("#/components/schemas/", "#/definitions/"));
    assert.deepEqual(documented, schema.definitions[name]);
  }
});

test("sub-flow parent and child links match the published OpenAPI", () => {
  assert.ok(valid("RunNodes", { runId: "p", nodes: [{ nodeId: "each", status: "running", children: [{ runId: "c", index: 0 }] }] }));
  assert.ok(valid("RunNodes", { runId: "c", parent: { runId: "p", nodeId: "each", index: 0 }, nodes: [] }));
  assert.equal(valid("RunNodes", { runId: "c", parent: { runId: "p" }, nodes: [] }), false);
  assert.equal(valid("RunNode", { nodeId: "a", status: "waiting", children: [{ runId: "c", workspaceId: "w" }] }), false);
  for (const name of ["RunNode", "RunNodes", "ChildRunLink", "ParentRunLink"]) {
    const documented = JSON.parse(JSON.stringify(doc.components.schemas[name]).replaceAll("#/components/schemas/", "#/definitions/"));
    assert.deepEqual(documented, schema.definitions[name]);
  }
});


test("failed continuation has closed options, lineage and stable refusals", () => {
  assert.ok(valid("RerunRequest", { idempotencyKey: "k", from: "failed", repeatUnknown: true }));
  for (const bad of [{from:"selected"}, {repeatUnknown:"true"}, {input:{}}, {definitionVersion:"2"}])
    assert.equal(valid("RerunRequest", {idempotencyKey:"k", ...bad}), false);
  assert.ok(valid("RerunReceipt", {runId:"new", acceptance:"accepted", rerunOf:"old", resumedFrom:["b"]}));
  assert.ok(valid("RunNode", {nodeId:"a", status:"done", reused:true, output:42, truncated:true}));
  for (const reason of ["run_not_failed", "child_run", "state_unavailable", "start_request_unavailable", "unsupported_plan", "idempotency_conflict"])
    assert.ok(valid("RerunUnavailable", {reason}));
  assert.ok(valid("RerunUnavailable", {reason:"outcome_unknown", stepIds:["b"]}));
});


test("failed continuation contract and generated types match the extension manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../contracts/engine-run-controls-v1/failed-continuation-manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.extension, "failed-continuation");
  for (const [path, hash] of Object.entries(manifest.files)) {
    const bytes = readFileSync(new URL(`../../${path}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, path);
  }
});
test("approval form values and refusal are published without exposing answers", () => {
  const request = {idempotencyKey:"form", approved:true, decidedBy:"reviewer", values:{amount:42}};
  assert.ok(valid("DecisionRequest",request));
  assert.equal(valid("DecisionRequest",{...request,values:[]}),false);
  const receipt = {approved:true,decidedBy:"reviewer",decidedAt:"2027-01-02T10:00:00.000Z",values:request.values};
  assert.ok(valid("DecisionReceipt",receipt));
  assert.ok(valid("InvalidValues",{reason:"invalid_values",field:"amount",detail:"invalid_type"}));
  assert.equal(valid("InvalidValues",{reason:"invalid_values",field:"amount",detail:"invalid_type",value:"secret"}),false);
  assert.ok(doc.paths["/runs/{runId}/nodes/{nodeId}/decision"].post.responses["422"]);
  for (const name of ["DecisionRequest", "InvalidValues"]) {
    const documented = JSON.parse(JSON.stringify(doc.components.schemas[name]).replaceAll("#/components/schemas/", "#/definitions/"));
    assert.deepEqual(documented, schema.definitions[name]);
  }
});

test('approval notice events and counters match the published contract', () => {
  for (const kind of ['notice.sent','notice.failed']) assert.ok(valid('RunEvent',{sequence:1,kind,nodeId:'a',number:1,noticeKind:'reminder'}));
  assert.ok(valid('RunNode',{nodeId:'a',status:'waiting',remindersSent:10}));
  assert.ok(valid('RunNode',{nodeId:'a',status:'waiting',remindersSent:0,nextReminderAt:'2027-01-02T00:05:00Z'}));
  assert.equal(valid('RunNode',{nodeId:'a',status:'waiting',remindersSent:11}),false);
  assert.equal(valid('RunEvent',{sequence:1,kind:'notice.sent',noticeKind:'invented'}),false);
});

test("message wait node metadata has the same bounds in OpenAPI and JSON schema", () => {
  for (const name of ["message", "key"]) assert.deepEqual(doc.components.schemas.RunNode.properties[name], schema.definitions.RunNode.properties[name]);
  const node = {nodeId:"m",status:"waiting",message:"order.ready",key:"order-1"};
  assert.ok(valid("RunNode",node));
  for (const change of [{message:"Bad"},{message:""},{key:""},{key:"x".repeat(201)},{payload:{secret:true}}]) {
    assert.equal(valid("RunNode",{...node,...change}),false);
  }
});
