# Falcone Workflow lifecycle events v1

The `@falcone-workflow/lifecycle-events` workspace package exports
`lifecycleEventTypes`, JSON Schema 2020-12 schemas keyed by exact type in
`lifecycleEventSchemas`, the `LifecycleEvent` discriminated union, and the
`isLifecycleEvent` validator for decoded JSON.

Event types use `ai.gntik.falcone.workflow.<scope>.<transition>.v1`.
Both `run` and `node-occurrence` cover started, completed, failed, cancelled,
terminated, waiting-for-approval, waiting-for-callback, incident-opened,
incident-resolved, and sla-breached. Publish contract changes under new versions
and preserve the existing version's schemas.

Events use CloudEvents 1.0 with source `urn:falcone:workflow`, JSON data, and UTC
timestamps in the format returned by `Date.toISOString()` with a four-digit year.
Use `runs/<runId>` for run subjects and
`runs/<runId>/node-occurrences/<nodeOccurrenceId>` for node-occurrence subjects.
The `tenant` and `workspace` extensions identify the owning scope.
Use `chaindepth` 0 for root events and propagate the chain depth and
`causationid` from the producer's causation context for chained runs.

Derive the ID with `deriveLifecycleEventId` using the tenant ID, run ID and the
persisted run-wide sequence shared by run and node-occurrence transitions. The
ID is `fw-` plus the lowercase SHA-256 digest of the UTF-8 compact JSON array
`[tenant, runId, decimalSequenceString]`. Pass large sequences as `bigint`
to preserve their precision. Reuse the same transition identity on republish.

Populate fields from authoritative workflow metadata. Approval and callback
events carry their record IDs, incident events carry the incident ID, and SLA
breaches carry the SLA ID (the deadline identifier), `anchor`, `dueAt` (UTC instant)
and the configured `action`; the run or node-occurrence type gives the scope. Optional `objectRefs` contain opaque Falcone object
IDs. The schemas reject extra fields throughout the envelope and data. Populate
identifier slots with identifiers from their named records and reference slots
with object IDs. Validation checks shape and cannot establish value provenance.
