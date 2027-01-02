# Beta graph interpreter

`beta-graph-v1` interprets workflow data; it does not execute tenant code. The
alpha `{apiVersion, sequence}` definition, hashes and plans retain their format.
A definition contains exactly one of `graph` and `sequence`.

Publish with `POST /definitions` (authenticated tenant/workspace scope comes from
the facade, never from this body):

```json
{
  "flowRef": "beta/order",
  "definitionVersion": "1",
  "definition": {
    "apiVersion": "v1.0",
    "graph": {
      "inputs": {
        "orderId": { "type": "string", "required": true },
        "archive": { "type": "boolean", "default": true }
      },
      "nodes": [
        { "id": "load", "type": "task", "taskType": "functions.invoke",
          "input": { "actionId": "load-order", "params": { "id": "${input.orderId}" } },
          "next": "choose" },
        { "id": "choose", "type": "branch", "arms": [
          { "when": "input.archive", "next": "work" }
        ], "default": "skip" },
        { "id": "work", "type": "sequence", "steps": ["both"], "next": "finish" },
        { "id": "both", "type": "parallel", "branches": ["receipt", "archive"] },
        { "id": "receipt", "type": "task", "taskType": "functions.invoke",
          "input": { "actionId": "make-receipt", "params": "${nodes.load.output}" } },
        { "id": "archive", "type": "task", "taskType": "functions.invoke",
          "input": { "actionId": "archive-order", "params": "${nodes.load.output}" } },
        { "id": "finish", "type": "task", "taskType": "functions.invoke",
          "input": { "actionId": "finish-order", "params": {
            "receipt": "${nodes.receipt.output}", "archive": "${nodes.archive.output}"
          } } },
        { "id": "skip", "type": "task", "taskType": "functions.invoke",
          "input": { "actionId": "skip-order", "params": "${input.orderId}" } }
      ]
    }
  }
}
```

Start with `POST /runs`, using the returned `compiledPlanHash`:

```json
{
  "flowRef": "beta/order", "definitionVersion": "1",
  "compiledPlanHash": "sha256:<publication digest>",
  "idempotencyKey": "order-42", "input": { "orderId": "42" }
}
```

The first node is the entry. A chain follows `next` until absent. A sequence
runs each step's entire chain in order, then its own `next`. A branch selects the
first true arm, then its default, otherwise ends the chain. A parallel starts all
branch chains, joins them, then follows `next`. Output is the last task output in
the entry chain; a final parallel returns an object keyed by original branch id.
Names and descriptions are accepted metadata with no execution behavior.

`TASK_LEASE_MS` in `types.ts` defines the supported task types and lease lengths.
Besides `functions.invoke`, the beta accepts `http.request`, `db.query`,
`storage.put`, `storage.get`, `events.publish`, `email.send` and `llm.complete`.
These hosted tasks pass an opaque evaluated object of at most 1 MiB to Falcone’s
trusted worker; the engine does not validate its fields or execute it.
`functions.invoke`’s evaluated `input.actionId` becomes the existing worker's `target`, and
`input.params` becomes its `input`. Credentials continue to come exclusively
from authoritative run lineage. Task execution is at least once with the existing
lease, fencing, attempt and ambiguous-outcome contracts.

CEL templates are evaluated when a node starts. A single `${expression}` keeps
its JSON type; embedded expressions are converted to text. `$${` and `\${` emit a
literal `${`. Context contains `input` and `nodes.<id>.output`; branch conditions
also accept `<id>.output`. Conditions must produce booleans. Missing values and
runtime expression failures produce only `{code: "INVALID_EXPRESSION", nodeId}`,
without expression text or values. `cel-js` is pinned to 0.5.0. `cel.ts` retains
its parser, visitor and macros, checks lexer errors, and adapts numeric operations
to retain CEL double/int distinctions through containers and conditionals.

