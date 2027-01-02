# falcone-workflow

The RC 1 → RC 2 compatibility test has its own command:
`pnpm --filter @falcone-workflow/worker run test:update`. It also runs the
failure-cleanup regression, sequentially. By administrator decision it stays
separate from `pnpm run test`.
See [Update and way back](docs/update-and-way-back.md) for prerequisites,
rollback findings, administrator SQL and measured sandbox evidence.

Custom durable workflow orchestration for Falcone, intended to replace its Temporal integration.

**Status: architecture direction accepted on 30 October 2026 ([ADR 0001](docs/adr/0001-native-falcone-workflow.md)); no runtime is implemented or production-qualified.** Remaining product questions are listed in [open questions](docs/open-questions.md).

The service owns durable workflow state, scheduling and orchestration: the engine, evaluator, scheduler/timer/lease services and trusted task workers. Falcone owns the workflow facade, backend routing, console, CLI, identity, workspace policy, quotas and admission; `falcone-charts` owns the Helm chart. `falcone-serverless` owns qualified untrusted computation and the execution and checkpoint contracts this service consumes.

## Start here

- [Combined design document](docs/falcone-workflow-design.md) (generated; read by Hermes backlog decomposition)
- [Design overview and operator decisions](docs/design.md)
- [Reference engines and comparative analysis](docs/survey.md)
- [98 functional requirements](docs/requirements.md)
- [Architecture and durability semantics](docs/architecture.md)
- [12 epics and 47 stories](docs/backlog.md)
- [Published GitHub issue index](docs/github-issues.md)
- [Migration and qualification](docs/migration.md)
- [Decisions and open questions](docs/open-questions.md)
- [Trade-offs and alternative paths](docs/tradeoffs.md)
- [Evidence and sources](docs/sources.md)

The accepted direction is a native Falcone DSL interpreter in TypeScript with transactional state in its own database on the shared PostgreSQL cluster, leased task dispatch, durable timers, the shared Falcone inbox/outbox and lease/fencing module and existing Falcone service adapters. It does not provide raw Temporal SDK compatibility or exactly-once arbitrary external effects.

## Planning sources

`docs/planning-source.json` is the structured source for requirements and issue payloads. Run `python3 tools/build_docs.py` to regenerate `requirements.md`, `backlog.md`, `backlog.json` and the combined `falcone-workflow-design.md`, which embeds the hand-written chapters. The generator validates unique issue and requirement IDs, complete requirement coverage, dependency cycles, the issue index in `github-issues.md` and the design-document structure. Regeneration does not modify GitHub issues.

No upstream implementation has been copied. The project is MIT licensed, like Falcone ([LICENSE](LICENSE)); reuse of third-party code needs review.

## Build

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

See [AGENTS.md](AGENTS.md) for the operator decisions, repository split and testing rules.


## Engine metrics (RC 2, staging)

`GET /metrics` serves Prometheus text 0.0.4 on **FW_METRICS_PORT=9464**.
Set it to `0` to disable the listener. It must differ from `FW_HEALTH_PORT`,
which also hosts the internal API; a collision refuses startup. There is no
signature check on this listener. The chart must restrict access. Apply additive
migration 011 before starting the new engine. Rollback uses the previous image;
the function and indexes can remain. No production verification is implied.

Every name below has the prefix `falcone_workflow_`. Counters and the histogram
are local to each engine process and reset on restart. Sum their rates across
replicas. Gauge totals come from the whole installation: use **max() across
replicas**, never sum. A run waiting in parallel branches may count once in each
applicable wait kind; multiple waits of the same kind count that run once.

