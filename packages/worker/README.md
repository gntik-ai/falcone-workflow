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

The package exports `createAlphaWorkerBootstrap(options)` and
`startAlphaWorkerHost(options, signal)` for #420. The latter starts the polling
host directly; #420 does not need to author a bootstrap module. Every setting is
required unless a default is stated:

| Setting | Source / meaning |
|---|---|
| `scope` | Administrator-approved `{ tenantId, workspaceId }` |
| `engineOrigin` | Trusted engine HTTP(S) origin; TLS at the deployment boundary |
| `falconeOrigin` | Falcone HTTP(S) origin |
| `invokeRoute` | Version 1 installation object described below |
| `dispatchCredential()` | Provider of the separate signed worker assertion accepted by the engine's worker identity verifier |
| `readSecret(reference, lineage)` | Installation Secret provider; called only with the captured configured name/key, after successful resolve |
| `verifyServiceCredential(credential)` | Mandatory installation verifier of the service credential's signature, issuer, audience and expiry |
| `timeoutMs` | Optional positive integer, default 15000 ms, bounding resolve/Secret/verification and each connector request |

Providers are trusted installation ports, never workflow modules. For projected
Secrets, `secretCredentialResolver({ bindings: [{ reference, path }], verify })`
is the exported file adapter: supply exactly one operator-controlled absolute
projection path and an installation signature/issuer/audience/expiry verifier.
It can implement `readSecret`; it does not replace the engine gate. No credential
is read at startup, cached, logged or sent to the engine. There is no signer,
static credential, default reference, credential service or provisioning path.

The standalone CLI remains available: set `FW_ALPHA_FUNCTIONS_INVOKE=true` and
`FW_WORKER_BOOTSTRAP_MODULE` to an absolute trusted ESM module exporting
`configure()`. It may return `createAlphaWorkerBootstrap(options)`. An absent
module refuses startup. Embedders should call `startAlphaWorkerHost` directly.

Before reading the Secret, the concrete resolver calls authenticated
`POST /worker/resolve-authority` with the claim's `authorityReference`, `runId`,
`operationId`, `attemptId` and `fencingToken`. It requires the resolved binding to
match the configured scope, run and authority reference. Neither `input` nor the
claim's `credential` can select an installation reference; a mismatching claim
reference is refused. Denial, error, timeout, missing reference or missing Secret
maps to `AUTHORIZATION_FAILED: Execution authorization failed`, without provider
diagnostics and with zero Falcone calls. Foreign or malformed claim identities
that cannot safely be reported throw the same typed `AuthorizationFailure`.
The begin marker and stale completion/failure fencing remain unchanged.

Invalid tasks with a valid scoped claim identity are reported as `INVALID_TASK`
before credential resolution or Falcone I/O; polling continues. Dispatch errors
back off from one second to a maximum of 30 seconds. Only polling is retried;
invocations and outcome reports are never blindly repeated. A failed report
after the invoke-start marker leaves the task for lease expiry and an
`AMBIGUOUS_INVOKE` failure on reclaim.

The administrator supplies Secrets and the approved authentication/policy providers. This change does not install cluster resources or service credentials.
Credential and tenant boundaries require second review and explicit operator
approval under Hermes R3 before deployment. Deploy one replica in staging;
scale to zero to stop invocation. Already issued requests may finish.

## Falcone wire contract

The adapter uses the existing public routes at Falcone commit
[`74a3e6433bb13cab2dd461351a551b4fc105e902`](https://github.com/gntik-ai/falcone/blob/74a3e6433bb13cab2dd461351a551b4fc105e902/apps/control-plane/fn-handlers.mjs)
and [functions API v1.2](https://github.com/gntik-ai/falcone/blob/74a3e6433bb13cab2dd461351a551b4fc105e902/docs/contracts/serverless/functions-api/openapi.v1.2.yaml).
It sends `POST /v1/functions/actions/{target}/invocations` with the signed
installation service credential, API version `2026-03-26`, a stable scoped operation hash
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

## Invoke-route installation contract v1 (#442 / #438)

The accepted non-secret contract is `contracts/alpha-invoke-route-v1/schema.json`.
`loadAlphaInvokeRouteConfig(unknown)` validates and freezes exactly this shape:

```json
{
  "schemaVersion": 1,
  "invokeRouteSecret": { "name": "synthetic-invoke", "key": "credential" }
}
```

The name/key refer to the installation's single invoke-route Secret. No value,
namespace, path, list or override is allowed. Decode serialized settings with the
engine's exported `parseJson` to reject duplicate member names before loading.
Missing/invalid settings fail startup before polling or Secret reads. Secret
projection and staging identity configuration remain administrator prerequisites.
The reference is separate from the worker dispatch assertion and facade identity.

The engine exports `createAlphaEngineBootstrap(pool, options)` and
`startAlphaEngineHost(pool, options, runtimeOptions)`; see its
[bootstrap configuration](../engine/src/api/README.md). #420 can compose both
hosts from these package exports without a bootstrap module of its own.

**NON-PRODUCTION LIMIT:** the worker presents one installation-wide service
credential to Falcone's invoke route. The engine's binding is the only per-task
gate, and Falcone does not check per task. This must be closed before any
production use (falcone #1533 and client #275). It stands beside the open
security-qualification question. The pull request must carry this same limit.

This change is an R3 credential path requiring a second reviewer and explicit
administrator approval before merge. Merge only: no deployment, image publication
or real credential. #275 remains open. Per-task capabilities, renewal, revocation
APIs, retry lineage and other task types remain deferred. A sub-flow child's claim has a
`rootRunId` other than its `runId`; the engine's resolve-authority answer alone decides
whether that lineage is authorized. Record the
merged commit and root test output after publication; verify #420 consumes these
exports. Falcone #2166 remains the first staging flow evidence. To roll back, stop
worker invocation using administrator controls, then revert through review;
missing binding or configuration always fails closed.

The invoke credential may be a Keycloak service-account access token (RS256). Pin the realm key's
`kid` as `serviceCredentialTrust.keyId` and its RSA SPKI PEM public key as
`serviceCredentialTrust.verificationKey`, with the expected issuer and audience. RSA keys must be
at least 2048 bits and accept only RS256; Ed25519 SPKI keys continue to accept only EdDSA.
Renew the invoke credential by rewriting `FWA_INVOKE_SECRET_FILE`; the worker re-reads that file
on every task. This installation-wide credential remains limited to non-production alpha use.

The alpha file host loads an Ed25519 PKCS8 private key once from the mounted Secret file named by
`FWA_WORKER_SIGNING_KEY_FILE`. Its `workerIdentity` configuration supplies issuer, audience, caller,
keyId and actorSubject. Each engine request gets a newly signed 60-second assertion; the engine's
matching public trust configuration and lifetime bound remain unchanged. Startup fails closed if the
key is absent, unreadable or invalid. Restart to replace keys. This long-lived worker key is restricted
to non-production alpha use and must be replaced before production; security qualification remains open.
See `deploy/alpha/README.md` for provisioning and the distinct facade and invoke credentials.
