The internal alpha HTTP adapter exposes POST /definitions, GET
/definitions/{flowRef}/plans/{compiledPlanHash}, POST /runs and GET /runs/{runId}.
It accepts JSON, rejects duplicate decoded object keys and query parameters,
validates start requests and all handler responses against the supplied pinned
contract validators, and never derives identity from request data.

The host must inject service authentication returning verified tenant, workspace
and actor context, plus validators for the immutable engine-definition-v1 and
engine-run-v1 schemas in packages/engine-api/contracts. There is deliberately no
default service identity mechanism. startRuntime accepts the configured handler
as engineApi and mounts it only for the engine role. Production service identity,
issuer/audience, context carrier, security review and administrator approval
remain deployment gates; this change does not enable the native alpha switch.

The mandatory PostgreSQL suite calls publicationContract before any legacy plan
seed fixtures. That suite sends real HTTP requests, publishes rather than seeds
plans, checks the independent pinned compiler/hash oracle, and validates wire
responses with the exact consumer schemas. It checks immutable replay, conflicts,
unknown hashes, cross-scope access, durable task types/targets/inputs, ordered
completion and terminal output. A child process commits the first completion and
is killed; a fresh pool and handler recover the second task from durable data.
The existing transition/start/completion kill and race tests remain in place.

Only authenticated facade context and functions.invoke results are controlled
fixtures. No tenant code runs here. This is not a staging invocation proof;
real Python functions through falcone-serverless remain separate work. The
production public/native mapping, admission and authorization remain owned by
Falcone as recorded in the existing run contract's integration findings.

Contract pins are unchanged: engine-definition-v1/manifest.json and
engine-run-v1/manifest.json retain their raw-byte hashes, checked by root tests.
The eventual merged commit and passing test output must accompany consumer
adoption; a merge commit cannot be recorded before merge.

The run manifest also hashes historical implementation evidence. Its original
runs/index.ts bytes are preserved in
packages/engine-api/test/fixtures/engine-run-v1/runs-index.ts.txt; the pin checker
checks that snapshot against the unchanged manifest rather than freezing the
live engine implementation. Schemas, fixtures and other contract pins still
resolve directly to their original paths.

