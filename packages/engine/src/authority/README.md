# Alpha execution authority

Migration `005_execution_authority.sql` adds the forced-RLS authority table.
`startRun` writes one 256-bit opaque reference in its existing transaction from
verified facade scope, never workflow data. Idempotent replay retains that row.
No backfill or fallback authority is manufactured for existing runs.

The existing trusted worker HTTP channel exposes `POST /worker/resolve-authority`.
Authenticate with the same separate worker verifier as claim/completion. The body
is `{ reference, runId, operationId, attemptId, fencingToken }`; tenant/workspace
come only from verified worker context. Claim adds optional `authorityReference`
for newly bound runs. The exported `resolveExecutionAuthority(pool, scope, request)`
returns `{ status: 'resolved', binding: { tenantId, workspaceId, runId, reference } }`
only for the current committed ready task, attempt, generation and unexpired lease
on a nonterminal root run. HTTP success is 200. Every other outcome, including
missing authentication, malformed identity, disabled alpha or database failure,
is 403 with `{ status: 'denied', reason: 'execution_authority_denied' }` and no
binding. No reference is logged or included in errors. Hosts must redact bodies
on this channel. Resolution is a point-in-time gate, not a lease extension.

Child runs are denied, with no manufactured ancestry. Scope intersection,
revocation/reauthorization APIs and retry-run inheritance are deferred. The nullable
revocation column is checked but no revocation writer is provided. Existing claim
credential policy injection remains; the following worker resolver issue must
consume this interface before alpha invocation is admitted. No static fallback is
provided. This cut does not complete #209.

**NON-PRODUCTION LIMIT:** in the alpha the worker presents one installation-wide
service credential to Falcone's invoke route; this binding is the only per-task
gate, and Falcone does not check per task. Close this before any production use
(falcone #1533 with its client #275, and full #209). This stands beside the open
security-qualification question. Second review and explicit administrator approval
remain R3 requirements. This change performs no deployment or real invocation.
The platform-published pull request must carry this same limit. Record the eventual
merged commit and consumer adoption after merge; local tests cannot establish them.
The staging flow proof (falcone #2166) remains the first cluster qualification.

Pre-merge validation (2026-12-18): root `pnpm run typecheck` and `pnpm run test`
exited 0. The workspace suite passed 383 tests, including 178 engine tests and
18 worker tests, with zero failures or skips. A focused recompile and PostgreSQL
rerun passed all five tests (publication/crash recovery, authority and claim
contracts included). Authority assertions use the actual #434 verifier with a
synthetic in-memory EdDSA assertion and the non-owner runtime database role.
The configured shared-namespace harness completed; this is regression evidence,
not the staging flow proof. The source scan found no authority reference in a
logging or error statement. Documentation generation and `git diff --check` passed.
The following worker resolver can consume the exported resolver or HTTP frame
without changing this interface; its implementation and installation remain
separate work. No merged commit exists at implementation time.

Rollback stops new alpha admission through administrator controls, then reverts
through review. The additive table stays unread and is not dropped. No flag or
resolver error supplies fallback authority.
