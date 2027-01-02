# Update and way back

Non-production engine evidence for issue #500: RC 1 `ff8da1c` to the current
source, including migrations 011/012, and back without undoing a migration.
The limit per flow (#499), migration 013 and runs waiting for a place are **not
covered yet**. That change must add its fixture and old-engine assertions to
`packages/worker/test/update-content.mjs` and its selector to the inventory below.

**Do not enable new content while an RC 1 engine or worker can handle it.**
`RC1-NOTICE-APPROVAL` is particularly serious: an old engine accepts completion
of a notice task as completion of its approval, without an approval decision.
The test retains named expected failures with exact assertions, rather than
changing engine behavior. Any different result fails the test.

## Run the test

```sh
pnpm --filter @falcone-workflow/worker run test:update
```

By administrator decision this separate command is absent from `pnpm run test`.
It runs the history and injected-failure cleanup regressions sequentially before
the complete compatibility run. The cleanup regression also reports
`skipped: history missing` when RC 1 is unavailable. Configure `PGHOST`,
`PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` for PostgreSQL with permission to
create isolated databases and unprivileged migration/runtime roles. Missing
PostgreSQL and failed builds fail the command. No credential is written to a
file. Everything uses local PostgreSQL and loopback child processes, without
a cluster deployment.

The archive comes from `FLOW_RC1_SOURCE` (an optional local Git repository),
this checkout's history, or `$PROVIDED/falcone-workflow-history` (default
`/workspace/.provided/falcone-workflow-history`). Only missing `ff8da1c` in all
locations prints `skipped: history missing`. A later CI change needs
`fetch-depth: 0` on checkout and an explicit invocation of `test:update`;
this change does not edit CI. A skipped CI result is not release evidence.

The archive retains its own lockfile; it must match the checkout's before
installed dependencies are reused. The old worker's workspace link points to
the archived engine. Its own installation adapter starts the archived built
programs; keys pass over IPC. Databases, roles, sockets, processes and the
temporary archive are removed after success or failure.

## Order and measured times

1. Build RC 1 separately and report its build time outside the five-minute limit.
2. With two old engine processes, publish versions and create completed, failed
   and cancelled history, stable start keys, timer/approval/retry/sub-flow waits,
   half-completed maps and parallel branches. Run an actual old worker against
   the invocation simulator. Controlled worker HTTP reports establish exact map
   and parallel boundaries and known retry failures.
3. Keep old engines and workers live while applying 011/012. Repeat migration
   and require zero changes. Inspect history, lists, views and publications.
4. Replace one engine/worker pair with the new build. Require both live pairs
   to dispatch legacy tasks. Probe new content through the old HTTP port.
5. Replace the remaining old pair. Finish the upgrade cohort under new engines.
   Keep a second cohort, including its half-completed map and retry, for rollback.
   Create another full set of new-content fixtures on the new engine.
6. Stop both new pairs and start both old pairs on the migrated database.
   Complete the old-content rollback cohort and probe every new-content fixture
   again. Shorten persisted lease, wait, retry, reminder and message clocks under
   run locks; dispatch still uses production code. Repeat migration again.
7. At every stage check expected outcomes, immutable terminal histories, unique
   node endings, unique external operation keys, stable start keys, publications,
   lists and views. Emit counts and elapsed times.

Sandbox measurements on 2 January 2027 (PostgreSQL 16, Node.js 22, two CPUs):

| Run | Old build (excluded) | Test runtime | Skips | Expected failure observations |
| --- | --- | --- | --- | --- |
| 1 | 13.187 s | 31.632 s | 0 | 24 |
| 2 | 14.519 s | 28.667 s | 0 | 24 |
| 3 | 11.845 s | 25.192 s | 0 | 24 |

The full outputs are in [the review note](issue-500-review.md). Each run
finished all legacy flows with 29 unique outside operation keys; two message
waits deliberately remain to show the old-engine limit. Build time is separate.
Measurements exclude chart rollout, pod drain, deployment and operator decision
time; they are not a production downtime estimate.

## Old engine results and actions before rollback

| Content | Exact observed old-engine result | Administrator action |
| --- | --- | --- |
| Old content | Expected outcomes; terminal history and idempotency survive | Keep the migrated schema |
| Error exit | `RC1-ERROR-EXIT`: storage task `a` fails with `UPDATE_TEST_FAILURE`; run fails and `recover` is never activated | Finish all `onError` runs on new engines |
| Form | `RC1-FORM-VALUES`: values request gets HTTP 400; legacy decision without required values is accepted; `use` fails with `INVALID_EXPRESSION` | Finish form runs and route decisions only to new engines |
| Future sub-flow with a form (direct or through a nested map) | Old engine creates the child after the parent approval; child hits `RC1-FORM-VALUES` and parent fails | Finish the listed live ancestors on new engines, including their future children |
| Reminders | An old decision can finish the approval. `RC1-REMINDER-TIMER`: old-only dispatcher deletes the due timer, leaving `nextReminderAt=1`, `remindersSent=0` and a waiting run | Finish notice-enabled approvals while new dispatchers still run |
| Open notice task | `RC1-NOTICE-APPROVAL`: notice completion succeeds the run with approval output `{"notice":"sent"}` and zero `node.decided` events | Settle every open notice task before old workers can claim it |
| Continued run | `RC1-CONTINUATION-VIEW`: finishes `b`, preserves reused `a` and its output, but drops `rerunOf`/`resumedFrom` from the persisted run view and omits the node view's `reused` flag; graph continuation remains | Finish these on new engines too; completing without duplicate work does not preserve the view contract |
| Message | Old `/messages` returns 404 and initially leaves the wait alone. `RC1-MESSAGE-TIMER`: deletes its due timeout but leaves activation phase `message` and run waiting | Deliver/finish waits and consume or expire kept messages under new engines first |
| Names starting with a reserved word or `true`/`false`/`null`, used as step, input or field names in expressions | `RC1-IDENTIFIER-ASK` / `RC1-IDENTIFIER-FORMAT`: `read` fails with `INVALID_EXPRESSION`; also tested with `assign`, `trueish` and field `format` | Finish these runs on new engines |
| `index` in expressions | Tested expression succeeds on the old binary | Do not infer that every post-RC 1 expression works |
| Limit per flow | Not covered; #499 has not merged | Do not enable it on the basis of this test |

