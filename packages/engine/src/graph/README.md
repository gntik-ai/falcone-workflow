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
warmed before evaluation (and at deployed engine startup). Alpha starts and
completions never acquire a graph worker. One 5 second infrastructure deadline
and one 8 MiB JSON UTF-8 result budget cover all nodes of a transition. A timeout
or worker crash terminates that worker and throws a retryable infrastructure
error, rolling back the transaction without changing the run. Interpreter
failures settle activations and discard all pending start-task commands. The first task
failure ends the run; no more tasks are claimed and late completions are stale.
Graph completions validate the lease/attempt under the run row lock and ignore
`expectedRevision`; alpha retains revision checking.

Interpreter state is stored in a tenant/workspace/run-scoped internal occurrence
with id `[runId,null]`, without a task row. Public `RunView` contains no interpreter
state. Existing tables suffice; there is no migration. Node lifecycle events are
persisted atomically with state/tasks. Restart recovery requires only PostgreSQL.
Timers, waits, retries, approvals, maps, subflows and cancellation are not part of
this interpreter version.

Workers can POST `/worker/claim` with `{ "taskTypes": ["http.request"] }` to
select known types. Missing `taskTypes` preserves the functions-only claim.
Hosted claims carry `type`, `nodeId`, `attempt` (starting at 1), `input`, lineage,
credential/authority references and the existing lease identity, with no `target`.
Claims choose the oldest persisted ready timestamp across eligible runs.
POST `/worker/heartbeat` with `runId`, `operationId`, `attemptId` and
`fencingToken` renews a live lease from the database clock and returns
`{accepted:true, leaseUntil, cancelRequested:false}`. Lost, completed or foreign
claims return `accepted:false`. Leases last 60 seconds, or 120 for `llm.complete`.
POST `/worker/fail` accepts an error with `code`, `reason`, and `retryable`;
these are persisted in the run and its `task.failed` event. This does not schedule
retries. Completion output over 1 MiB fails the task with `OUTPUT_TOO_LARGE`.
The completion HTTP envelope is bounded at 16 MiB; larger requests are refused
at the transport boundary.
