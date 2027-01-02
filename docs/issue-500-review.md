# Issue #500 implementation review and sandbox evidence

## Findings first

The engine was not changed. The compatibility test asserts these named expected
failures, then continues through the remaining stages. An unexpected exception,
different SQL state, legacy-content failure, duplicate ending or repeated outside
operation remains a failing test. No test is skipped or marked todo for a finding.

Here “graph” is `node_occurrences.state` on the row whose `id` is
`JSON.stringify([runId,null])`; “run” is `runs.state`. Timer observations query
`timers WHERE run_id=$1 AND payload->>'kind' IN ('notice','message')` in the
fixture's authorized tenant/workspace. All fixtures are in the run's dedicated test database.

| Finding | Trigger and exact persisted observation |
| --- | --- |
| `RC1-NOTICE-APPROVAL` | An old worker API claim/begin/complete of the new approval's `email.send` notice succeeds the run. Graph `nodes.a.output={"notice":"sent"}`; `run_events` contains zero `node.decided` events. This bypasses the intended approval. |
| `RC1-ERROR-EXIT` | Old completion reports definitive `UPDATE_TEST_FAILURE` for storage task `a`. Run and graph fail; `activations.recover` does not exist. The new error edge is ignored. |
| `RC1-FORM-VALUES` | Old decision with values is refused with HTTP 400 without changing the open approval. A legacy decision without the required field is accepted. `nodes.a.output.values` is absent and downstream `use` fails with `INVALID_EXPRESSION`. |
| `RC1-REMINDER-TIMER` | With old-only engines, both reminder clocks are shortened under the run lock. The due `notice` timer is deleted; graph `activations.a.notices.nextReminderAt=1`, `remindersSent=0`, no notice occurrence exists, and the run stays waiting. A later old decision can finish it. |
| `RC1-MESSAGE-TIMER` | Old `/messages` returns 404. After shortening its timeout, the old dispatcher deletes the `message` timer; graph activation `m` remains phase `message` with `nextAt=1`, and the run remains waiting. Its kept inbox message and receipt are unchanged. |
| `RC1-CONTINUATION-VIEW` | The old engine completes `b` once and retains reused `a` with output `{"kept":7}`. Graph continuation retains `resumedFrom=["b"]`, but persisted run view loses `rerunOf`/`resumedFrom` and the old node view omits `reused`. The run succeeds with incomplete view metadata. |
| `RC1-IDENTIFIER-ASK`, `RC1-IDENTIFIER-FORMAT`, `RC1-IDENTIFIER-ASSIGN`, `RC1-IDENTIFIER-TRUEISH`, `RC1-IDENTIFIER-FIELD-FORMAT` | Old decisions activate `read`; the run fails with `INVALID_EXPRESSION` at `read`, including the field reference `nodes.a.output.format`. The otherwise identical `index` expression succeeds. |

These are engine compatibility findings for the operator to report and fix, not
Falcone/chart findings. The administrator explicitly requested keeping exact
expected failures instead of changing engine behavior. The page
[Update and way back](update-and-way-back.md) describes the restrictions, timing,
SQL inventory and the first safe point for enabling new content.

## Implementation review

Implementer review checked that changes are confined to tests, their separate
package command, README and documentation. No engine implementation, migration,
dependency, chart, agent configuration or `.github` file is changed.

The archived engine is built from `ff8da1c`, with its own migration module,
installation adapter, manifest and lockfile. Workspace resolution is redirected
to that archived engine rather than the current package. Both actual archived
and actual current engine/worker processes dispatch legacy work in the mixed
stage. Old invocations are held across migration commit, then completed by the
old processes. Rollback stops all new processes before starting old processes.

Controlled worker HTTP reports make maps exactly half committed, parallel work
half completed and retries durably waiting. There are separate upgrade/rollback
cohorts. Lease and timer changes use run locks and real timer dispatch. Every
live new-content fixture must be returned by the page's own SQL block before
its mixed and rollback probes (and before rollback starts). There are no
separate per-fixture SQL selectors to drift from the administrator inventory.