Limits: 200 nodes, 32 branches per parallel, 1 MiB definition, 4096 characters per
expression, 256 KiB run input. Input descriptors support `string`, `number`,
`boolean`, `object`, `array`, `required` and `default`. Undeclared input
fields are refused. Input errors return 422 `invalid_input` and `field`. Raw run
input participates in idempotency comparison; alpha still refuses run input.
Publication refuses invalid edges, cycles, duplicate ids, unreachable nodes,
possible concurrent reuse and unsupported nodes/fields, naming the node.
Sequential reuse has distinct durable operation ids.

The pure `interpret(plan, state, event)` returns state, commands and node start/end
events. Each node kind has its own module. The host executes the complete
transition in an exclusive lease from a pool of at most two reusable workers,
warmed before evaluation and acquired lazily for live due timers. Alpha starts and
completions never acquire a graph worker. One 5 second infrastructure deadline
covers the transition. An 8 MiB JSON UTF-8 expression result budget is shared
by ordinary graph nodes; each map item input has an independent 8 MiB budget. A result
that is refused, by the budget or by its step (too large, or not a list), takes back
all it charged, so the steps on an error path can still be evaluated. A timeout
or worker crash terminates that worker and throws a retryable infrastructure
error, rolling back the transaction without changing the run. Interpreter
failures settle activations and discard all pending start-task commands. An exhausted or non-retryable task
failure ends the run, unless the step has `onError` (see
[When a step fails](#when-a-step-fails-onerror-rc-2-non-production)); when the run
ends, no more tasks are claimed and late completions are stale.
Graph completions validate the lease/attempt under the run row lock and ignore
`expectedRevision`; alpha retains revision checking.

Interpreter state is stored in a tenant/workspace/run-scoped internal occurrence
with id `[runId,null]`, without a task row. Public `RunView` contains no interpreter
state. Additive migration 006 adds a nullable timer payload and a partial due index; older timer rows retain their format. Node lifecycle events are
persisted atomically with state/tasks. Restart recovery requires only PostgreSQL.
Schedules remain outside this beta.

Workers can POST `/worker/claim` with `{ "taskTypes": ["http.request"] }` to
select known types. Missing `taskTypes` preserves the functions-only claim.
Hosted claims carry `type`, `nodeId`, `attempt` (starting at 1), `input`, lineage,
credential/authority references and the existing lease identity, with no `target`.
Claims choose the oldest persisted ready timestamp across eligible runs.
A worker must POST `/worker/begin` and receive `accepted:true` before any outside effect; otherwise the effect can be repeated after a crash, even with `maxAttempts: 1`.
POST `/worker/heartbeat` with `runId`, `operationId`, `attemptId` and
`fencingToken` renews a live lease from the database clock and returns
`{accepted:true, leaseUntil, cancelRequested:false}`. Lost, completed or foreign
claims return `accepted:false`. Leases last 60 seconds, or 120 for `llm.complete`.
POST `/worker/fail` accepts an error with `code`, `reason`, and `retryable`;
these are persisted in the `task.failed` event and, on terminal failure, the run. The optional policy below controls retries. Completion output over 1 MiB fails the task with `OUTPUT_TOO_LARGE`.
The completion HTTP envelope is bounded at 16 MiB; larger requests are refused
at the transport boundary.


## Durable time and attempts (non-production beta)

A wait node is `{ "id": "pause", "type": "wait", "duration": "PT5M", "next": "send" }`.
Fixed ISO 8601 weeks, days, hours, minutes and seconds are supported, including
fractional units and zero. Calendar years/months are refused. A wait may last at
most 30 days. Literal durations are checked at publication; a single CEL template
such as `${input.delay}` is checked when the node starts. Invalid dynamic durations
fail with `INVALID_EXPRESSION` without recording their value. While only waits
or retry delays remain, `executionStatus` is `waiting`; a ready or claimed task
in any branch keeps it `running`.

Tasks optionally accept Falcone's `retryPolicy` field:

```json
{
  "id": "send", "type": "task", "taskType": "http.request", "input": {},
  "retryPolicy": {
    "maxAttempts": 4, "initialInterval": "PT1S", "backoffCoefficient": 2,
    "maximumInterval": "PT30S", "nonRetryableErrors": ["INVALID_REQUEST"],
    "timeouts": { "startToClose": "PT20S", "scheduleToClose": "PT5M", "heartbeat": "PT10S" },
    "retryAmbiguous": false
  }
}
```

`maxAttempts` counts the initial attempt and is limited to 1–20 (default 1).
Without a policy a task runs once. Omitted interval/coefficient/cap values are
`PT1S`, 2 and `PT1M`. Retry delay after attempt n is
`min(initialInterval * backoffCoefficient^(n-1), maximumInterval)`. Evaluated task
input stays fixed across attempts. Each policy attempt gets a separate durable
operation key and claim attempt id. Interpreter state and `task.scheduled`,
`task.failed`, `task.retry_scheduled` events expose attempt numbers; scheduling
events include the next time as database-clock Unix milliseconds. A sibling that
finishes while another branch retries keeps its output.

A worker error retries only with `retryable:true`, or with absent `retryable` and
one of the passing codes `DOWNSTREAM_BUSY`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`,
`ECONNRESET`, `ETIMEDOUT`. Explicit false and `nonRetryableErrors` win.
`AMBIGUOUS_INVOKE` and `AUTHORIZATION_FAILED` never retry, even if explicitly marked
retryable. Exhaustion retains the worker's final error.

`startToClose` bounds an attempt from its claim, including time before invoke.
`scheduleToClose` bounds all attempts and backoff from first scheduling, including
queue time. Heartbeat must be no greater than start-to-close if both are set.
Heartbeat renewal moves heartbeat and lease deadlines; it never extends either
close deadline. Expiration fences the lease, persists `TASK_TIMEOUT`, and makes
late completions, invoke markers and heartbeats stale, even before the next timer
poll. Only start-to-close timeouts can retry, within the attempt and total limits.
An expired lease produces `LEASE_EXPIRED`; an invocation that began is retried
only with `retryAmbiguous:true`. This opt-in uses a new operation key and explicitly
permits **at-least-once effects**, including possible duplicate downstream actions.
Worker-reported `AMBIGUOUS_INVOKE` remains non-retryable. Existing policy-free
lease recovery retains its original ambiguity marker contract.

| Interruption | What the user sees | Durable guarantee |
| --- | --- | --- |
| Worker lost after claim, before the durable invoke marker | The step returns to the queue when its lease expires. | The same operation and execution attempt are retained, including with `maxAttempts: 1`; the old claim is fenced. If a startToClose or heartbeat timeout fires before lease expiry, its TASK_TIMEOUT path consumes the attempt or fails the step instead. |
| Worker lost after the invoke marker, outcome unknown | A policy-backed step fails with `LEASE_EXPIRED` unless `retryAmbiguous:true` permits another attempt; policy-free invoke recovery reports `AMBIGUOUS_INVOKE`. | The outside effect is unknown. It is never silently repeated. Explicit ambiguous retry permits duplicate effects and uses a new operation key. |
| Engine lost after a committed start or while waiting | The accepted run and its pending work remain available after restart. | Committed state, idempotent start receipts, timers and decisions remain in PostgreSQL; competing replicas serialize each transition. |
| Engine lost during an approval, map, sub-flow or before a run deadline | After restart the decision can be submitted, remaining items and children continue, and the deadline still ends the run. | Persisted activations and child lineage survive; completed items and accepted decisions are not executed again. |
| PostgreSQL backend terminated or TCP connections cut | In-flight database transactions fail; the engine reconnects and resumes polling without a process restart. | Uncommitted transactions roll back; committed state remains. A checked-out client disconnect is a transaction error, not a process crash. |
| Engine or database unavailable during worker reporting | The worker reports the answer again until its lease ends or it shuts down, without invoking the outside call again. | After the reporting deadline the invoke marker remains durable; recovery applies the ambiguity policy. A completed outside call does not imply its result was committed. |

Uncommitted transactions roll back; committed workflow state is not lost on a
process restart. An external effect and its result commit are separate boundaries.
An expired unstarted claim removes its claim-relative lease, heartbeat and
start-to-close timers; its all-attempt schedule-to-close deadline is retained.

The deployed engine discovers due workspaces every second through
`due_graph_timer_scopes()`. Migration 007 grants only the runtime role access to
this fixed, argument-free security-definer function. Its unprivileged migration
owner has SELECT-only discovery policies; all tables retain forced RLS, and runtime
queries still see only their transaction scope. Discovery returns only distinct
tenant/workspace pairs, with no run identifiers, payloads or counts. The function
pins its search path and qualifies its table references. Migration 012 also
discovers expired message inbox entries and acceptance receipts. Each discovered
workspace first receives scoped inbox cleanup, even if it has no open runs.

Each workspace gets at most ten timers per polling turn. A full turn starts the
next round immediately; only drained rounds sleep for one second. The engine uses
PostgreSQL's clock, locks the run before the timer with `FOR UPDATE SKIP LOCKED`,
and prepares a graph worker only after locking live due work. Timer consumption,
state, events and tasks commit together. Competing engines produce one effective
firing; restarting loses no committed work. A throwing timer rolls back to a
savepoint while retaining its locks, then persists its failure count and retry
time. Pauses grow through 2, 4, 8 and 16 seconds; the fifth failure terminates the
run with `TIMER_TRANSITION_FAILED`, closes active nodes with lifecycle events,
retires its timers and fences its tasks. Corrupt graph state uses a minimal
terminal failed state; if settlement cannot persist, a capped durable pause
still lets other timers proceed. Worker acquisition failures, lost database
connections, serialization failures and deadlocks roll back without consuming
transition tries. Once transition execution starts, worker crashes and timeouts
count as tries, as do missing plans and permanent database errors while applying
or saving the result. These failures persist the pause so later timers proceed. Stable `TIMER_TRANSITION_DEFERRED`,
`TIMER_TRANSITION_FAILED` and `TIMER_LOOP_FAILED` notifications contain no tenant
data. Other
timers continue during those pauses. Error text and tenant data are never logged.
Finished-node and obsolete-attempt timers are removed. The interpreter receives
time only in events and reads no clock.

Apply additive migration 007 with migrate-cli before starting the new engine;
readiness requires the discovery function and failure tracking column. Rollback
uses the previous image and retains the additive schema. Migration 006 introduced
wait/policy plans; older interpreters refuse these as `unsupported_node`. This is
a staging-only beta, with no production or post-deployment image verification claim.

Approval nodes use `{id, type: "approval", next?, timeout?, onTimeout?}`.
They persist a waiting activation without a task or lease. `timeout` is a fixed
ISO duration (including multi-month waits expressed in days); `onTimeout` defaults
to `fail` with `APPROVAL_TIMEOUT`, or `reject` produces an ordinary decision with
`approved:false` and `decidedBy:null`.

`POST /runs/{id}/nodes/{nodeId}/decision` accepts
`{idempotencyKey, approved, comment?, decidedBy}`. The actor must match the verified
assertion. Under the run lock it records `{approved, comment, decidedBy, decidedAt}`
and continues the graph. Rejection follows normal branches. An expired deadline
wins even before the timer dispatcher polls. The same key returns the original
answer; another key after a decision receives `409 already_decided` with actor
and time. Nonwaiting or cancelled nodes receive `409 not_waiting`; unknown runs
or nodes, including other tenants/workspaces, receive `404`. Decision receipts
are persisted in graph state and survive restarts.

Events include `node.waiting` and `node.decided`; decision actor/time are visible
without data. Nodes expose a `decision` object. Comments in events and nodes are
returned only with `include=data` (`GET /runs/{id}/nodes?include=data` is supported).
Falcone owns authorization to decide; this endpoint verifies identity and scope.

Map pumps box shared input and node context once, reusing it across item expressions.
Each item has an independent 8 MiB evaluation result budget, so a sibling cannot
exhaust it. A pump starts at most 10 concurrent tasks and examines at most 200
items (including synchronous evaluation failures); the unchanged 5 second worker
deadline bounds the whole transition. Retained map results are limited to 1 MiB.

RC 1 maps use `type: "map"`, a CEL `collection` expression, `maxItems` (1–200),
`maxConcurrency` (1–10), `failurePolicy: {mode: "continue" | "fail-fast"}`,
and a single task or sub-flow `body` without `next`. The map itself may have `next`.
Body inputs have `item` and zero-based `index` alongside `input` and `nodes`.
Maps may appear in parallel branches; map bodies cannot contain chains or maps.

The collection is evaluated once and persisted before dispatch. Non-list values
fail with `MAP_COLLECTION_NOT_LIST`; lists exceeding `maxItems` fail with
`MAP_MAX_ITEMS_EXCEEDED`, before dispatching any item. Empty lists succeed.
Results are `{items: [...]}` in collection order. Continue places `{error:{code}}`
at a failed item's index. Fail-fast closes outstanding activations and fails the
run with the first item's error and `index`; terminal-run fencing rejects late
results and prevents further claims, just as cancellation does.

Each active item has its own stable occurrence, operation identity, retries,
deadlines and worker lease. Completed activations are compacted into the ordered
result array, so restart dispatches only remaining items. State uses the existing
scoped graph occurrence and needs no database migration. Existing plan versions
and graph behavior are preserved.

The combined JSON UTF-8 map item results are limited to 1 MiB (including array
overhead). Exceeding this bound fails the run with `MAP_RESULT_TOO_LARGE` and
the map node id and item `index`, under either failure policy. This bounds
retained results before worker memory or transition result limits are reached.
Input evaluation failures (including oversized input or missing actionId) follow
the item failure policy with `INVALID_EXPRESSION`. Fail-fast item errors expose
the published map node id as `nodeId`, alongside the zero-based `index`.

RC 1 run lifecycle fields are optional:

```json
{
  "timeout": "P1D",
  "nodes": [{"id":"work","type":"task","taskType":"http.request"}],
  "onFailure": {
    "id":"reportFailure","type":"task","taskType":"http.request",
    "input":{"code":"${error.code}","nodeId":"${error.nodeId}"},
    "retryPolicy":{"maxAttempts":3,"initialInterval":"PT5S"}
  }
}
```

`timeout` is a fixed ISO 8601 duration of at most 30 days, counted from the
run's database start clock. At expiry no new work is admitted, open work receives
the cancellation signal, and the run fails with `RUN_TIMEOUT` (`nodeId: ""`
identifies this run-level error). The run lock serializes expiry with completion;
a deadline reached at the completion clock wins. Waits, approvals and retry pauses
count toward this deadline.

`onFailure` is a detached task with a distinct ID and no `next`. It is scheduled
once on failure, including expression errors and run timeouts, never on success
or cancellation. Its expressions receive `input`, `nodes`, and `error` containing
`code` and `nodeId`. Its retry policy applies within an independent ten minute
all-attempt deadline. The run stays active while the handler runs and ends failed
with the original error regardless of the handler's outcome. The public run view
exposes that error only after the run ends failed. This is once-only
durable scheduling; external task execution retains the usual at-least-once
contract and connector idempotency requirements.

The handler appears in the run's nodes; `include=data` exposes its output or
error result. Cancellation during the handler stops it and preserves the original
failure; the cancel receipt reports `terminalOutcome: failed`, including on an
idempotent replay. The published run-controls schema and generated types include
this outcome and the optional node `output` field. Reruns get fresh deadlines and handler state. All lifecycle state and
timers use existing tenant-scoped records; no migration is required. Definitions
without these fields keep their existing behavior.

## Sub-flow steps (RC 1, non-production)

A sub-flow step runs another published flow of the same tenant and workspace and
waits for its result. It may also be the body of a map, where `input` expressions
see `item` and `index`.

```json
{
  "id": "invoice", "type": "sub-flow", "name": "Make the invoice",
  "flowRef": "billing/invoice", "definitionVersion": "3",
  "compiledPlanHash": "sha256:<the child's publication digest>",
  "input": { "orderId": "${input.orderId}" },
  "next": "send"
}
```

The caller pins the child's version and plan digest, so a run never changes
version. `input` is an object of at most 256 KiB, evaluated once when the step
starts; the child validates it like any run input. A child published as an
alpha `sequence` accepts no input. There is no retry policy on the step, and no
workspace field: the child can only be started in the parent's own scope.

Publication walks the pinned children and refuses, with the node id:

- `unknown_plan`: no such plan in this tenant and workspace (another workspace's
  plan is indistinguishable from a missing one);
- `unsupported_version`: the digest belongs to another definition version;
- `sub_flow_recursion`: a chain would contain the same `flowRef`, in any version;
- `sub_flow_depth_exceeded`: more than five sub-flow levels below the root;
- `unsupported_node`: input given to a `sequence` child.

The parent holds no worker and no task while it waits. A durable `child` timer
creates the child run (once per step activation), and the child's terminal commit
makes that timer due again; a one minute poll backs the wake-up. The child is a
normal run with its own id and execution authority, linked through
`parent_id`/`root_id` (additive migration 009). Its output is the step's output.

A step that cannot succeed fails with `SUB_FLOW_FAILED`, a stable `childCode` and,
when a child exists, `childRunId`. `childCode` is the failed child's own error
code, or `CHILD_CANCELLED` when the child was cancelled directly, `INVALID_INPUT`,
`UNKNOWN_PLAN`, `UNSUPPORTED_VERSION`, `SUB_FLOW_RECURSION`,
`SUB_FLOW_DEPTH_EXCEEDED` (the last two recheck at run time what publication
refuses) or `OUTPUT_TOO_LARGE` (over 1 MiB). A `continue` map keeps
`{error: {code, childCode}}` at the item's index.

Whenever a step stops being live (parent cancelled, `timeout` expired, a sibling
failed, fail-fast map), its child and every run below it are cancelled in the same
transaction, with `run.cancelled` reason `PARENT_STOPPED`. Cancelling a child does
not cancel its parent; it fails the parent's step. A rerun of a child is a new
run without a parent. Continuing with `from:"failed"` is allowed only on a root
run; its failed sub-flow steps start new children from the beginning.

Cancelling children waits for their run locks. A transaction therefore returns its
graph worker to the pool before it persists a transition, so that children waiting
for a worker under those locks can finish.

`GET /runs/{id}/nodes` links both directions: a step lists `children`
(`runId`, and `index` in a map), and a child's answer carries `parent`
(`runId`, `nodeId`, `index`).

Execution authority for a child's `functions.invoke` task resolves only when the
engine created the link and every ancestor is live with unrevoked authority. The
worker image must be updated with the engine: older workers refuse child tasks.

Rollback: apply migration 009 before starting the new engine. An older engine
refuses to publish these definitions but cannot progress runs of already published
ones; cancel them before rolling back.

## When a step fails: `onError` (RC 2, non-production)

`task`, `sub-flow`, `map`, `approval` and `message-wait` steps take an optional
`"onError": { "next": "<node id>" }`. When such a step has failed for good, the
run does not fail: the step ends as failed and its chain continues at
`onError.next` instead of `next`. Branches running in parallel are not disturbed.

> **Warning.** After `AMBIGUOUS_INVOKE`, `LEASE_EXPIRED` or `TASK_TIMEOUT` the
> step's effect **may have happened**: the payment may be taken, the message may
> be sent. The engine repeats nothing by following `onError`, but your error path
> can. Branch on `error.code` and find out what happened before doing it again.

```json
{
  "nodes": [
    { "id": "order", "type": "sequence", "steps": ["pay", "record"] },
    { "id": "pay", "type": "task", "taskType": "http.request", "input": {},
      "next": "ship", "onError": { "next": "why" } },
    { "id": "ship", "type": "task", "taskType": "http.request", "input": {} },
    { "id": "why", "type": "branch", "arms": [
      { "when": "nodes.pay.error.code in [\"AMBIGUOUS_INVOKE\", \"LEASE_EXPIRED\", \"TASK_TIMEOUT\"]", "next": "checkPayment" }
    ], "default": "tellPerson" },
    { "id": "checkPayment", "type": "task", "taskType": "email.send",
      "input": { "subject": "Payment may have been taken: check before charging again" } },
    { "id": "tellPerson", "type": "task", "taskType": "email.send",
      "input": { "subject": "Payment failed", "code": "${nodes.pay.error.code}" } },
    { "id": "record", "type": "task", "taskType": "db.query",
      "input": { "paid": "${has(nodes.pay.error) ? false : true}",
        "payment": "${has(nodes.pay.error) ? null : nodes.pay.output}" } }
  ]
}
```

Here the `sequence` joins the two paths: `record` runs after either of them.

**Reading a step that may have failed.** A failed step has
`nodes.<id>.error`, with `code` and `nodeId` (and `index` for a map item that
failed a fail-fast map), and no `nodes.<id>.output`. A step that succeeded has
`output` and no `error`. Reading an absent field is `INVALID_EXPRESSION`, so test
with `has(nodes.<id>.error)`, which is `false` for a step that succeeded or never
ran, and read `output` or `error` only in the matching side of `? :` or in the
matching branch arm, as `record` does. The error's text is never available to
expressions; it stays in the history as before.

**What is caught.** A task or sub-flow after its retries and time limits
(including `AMBIGUOUS_INVOKE`, `LEASE_EXPIRED`, `TASK_TIMEOUT` and a task's own
`OUTPUT_TOO_LARGE`); an invalid expression in the step's input or a map's
collection; `SUB_FLOW_FAILED`, also when the child was cancelled directly;
`MAP_COLLECTION_NOT_LIST`, `MAP_MAX_ITEMS_EXCEEDED` and a fail-fast map; and
`APPROVAL_TIMEOUT` or `MESSAGE_TIMEOUT` with `onTimeout: "fail"`. A `continue` map keeps its item
errors in its result, as before. A caught fail-fast map cancels its other items:
their tasks are not handed out again, their results are stale and their child
runs are cancelled.

**What is not caught:** the run's `timeout`, cancellation of this run,
`TIMER_TRANSITION_FAILED` and `MAP_RESULT_TOO_LARGE` (the map's result is too
large for the run).

A run whose errors were caught and whose remaining steps succeed ends
`succeeded`. The failed step stays `failed` in `GET /runs/{id}/nodes`, and its
`node.ended` event carries `outcome: "failed"` and `error`. The chain carries on
with the output it had before the failed step; a parallel branch with none yields
`null`. A failure on the error path of a step without its own `onError` fails the
run with that second error, and `onFailure` runs as usual.

Publication validates the edge like `next`: the target must exist, it may not
form a cycle, and it counts for reachability and concurrent reuse. It may be the
same node as `next`. A map body and the run-level `onFailure` step do not take
`onError`. Definitions without the field keep their plan hash and behavior; no
migration is needed. An older engine refuses to publish the field and cannot
continue runs of definitions that use it: cancel them before rolling back.

### Approval form answers

An approval may declare `form`, an array of 1–20 fields with `name`, `label`,
`type`, and optional `required`. Field names are run input object keys and must
be unique within the form. Types are `text`, `number`, `boolean`, `date`
(`YYYY-MM-DD`, a real calendar date), and `choice`. A choice requires 1–50 unique
string `options`; a text field may declare a positive integer `maxLength`
(counted in Unicode code points).

The decision request may include `values`, an object keyed by field name, at
most 64 KiB of serialized UTF-8 JSON. Approval requires all required fields;
rejection may omit them but validates any supplied answers. Values are never
coerced, unknown fields are refused, and a step without a form refuses values.
NUL and unpaired surrogate text are refused before PostgreSQL persistence.
Invalid answers return HTTP 422 with `{reason:"invalid_values",field,detail}`,
without an answer in the error. An unknown field is reported as `field:"values"`
to avoid echoing user data. The step keeps waiting and the key can be retried
with corrected answers. A recorded key always replays its first receipt.

Only form approvals add `values` to their output; omitted answers and automatic
rejection use `{}`. Later steps can read `nodes.<id>.output.values.amount`.
Answers persist with the decision and follow its output through expressions;
node views omit values without `include=data`, and event data follows the same
redaction and truncation rules as other decision output. Definitions without a
form are not normalized and retain their existing hashes and outputs.

Approvals can also set optional `notices`:

```json
{"task":{"taskType":"email.send","input":{"message":"${input.message}"}},"onStart":true,"remindAfter":"PT5M","repeatEvery":"PT10M","maxReminders":10}
```

The engine dispatches tasks through the existing claim API; it contains no email
sender. Each input adds engine-owned `notice` metadata: `kind` (`requested` or
`reminder`), `number` (0 for requested, 1–10 for reminders), `nodeId`, `startedAt`
and `dueAt`. `functions.invoke` uses the ordinary `actionId`/`params` envelope,
with metadata added to the parameter object. Expressions receive an independent
bounded evaluation budget. An invalid expression fails only that notice.

Intervals must be at least five minutes, and `remindAfter` must precede the
approval timeout. Multiple reminders require `repeatEvery`; `maxReminders`
defaults to one. Setting `repeatEvery` requires an explicit `maxReminders` of
2–10. `remindersSent` counts issued reminder occurrences, including pending,
failed and dropped notices, rather than successful deliveries; retries do not
increase it. Publication reports the invalid field path without input data.
Definitions without these fields retain their hashes and behavior.

State, tasks, timers and sanitized `notice.sent`/`notice.failed` events commit
atomically under the run lock. Reminder timers survive restarts and competing
replicas. Missed intervals coalesce into one reminder, with the next interval
measured from recovery. Notice attempts have a one minute total deadline and at
most three tries. Only an explicitly retryable, known failure or an expired
reservation that never began can be retried; unknown outcomes are not repeated.
Notice leases cannot be renewed. Decisions, timeouts, cancellation and terminal
runs retire pending notices. Fenced late reports are accepted and ignored.

Notice tasks do not activate nodes or count against the 200-step graph limit.
Node views add `remindersSent` and, while waiting, `nextReminderAt`. These contain
no notice input or decision values. Notice results and worker error text are
never copied into workflow state, run events or logs. Notices do not participate
in run completion. Authorization, escalation, lifecycle outbox events and a
versioned approval response schema remain in #272/#315.

## Message waits (RC 2, non-production)

A `message-wait` step accepts `id`, `type`, optional `name`, `message`, `key`,
required `timeout`, optional `onTimeout`, `next` and `onError`.
`message` is fixed text matching `[a-z0-9._-]{1,100}`. `key` is a CEL
expression evaluated once when the step starts, producing text of 1–200
characters. A fixed text key must be quoted inside the expression. A bad key
fails with `INVALID_EXPRESSION`, without exposing its value.

```json
{
  "id": "answer", "type": "message-wait", "name": "Wait for order answer",
  "message": "order.ready", "key": "\"order-42\"", "timeout": "P1D",
  "onTimeout": "fail", "next": "finish", "onError": { "next": "recover" }
}
```

The required duration is at most 30 days. `onTimeout` defaults to `fail`
(`MESSAGE_TIMEOUT`, catchable by `onError`); `continue` produces
`{received: false, payload: null, receivedAt: null}`. Receipt produces
`{received: true, payload, receivedAt}`. Payload is exposed only with
`include=data`. The node list shows `waiting`, message and key while waiting.

Message waits work in sequences, parallel branches, branches and sub-flows.
Publication refuses a message wait as a map body, naming its path. Cancellation,
a run timeout or an uncaught run failure ends the wait. Reruns wait anew unless
continuing from failed reuses a completed step's result.
