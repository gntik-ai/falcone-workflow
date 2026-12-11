/**
 * v1 incident lifecycle events and repair/lineage history records.
 * Contracts only: no field carries a payload value or a credential.
 */

export const incidentTypes = [
  "retries-exhausted-alert-only",
  "ambiguous-external-outcome",
  "expression-evaluation-error",
  "payload-missing-or-hash-mismatch",
  "credential-expired-or-revoked",
  "policy-blocked-effect",
  "undeliverable-signal",
] as const;
export type IncidentType = (typeof incidentTypes)[number];

type Kind =
  | { kind: "id" }
  | { kind: "text" }
  | { kind: "const"; value: string }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "int" }
  | { kind: "time" }
  | { kind: "object"; spec: Spec };
export type Spec = Readonly<Record<string, Kind>>;

const id: Kind = { kind: "id" };
const int: Kind = { kind: "int" };
const constant = (value: string): Kind => ({ kind: "const", value });

export const identifierPattern = "^[A-Za-z0-9][A-Za-z0-9._:-]*$";
export const historyEventSource = "urn:falcone:workflow";
const identifierRe = new RegExp(identifierPattern, "u");
const instantRe = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;
export const textMaxLength = 1024;

function envelope(type: string): Spec {
  return {
    specversion: constant("1.0"),
    id,
    source: constant(historyEventSource),
    type: constant(type),
    time: { kind: "time" },
    datacontenttype: constant("application/json"),
    tenant: id,
    workspace: id,
    causationid: id,
  };
}

// CloudEvents extension attribute names must be lowercase a-z0-9 only, so
// run-scoped identifiers live in the closed `data` object, not at top level.
const incidentDataCommon: Spec = {
  runId: id,
  nodeOccurrenceId: id,
  incidentId: id,
  incidentType: { kind: "enum", values: incidentTypes },
  runRevision: int,
};
export const incidentOpenedDataSpec: Spec = incidentDataCommon;
export const incidentResolvedDataSpec: Spec = { ...incidentDataCommon, auditRecordRef: id };

export const incidentOpenedSpec: Spec = {
  ...envelope("incident.opened"),
  data: { kind: "object", spec: incidentOpenedDataSpec },
};
export const incidentResolvedSpec: Spec = {
  ...envelope("incident.resolved"),
  data: { kind: "object", spec: incidentResolvedDataSpec },
};

const recordBase = (type: string): Spec => ({
  type: constant(type),
  tenant: id,
  workspace: id,
  runId: id,
});

export const repairAcceptedSpec: Spec = {
  ...recordBase("repair.accepted"),
  repairId: id,
  actor: id,
  reason: { kind: "text" },
  priorRevision: int,
  resultingAttemptId: id,
};
export const attemptLinkedSpec: Spec = {
  ...recordBase("attempt.linked"),
  nodeOccurrenceId: id,
  attemptId: id,
  priorAttemptId: id,
};

const priorSegmentSpec: Spec = { runId: id, firstSequence: int, lastSequence: int };
const nextSegmentSpec: Spec = { runId: id, firstSequence: int };
export const continuationRecordedSpec: Spec = {
  ...recordBase("continuation.recorded"),
  continuationId: id,
  priorSegment: { kind: "object", spec: priorSegmentSpec },
  nextSegment: { kind: "object", spec: nextSegmentSpec },
};

export const incidentOpenedFields: readonly string[] = Object.freeze(Object.keys(incidentOpenedSpec));
export const incidentResolvedFields: readonly string[] = Object.freeze(Object.keys(incidentResolvedSpec));
export const incidentOpenedDataFields: readonly string[] = Object.freeze(Object.keys(incidentOpenedDataSpec));
export const incidentResolvedDataFields: readonly string[] = Object.freeze(Object.keys(incidentResolvedDataSpec));
export const repairAcceptedFields: readonly string[] = Object.freeze(Object.keys(repairAcceptedSpec));
export const attemptLinkedFields: readonly string[] = Object.freeze(Object.keys(attemptLinkedSpec));
export const continuationRecordedFields: readonly string[] = Object.freeze(Object.keys(continuationRecordedSpec));
export const priorSegmentFields: readonly string[] = Object.freeze(Object.keys(priorSegmentSpec));
export const nextSegmentFields: readonly string[] = Object.freeze(Object.keys(nextSegmentSpec));

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function matchesKind(kind: Kind, value: unknown): boolean {
  switch (kind.kind) {
    case "id": return typeof value === "string" && identifierRe.test(value);
    case "text": return typeof value === "string" && value.length >= 1 && value.length <= textMaxLength;
    case "const": return value === kind.value;
    case "enum": return typeof value === "string" && kind.values.includes(value);
    case "int": return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    case "time": {
      if (typeof value !== "string" || !instantRe.test(value)) return false;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) && date.toISOString() === value;
    }
    case "object": return matchesSpec(kind.spec, value);
  }
}

function matchesSpec(spec: Spec, value: unknown): boolean {
  if (!isRecord(value)) return false;
  const names = Object.keys(spec);
  return names.every((name) => Object.hasOwn(value, name) && matchesKind(spec[name]!, value[name])) &&
    Object.keys(value).every((name) => Object.hasOwn(spec, name));
}