Cleanup verifies the absence of the test database and roles, reaped children and
removed archive. A separate injected-failure regression verifies those same
conditions on failure. History regressions verify missing-object handling,
fallback selection and failure rather than skip when Git is unavailable.

The limit per flow and migration 013 are not covered because #499 is not merged.
The test explicitly requires a `flow-limit` entry if migration 013 appears.
#263, #141 and #233 remain separate work. There is no deployment or production
qualification claim. A human review confirming the change and all three complete
outputs remains the merge gate; this implementer note does not claim that
independent approval has happened.

## Review revisions

The rollback inventory now covers every reserved-word and true/false/null prefix
from the pinned lexer, anywhere in plan text, including input and field names.
New live fixtures cover `assign`, `trueish` and `nodes.a.output.format`; their
old-engine failures remain explicit findings.

The cleanup regression now runs sequentially in `test:update` and handles the
sole allowed skip, missing history. The request to add compatibility testing to
the normal `test` script is intentionally not applied: the administrator
explicitly requires its separate command. README and the page keep that decision
and name both later CI edits (invocation and checkout history).

The second review corrected the inventory's `functions.invoke` false positive:
fixed `taskType` pairs are removed before the expression-prefix check. Migration
now asserts that no legacy run is listed, and the rollback cohort is checked
again before stopping the new engines. The SQL recursively follows scoped,
compiled-hash-pinned sub-flow references, including map bodies and nested plans.
Two live-parent fixtures have no child runs when inventory is asserted; old
engines subsequently create the form children and both fail with the existing
`RC1-FORM-VALUES` finding. The nested fixture exercises two plan-reference hops
and a map body. The three complete outputs below replace the previous evidence.

## Focused regression results

- `timeout 120 node --test --test-concurrency=1 packages/worker/test/update-history.test.mjs packages/worker/test/update-cleanup.test.mjs`: 4 passed, zero failed/skipped. Includes a deliberate subprocess failure after creating real PostgreSQL roles, database and processes; the enclosing cleanup regression passes.
- `timeout 90 node --test --test-concurrency=1 packages/worker/dist/test-build/restart-graph.test.js`: 5 passed, zero failed/skipped (timer, approval, loop, sub-flow and run timeout).
- The command below builds current engine source and typechecks/compiles worker tests before running the separate history and compatibility tests. Full project/package suites are left to the platform.

## Three consecutive complete sandbox runs

Command for each run (after the review corrections):

```sh
timeout 180 pnpm --filter @falcone-workflow/worker run test:update
```

Each invocation includes the history tests and the failure-cleanup regression,
then a complete compatibility run. All three invocations passed with zero skips.
The archived build is excluded from the five-minute compatibility runtime.
Full command outputs follow.

### Run 1

