import { createHash } from "node:crypto";

type StringSchema = { type: "string"; pattern?: string; const?: string; format?: "date-time" };
type Schema =
  | StringSchema
  | { type: "integer"; minimum: number; maximum: number }
  | { type: "array"; items: Schema }
  | ObjectSchema;

type ObjectSchema = {
  type: "object";
  properties: Readonly<Record<string, Schema>>;
  required: readonly string[];
  additionalProperties: false;
};

const identifierSegment = "[A-Za-z0-9][A-Za-z0-9._:-]*";
const identifier = { type: "string", pattern: `^${identifierSegment}$` } as const;
const eventId = { type: "string", pattern: "^fw-[a-f0-9]{64}$" } as const;

export const lifecycleEventSource = "urn:falcone:workflow";

const transitionIdentifiers = {
  started: undefined,
  completed: undefined,
  failed: undefined,
  cancelled: undefined,
  terminated: undefined,
  "waiting-for-approval": "approvalId",
  "waiting-for-callback": "callbackId",
  "incident-opened": "incidentId",
  "incident-resolved": "incidentId",
  "sla-breached": "slaId",
} as const;

type Transition = keyof typeof transitionIdentifiers;
type Scope = "run" | "node-occurrence";
type EventType<S extends Scope, T extends Transition> = `ai.gntik.falcone.workflow.${S}.${T}.v1`;

export type LifecycleEventType = EventType<Scope, Transition>;

export interface LifecycleObjectReference {
  objectId: string;
}

interface CommonData {
  runId: string;
  definitionId: string;
  definitionVersion: string;
  planVersion: string;
  objectRefs?: LifecycleObjectReference[];
}

type TransitionData<T extends Transition> =
  ((typeof transitionIdentifiers)[T] extends string
    ? Record<(typeof transitionIdentifiers)[T], string>
    : unknown) &
  (T extends "sla-breached" ? SlaBreachData : unknown);

/** SLA-breached details: slaId is the deadline identifier; no payload or secret is carried. */
interface SlaBreachData {
  anchor: string;
  dueAt: string;
  action: string;
}

const instant = {
  type: "string",
  format: "date-time",
  pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$",
} as const;

const slaBreachFields: Record<string, Schema> = { anchor: identifier, dueAt: instant, action: identifier };

type ScopedEvent<S extends Scope, T extends Transition> = {
  specversion: "1.0";
  id: string;
  source: typeof lifecycleEventSource;
  type: EventType<S, T>;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  tenant: string;
  workspace: string;
  chaindepth: number;
  data: CommonData & TransitionData<T> &
    (S extends "node-occurrence" ? { nodeOccurrenceId: string } : unknown);
} & (T extends "sla-breached" ? { causationid: string } : { causationid?: string });

export type LifecycleEvent = {
  [S in Scope]: { [T in Transition]: ScopedEvent<S, T> }[Transition];
}[Scope];

function objectSchema(
  required: Record<string, Schema>,
  optional: Record<string, Schema> = {},
): ObjectSchema {
  return {
    type: "object",
    properties: { ...required, ...optional },
    required: Object.keys(required),
    additionalProperties: false,
  };
}

function literal(value: string): StringSchema {
  return { type: "string", const: value };
}

type EventSchema = ObjectSchema & { $schema: string };

