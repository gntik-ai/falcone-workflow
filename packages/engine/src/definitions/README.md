Definition publication consumes `ctr-engine-definition-api/v1` from
`packages/engine-api/contracts/engine-definition-v1/{schema.json,contract.mjs,fixtures.json,manifest.json}`
at repository commit `0e09917989496daf845bb8549f51ea41768b7a9c`.
The contract manifest pins schema `6b1fe478aff013cdeb374b45f8d8ee193a79dadbe2c8bdf7525b1239441fd1ef`,
oracle `5fc13869ee6fc8023f21084a9c1b5d4f27a4021cc0896723edf10053fde24b90`
and fixtures `f804a4a3e75a1a18854cd1336e16a6d400ed05c1f477e612b943c67720288db2`.
Tests compare compilation and storage results against these offline fixtures and
validate response bodies using the pinned schema.

`publishDefinition` and `getDefinition` are in-process API handlers, like the run
API. They accept only authorization-verified facade context; validating context
shape does not authenticate it. Service authentication, context transport,
second security review and operator approval remain prerequisites to runtime
integration. A transport parser must reject duplicate JSON object keys.

`compileDefinition` throws DefinitionError with a reason and offending task ID
for unsupported nodes. The handlers return the pinned Refusal body (reason only).
Task IDs become stable compiled occurrence operation IDs; targets and bindings
are preserved. No tenant expression or function code is executed here.

Migration 004 stores the original definition and hashes atomically alongside the
run-consumable plan. Scoped version uniqueness, scoped transaction locks, RLS,
insert/select-only runtime grants and a mutation-denying trigger protect immutable
publication. Existing pre-publication test plans retain a null publication and
cannot be returned as a valid published definition. They are never overwritten.
