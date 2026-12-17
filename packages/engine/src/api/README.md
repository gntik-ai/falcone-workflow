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