function catalogue<S extends Scope>(scope: S) {
  const transitions = Object.keys(transitionIdentifiers) as Transition[];
  return transitions.map((transition): [EventType<S, Transition>, EventSchema] => {
    const type: EventType<S, Transition> = `ai.gntik.falcone.workflow.${scope}.${transition}.v1`;
    const detail = transitionIdentifiers[transition];
    const runSubject = `runs/${identifierSegment}`;
    const subject = scope === "run" ? runSubject : `${runSubject}/node-occurrences/${identifierSegment}`;
    const data = objectSchema({
      runId: identifier,
      definitionId: identifier,
      definitionVersion: identifier,
      planVersion: identifier,
      ...(scope === "node-occurrence" ? { nodeOccurrenceId: identifier } : {}),
      ...(detail === undefined ? {} : { [detail]: identifier }),
      ...(transition === "sla-breached" ? slaBreachFields : {}),
    }, {
      objectRefs: { type: "array", items: objectSchema({ objectId: identifier }) },
    });

    const schema = objectSchema({
      specversion: literal("1.0"),
      id: eventId,
      source: literal(lifecycleEventSource),
      type: literal(type),
      subject: { type: "string", pattern: `^${subject}$` },
      time: {
        type: "string",
        format: "date-time",
        pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$",
      },
      datacontenttype: literal("application/json"),
      tenant: identifier,
      workspace: identifier,
      chaindepth: { type: "integer", minimum: 0, maximum: 2_147_483_647 },
      data,
      ...(transition === "sla-breached" ? { causationid: identifier } : {}),
    }, transition === "sla-breached" ? {} : { causationid: identifier });

    return [type, { $schema: "https://json-schema.org/draft/2020-12/schema", ...schema }];
  });
}

export const lifecycleEventSchemas: Readonly<Record<LifecycleEventType, EventSchema>> =
  Object.fromEntries([...catalogue("run"), ...catalogue("node-occurrence")]) as
    Record<LifecycleEventType, EventSchema>;

export const lifecycleEventTypes: readonly LifecycleEventType[] =
  Object.keys(lifecycleEventSchemas) as LifecycleEventType[];

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Evaluate only the JSON Schema keywords used by the catalogue.
function matches(schema: Schema, value: unknown): boolean {
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return false;
      if (schema.const !== undefined && value !== schema.const) return false;
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) return false;
      if (schema.format === "date-time") {
        const date = new Date(value);
        return Number.isFinite(date.getTime()) && date.toISOString() === value;
      }
      return true;
    }
    case "integer":
      return typeof value === "number" && Number.isInteger(value) &&
        value >= schema.minimum && value <= schema.maximum;
    case "array":
      if (!Array.isArray(value)) return false;
      for (const item of value) {
        if (!matches(schema.items, item)) return false;
      }
      return true;
    case "object":
      return isRecord(value) &&
        schema.required.every((name) => Object.hasOwn(value, name)) &&
        Object.keys(value).every((name) =>
          Object.hasOwn(schema.properties, name) && matches(schema.properties[name]!, value[name]));
  }
}

export function isLifecycleEvent(value: unknown): value is LifecycleEvent {
  if (!isRecord(value) || typeof value.type !== "string" ||
      !Object.hasOwn(lifecycleEventSchemas, value.type)) return false;
  return matches(lifecycleEventSchemas[value.type as LifecycleEventType], value);
}

export interface LifecycleTransitionIdentity {
  tenant: string;
  runId: string;
  transitionSequence: bigint | number;
}

/** Use the run-wide transition sequence for both run and node-occurrence events. */
export function deriveLifecycleEventId(identity: LifecycleTransitionIdentity): string {
  const { tenant, runId, transitionSequence } = identity;
  if (!matches(identifier, tenant) || !matches(identifier, runId)) {
    throw new TypeError("Expected tenant and run identifiers");
  }
  if (
    (typeof transitionSequence !== "bigint" && !Number.isSafeInteger(transitionSequence)) ||
    transitionSequence < 0
  ) {
    throw new RangeError("Expected a non-negative transition sequence");
  }
  const tuple = JSON.stringify([tenant, runId, transitionSequence.toString()]);
  const digest = createHash("sha256").update(tuple, "utf8").digest("hex");
  return `fw-${digest}`;
}
export * from "./history.js";