```text

> @falcone-workflow/worker@ test:update /workspace/repo/packages/worker
> pnpm --filter @falcone-workflow/engine run build && tsc -p tsconfig.test.json && node --test --test-concurrency=1 test/update-history.test.mjs test/update-cleanup.test.mjs && node test/update.mjs


> @falcone-workflow/engine@0.0.0 build /workspace/repo/packages/engine
> tsc -p tsconfig.json

TAP version 13
# Subtest: injected failure cleans real database, roles, children and archive
ok 1 - injected failure cleans real database, roles, children and archive
  ---
  duration_ms: 18260.909414
  type: 'test'
  ...
# Subtest: absent historical object is the sole history-skip condition
ok 2 - absent historical object is the sole history-skip condition
  ---
  duration_ms: 4.661658
  type: 'test'
  ...
# Subtest: candidate order and missing optional sources do not hide checkout history
ok 3 - candidate order and missing optional sources do not hide checkout history
  ---
  duration_ms: 5.104571
  type: 'test'
  ...
# Subtest: a missing git executable fails instead of reporting missing history
ok 4 - a missing git executable fails instead of reporting missing history
  ---
  duration_ms: 1.833103
  type: 'test'
  ...
1..4
# tests 4
# suites 0
# pass 4
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 18394.919029
{"stage":"build-old","commit":"ff8da1c08e30356b88668840eb34cc642d23485d","currentCommit":"39a3eab48df1f182431a2b7a7f9e03c12625265f","buildMs":13187}
{"stage":"old","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":1},{"status":"terminal","outcome":"succeeded","count":2},{"status":"waiting","outcome":"none","count":12}],"effects":1,"inventoryRows":[],"elapsedMs":5904}
{"stage":"migrate-live","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":1},{"status":"terminal","outcome":"succeeded","count":6},{"status":"waiting","outcome":"none","count":12}],"effects":5,"inventoryRows":[0,0,0,0],"elapsedMs":7277}
{"stage":"content","phase":"mixed","content":"expression-field-format","result":"breaks","finding":"RC1-IDENTIFIER-FIELD-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"error-exit","result":"breaks","finding":"RC1-ERROR-EXIT","runState":"failed","error":"UPDATE_TEST_FAILURE","recoveryActivated":false}
{"stage":"content","phase":"mixed","content":"form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false}
{"stage":"content","phase":"mixed","content":"future-subflow-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":false,"parentState":"failed"}
{"stage":"content","phase":"mixed","content":"future-map-nested-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":true,"parentState":"failed"}
{"stage":"content","phase":"mixed","content":"reminders","result":"finishes","runState":"succeeded"}
{"stage":"content","phase":"mixed","content":"notice-task","result":"breaks","finding":"RC1-NOTICE-APPROVAL","runState":"succeeded","approvalOutput":{"notice":"sent"},"decisions":0}
{"stage":"content","phase":"mixed","content":"continued","result":"breaks","finding":"RC1-CONTINUATION-VIEW","runState":"succeeded","reused":"a","graphResumedFrom":["b"],"runViewLineage":false,"nodeViewReused":false}
{"stage":"content","phase":"mixed","content":"message","result":"leaves-alone","runState":"waiting","messageRoute":404}
{"stage":"content","phase":"mixed","content":"expression-ask","result":"breaks","finding":"RC1-IDENTIFIER-ASK","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-format","result":"breaks","finding":"RC1-IDENTIFIER-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-index","result":"finishes","runState":"succeeded","expression":"index"}
{"stage":"content","phase":"mixed","content":"expression-assign","result":"breaks","finding":"RC1-IDENTIFIER-ASSIGN","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-trueish","result":"breaks","finding":"RC1-IDENTIFIER-TRUEISH","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"mixed","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":14},{"status":"terminal","outcome":"succeeded","count":22},{"status":"waiting","outcome":"none","count":13}],"effects":17,"inventoryRows":[1,1,1,0],"elapsedMs":13985}
{"stage":"new-only","counts":[{"status":"running","outcome":"none","count":1},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":14},{"status":"terminal","outcome":"succeeded","count":29},{"status":"waiting","outcome":"none","count":7}],"effects":23,"inventoryRows":[1,1,1,0],"elapsedMs":20718}
{"stage":"content","phase":"rollback","content":"expression-field-format","result":"breaks","finding":"RC1-IDENTIFIER-FIELD-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"error-exit","result":"breaks","finding":"RC1-ERROR-EXIT","runState":"failed","error":"UPDATE_TEST_FAILURE","recoveryActivated":false}
{"stage":"content","phase":"rollback","content":"form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false}
{"stage":"content","phase":"rollback","content":"future-subflow-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":false,"parentState":"failed"}
{"stage":"content","phase":"rollback","content":"future-map-nested-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":true,"parentState":"failed"}
{"stage":"content","phase":"rollback","content":"reminders","result":"breaks","finding":"RC1-REMINDER-TIMER","runState":"waiting-before-decision","timerRows":0,"remindersSent":0,"nextReminderAt":1,"afterDecision":"succeeded"}
{"stage":"content","phase":"rollback","content":"notice-task","result":"breaks","finding":"RC1-NOTICE-APPROVAL","runState":"succeeded","approvalOutput":{"notice":"sent"},"decisions":0}
{"stage":"content","phase":"rollback","content":"continued","result":"breaks","finding":"RC1-CONTINUATION-VIEW","runState":"succeeded","reused":"a","graphResumedFrom":["b"],"runViewLineage":false,"nodeViewReused":false}
{"stage":"content","phase":"rollback","content":"message","result":"breaks","finding":"RC1-MESSAGE-TIMER","runState":"waiting","messageRoute":404,"timerRows":0,"activationPhase":"message","nextAt":1}
{"stage":"content","phase":"rollback","content":"expression-ask","result":"breaks","finding":"RC1-IDENTIFIER-ASK","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-format","result":"breaks","finding":"RC1-IDENTIFIER-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-index","result":"finishes","runState":"succeeded","expression":"index"}
{"stage":"content","phase":"rollback","content":"expression-assign","result":"breaks","finding":"RC1-IDENTIFIER-ASSIGN","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-trueish","result":"breaks","finding":"RC1-IDENTIFIER-TRUEISH","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"rollback","counts":[{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":27},{"status":"terminal","outcome":"succeeded","count":40},{"status":"waiting","outcome":"none","count":2}],"effects":29,"inventoryRows":[2,1,2,0],"elapsedMs":31632}
{"stage":"PASS","runtimeMs":31632,"skipped":0,"expectedFailures":24}
{"stage":"cleanup","databases":0,"roles":0,"children":0,"archiveRemoved":true}
```