| Suffix | Type | Labels | Meaning and reason to investigate |
| --- | --- | --- | --- |
| `start_acknowledgement_seconds` | histogram | `outcome` | External start request through durable acknowledgement, including idempotent acknowledgements. Rising latency or failure count merits inspection. |
| `starts_total` | counter | `outcome` | New committed runs, including reruns and children; successful commits use `success`. A drop during expected traffic merits inspection. Rejected starts are not new runs. |
| `transitions_total` | counter | `outcome` | Committed state changes, including the first transition of a run; `success` means the transaction committed, including a workflow failure. Unexpectedly low throughput merits inspection. |
| `ready_task_queue_age_seconds` | gauge | `task_type` | Age of the oldest ready task without a live lease, zero for an empty class. Sustained growth merits inspection. |
| `timer_lag_seconds` | gauge | none | Seconds past the oldest timer's due time, including timers backed off after failure; zero when none is late. Sustained positive lag merits inspection. |
| `lease_expiries_total` | counter | `task_type` | Expired leases processed by a timer or reclaimed by a claim. A rising rate merits inspection of worker health. |
| `retries_total` | counter | `task_type` | Committed retry pauses scheduled for activities. A rising rate merits inspection of downstream errors. |
| `running_activities` | gauge | `task_type` | Ready activities holding an unexpired lease, including reserved claims before invocation. Sustained saturation or a sudden drop merits inspection. |
| `messages_kept_total` | counter | none | Messages durably kept until a matching wait starts. |
| `messages_expired_total` | counter | none | Kept messages removed after their 24-hour retention deadline. |
| `waiting_runs` | gauge | `wait_kind` | Distinct active runs with a live timer wait, approval, message wait (`signal`), retry pause or sub-flow wait. Unexpected accumulation merits inspection; long waits can be intentional. |
| `database_contention_total` | counter | `operation` | Observed SQL serialization failures, deadlocks and lock-unavailable failures at the transaction boundary. A rising rate merits inspection; each failed attempt counts once. |
| `database_unavailable` | gauge | `process_role` | `engine=1` when the totals read fails or exceeds two seconds, `0` after a successful read. Other role series are reserved at zero here. A value of 1 merits inspection. |
| `metrics_age_seconds` | gauge | none | Seconds since the last successful totals read; `+Inf` until the first success. More than a scrape interval plus 15 seconds merits inspection. |

Histogram boundaries in seconds are `0.01, 0.1, 1, 10, 60, 300, +Inf`.
Closed labels are `outcome=success|failure|timeout`,
`task_type=interpreter|connector|serverless|other`,
`wait_kind=timer|signal|approval|activity|retry|sub-flow`,
`operation=start|transition|dispatch|publish|lease`, and
`process_role=engine|scheduler|timer|worker|outbox`. Reserved combinations stay at
zero. `functions.invoke` maps to `serverless`; the seven known hosted adapters
map to `connector`. Unknown types map to the fixed `other` value. No tenant,
workspace, run, flow or tenant-supplied task name is exposed. Added closed values
are `task_type=other`, `wait_kind=retry`, and `wait_kind=sub-flow`. This endpoint
exposes 67 series including histogram expansion and freshness; the full catalogue
reserves 81 series, within its budget of 100.

Totals are fetched only on scrapes, at most once per 15 seconds per engine and
with one read in flight. Reads use a separate short-lived runtime-role connection
with a two-second overall deadline and PostgreSQL statement timeout. Cancellation
closes that connection. A failed read preserves all last successful totals and
advances their age; the HTTP page remains available. The no-argument
`workflow_metrics_totals()` SECURITY DEFINER function has `search_path=pg_catalog`,
returns only aggregates and grants EXECUTE to the configured runtime role; the
migration owner retains PostgreSQL's inherent owner rights. Runtime table RLS is
unchanged. Counter observations publish only after COMMIT; transaction and timer
savepoint rollbacks discard their buffered observations. No additional SQL or
network call is made for counting.

The focused regression test emits its PostgreSQL EXPLAIN ANALYZE plan through
test diagnostics for inclusion in the pull request. With PostgreSQL 16, 50,000
finished runs and 1,000 additional ready tasks, the observed aggregate plan used
`metrics_ready_occurrences` and `metrics_live_graphs` index scans joined through
`runs_pkey`, and took 10.182 ms (planning 1.317 ms, 4,246 shared buffer hits).
The test separately requires the complete read, including connection setup, to
finish under 200 ms. Exact timing varies with the test host.

The relevant plan shape (EXPLAIN ANALYZE, BUFFERS) was:

```text
Result (actual rows=1)
  InitPlan: Aggregate -> Seq Scan on timers (4 rows)
  InitPlan: Aggregate -> GroupAggregate -> Sort -> Nested Loop
    Index Scan using metrics_ready_occurrences (1001 rows)
    Index Scan using runs_pkey (1 row, 1001 loops)
  InitPlan: Aggregate -> GroupAggregate -> Sort -> Unique -> Sort -> Nested Loop
    Index Scan using metrics_live_graphs (6 rows)
    Index Scan using runs_pkey (1 row, 6 loops)
    Function Scan on jsonb_each
Planning Time: 1.317 ms
Execution Time: 10.182 ms
```
