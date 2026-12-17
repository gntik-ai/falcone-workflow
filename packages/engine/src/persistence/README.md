Persistence runtime callers inject ConnectionSettings (including the pool budget in
`max`) and pass authorization-verified tenant/workspace scope to `transaction`.
Do not derive scope from workflow input. The migration module is a separate
entrypoint and must never be imported by workers. Provision a dedicated database
owned by the migration login and a separate runtime login; neither may have
superuser, BYPASSRLS, role administration, database creation or inherited elevated
privileges. Migration credentials belong only in the migration process.

Tests require PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE. The test admin
must be able to create and remove disposable databases and login roles. Passwords
are read from the environment, never logged. Tests use random database/role names
and clean them up in finally blocks. KubeConfig loads the existing KUBECONFIG;
no additional API URL or token variables are required.

FW_TEST_NAMESPACE_MODE defaults to create; namespace denial fails before any
other mutation and names the shared-mode switch. With shared mode,
FW_TEST_NAMESPACE must name fw-test-* or the operator-authorized
in-falcone-staging namespace. A run-named, run-labelled ConfigMap exercises
cluster access and is deleted only after checking ownership. PostgreSQL uses the
injected endpoint (the sandbox supplies a local PostgreSQL service); no cluster
service is assumed reachable directly. Missing settings fail the suite.

Run `pnpm run typecheck` and `pnpm run test` from the repository root.

CI provisioning is tracked by #383: the operator-owned node workflow must supply
the PostgreSQL settings above and Kubernetes access, with
`FW_TEST_NAMESPACE_MODE=shared` and `FW_TEST_NAMESPACE=in-falcone-staging` for
the currently authorized shared namespace. The persistence suite deliberately
fails when these prerequisites are absent; it does not skip integration checks.

This implementation reconciles the previously reviewed #382 delivery at commit
70d9b94c71f5a17015d432a31220e70e2d4d663d with the current checkout.

`commitTransition` reuses the scoped transaction and locks the scoped run before
checking its bigint revision. Events allocate consecutive per-run sequence numbers
under that lock. Task operation IDs must be stable logical successor identities
(including occurrence identity for loops); task row IDs derive from run and
operation IDs. Timer IDs likewise identify logical occurrences. Duplicate work
fails the transaction rather than silently dropping a successor.

The caller supplies the outbox transaction adapter. No adapter is selected by
runtime code. STO-03's pinned export/path/version and transaction compatibility
remain a production integration gate (gntik-ai/falcone #1331, #1356, #1381;
ADR-0004). `nonProductionOutboxSimulator` and its test-owned table exercise only
the boundary and rollback fixtures, not production outbox durability or relay.
The real-PostgreSQL transition checks run in the persistence suite, using two
independent Node processes for the checked-revision race. No dependencies or
package manifests were changed.

`startRun` and `getRun` are the native run API handlers. Callers must pass the
facade-verified scope separately from the request. Start resolves `pinned_plans`
by tenant, workspace, flow and hash and checks the published definition version.
The publisher provisions immutable trusted plan data (`PinnedPlan`: operation IDs
and dependency IDs); the runtime has SELECT permission only. No tenant code is
executed. Nodes with no dependencies supply the initial ready tasks.

Start holds a transaction-scoped advisory lock over the scoped idempotency key.
JSONB equality compares the contract request, independent of object key order.
It creates the run and idempotency record, then applies the initial transition
in that same transaction. The receipt is returned only after COMMIT resolves.
Transport/database exceptions propagate; callers must retry with the same key
when a commit outcome is unknown. Get reads current persisted execution status
within the verified scope. There is no memory fallback or quota reservation.

The PostgreSQL suite uses SIGKILL subprocess fixtures immediately before COMMIT
and after COMMIT before receipt delivery, plus two independent racing starts.
It runs unconditionally with the existing CI PostgreSQL settings. Tenant-scope
changes remain subject to the repository's second-reviewer/operator merge gate.

Alpha task sequences use the engine-owned `PinnedPlan` shape in `runs/index.ts`.
Nodes are ordered and each node after the first depends only on its predecessor.
An optional node `input` is either `{ kind: 'literal', value: ... }` or
`{ kind: 'previous_output' }`; omitted inputs are `null`. Other graphs are refused
at start. This is an internal alpha representation, not a definition publication
contract.

`completeTask` is the trusted worker-facing interpreter step, supplied with verified
scope, run ID, operation ID, expected run revision, and a completed output or failed
error. It locks the run and uses `applyTransition` in the same transaction as the
occurrence update. Ready occurrences retain input and the remaining pinned sequence,
so progression never depends on process memory or a mutable plan lookup. A completed
occurrence returns `duplicate`; a revision mismatch returns `stale`; neither writes.
Each task contributes one ordered task event and one revision, including the final
task, whose transition also stores the terminal outcome and output or error.