### Run 2

```text

> @falcone-workflow/worker@ test:update /workspace/repo/packages/worker
> pnpm --filter @falcone-workflow/engine run build && tsc -p tsconfig.test.json && node --test --test-concurrency=1 test/update-history.test.mjs test/update-cleanup.test.mjs && node test/update.mjs


> @falcone-workflow/engine@0.0.0 build /workspace/repo/packages/engine
> tsc -p tsconfig.json

TAP version 13
# Subtest: injected failure cleans real database, roles, children and archive
ok 1 - injected failure cleans real database, roles, children and archive
  ---
  duration_ms: 19920.003502
  type: 'test'
  ...
# Subtest: absent historical object is the sole history-skip condition
ok 2 - absent historical object is the sole history-skip condition
  ---
  duration_ms: 4.781019
  type: 'test'
  ...
# Subtest: candidate order and missing optional sources do not hide checkout history
ok 3 - candidate order and missing optional sources do not hide checkout history
  ---
  duration_ms: 16.472834
  type: 'test'
  ...
# Subtest: a missing git executable fails instead of reporting missing history
ok 4 - a missing git executable fails instead of reporting missing history
  ---
  duration_ms: 2.061762
  type: 'test'
  ...
1..4
# tests 4
# suites 0
# pass 4
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 20075.935271
{"stage":"build-old","commit":"ff8da1c08e30356b88668840eb34cc642d23485d","currentCommit":"39a3eab48df1f182431a2b7a7f9e03c12625265f","buildMs":14519}
{"stage":"old","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":1},{"status":"terminal","outcome":"succeeded","count":2},{"status":"waiting","outcome":"none","count":12}],"effects":1,"inventoryRows":[],"elapsedMs":5751}
{"stage":"migrate-live","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":1},{"status":"terminal","outcome":"succeeded","count":6},{"status":"waiting","outcome":"none","count":12}],"effects":5,"inventoryRows":[0,0,0,0],"elapsedMs":7102}
{"stage":"content","phase":"mixed","content":"expression-field-format","result":"breaks","finding":"RC1-IDENTIFIER-FIELD-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"error-exit","result":"breaks","finding":"RC1-ERROR-EXIT","runState":"failed","error":"UPDATE_TEST_FAILURE","recoveryActivated":false}
{"stage":"content","phase":"mixed","content":"form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false}
{"stage":"content","phase":"mixed","content":"future-subflow-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":false,"parentState":"failed"}
{"stage":"content","phase":"mixed","content":"future-map-nested-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":true,"parentState":"failed"}
{"stage":"content","phase":"mixed","content":"reminders","result":"finishes","runState":"succeeded"}
{"stage":"content","phase":"mixed","content":"notice-task","result":"breaks","finding":"RC1-NOTICE-APPROVAL","runState":"succeeded","approvalOutput":{"notice":"sent"},"decisions":0}
{"stage":"content","phase":"mixed","content":"continued","result":"breaks","finding":"RC1-CONTINUATION-VIEW","runState":"succeeded","reused":"a","graphResumedFrom":["b"],"runViewLineage":false,"nodeViewReused":false}
{"stage":"content","phase":"mixed","content":"message","result":"leaves-alone","runState":"waiting","messageRoute":404}
{"stage":"content","phase":"mixed","content":"expression-ask","result":"breaks","finding":"RC1-IDENTIFIER-ASK","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-format","result":"breaks","finding":"RC1-IDENTIFIER-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-index","result":"finishes","runState":"succeeded","expression":"index"}
{"stage":"content","phase":"mixed","content":"expression-assign","result":"breaks","finding":"RC1-IDENTIFIER-ASSIGN","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-trueish","result":"breaks","finding":"RC1-IDENTIFIER-TRUEISH","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"mixed","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":14},{"status":"terminal","outcome":"succeeded","count":22},{"status":"waiting","outcome":"none","count":13}],"effects":17,"inventoryRows":[1,1,1,0],"elapsedMs":14097}
{"stage":"new-only","counts":[{"status":"running","outcome":"none","count":1},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":14},{"status":"terminal","outcome":"succeeded","count":29},{"status":"waiting","outcome":"none","count":7}],"effects":23,"inventoryRows":[1,1,1,0],"elapsedMs":18613}
{"stage":"content","phase":"rollback","content":"expression-field-format","result":"breaks","finding":"RC1-IDENTIFIER-FIELD-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"error-exit","result":"breaks","finding":"RC1-ERROR-EXIT","runState":"failed","error":"UPDATE_TEST_FAILURE","recoveryActivated":false}
{"stage":"content","phase":"rollback","content":"form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false}
{"stage":"content","phase":"rollback","content":"future-subflow-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":false,"parentState":"failed"}
{"stage":"content","phase":"rollback","content":"future-map-nested-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":true,"parentState":"failed"}
{"stage":"content","phase":"rollback","content":"reminders","result":"breaks","finding":"RC1-REMINDER-TIMER","runState":"waiting-before-decision","timerRows":0,"remindersSent":0,"nextReminderAt":1,"afterDecision":"succeeded"}
{"stage":"content","phase":"rollback","content":"notice-task","result":"breaks","finding":"RC1-NOTICE-APPROVAL","runState":"succeeded","approvalOutput":{"notice":"sent"},"decisions":0}
{"stage":"content","phase":"rollback","content":"continued","result":"breaks","finding":"RC1-CONTINUATION-VIEW","runState":"succeeded","reused":"a","graphResumedFrom":["b"],"runViewLineage":false,"nodeViewReused":false}
{"stage":"content","phase":"rollback","content":"message","result":"breaks","finding":"RC1-MESSAGE-TIMER","runState":"waiting","messageRoute":404,"timerRows":0,"activationPhase":"message","nextAt":1}
{"stage":"content","phase":"rollback","content":"expression-ask","result":"breaks","finding":"RC1-IDENTIFIER-ASK","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-format","result":"breaks","finding":"RC1-IDENTIFIER-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-index","result":"finishes","runState":"succeeded","expression":"index"}
{"stage":"content","phase":"rollback","content":"expression-assign","result":"breaks","finding":"RC1-IDENTIFIER-ASSIGN","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-trueish","result":"breaks","finding":"RC1-IDENTIFIER-TRUEISH","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"rollback","counts":[{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":27},{"status":"terminal","outcome":"succeeded","count":40},{"status":"waiting","outcome":"none","count":2}],"effects":29,"inventoryRows":[2,1,2,0],"elapsedMs":28667}
{"stage":"PASS","runtimeMs":28667,"skipped":0,"expectedFailures":24}
{"stage":"cleanup","databases":0,"roles":0,"children":0,"archiveRemoved":true}
```