export interface IncidentEnvelope {
  specversion: "1.0";
  id: string;
  source: typeof historyEventSource;
  time: string;
  datacontenttype: "application/json";
  tenant: string;
  workspace: string;
  causationid: string;
}
interface IncidentData {
  runId: string;
  nodeOccurrenceId: string;
  incidentId: string;
  incidentType: IncidentType;
  runRevision: number;
}
export interface IncidentOpened extends IncidentEnvelope {
  type: "incident.opened";
  data: IncidentData;
}
export interface IncidentResolved extends IncidentEnvelope {
  type: "incident.resolved";
  data: IncidentData & { auditRecordRef: string };
}
export interface RepairAccepted {
  type: "repair.accepted";
  tenant: string;
  workspace: string;
  runId: string;
  repairId: string;
  actor: string;
  reason: string;
  priorRevision: number;
  resultingAttemptId: string;
}
export interface AttemptLinked {
  type: "attempt.linked";
  tenant: string;
  workspace: string;
  runId: string;
  nodeOccurrenceId: string;
  attemptId: string;
  priorAttemptId: string;
}
export interface ContinuationRecorded {
  type: "continuation.recorded";
  tenant: string;
  workspace: string;
  runId: string;
  continuationId: string;
  priorSegment: { runId: string; firstSequence: number; lastSequence: number };
  nextSegment: { runId: string; firstSequence: number };
}

export const isIncidentOpened = (value: unknown): value is IncidentOpened =>
  matchesSpec(incidentOpenedSpec, value);
export const isIncidentResolved = (value: unknown): value is IncidentResolved =>
  matchesSpec(incidentResolvedSpec, value);
export const isRepairAccepted = (value: unknown): value is RepairAccepted =>
  matchesSpec(repairAcceptedSpec, value);
export const isAttemptLinked = (value: unknown): value is AttemptLinked =>
  matchesSpec(attemptLinkedSpec, value);

export const continuationViolationCodes = {
  invalidShape: "CONTINUATION_INVALID_SHAPE",
  runMismatch: "CONTINUATION_RUN_MISMATCH",
  priorRangeInvalid: "CONTINUATION_PRIOR_RANGE_INVALID",
  sequenceOrder: "CONTINUATION_SEQUENCE_ORDER",
} as const;
export type ContinuationViolationCode =
  (typeof continuationViolationCodes)[keyof typeof continuationViolationCodes];

export type ContinuationValidation =
  | { ok: true; record: ContinuationRecorded }
  | { ok: false; code: ContinuationViolationCode };

/** Checks the shape, then run identity, prior range and cursor ordering, returning the first violation. */
export function validateContinuation(value: unknown): ContinuationValidation {
  if (!matchesSpec(continuationRecordedSpec, value)) {
    return { ok: false, code: continuationViolationCodes.invalidShape };
  }
  const record = value as ContinuationRecorded;
  const { priorSegment: prior, nextSegment: next } = record;
  if (prior.runId !== record.runId || next.runId !== record.runId) {
    return { ok: false, code: continuationViolationCodes.runMismatch };
  }
  if (prior.firstSequence > prior.lastSequence) {
    return { ok: false, code: continuationViolationCodes.priorRangeInvalid };
  }
  if (next.firstSequence <= prior.lastSequence) {
    return { ok: false, code: continuationViolationCodes.sequenceOrder };
  }
  return { ok: true, record };
}

/** Plain JSON Schema description of a spec, used for the frozen v1 catalogue. */
export function describeSpec(spec: Spec): unknown {
  return {
    type: "object",
    required: Object.keys(spec),
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(spec).map(([name, kind]) => [name, describeKind(kind)])),
  };
}
function describeKind(kind: Kind): unknown {
  switch (kind.kind) {
    case "id": return { type: "string", pattern: identifierPattern };
    case "text": return { type: "string", minLength: 1, maxLength: textMaxLength };
    case "const": return { type: "string", const: kind.value };
    case "enum": return { type: "string", enum: [...kind.values] };
    case "int": return { type: "integer", minimum: 0 };
    case "time": return { type: "string", format: "date-time" };
    case "object": return describeSpec(kind.spec);
  }
}

export const historyEventSchemas = {
  "incident.opened": describeSpec(incidentOpenedSpec),
  "incident.resolved": describeSpec(incidentResolvedSpec),
  "repair.accepted": describeSpec(repairAcceptedSpec),
  "attempt.linked": describeSpec(attemptLinkedSpec),
  "continuation.recorded": describeSpec(continuationRecordedSpec),
} as const;

export const historyContractV1 = {
  version: "v1",
  incidentTypes: [...incidentTypes],
  fields: {
    "incident.opened": [...incidentOpenedFields],
    "incident.resolved": [...incidentResolvedFields],
    "incident.opened.data": [...incidentOpenedDataFields],
    "incident.resolved.data": [...incidentResolvedDataFields],
    "repair.accepted": [...repairAcceptedFields],
    "attempt.linked": [...attemptLinkedFields],
    "continuation.recorded": [...continuationRecordedFields],
    priorSegment: [...priorSegmentFields],
    nextSegment: [...nextSegmentFields],
  },
  continuationViolationCodes: { ...continuationViolationCodes },
  schemas: historyEventSchemas,
} as const;
