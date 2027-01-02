# Engine runtime configuration v1

`packages/engine/src/config/index.ts` defines ctr-engine-runtime-config v1.
`loadRuntimeConfig` reads FW_-prefixed environment variables and the designated
runtime password file. Non-FW variables are ignored. Unknown FW_ keys fail;
known keys outside the selected role fail with `ROLE_KEY_NOT_ALLOWED`. Any later
key rename requires version 2. Existing event-delivery configuration is a separate
contract and is not accepted as environment keys by this loader.

| Keys | Roles | Required / default |
| --- | --- | --- |
| FW_PROFILE | all | `production`; only exact `test` selects the test profile; other values use production |
| FW_TEST_TIMER_CLOCK_OFFSET_MS | engine | Unset; provisional non-negative safe integer milliseconds, test profile only |
| FW_CONFIG_VERSION | all | Required, exactly `1` |
| FW_ROLE | all | Required: `engine`, `worker`, `evaluator` |
| FW_HEALTH_PORT / FW_METRICS_PORT | all | 8080 / 9464; metrics 0 disables its listener |
| FW_DRAIN_TIMEOUT_MS | all | 30000, provisional |
| FW_WRITABLE_PATHS | all | Empty list; comma-separated distinct absolute paths |
| FW_DB_RUNTIME_URL / FW_DB_RUNTIME_USER | engine, worker | Required; PostgreSQL URL without userinfo; runtime database username |
| FW_DB_RUNTIME_PASSWORD / FW_DB_RUNTIME_PASSWORD_FILE | engine, worker | Exactly one required |
| FW_DB_POOL_MAX | engine, worker | 10 connections per replica, provisional |
| FW_KAFKA_BROKERS | engine, worker | Required comma-separated nonempty broker addresses |
| FW_LEASE_TTL_MS | engine, worker | 30000, provisional |
| FW_DB_BUDGET_TOTAL | engine | Required connection count; no default |
| FW_DB_RECOVERY_HEADROOM / FW_DB_MIGRATION_HEADROOM | engine | 2 / 2 connections, provisional; zero allowed |
| FW_RECOVERY_SCAN_INTERVAL_MS | engine | 1000, provisional |
| FW_DISPATCH_HOLD | engine | `false`; accepts only `true` or `false` |
| FW_S3_ENDPOINT / FW_CREDENTIAL_SERVICE_URL / FW_SERVERLESS_URL | worker | Required HTTP(S) URLs without userinfo |
| FW_EVALUATOR_TIMEOUT_MS | evaluator | 1000, provisional |
| FW_EVALUATOR_MAX_MEMORY_MB | evaluator | 128, provisional |

Every numeric default is explicitly marked `provisional: true` in
`RUNTIME_DEFAULTS`, pending M0 measurement (ADR-0013). Version 1 is a protocol
identifier, not a capacity default. Numbers must be safe decimal integers;
ports must be 1–65535 and other counts/durations positive except headroom and the test timer offset.
Writable path duplicates are compared after path normalization.
No directories are created and no writable filesystem is assumed by the loader.
The chart/container task owns read-only-root qualification and Secret provenance.

The engine checks that its single replica pool plus both headrooms does not
exceed the total (`DB_BUDGET_EXCEEDED`). Allocation across replicas and roles,
and enforcement in admission/pools, belong to OPS-01.t3.

## Credentials and failures

Runtime password files must be absolute paths beneath
`/var/run/secrets/falcone-workflow/`, including their resolved symlink targets.
Contents are read as UTF-8 without trimming; mount the exact password bytes.
Both password inputs together fail with `CREDENTIAL_CONFLICT`. File read and
resolution errors become `CREDENTIAL_FILE_ERROR` without the underlying error.
Passwords and usernames are redacting wrappers with an explicit `reveal()` for
the future database adapter. JSON/inspect dumps redact these fields and endpoint
strings. `dumpRuntimeConfig` is the supported diagnostic dump. Do not explicitly
reveal credentials into logs. Startup logs contain event, version, role and hold
status, plus the active timer clock offset when configured in the test profile.
No resolved credentials belong in workflow state/history.

Every role rejects these exact inputs with `MIGRATION_CREDENTIAL_FORBIDDEN`:

- FW_DB_MIGRATION_URL
- FW_DB_MIGRATION_USER
- FW_DB_MIGRATION_PASSWORD
- FW_DB_MIGRATION_PASSWORD_FILE

**FW_DB_MIGRATION_HEADROOM is exempt: it is an engine-only connection count,
never a credential.** Other FW_DB_MIGRATION_ keys fail as `UNKNOWN_KEY`.
The evaluator accepts no database, endpoint or credential keys.
Loader errors expose only a stable code and key, never the value. Additional
codes are `MISSING_KEY`, `INVALID_VALUE` and `UNSUPPORTED_VERSION`.

## Process and health contract

`node packages/engine/dist/main.js` loads config and starts the health HTTP
server on FW_HEALTH_PORT. `startRuntime` accepts an injected database check;
there is no concrete PostgreSQL client yet. Without a check, engine and worker
readiness fail closed. Engines serve Prometheus text on a separate
FW_METRICS_PORT (default 9464, 0 disables it); matching FW_HEALTH_PORT refuses
startup. The metrics listener has no signature check and must be restricted by
the chart. See the root README for metrics, closed labels and freshness behavior.
FW_DRAIN_TIMEOUT_MS reserves the loop-draining configuration surface.

`GET /livez` returns 200 with `healthy: true` based only on process health.
`GET /readyz` returns 200 when ready, otherwise 503. Engine and worker require
loaded config, database reachability as the runtime role, and schema compatibility.
The injected check must verify those facts, not merely connectivity. Failures
return sanitized reason codes. Evaluator readiness requires loaded config only
and never calls the database check. Other paths return 404.

Readiness and the startup log report `dispatchHold` (false for other roles).
**Dispatch hold currently only reports intent; it does not stop dispatch.**
Claim/timer/admission/outbox loops and restored-dispatch reconciliation will
honour the hold in later tasks. Hold does not make readiness fail.

## Test timer clock offset

`FW_TEST_TIMER_CLOCK_OFFSET_MS` reserves a provisional offset for timer due
evaluation only; this change does not apply the offset to timers. It must never
affect lease, heartbeat or fencing checks, which use database time. A configured
offset (including zero) fails with `RuntimeConfigError` (`INVALID_VALUE`) unless
`FW_PROFILE` is exactly `test`. Malformed, negative or unsafe integers also fail.
Successful test-profile loading logs `test_timer_clock_offset_configured` with
`testTimerClockOffsetMs`. Leaving the key unset emits no offset log.