### Run 3

```text

> @falcone-workflow/worker@ test:update /workspace/repo/packages/worker
> pnpm --filter @falcone-workflow/engine run build && tsc -p tsconfig.test.json && node --test --test-concurrency=1 test/update-history.test.mjs test/update-cleanup.test.mjs && node test/update.mjs


> @falcone-workflow/engine@0.0.0 build /workspace/repo/packages/engine
> tsc -p tsconfig.json

TAP version 13
# Subtest: injected failure cleans real database, roles, children and archive
ok 1 - injected failure cleans real database, roles, children and archive
  ---
  duration_ms: 19977.133237
  type: 'test'
  ...
# Subtest: absent historical object is the sole history-skip condition
ok 2 - absent historical object is the sole history-skip condition
  ---
  duration_ms: 5.212698
  type: 'test'
  ...
# Subtest: candidate order and missing optional sources do not hide checkout history
ok 3 - candidate order and missing optional sources do not hide checkout history
  ---
  duration_ms: 16.358623
  type: 'test'
  ...
# Subtest: a missing git executable fails instead of reporting missing history
ok 4 - a missing git executable fails instead of reporting missing history
  ---
  duration_ms: 2.151093
  type: 'test'
  ...
1..4
# tests 4
# suites 0
# pass 4
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 20139.650406
{"stage":"build-old","commit":"ff8da1c08e30356b88668840eb34cc642d23485d","currentCommit":"39a3eab48df1f182431a2b7a7f9e03c12625265f","buildMs":11845}
{"stage":"old","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":1},{"status":"terminal","outcome":"succeeded","count":2},{"status":"waiting","outcome":"none","count":12}],"effects":1,"inventoryRows":[],"elapsedMs":4809}
{"stage":"migrate-live","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":1},{"status":"terminal","outcome":"succeeded","count":6},{"status":"waiting","outcome":"none","count":12}],"effects":5,"inventoryRows":[0,0,0,0],"elapsedMs":6023}
{"stage":"content","phase":"mixed","content":"expression-field-format","result":"breaks","finding":"RC1-IDENTIFIER-FIELD-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"error-exit","result":"breaks","finding":"RC1-ERROR-EXIT","runState":"failed","error":"UPDATE_TEST_FAILURE","recoveryActivated":false}
{"stage":"content","phase":"mixed","content":"form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false}
{"stage":"content","phase":"mixed","content":"future-subflow-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":false,"parentState":"failed"}
{"stage":"content","phase":"mixed","content":"future-map-nested-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":true,"parentState":"failed"}
{"stage":"content","phase":"mixed","content":"reminders","result":"finishes","runState":"succeeded"}
{"stage":"content","phase":"mixed","content":"notice-task","result":"breaks","finding":"RC1-NOTICE-APPROVAL","runState":"succeeded","approvalOutput":{"notice":"sent"},"decisions":0}
{"stage":"content","phase":"mixed","content":"continued","result":"breaks","finding":"RC1-CONTINUATION-VIEW","runState":"succeeded","reused":"a","graphResumedFrom":["b"],"runViewLineage":false,"nodeViewReused":false}
{"stage":"content","phase":"mixed","content":"message","result":"leaves-alone","runState":"waiting","messageRoute":404}
{"stage":"content","phase":"mixed","content":"expression-ask","result":"breaks","finding":"RC1-IDENTIFIER-ASK","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-format","result":"breaks","finding":"RC1-IDENTIFIER-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-index","result":"finishes","runState":"succeeded","expression":"index"}
{"stage":"content","phase":"mixed","content":"expression-assign","result":"breaks","finding":"RC1-IDENTIFIER-ASSIGN","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"mixed","content":"expression-trueish","result":"breaks","finding":"RC1-IDENTIFIER-TRUEISH","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"mixed","counts":[{"status":"running","outcome":"none","count":2},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":14},{"status":"terminal","outcome":"succeeded","count":22},{"status":"waiting","outcome":"none","count":13}],"effects":17,"inventoryRows":[1,1,1,0],"elapsedMs":11866}
{"stage":"new-only","counts":[{"status":"running","outcome":"none","count":1},{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":14},{"status":"terminal","outcome":"succeeded","count":29},{"status":"waiting","outcome":"none","count":7}],"effects":23,"inventoryRows":[1,1,1,0],"elapsedMs":15709}
{"stage":"content","phase":"rollback","content":"expression-field-format","result":"breaks","finding":"RC1-IDENTIFIER-FIELD-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"error-exit","result":"breaks","finding":"RC1-ERROR-EXIT","runState":"failed","error":"UPDATE_TEST_FAILURE","recoveryActivated":false}
{"stage":"content","phase":"rollback","content":"form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false}
{"stage":"content","phase":"rollback","content":"future-subflow-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":false,"parentState":"failed"}
{"stage":"content","phase":"rollback","content":"future-map-nested-form","result":"breaks","finding":"RC1-FORM-VALUES","runState":"failed","error":"INVALID_EXPRESSION","valuesRequest":400,"valuesPersisted":false,"futureChild":true,"nestedMap":true,"parentState":"failed"}
{"stage":"content","phase":"rollback","content":"reminders","result":"breaks","finding":"RC1-REMINDER-TIMER","runState":"waiting-before-decision","timerRows":0,"remindersSent":0,"nextReminderAt":1,"afterDecision":"succeeded"}
{"stage":"content","phase":"rollback","content":"notice-task","result":"breaks","finding":"RC1-NOTICE-APPROVAL","runState":"succeeded","approvalOutput":{"notice":"sent"},"decisions":0}
{"stage":"content","phase":"rollback","content":"continued","result":"breaks","finding":"RC1-CONTINUATION-VIEW","runState":"succeeded","reused":"a","graphResumedFrom":["b"],"runViewLineage":false,"nodeViewReused":false}
{"stage":"content","phase":"rollback","content":"message","result":"breaks","finding":"RC1-MESSAGE-TIMER","runState":"waiting","messageRoute":404,"timerRows":0,"activationPhase":"message","nextAt":1}
{"stage":"content","phase":"rollback","content":"expression-ask","result":"breaks","finding":"RC1-IDENTIFIER-ASK","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-format","result":"breaks","finding":"RC1-IDENTIFIER-FORMAT","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-index","result":"finishes","runState":"succeeded","expression":"index"}
{"stage":"content","phase":"rollback","content":"expression-assign","result":"breaks","finding":"RC1-IDENTIFIER-ASSIGN","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"content","phase":"rollback","content":"expression-trueish","result":"breaks","finding":"RC1-IDENTIFIER-TRUEISH","runState":"failed","error":"INVALID_EXPRESSION","node":"read"}
{"stage":"rollback","counts":[{"status":"terminal","outcome":"cancelled","count":1},{"status":"terminal","outcome":"failed","count":27},{"status":"terminal","outcome":"succeeded","count":40},{"status":"waiting","outcome":"none","count":2}],"effects":29,"inventoryRows":[2,1,2,0],"elapsedMs":25192}
{"stage":"PASS","runtimeMs":25192,"skipped":0,"expectedFailures":24}
{"stage":"cleanup","databases":0,"roles":0,"children":0,"archiveRemoved":true}
```
