import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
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
  validateContinuation,
} from "./index.js";

const base = {
  specversion: "1.0", id: "evt-1", source: "urn:falcone:workflow",
  time: "2026-12-10T12:00:00.000Z", datacontenttype: "application/json",
  tenant: "t1", workspace: "w1", causationid: "evt-0",
};
const data = {
  runId: "run-1", nodeOccurrenceId: "occ-1", incidentId: "inc-1",
  incidentType: "policy-blocked-effect", runRevision: 3,
};
const opened = { ...base, type: "incident.opened", data };
const resolved = { ...base, type: "incident.resolved", data: { ...data, auditRecordRef: "audit-1" } };
const repair = {
  type: "repair.accepted", tenant: "t1", workspace: "w1", runId: "run-1", repairId: "rep-1",
  actor: "user-1", reason: "ambiguous outcome confirmed", priorRevision: 3, resultingAttemptId: "att-2",
};
const linked = {
  type: "attempt.linked", tenant: "t1", workspace: "w1", runId: "run-1",
  nodeOccurrenceId: "occ-1", attemptId: "att-2", priorAttemptId: "att-1",
};
const continuation = {
  type: "continuation.recorded", tenant: "t1", workspace: "w1", runId: "run-1", continuationId: "c-1",
  priorSegment: { runId: "run-1", firstSequence: 1, lastSequence: 10 },
  nextSegment: { runId: "run-1", firstSequence: 11 },
};
const without = (o: Record<string, unknown>, k: string) => {
  const { [k]: _omit, ...rest } = o;
  return rest;
};

test("incidentType lists exactly the seven FR-HUM-09 conditions", () => {
  assert.equal(incidentTypes.length, 7);
  assert.equal(isIncidentOpened(opened), true);
  for (const t of incidentTypes) assert.equal(isIncidentOpened({ ...opened, data: { ...data, incidentType: t } }), true);
  for (const t of ["other", "", 1, undefined]) assert.equal(isIncidentOpened({ ...opened, data: { ...data, incidentType: t } }), false);
});

test("incident guards accept valid and reject missing or extra fields", () => {
  assert.equal(isIncidentResolved(resolved), true);
  assert.equal(isIncidentResolved(opened), false);
  assert.equal(isIncidentOpened(resolved), false);
  for (const field of ["tenant", "workspace", "causationid", "data"]) {
    assert.equal(isIncidentOpened(without(opened, field)), false, field);
    assert.equal(isIncidentResolved(without(resolved, field)), false, field);
  }
  for (const field of ["runId", "nodeOccurrenceId", "incidentId", "incidentType", "runRevision"]) {
    assert.equal(isIncidentOpened({ ...opened, data: without(data, field) }), false, field);
    assert.equal(isIncidentResolved({ ...resolved, data: without(resolved.data, field) }), false, field);
  }
  assert.equal(isIncidentResolved({ ...resolved, data: without(resolved.data, "auditRecordRef") }), false);
  for (const extra of ["payload", "value", "secret", "token", "credential"]) {
    assert.equal(isIncidentOpened({ ...opened, [extra]: "x" }), false, extra);
    assert.equal(isIncidentResolved({ ...resolved, [extra]: "x" }), false, extra);
    assert.equal(isIncidentOpened({ ...opened, data: { ...data, [extra]: "x" } }), false, extra);
    assert.equal(isIncidentResolved({ ...resolved, data: { ...resolved.data, [extra]: "x" } }), false, extra);
  }
  // Context attributes moved out of the envelope must not reappear at top level.
  assert.equal(isIncidentOpened({ ...opened, runId: "run-1" }), false);
});

test("incident events conform to CloudEvents 1.0 attribute naming", () => {
  // Independent of the guards: checks the fixtures and the exported field lists
  // against the spec rule that attribute names are lowercase a-z0-9 only.
  const attributeName = /^[a-z0-9]{1,20}$/u;
  for (const event of [opened, resolved]) {
    for (const name of Object.keys(event)) assert.match(name, attributeName, name);
    for (const required of ["id", "source", "specversion", "type"]) assert.ok(required in event, required);
  }
  for (const list of [incidentOpenedFields, incidentResolvedFields]) {
    for (const name of list) assert.match(name, attributeName, name);
  }
  assert.deepEqual([...incidentOpenedDataFields], Object.keys(data));
  assert.deepEqual([...incidentResolvedDataFields], [...Object.keys(data), "auditRecordRef"]);
});

test("repair.accepted and attempt.linked guards", () => {
  assert.equal(isRepairAccepted(repair), true);
  assert.equal(isAttemptLinked(linked), true);
  for (const f of ["actor", "reason", "priorRevision", "resultingAttemptId"]) {
    assert.equal(isRepairAccepted(without(repair, f)), false, f);
  }
  assert.equal(isRepairAccepted({ ...repair, payload: "x" }), false);
  assert.equal(isAttemptLinked(without(linked, "priorAttemptId")), false);
  assert.equal(isAttemptLinked({ ...linked, secret: "x" }), false);
});

test("validateContinuation", () => {
  assert.equal(validateContinuation(continuation).ok, true);
  const code = (v: unknown) => { const r = validateContinuation(v); return r.ok ? "ok" : r.code; };
  const codes = historyContractV1.continuationViolationCodes;
  assert.equal(code({ ...continuation, priorSegment: { ...continuation.priorSegment, runId: "run-2" } }), codes.runMismatch);
  assert.equal(code({ ...continuation, nextSegment: { ...continuation.nextSegment, runId: "run-2" } }), codes.runMismatch);
  assert.equal(code({ ...continuation, nextSegment: { runId: "run-1", firstSequence: 10 } }), codes.sequenceOrder);
  assert.equal(code({ ...continuation, nextSegment: { runId: "run-1", firstSequence: 5 } }), codes.sequenceOrder);
  assert.equal(code({ ...continuation, priorSegment: { runId: "run-1", firstSequence: 11, lastSequence: 10 } }), codes.priorRangeInvalid);
  assert.equal(code({ ...continuation, extra: 1 }), codes.invalidShape);
  assert.equal(code(null), codes.invalidShape);
});

test("v1 contract matches the frozen catalogue", () => {
  const golden: unknown = JSON.parse(readFileSync(new URL("../src/catalogue-v1.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(JSON.stringify(historyContractV1)), golden);
});
