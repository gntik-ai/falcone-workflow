import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import {
  attemptLinkedFields,
  continuationRecordedFields,
  historyContractV1,
  incidentOpenedDataFields,
  incidentOpenedFields,
  incidentResolvedDataFields,
  incidentResolvedFields,
  incidentTypes,
  isAttemptLinked,
  isIncidentOpened,
  isIncidentResolved,
  isRepairAccepted,
  nextSegmentFields,
  priorSegmentFields,
  repairAcceptedFields,
  validateContinuation,
} from "@falcone-workflow/lifecycle-events";

type Schema = {
  $ref?: string;
  type?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: unknown;
  enum?: string[];
};
type Doc = { openapi: string; components: { schemas: Record<string, Schema> } };

const doc = parse(readFileSync(new URL("../../../openapi/history.yaml", import.meta.url), "utf8")) as Doc;
const golden = JSON.parse(
  readFileSync(new URL("../../../test/incidents/history-event-types-v1.json", import.meta.url), "utf8"),
) as { openapi: string; schemas: Record<string, Schema> };

const schemaNames = {
  "incident.opened": "IncidentOpened",
  "incident.resolved": "IncidentResolved",
  "repair.accepted": "RepairAccepted",
  "attempt.linked": "AttemptLinked",
  "continuation.recorded": "ContinuationRecorded",
} as const;

function* walk(value: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(value)) for (const v of value) yield* walk(v);
  else if (typeof value === "object" && value !== null) {
    yield value as Record<string, unknown>;
    for (const v of Object.values(value)) yield* walk(v);
  }
}

function resolveRef(ref: string): Schema {
  assert.match(ref, /^#\/components\/schemas\/[A-Za-z0-9]+$/);
  const target = doc.components.schemas[ref.split("/").at(-1)!];
  assert.ok(target, `unresolved ${ref}`);
  return target;
}

test("history.yaml is OpenAPI 3.1 with the five schemas and local refs", () => {
  assert.match(doc.openapi, /^3\.1\.\d+$/);
  for (const name of Object.values(schemaNames)) assert.ok(doc.components.schemas[name], name);
  for (const node of walk(doc)) {
    if (typeof node.$ref === "string") resolveRef(node.$ref);
  }
});

test("each schema is closed, requires every property and carries no payload or secret field", () => {
  for (const name of Object.values(schemaNames)) {
    const schema = doc.components.schemas[name]!;
    assert.equal(schema.type, "object", name);
    assert.equal(schema.additionalProperties, false, name);
    const properties = Object.keys(schema.properties ?? {});
    assert.deepEqual([...(schema.required ?? [])].sort(), [...properties].sort(), name);
    for (const field of properties) {
      assert.doesNotMatch(field, /payload|value|secret|token|credential|password|input|output/i, `${name}.${field}`);
    }
    for (const node of walk(schema)) {
      if (node.type === "object") assert.equal(node.additionalProperties, false, name);
    }
  }
});

test("guard field lists equal the schema properties", () => {
  const props = (name: string) => Object.keys(doc.components.schemas[name]!.properties ?? {});
  assert.deepEqual([...incidentOpenedFields], props("IncidentOpened"));
  assert.deepEqual([...incidentResolvedFields], props("IncidentResolved"));
  assert.deepEqual([...repairAcceptedFields], props("RepairAccepted"));
  assert.deepEqual([...attemptLinkedFields], props("AttemptLinked"));
  assert.deepEqual([...continuationRecordedFields], props("ContinuationRecorded"));
  const continuation = doc.components.schemas["ContinuationRecorded"]!.properties!;
  assert.deepEqual([...priorSegmentFields], Object.keys(continuation["priorSegment"]!.properties!));
  assert.deepEqual([...nextSegmentFields], Object.keys(continuation["nextSegment"]!.properties!));
  for (const [name, list] of [["IncidentOpened", incidentOpenedDataFields], ["IncidentResolved", incidentResolvedDataFields]] as const) {
    assert.deepEqual([...list], Object.keys(doc.components.schemas[name]!.properties!["data"]!.properties!), name);
  }
  assert.deepEqual(
    incidentTypes,
    doc.components.schemas["IncidentOpened"]!.properties!["data"]!.properties!["incidentType"]!.enum,
  );
});

test("incident schemas follow CloudEvents 1.0 attribute naming", () => {
  // Checked on the YAML alone so the guards and schema cannot agree on an invalid envelope.
  for (const name of ["IncidentOpened", "IncidentResolved"]) {
    const schema = doc.components.schemas[name]!;
    for (const attribute of Object.keys(schema.properties!)) assert.match(attribute, /^[a-z0-9]{1,20}$/, `${name}.${attribute}`);
    for (const required of ["specversion", "id", "source", "type"]) assert.ok(schema.required!.includes(required), `${name}.${required}`);
    assert.ok(schema.required!.includes("data"), name);
  }
});

test("golden v1 shapes are unchanged", () => {
  assert.equal(golden.openapi, "3.1.0");
  assert.deepEqual(
    Object.fromEntries(Object.values(schemaNames).map((name) => [name, doc.components.schemas[name]])),
    golden.schemas,
  );
  for (const [type, name] of Object.entries(schemaNames)) {
    assert.deepEqual(
      JSON.parse(JSON.stringify(historyContractV1.schemas[type as keyof typeof schemaNames])),
      golden.schemas[name],
      type,
    );
  }
});

const base = {
  specversion: "1.0", id: "evt-1", source: "urn:falcone:workflow",
  time: "2026-12-10T12:00:00.000Z", datacontenttype: "application/json",
  tenant: "t1", workspace: "w1", causationid: "evt-0",
};
const data = {
  runId: "run-1", nodeOccurrenceId: "occ-1", incidentId: "inc-1",
  incidentType: "undeliverable-signal", runRevision: 2,
};

test("guards run on fixtures", () => {
  assert.equal(isIncidentOpened({ ...base, type: "incident.opened", data }), true);
  assert.equal(isIncidentResolved({ ...base, type: "incident.resolved", data: { ...data, auditRecordRef: "a-1" } }), true);
  assert.equal(isIncidentOpened({ ...base, type: "incident.opened", payload: {}, data }), false);
  assert.equal(isRepairAccepted({
    type: "repair.accepted", tenant: "t1", workspace: "w1", runId: "run-1", repairId: "r-1",
    actor: "u-1", reason: "confirmed", priorRevision: 2, resultingAttemptId: "att-2",
  }), true);
  assert.equal(isAttemptLinked({
    type: "attempt.linked", tenant: "t1", workspace: "w1", runId: "run-1",
    nodeOccurrenceId: "occ-1", attemptId: "att-2", priorAttemptId: "att-1",
  }), true);
  assert.equal(validateContinuation({
    type: "continuation.recorded", tenant: "t1", workspace: "w1", runId: "run-1", continuationId: "c-1",
    priorSegment: { runId: "run-1", firstSequence: 1, lastSequence: 5 },
    nextSegment: { runId: "run-1", firstSequence: 6 },
  }).ok, true);
});