New features may first be used after **all** old engines and workers stop
accepting work and their in-flight work settles. Before rollback, stop new
content admission/publication and keep new processes until these risks are
cleared. Do not repair state, discard messages or recreate timers by hand as
part of this procedure. Deployment is neither started nor queued: the
administrator must approve and initiate it.

## Read-only inventory

Use a role authorized for the intended scopes. Runtime-role queries require
normal transaction-local `fw.tenant` and `fw.workspace` settings; do not disable
row security. The SQL block below is asserted to list every live new-content
fixture in both mixed and rollback stages.
The query follows pinned sub-flow references recursively, including map bodies
and nested children, and reports the live ancestor before any child exists.
References are matched by tenant, workspace, flow reference and compiled hash;
`UNION` bounds traversal even if plans contain cycles. It can include inactive
branches. It reads no input, form answer, message payload or credential. The
case-sensitive expression-prefix check conservatively includes field and input
names anywhere in plan text, but removes fixed `taskType` pairs first so ordinary
`functions.invoke` tasks are not treated as new expressions. The test requires
zero legacy matches at migration and excludes the rollback cohort again before
returning to RC 1.

```sql
-- Active new-content plans, future children and continuations.
WITH RECURSIVE reachable(tenant_id,workspace_id,id,flow_ref,plan_hash) AS (
  SELECT tenant_id,workspace_id,id,flow_ref,plan_hash
  FROM runs WHERE state->>'terminalOutcome'='none'
  UNION
  SELECT r.tenant_id,r.workspace_id,r.id,
         child->>'flowRef',child->>'compiledPlanHash'
  FROM reachable r JOIN pinned_plans p
    ON (p.tenant_id,p.workspace_id,p.flow_id,p.hash)=
       (r.tenant_id,r.workspace_id,r.flow_ref,r.plan_hash)
  CROSS JOIN LATERAL jsonb_path_query(p.plan,
    'strict $.** ? (@.type == "sub-flow")') child
)
SELECT DISTINCT r.tenant_id,r.workspace_id,r.id,r.flow_ref,
       r.state->>'executionStatus' AS status,r.state->'resumedFrom' AS resumed_from
FROM runs r JOIN reachable ref
  ON (ref.tenant_id,ref.workspace_id,ref.id)=(r.tenant_id,r.workspace_id,r.id)
JOIN pinned_plans p
  ON (p.tenant_id,p.workspace_id,p.flow_id,p.hash)=
     (ref.tenant_id,ref.workspace_id,ref.flow_ref,ref.plan_hash)
WHERE r.state ? 'resumedFrom'
   OR p.plan::text LIKE '%"onError"%'
   OR p.plan::text LIKE '%"form"%'
   OR p.plan::text LIKE '%"notices"%'
   OR p.plan::text LIKE '%"message-wait"%'
   OR regexp_replace(p.plan::text,
        '"taskType"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"', '', 'g')
      ~ '(^|[^a-zA-Z0-9_])(as|break|const|continue|else|for|function|if|import|let|loop|package|namespace|return|var|void|while|true|false|null)[a-zA-Z0-9_]+'
   OR p.plan::text LIKE '%nodes.index.%';

-- Kept messages and live waits: RC 1 cannot deliver or expire these.
SELECT tenant_id,workspace_id,id,message,key,flow_ref,expires_at
FROM workflow_messages ORDER BY tenant_id,workspace_id,accepted_at;
SELECT tenant_id,workspace_id,run_id,node_id,deadline FROM message_waits;

-- Open notices, including a leased task whose result has not settled.
SELECT tenant_id,workspace_id,run_id,id,state->'lease'->>'until' AS lease_until
FROM node_occurrences
WHERE state->>'notice'='true' AND state->>'status'='ready'
  AND coalesce(state->>'cancelRequested','false')<>'true';
```

There is no supported query for runs waiting for a per-flow place in this
revision: the feature and schema do not exist yet. #499 must supply its selector
and compatibility probe before this inventory covers it.

The cluster proof (#263) must deploy both builds through the chart, drain old
pods and measure drain times. #141 owns expand/contract labels, the binary
registry, schema-window enforcement and `rollback-limits.json`; #233 owns
bounded SIGTERM drain. None is closed by this change; no production claim is
made. Reverting this change removes only tests and documentation.