/** Approval contracts are independent of the run/node lifecycle catalogue above. */
export const APPROVAL_EVENT_TYPES = [
  "falcone.workflow.approval.reminder_due.v1",
  "falcone.workflow.approval.escalated.v1",
  "falcone.workflow.approval.reassigned.v1",
] as const;

export type AssigneeRef =
  | { kind: "user"; subject: string }
  | { kind: "group"; groupId: string }
  | { kind: "roleExpression"; expressionId: string };

interface ApprovalCommonData {
  tenantId: string;
  workspaceId: string;
  runId: string;
  nodeOccurrenceId: string;
  causationId: string;
  runRevision: number;
}

type ApprovalDetails = {
  "falcone.workflow.approval.reminder_due.v1": { assignee: AssigneeRef; dueAt: string };
  "falcone.workflow.approval.escalated.v1": { assignee: AssigneeRef; escalationLevel: number };
  "falcone.workflow.approval.reassigned.v1": { previousAssignee: AssigneeRef; newAssignee: AssigneeRef };
};

export type ApprovalLifecycleEvent = {
  [T in keyof ApprovalDetails]: {
    specversion: "1.0";
    id: string;
    source: string;
    type: T;
    time: string;
    data: ApprovalCommonData & ApprovalDetails[T];
  };
}[keyof ApprovalDetails];

function hasExactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function approvalTimestamp(value: unknown): boolean {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function isAssigneeRef(value: unknown): value is AssigneeRef {
  if (!isRecord(value)) return false;
  const id = value.kind === "user" ? "subject" : value.kind === "group" ? "groupId" :
    value.kind === "roleExpression" ? "expressionId" : undefined;
  return id !== undefined && hasExactFields(value, ["kind", id]) && nonEmptyString(value[id]);
}

export function validateApprovalLifecycleEvent(value: unknown):
  { ok: true; event: ApprovalLifecycleEvent } | { ok: false; reason: string } {
  const invalid = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
  if (!isRecord(value) ||
      !hasExactFields(value, ["specversion", "id", "source", "type", "time", "data"])) {
    return invalid("Expected a closed approval event envelope");
  }
  if (value.specversion !== "1.0" || !nonEmptyString(value.id) ||
      !nonEmptyString(value.source) || !approvalTimestamp(value.time)) {
    return invalid("Invalid approval event envelope fields");
  }
  const data = value.data;
  if (!isRecord(data)) return invalid("Expected approval event data object");
  const common = ["tenantId", "workspaceId", "runId", "nodeOccurrenceId", "causationId"];
  if (!common.every((field) => nonEmptyString(data[field])) ||
      typeof data.runRevision !== "number" || !Number.isInteger(data.runRevision) || data.runRevision < 0) {
    return invalid("Invalid approval event common data");
  }
  let fields: string[];
  switch (value.type) {
    case APPROVAL_EVENT_TYPES[0]:
      fields = ["assignee", "dueAt"];
      if (!isAssigneeRef(data.assignee) || !approvalTimestamp(data.dueAt)) {
        return invalid("Invalid reminder assignee or dueAt");
      }
      break;
    case APPROVAL_EVENT_TYPES[1]:
      fields = ["assignee", "escalationLevel"];
      if (!isAssigneeRef(data.assignee) || typeof data.escalationLevel !== "number" ||
          !Number.isInteger(data.escalationLevel) || data.escalationLevel < 1) {
        return invalid("Invalid escalation assignee or level");
      }
      break;
    case APPROVAL_EVENT_TYPES[2]:
      fields = ["previousAssignee", "newAssignee"];
      if (!isAssigneeRef(data.previousAssignee) || !isAssigneeRef(data.newAssignee)) {
        return invalid("Invalid reassignment assignees");
      }
      break;
    default:
      return invalid("Unknown approval event type");
  }
  if (!hasExactFields(data, [...common, "runRevision", ...fields])) {
    return invalid("Unexpected approval event data fields");
  }
  return { ok: true, event: value as ApprovalLifecycleEvent };
}
