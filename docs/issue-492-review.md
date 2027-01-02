# Issue #492 implementation and verification

This change implements the engine side of approval forms and notices for RC 2.
It does not change Falcone, charts, email delivery or deployment configuration.

| Point | Implementation and regression evidence |
| --- | --- |
| (1) Form | Publication validates 1–20 fields, names, labels, all five types, choice options and text length. `approval-form.test.ts` covers valid and invalid definitions and answers. |
| (2) Decision values | Decisions validate required fields, types, unknown fields, the 64 KiB limit and PostgreSQL-incompatible text before persistence. Errors contain field/reason only. `approval-contract.ts` exercises HTTP 422, corrected retries with the same key, concurrent decisions and rejection. |
| (3) Output and privacy | Only form approvals add values to output. PostgreSQL tests verify later expressions, persistence across reconnection, first-answer replay, redacted node/event views and published response schemas. |
| (4) Notices | Durable requested/reminder tasks use the existing claim API and engine-owned metadata. PostgreSQL tests cover ten reminders, competing replicas/processes, restart and outage coalescing. |
| (5) Failure isolation | Notices have one-minute attempts, at most three tries, and no retry after an unknown outcome. PostgreSQL tests cover no worker, worker death before/after begin, retryable/ambiguous failures, late reports, timeout, cancellation and rerun. |
| (6) Events and node views | Sanitized sent/failed events and reminder count/next due time follow the published schema. Notice operations are separate from graph activations and never delay completion. |
| (7) Publication | Validation returns field paths, enforces five-minute minimum intervals and requires the first reminder before the approval timeout. Reducer tests cover invalid notice definitions and expression failures. |
| (8) Composition and compatibility | PostgreSQL tests exercise sequence, parallel, branch and sub-flow notices. A fixed legacy definition/plan hash regression protects definitions without the optional fields. Existing approval tests continue to exercise unchanged output behavior. |

Primary regression entry points are
`packages/engine/src/graph/approval-notices.postgres.test.ts`,
`packages/engine/src/graph/approval-notices.test.ts`,
`packages/engine/src/graph/approval-form.test.ts` and
`packages/engine-api/test/run-controls.test.ts`.

Validation uses the configured local PostgreSQL and the shared namespace harness
in `in-falcone-staging`; each test owns and cleans up its labelled marker and its
isolated test database. No deployment or production verification is claimed.

## Review validation on 2 January 2027

The earlier validation claims have been replaced with results from the reviewed
state plus these corrections:

- `timeout 120 pnpm --filter @falcone-workflow/engine-api test` passed all
  89 tests, with zero failures and zero skips. The schema now includes the
  identical `remindersSent` description and its manifest SHA-256 pin is updated.
  Equality tests also compare `DecisionRequest` and `InvalidValues` with OpenAPI.
- `timeout 30 node scripts/runs-types.mjs` in `packages/engine-api` passed;
  generated types are current without rewriting them.

- Focused engine compilation and tests passed: `pnpm exec tsc -p tsconfig.json`,
  `pnpm exec tsc -p tsconfig.test.json`, then `node --test --test-concurrency=2
  dist/test-build/src/graph/approval-notices.test.js
  dist/test-build/src/graph/approval-notices.postgres.test.js` (under a 120-second
  limit, in `packages/engine`). All 16 tests passed with no skips, using real
  PostgreSQL and the shared namespace harness. Regressions cover evaluated NUL
  and unpaired-surrogate text at run start, following an earlier approval
  decision, and in a reminder. Unit tests also cover nested object keys and
  `functions.invoke` targets; failures emit only `INVALID_EXPRESSION`.
- `git diff --check` passed.

## Final package validation on 2 January 2027

Both complete package typechecks passed:
`timeout 180 pnpm --filter @falcone-workflow/engine typecheck` and
`timeout 180 pnpm --filter @falcone-workflow/engine-api typecheck`.
The latter also verifies generated types and contract pins.

`timeout 180 taskset -c 0,1 pnpm --filter @falcone-workflow/engine-api test`
passed all 89 tests with zero failures and zero skips.
`timeout 300 env FW_TEST_NAMESPACE_MODE=shared FW_TEST_NAMESPACE=in-falcone-staging taskset -c 0,1 pnpm --filter @falcone-workflow/engine test`
completed with 395 passed, zero failed and one skipped opt-in alpha-install
server-side dry-run test (`FW_ALPHA_INSTALL_TEST` is unset). All PostgreSQL
regressions ran and passed, including approval forms and durable notices.
The CPU affinity and the engine runner's two-worker limit keep concurrency bounded.
An initial engine-api launcher using `NODE_OPTIONS=--test-concurrency=2`
was rejected by Node before tests started; the successful command above uses
CPU affinity instead.

## Administrator decision on continuation

The administrator's final decision removes the prerequisite ordering and the
`from: 'failed'` regression from issue #492: #489 will follow this issue and
provide the regressions for preserving approval values and not resending old
notices, so no hold or rebase is required here.

## Review clarifications

`remindersSent` counts reminder occurrences issued when due, including pending,
failed and dropped notices. It is not a successful delivery count. Retries do
not consume another reminder number; requested notices are excluded. This is
now explicit in the published OpenAPI field description. `notice.sent` records
successful worker completion, while `notice.failed` records terminal failure.
A `repeatEvery` requires an explicit `maxReminders` of 2–10; publication refuses
an absent or single-reminder limit at `notices.maxReminders`.

Notice bookkeeping, including evaluated input for pending attempts, lives in
`Activation.notices` in the graph state's `node_occurrences.state` JSON row.
It does **not** have a dedicated table or column. The graph row is tenant-scoped,
locked and persisted atomically with task dispatch and timer updates; retaining
notice state there provides restart safety and serializes decisions with reminders.
It is separate from the public `runs.state`, and pending input is removed when
an attempt finishes or is dropped. Public node and event views omit that input.
This meets the isolation and durability intent, but does not literally meet the
administrator's requested dedicated table or column. This placement is disclosed
for the administrator's explicit acceptance under the review's documentation
option; no acceptance or deployment approval is claimed here.
