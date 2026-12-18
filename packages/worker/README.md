# Alpha trusted functions worker

This package has no Temporal dependency and runs no tenant code. It polls one
scoped engine queue, synchronously invokes Falcone, and reports a result or a
sanitized failure. It has no heartbeat or automatic retry policy. Claims last
60 seconds; every claim increments a durable fencing token. Late completions
and failures are refused, including after expiry before another claim.

The worker persists an invoke-start marker before sending. If a process dies
between that marker and completion, a replacement can claim the task but reports
`AMBIGUOUS_INVOKE` without invoking again. A failed completion report never
causes a second invocation. Operator resolution of ambiguous effects is outside
this alpha.

## Host configuration

Build with `pnpm --filter @falcone-workflow/worker run build` and start with
`pnpm --filter @falcone-workflow/worker start`.

`FW_ALPHA_FUNCTIONS_INVOKE=true` enables the process. Every other value exits
without loading credentials, polling or invoking. In the engine host, supply
`tasks: { alpha: true, credentialForRun }` to `createEngineHttpHandler`; otherwise
worker routes are absent. `lookupTaskType('functions.invoke', false)` returns
`migration_blocker`; with the switch enabled it returns `alpha`. This does not
change INT-01 migration qualification or the historical catalog fixtures.

As with the existing engine HTTP host, authentication and policy are mandatory
operator-owned injections, with no production stub. Set
`FW_WORKER_BOOTSTRAP_MODULE` to an absolute path to a trusted ESM deployment
module exporting `async configure()`. It returns `WorkerOptions` excluding
`alpha`: the worker's single authorized tenant/workspace, Falcone origin,
`httpDispatch(engineOrigin, dispatchCredentialResolver)`, and
`resolveCredential`. The bootstrap is operator code, never a workflow artifact.

Use `secretCredentialResolver({ bindings, verify })` to read projected Secret
files from an operator allowlist of `{ reference: { name, key }, path }` entries.
The engine's `credentialForRun` must resolve that reference under current policy
using the supplied committed tenant, workspace, run and root-run lineage. It
must never read a reference from workflow input. The worker's required `verify`
callback must validate the JWT signature, issuer, audience, expiry and scope /
lineage authorization against the authoritative credential policy. Dispatch
credentials must likewise be signed, short-lived, and authorized by the engine's
required `tasks.authenticateWorker` callback for exactly one tenant/workspace.
This separate verifier accepts only worker service identities and rejects ordinary
public API identities. Worker identities are refused on public definition/run
routes even if the public `authenticate` callback would accept them. No JWT with
`alg=none`, empty signature, or absent credential is accepted. Raw credentials
are never sent to the engine or included in completion errors.

Invalid tasks with a valid scoped claim identity are reported as `INVALID_TASK`
before credential resolution or Falcone I/O; polling continues. Dispatch errors
back off from one second to a maximum of 30 seconds. Only polling is retried;
invocations and outcome reports are never blindly repeated. A failed report
after the invoke-start marker leaves the task for lease expiry and an
`AMBIGUOUS_INVOKE` failure on reclaim.

The administrator supplies Secrets and the approved authentication/policy host
module. This change does not install cluster resources or service credentials.
Credential and tenant boundaries require second review and explicit operator
approval under Hermes R3 before deployment. Deploy one replica in staging;
scale to zero to stop invocation. Already issued requests may finish.

## Falcone wire contract

The adapter uses the existing public routes at Falcone commit
[`74a3e6433bb13cab2dd461351a551b4fc105e902`](https://github.com/gntik-ai/falcone/blob/74a3e6433bb13cab2dd461351a551b4fc105e902/apps/control-plane/fn-handlers.mjs)
and [functions API v1.2](https://github.com/gntik-ai/falcone/blob/74a3e6433bb13cab2dd461351a551b4fc105e902/docs/contracts/serverless/functions-api/openapi.v1.2.yaml).
It sends `POST /v1/functions/actions/{target}/invocations` with the signed
workspace credential, API version `2026-03-26`, a stable scoped operation hash
as correlation and idempotency keys, and
`{ parameters: input, responseMode: 'wait_for_result', idempotencyScope: 'request' }`.
`target` is the published function resource ID; `input` is its parameter object.

A completed receipt is not an output: Falcone's current handler returns only
`invocationId`, `resourceId`, `status`, and `acceptedAt`, even for
`wait_for_result`. The worker reads the documented
`GET /v1/functions/actions/{target}/activations/{invocationId}/result` once to
obtain its output. It does not poll or re-invoke. A failed receipt maps to
`FUNCTION_ERROR`; an unknown receipt, transport failure, or unavailable result
maps to `AMBIGUOUS_INVOKE`, never success. Provider messages are not persisted.

Post-deployment verification requires an administrator-provided service Secret:
run the proof flow, verify one function activation and its recorded output, and
check that the result appears in the run. No live invocation is part of the
local stub suite.

## Alpha attempt creation

Each claim commits one engine-generated `attemptId` in migration 001's
forced-RLS attempts table alongside the new lease generation before returning.
The claim response and begin, completion and failure frames carry `attemptId`
beside `fencingToken`. Missing or mismatched attempt identity on a leased task
is denied as stale; reclaim creates a new row and retains the earlier row.
This is the alpha cut of attempt creation; #180, #192 and #259 remain open.
Heartbeat renewal, abandoned-prior-attempt marking, bounded batches and fairness,
retry eligibility, and #180's cluster test mode remain outside this cut.
No migration is added. #437 can independently resolve task, attempt and fencing
token from committed rows.
