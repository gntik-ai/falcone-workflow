# CON-02 normative additions, matrix 1

These are contract-first specifications, not observations of implemented facade behavior.
Each intentionally versioned entry links the pinned CON-01.t3 run inventory it extends,
and names CON-02 in `gntik-ai/falcone` as its implementing story. The evidence records
where the inherited conventions came from; it does not claim that the additions exist
at that commit. Terminations extend the inventoried cancellations route convention.

Engine and facade conformance suites must pin matrix version 1 and replay the examples
by entry id, including rejection cases. The examples describe parsed HTTP requests
(`path`, `headers`, `parameters`) and responses (`status`, `parameters`); all identifiers are
placeholders. Request schemas describe operation payloads after authentication and
routing. Common transport/authentication errors remain governed by the inventoried
shared HTTP contracts. Business policy cases require the active/closed execution
state described in `semantics`; error examples assume that state already exists.

Acceptance is separate from terminal outcome: `accepted: true` and a null
`terminalOutcome` acknowledge durable acceptance only. Poll the inventoried get route
for eventual completion. Retry creates a linked new execution and retains the legacy
input/version behavior; it does not retry the original node in place. The unavailable
backend entry illustrates the shared error with cancellation, without implying that
read operations use POST. No consumer may reroute an existing run to a healthy backend.

The idempotency conflict deliberately changes the inventoried 422 to 409 and changes
scope from tenant/principal to tenant/workspace/flow. Retention is a minimum, not a
promise to expire at exactly 24 hours. Keys can be reused only after both retention
bounds have expired. Business ID policy checks and key reservation must be atomic.
Terminate-existing requires administrator authorization before any mutation.

CON-01.t9 publishes these entries with the other matrix slices. Later shape or semantic
changes require a new matrix version owned by this package; implementing consumers
must never refresh or edit their pinned fixtures. A post-cutover observation refresh
must be separate from this cycle-safe provider task.

Falcone maintainer confirmation of route and envelope choices is required before
merge. No confirmation is claimed by these artifacts; the reviewer identity and
confirmation should be recorded in the change review.

Schema artifacts are JSON Schema serialized as JSON strings inside the matrix to keep
the matrix redactor from treating schema property names as captured identities.
Consumers parse these three schema fields before validation; `parameters` denotes
the parsed HTTP entity, following the definition-fixture naming convention.

## Inventory inheritance and unconfirmed proposals

Every entry names its primary route/response inventory in `inventorySource`.
Tests require all inherited success response fields. `deviations` records the retry
success-status departure; no inherited required fields are omitted. Supplemental
`extends` links retain the related behavioral evidence.

| Entry | Inherited | Added or changed; requires confirmation |
| --- | --- | --- |
| idempotency | POST start route, 201, executionId/workflowId/runId/version/status | accepted and terminalOutcome; 409 IDEMPOTENCY_KEY_CONFLICT replaces shared middleware 422; new scope and retention rules |
| business-id | POST start route, 201, all five start fields | 200 use-existing with the same fields; accepted and terminalOutcome; 409 BUSINESS_ID_CONFLICT; 403 ADMINISTRATOR_REQUIRED; conflict/reuse policies |
| cancel | POST cancellations route, 202, executionId/workflowId/status | accepted and terminalOutcome; status Cancelling; explicit WORKFLOW_FORBIDDEN (403) and WORKFLOW_NOT_FOUND (404) codes |
| retry | POST retries route, all six retry fields including runId/version/retriedFrom | 201 becomes 202; accepted and terminalOutcome; explicit WORKFLOW_FORBIDDEN (403) and WORKFLOW_NOT_FOUND (404) codes |
| terminate | cancellation identifier and envelope conventions, 202 and its required fields | new POST terminations route; status Terminating; accepted and terminalOutcome; administrator reason requirement; ADMINISTRATOR_REQUIRED (403), WORKFLOW_NOT_FOUND (404) |
| backend-unavailable | cancellation route as representative operation; shared code/message envelope and 503 | WORKFLOW_BACKEND_UNAVAILABLE and retryability without backend rerouting |

All success schemas require nonempty string runId and positive integer version where
present, narrowing the inventory's nullable runId and numeric version. Success status
schemas allow nonempty strings; examples specify Running, Cancelling or Terminating.
All error codes above are normative proposals: the inventory establishes the envelope,
not these code literals. Schemas close the envelope to code/message. Shared transport
errors are outside this slice, as described above.

Confirmation is **pending**. No individual maintainer has been designated in the
available issue or inventory. A Falcone maintainer must record their name, review
link, pinned matrix version and explicit confirmation of every proposal in the table
(and the schema narrowings above) in this change's review before merge. The change
owner must arrange that review; green automated checks do not constitute confirmation.
A later confirmation record can be linked here without claiming approval prematurely.
