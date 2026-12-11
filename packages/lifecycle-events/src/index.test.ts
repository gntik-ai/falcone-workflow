import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveLifecycleEventId,
  isLifecycleEvent,
  lifecycleEventSchemas,
  lifecycleEventSource,
  lifecycleEventTypes,
  type LifecycleEvent,
  type LifecycleEventType,
} from "./index.js";

const identity = { tenant: "tenant-1", runId: "run-1", transitionSequence: 42 };

function sample(type: LifecycleEventType) {
  const nodeOccurrence = type.includes(".node-occurrence.");
  return {
    specversion: "1.0",
    id: deriveLifecycleEventId(identity),
    source: lifecycleEventSource,
    type,
    subject: nodeOccurrence ? "runs/run-1/node-occurrences/occ-1" : "runs/run-1",
    time: "2026-12-10T12:00:00.000Z",
    datacontenttype: "application/json",
    tenant: identity.tenant,
    workspace: "workspace-1",
    causationid: "event-1",
    chaindepth: 1,
    data: {
      runId: identity.runId,
      definitionId: "definition-1",
      definitionVersion: "1.0",
      planVersion: "2",
      objectRefs: [{ objectId: "object-1" }],
      ...(nodeOccurrence ? { nodeOccurrenceId: "occ-1" } : {}),
      ...(type.includes(".waiting-for-approval.") ? { approvalId: "approval-1" } : {}),
      ...(type.includes(".waiting-for-callback.") ? { callbackId: "callback-1" } : {}),
      ...(type.includes(".incident-") ? { incidentId: "incident-1" } : {}),
      ...(type.includes(".sla-breached.") ? {
        slaId: "sla-1", anchor: "run-started", dueAt: "2026-12-10T13:00:00.000Z", action: "notify",
      } : {}),
    },
  };
}

test("v1 covers every expected transition at both scopes", () => {
  const transitions = [
    "started", "completed", "failed", "cancelled", "terminated",
    "waiting-for-approval", "waiting-for-callback", "incident-opened", "incident-resolved", "sla-breached",
  ];
  const expected = ["run", "node-occurrence"].flatMap((scope) =>
    transitions.map((transition) => `ai.gntik.falcone.workflow.${scope}.${transition}.v1`));
  assert.deepEqual([...lifecycleEventTypes].sort(), expected.sort());
});

for (const type of lifecycleEventTypes) {
  test(type, () => {
    const event = sample(type);
    assert.equal(isLifecycleEvent(event), true);
    for (const field of Object.keys(event.data)) {
      if (field === "objectRefs") continue;
      const data: Record<string, unknown> = { ...event.data };
      delete data[field];
      assert.equal(isLifecycleEvent({ ...event, data }), false, `missing ${field}`);
    }

    if (type.includes(".sla-breached.")) {
      const { causationid, ...withoutCausation } = event;
      assert.equal(isLifecycleEvent(withoutCausation), false, "missing causationid");
    }

    assert.equal(lifecycleEventSchemas[type].additionalProperties, false);
    assert.equal(isLifecycleEvent({ ...event, data_base64: "c2FtcGxl" }), false);
    for (const field of ["payload", "value", "input", "output", "secret", "callbackToken"]) {
      assert.equal(isLifecycleEvent({ ...event, data: { ...event.data, [field]: "redacted" } }), false);
      assert.equal(isLifecycleEvent({
        ...event,
        data: { ...event.data, objectRefs: [{ objectId: "object-1", [field]: "redacted" }] },
      }), false);
    }
  });
}

test("validates the envelope and allows a root event without references", () => {
  const event = sample("ai.gntik.falcone.workflow.run.started.v1");
  const { causationid, data: { objectRefs, ...data }, ...envelope } = event;
  assert.equal(isLifecycleEvent({ ...envelope, chaindepth: 0, data }), true);
  assert.equal(isLifecycleEvent({ ...event, authorization: "redacted" }), false);
  assert.equal(isLifecycleEvent({ ...event, chaindepth: -1 }), false);
  assert.equal(isLifecycleEvent({ ...event, chaindepth: 1.5 }), false);
  assert.equal(isLifecycleEvent({ ...event, time: "2026-02-29T12:00:00.000Z" }), false);
  assert.equal(isLifecycleEvent({ ...event, type: event.type.replace(".v1", ".v2") }), false);
  assert.equal(isLifecycleEvent({ ...event, type: "constructor" }), false);
});

test("derives stable event IDs from the complete transition identity", () => {
  const id = deriveLifecycleEventId(identity);
  assert.match(id, /^fw-[a-f0-9]{64}$/);
  assert.equal(deriveLifecycleEventId({ ...identity }), id);
  assert.equal(deriveLifecycleEventId({ ...identity, transitionSequence: 42n }), id);
  assert.notEqual(deriveLifecycleEventId({ ...identity, tenant: "tenant-2" }), id);
  assert.notEqual(deriveLifecycleEventId({ ...identity, runId: "run-2" }), id);
  assert.notEqual(deriveLifecycleEventId({ ...identity, transitionSequence: 43 }), id);
  assert.notEqual(
    deriveLifecycleEventId({ ...identity, tenant: "a:b", runId: "c" }),
    deriveLifecycleEventId({ ...identity, tenant: "a", runId: "b:c" }),
  );
  for (const transitionSequence of [-1, -1n, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => deriveLifecycleEventId({ ...identity, transitionSequence }), RangeError);
  }
  assert.notEqual(
    deriveLifecycleEventId({ ...identity, transitionSequence: 9007199254740992n }),
    deriveLifecycleEventId({ ...identity, transitionSequence: 9007199254740993n }),
  );
});

type Extract_<T extends LifecycleEvent["type"]> = Extract<LifecycleEvent, { type: T }>;
type Envelope<E> = Omit<E, "data" | "type" | "causationid">;

test("causationid is required at compile time for sla-breached only", () => {
  const base = {
    specversion: "1.0", id: "x", source: lifecycleEventSource, subject: "s", time: "t",
    datacontenttype: "application/json", tenant: "t", workspace: "w", chaindepth: 0,
  } as const;
  const sla = { anchor: "a", dueAt: "d", action: "x", slaId: "s" };
  const common = { runId: "r", definitionId: "d", definitionVersion: "1", planVersion: "1" };
  const run = { ...base, type: "ai.gntik.falcone.workflow.run.sla-breached.v1",
    data: { ...common, ...sla } } as const;
  // @ts-expect-error causationid is required for run-scoped sla-breached
  const missingRun: LifecycleEvent = run;
  const node = { ...base, type: "ai.gntik.falcone.workflow.node-occurrence.sla-breached.v1",
    data: { ...common, ...sla, nodeOccurrenceId: "n" } } as const;
  // @ts-expect-error causationid is required for node-scoped sla-breached
  const missingNode: LifecycleEvent = node;
  const okRun: LifecycleEvent = { ...run, causationid: "c" };
  const okNode: LifecycleEvent = { ...node, causationid: "c" };
  const started: LifecycleEvent = { ...base, type: "ai.gntik.falcone.workflow.run.started.v1", data: common };
  assert.ok(missingRun && missingNode && okRun && okNode && started);
  const unused: Envelope<Extract_<"ai.gntik.falcone.workflow.run.started.v1">> | undefined = undefined;
  assert.equal(unused, undefined);
});