Alpha signed identity bootstrap (#434)
-------------------------------------

`@falcone-workflow/engine` exports `createAlphaEngineHttpHandler(pool, options)`
and `createAlphaEngineApi(pool, options)` plus `createAlphaIdentityVerifier` and
`AlphaIdentityConfiguration`. Use the HTTP handler as `startRuntime`'s `engineApi`.
The host terminates TLS and supplies the existing immutable contract validator as
`options.valid`. `options.identity` contains exactly `issuer`, `audience`, `caller`,
`keyId` (nonempty strings), and `verificationKey` (an Ed25519 public KeyObject or
SPKI PUBLIC KEY PEM). Configuration is captured at construction; absent or invalid
configuration leaves admission closed with 401. No external authentication module
is needed for these four public alpha routes. Worker routes are denied here and
require their separate approved bootstrap. No operation grants are inferred beyond
the facade's authenticated start/read/publication authority under the existing
contracts; publication validation, immutable versions and scoped SQL remain intact.

The runtime verifies exactly one raw Authorization Bearer compact JWS according to
#431's identity.json, refusing duplicate decoded names, extra claims/headers,
noncanonical base64url and incorrect timing/signature/scope. It returns only signed
tenantId/workspaceId/actorSubject context. Top-level body scope and common forwarded
identity carriers are rejected; other headers cannot establish identity. Nested
workflow data remains data. The generic injectable API remains for existing trusted
internal consumers/tests; alpha installation must use the concrete signed bootstrap.
Never log or persist the Authorization header. TLS and redacted host access logs
are host responsibilities. No signer, private key or key discovery exists in runtime.

Exact prerequisite pin: #431 / PR #432 commit
c39d35c6a5798e999d44ee5cda4dff96b7a028f5,
`packages/engine-api/contracts/engine-run-v1-alpha2/manifest.json` SHA256
248173577dafc4cdaeb2d8dd14908b264bca6231fc18bc65f943a16b400900eb;
identity.json SHA256
e1d85082c2852c7b158cb7bb83ff3d7130c9b077a9318916698377f29ac99dac.
All immutable artifacts remain unchanged. Root typecheck/test discover the runtime
adapter tests; keys and signer are generated only in memory in the test source,
which is excluded from the runtime build.

#420 inspection: its issue and comments, local checkout/refs/stashes and matching
remote branches were inspected; no saved installation implementation was available.
The interface follows the existing exported HTTP handler and startRuntime mounting
contract. #420 must verify consumption of this export when its saved work becomes
available. Installation, lineage credentials and facade signing are separate work;
this narrow alpha adapter does not complete or replace all #198 criteria. Merge
this prerequisite before the lineage adapter and #420 adoption. Independent security
review and explicit administrator approval remain required before adoption. Record
the eventual merged revision and actual test output in the consumer review; neither
merge nor staging qualification is established by local tests. No deployment occurs.

Implementation validation (2026-12-18, pre-merge): root `pnpm run typecheck`
exited 0; root `pnpm run test` exited 0. Engine output: 177 passed, 0 failed,
0 skipped, including five runtime identity tests and the PostgreSQL/RLS,
publication/start/get/claims suites. Worker output: 18 passed, 0 failed, 0 skipped.
The shared-namespace test harness used its run-owned objects and cleanup; this is
regression evidence, not an installed alpha or staging qualification. An earlier
run exposed a corrected test-clock assumption and a transient PostgreSQL cleanup
connection termination; the final full run passed. The merged revision and actual
lineage/#420 consumer adoption must be recorded after those actions occur.

Alpha combined host bootstrap (#438)

The engine package exports `createAlphaEngineBootstrap(pool, options)` (a Node
HTTP listener) and `startAlphaEngineHost(pool, options, runtimeOptions)` (the
existing runtime host plus that listener). #420 imports these directly; no custom
bootstrap module, signer or unsigned mode is required or provided.

The original options remain required: `facadeIdentity` and `workerIdentity` each use #434's
`{ issuer, audience, caller, keyId, verificationKey }` Ed25519 public verification
configuration; their callers must differ. `workerScope` is the installation's
single `{ tenantId, workspaceId }`. `invokeRouteSecret` is the installation's
`{ name, key }`, matching the worker's validated v1 invoke-route configuration.
`valid` is the existing pinned `ContractValidator` port; it must validate the
immutable definition/run contract schemas, never accept all values at runtime.
`pool` is the existing non-owner runtime PostgreSQL pool. Missing trust settings,
public keys or validator refuse startup. Public identities cannot authorize worker
routes, and worker identities cannot authorize public routes.

`runtimeOptions` is the existing `startRuntime` object: `env` supplies the documented
runtime configuration (`FW_ROLE=engine` is mandatory), `databaseCheck` supplies
readiness, `listen=false` permits the embedder to bind the returned server, and
`log` receives only the runtime's redacted lifecycle/configuration records. If no
database check is provided readiness remains false. Pool lifecycle and TLS belong
to the embedding host. Do not log request headers/bodies on the worker channel.

The worker always resolves the committed run/task/attempt/fence before reading its
installation Secret. **NON-PRODUCTION LIMIT:** the worker presents one
installation-wide service credential to Falcone's invoke route; the engine's
binding is the only per-task gate, and Falcone does not check per task. Close this
before production (falcone #1533 and client #275), alongside the open security
qualification question. R3 second review and administrator approval remain required.

Beta hosted worker identity (#463)

The optional `hostedWorkerIdentity` uses exactly the same five fields and strict
Ed25519 assertion verification as `workerIdentity`. Its caller and public key
material must each differ from both `facadeIdentity` and `workerIdentity`, or
bootstrap refuses startup. The configuration file accepts this optional entry and
continues to reject unknown entries. Omitting it preserves the existing pinned
worker behavior.

For `/worker/claim`, `/worker/begin`, `/worker/heartbeat`, `/worker/complete` and
`/worker/fail`, a hosted assertion authorizes only its signed `tenantId` and
`workspaceId` for that request, through the existing scoped transactions and RLS.
Body, path and header values cannot select another scope. Assertions retain the
exact existing claim set; invoke credential references and other extra claims are
refused. Hosted claim responses omit both `credential` and `authorityReference`;
the pinned worker retains both references when available. Hosted identities cannot use `/worker/resolve-authority`; the existing
worker remains pinned to `workerScope`. Never log assertions or verification keys.
This is the non-production staging beta boundary; deployment still requires the
R3 second review and explicit operator approval.

## Run history and controls (beta, non-production)

Additive routes, all limited to the verified tenant and workspace; another tenant or a
sibling workspace gets `404 {"reason":"not_found"}` on every one. Contract:
`packages/engine-api/openapi/run-controls.yaml` and
`packages/engine-api/contracts/engine-run-controls-v1/schema.json` (merged into the
pinned run contract at load time; the pinned alpha files are untouched).

- `GET /runs?flowRef=&status=&startedAfter=&startedBefore=&limit=&cursor=`: newest first (database creation time, then
  id; unknown creation times sort last), keyset cursor, `limit` at most 200.
  `startedAfter` is inclusive and `startedBefore` exclusive; both require RFC 3339
  timestamps with a time zone. Invalid bounds or an empty range return 400.
  Repeat `status` up to seven times to select several states. All filters combine;
  reusing a cursor with different filters returns 400. Items: `runId, flowRef, definitionVersion,
  status, outcome, startedAt, finishedAt, rerunOf`; never input, output or error.
- `GET /runs/{id}/events?after=N&limit=M&wait=S&include=data`: `{events, nextAfter,
  terminal}`. `limit` at most 500, `wait` at most 20 seconds. Each event has `sequence`,
  `at` (database time; events from before migration 008 have none), `kind` (closed list
  `EVENT_KINDS`) and, where relevant, `nodeId` and `attempt`. Node input and output are
  left out unless `include=data`; each is then cut at 16 KiB and the event carries
  `truncated:true`. `wait` polls with a short transaction per round and holds no database
  connection while waiting. It ends at the first new event, when the run ends, or when the
  engine stops (`signal` option of `createEngineHttpHandler`); resume from `nextAfter`.
- `GET /runs/{id}/nodes?include=data`: per plan node `status` (pending, ready, running, waiting, done,
  failed, skipped, cancelled), `attempt`, `startedAt`, `endedAt`, and `decision` when decided.
  `error` describes failed activations, including caught failures, and appears regardless of
  `include`. `reused: true` marks steps retained by a continuation with their original times.
  With `include=data`, `output` contains the result of a completed step without an error or
  abortion; the onFailure handler also exposes its output. Each output is cut at 16 KiB
  (a prefix of its JSON text), with `truncated: true` when cut. Decision comments appear
  only with `include=data`. Continuations additionally list active map items and reused
  completed items, with `nodeId` encoded as the JSON array `["map", mapNodeId, itemIndex]`.
  If this id collides with a plan node, it is repeatedly wrapped as a JSON single-element
  string array until unique. Ordinary runs list only plan nodes. Sub-flow steps (and maps of them) list
  `children` as `{runId, index?}`; a child run's answer carries `parent: {runId, nodeId, index?}`.
- `POST /runs/{id}/nodes/{nodeId}/decision {idempotencyKey, approved, comment?, decidedBy}`:
  decides a waiting approval; `decidedBy` must equal the verified assertion actor. Returns
  `{approved, comment, decidedBy, decidedAt}`. The same key replays the receipt; conflicts
  return `409 already_decided` with who and when, or `409 not_waiting`.
- `POST /runs/{id}/cancel {idempotencyKey, reason?}`: under the run's row lock the run
  becomes terminal `cancelled`, nothing more is handed out, timers are dropped, a heartbeat
  answers `cancelRequested:true` and a late completion is `stale`. **Work already sent out
  is not undone**: a worker already executing a task may still cause its downstream effect;
  only its result is discarded. A finished run answers `409 already_terminal` with its
  outcome. The same key repeats the same answer.
- `POST /runs/{id}/rerun {idempotencyKey}`: a new run of the same pinned plan with the same
  input, labels and attributes, linked by `rerunOf`. It runs under the caller's present
  scope and gets its own execution authority, never the old run's. `409 rerun_unavailable`
  for runs whose start request was not retained (started before migration 008 without a
  start record).
  Optional `from: "failed"` continues a failed root run in a new run: finished steps,
  approval decisions, completed parallel branches and map results are reused. The
  response and run view include `resumedFrom`, the steps starting afresh. Reused
  nodes and history carry `reused:true` and their original timestamps. Failed
  sub-flow steps start new children from the beginning. The new run has its own
  timeout and failure handler; the source remains unchanged.
  Unknown outcomes return `409 outcome_unknown` with `stepIds`; an
  explicit `repeatUnknown:true` accepts repeating those effects. Without `from`,
  `repeatUnknown` is ignored, including when comparing idempotency options. Other continuation
  refusals are `run_not_failed`, `child_run`, `state_unavailable`,
  `start_request_unavailable` and `unsupported_plan`. Refusals reserve no key.
  After acceptance the same key and options replay the new run; different options
  return `409 idempotency_conflict`. Input and plan cannot be changed here.

`POST /runs` accepts optional `startBefore`, an RFC 3339 timestamp with an explicit
zone. Acceptance uses the database clock after acquiring the start idempotency
lock. At or after that time a new start returns 422 `start_expired` without
writing any records. An identical accepted start still returns its run after the
deadline. The field is compared as sent: `10:00:00Z` and `10:00:00+00:00`
(with the same date) conflict under the same key. Reruns do not inherit this
deadline. Omitting it preserves the existing stored request and response.
The additive run-controls contract defines `DeadlineStartRequest` and
`DeadlineStartRejection`; the immutable alpha pins remain unchanged.

Run list deployment and rollback (issue #472): apply migration 010 before starting
this engine image; its additive indexes and generated state column can remain on
rollback. The stored state projection keeps planner statistics usable under RLS;
adding them rewrites `runs`, so allow for the migration's table lock. Falcone request form:
`GET /runs?flowRef=orders&status=running&status=failed&startedAfter=2026-12-29T00%3A00%3A00Z&startedBefore=2026-12-30T00%3A00%3A00Z&limit=50`.
For subsequent pages append `&cursor=<nextCursor>` with the same filters.
The filter-bound three-part cursors intentionally reject older two-part cursors
with 400; clients paging during deployment must restart. On rollback, the previous
image rejects three-part cursors with 400, so those clients must also restart.
Requests without cursors retain their existing behavior.

Migration 010 drops the unused `runs_newest` expression index. After rollback,
the previous image still works but its expression ordering loses that index.

Continuations require no database migration. Before rolling back to an image that
predates continuation support, end or cancel open continued runs. Deployment and
staging verification require the operator's release approval; this contract does
not change the Falcone facade or console.

## Waiting for a message (#497)

The engine endpoint is **POST `/messages`**, with `Content-Type: application/json`.
An optional `flowRef` is limited to 256 characters, including unknown flow references.
This is the exact engine-relative path; Falcone supplies its own public routing.
It uses the same facade-verified service identity and tenant/workspace context as
POST `/runs`. Worker identities cannot call it. No body field establishes scope.

```json
{
  "idempotencyKey": "order-42-ready-1",
  "message": "order.ready",
  "key": "order-42",
  "flowRef": "orders",
  "payload": {"ready": true}
}
```

`flowRef` is optional. When present, only waits in that flow, across all versions,
can receive the message. A sub-flow counts under its own flowRef. An unknown
flowRef is accepted and kept without revealing whether the flow exists. Without
flowRef, matching covers the verified workspace. The longest-waiting live step
matching `message` and its once-evaluated `key` receives exactly one message.
If no eligible step waits, the inbox keeps it for 24 hours; a matching wait takes
the oldest eligible unexpired message when it starts.

Answers:

- 202: `{"messageId":"...","delivered":false}` when kept, or
  `{"messageId":"...","delivered":true,"runId":"..."}` when delivered.
- 400: `{"reason":"invalid_request"}` for invalid or oversized JSON.
- 401: `{"reason":"identity_required"}` for an unverified identity.
- 409: `{"reason":"idempotency_conflict"}` for a changed body under the same key.
- 429: `{"reason":"message_capacity"}`, with HTTP `Retry-After: 60`.
- 503: `{"reason":"message_busy"}`, with HTTP `Retry-After: 1` when repeated
  run-lock contention prevents delivery. Retry the same body and key.

`message` matches `[a-z0-9._-]{1,100}`, `key` has 1–200 characters, and
`idempotencyKey` has 1–256 characters. The payload is JSON, at most 256 KiB of
canonical UTF-8 JSON, with at most 64 nested arrays or objects counting the root.
NUL and unpaired surrogates are invalid in all strings and object keys. A
workspace can keep at most 1,000 messages and 50 MiB of payloads. Capacity or
contention refusals reserve no idempotency key. For 30 days, the same key and body
(including flowRef) return the first answer, even after expiry or later delivery.
Only the hash and first answer are retained for idempotency, without payload.

Delivery, graph transitions, follow-up tasks and timers commit together. Delivery
never waits for a run lock while holding the workspace arbitration lock: it
rolls back and retries on contention. Timeouts and delivery both lock the run;
only one can finish the live operation. A losing message stays in the inbox.
Expired waits and runs past their time limit cannot take a message.

Successful output is `{received:true,payload,receivedAt}`. An `onTimeout:
"continue"` output is `{received:false,payload:null,receivedAt:null}`; otherwise
the step fails with `MESSAGE_TIMEOUT`, which its onError can catch. Node lists
show `waiting`, message and evaluated key without `include=data`; payloads are
shown only with `include=data` and never logged. For a message-bearing run,
GET `/runs/{runId}` returns `output:null` by default; GET
`/runs/{runId}?include=data` returns its output. This also covers child results
reused from earlier run trees by continuations. The message OpenAPI extension
publishes this query parameter and redaction behavior. Non-message runs retain their
existing output behavior. Waits work in sequences,
branches, parallel steps and sub-flows; publication refuses them as map bodies.
Ordinary reruns wait anew; continuation from failed preserves received outputs.

Migration 012 adds `workflow_messages`, `message_idempotency` and `message_waits`
with forced tenant/workspace row policies. Existing definition hashes are
unchanged. Apply the migration **before** starting the new engine image.
The engine timer loop expires kept messages after 24 hours and idempotency
receipts after 30 days using the database clock, including workspaces without
open runs. Committed retention and expiry increment the label-free counters
`falcone_workflow_messages_kept_total` and
`falcone_workflow_messages_expired_total`.

Deployment is for operator-approved staging only, after the approval forms and
reminders change has merged. Falcone integration and staging verification follow
separately; this change makes no production deployment claim. Before rollback,
Falcone must stop sending messages and stop publishing and starting definitions
with message waits, including schedules. Finish or cancel open runs containing
this step and delete kept rows from `workflow_messages` under their verified
workspace scopes before reverting the image: the previous engine cannot expire
them. Keep the additive migration and payload-free idempotency receipts. The
previous engine refuses publication of definitions containing `message-wait`.
