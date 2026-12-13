This source-derived slice uses the existing matrix schema and pinned Falcone commit
`47674add95223e6ccd7f6f0dcd11106469a0a30e`. All entries are `preserved` parity
contracts, not deployed observations or native schedule implementations. Publication
through the public loader remains CON-01.t9's responsibility.

Inspected with the connected GitHub file reader at that exact ref:

- `apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs`
  (blob `906e534b2e65a8738890af1e589e4b6263deaaba`)
- `apps/control-plane-executor/src/runtime/flow-executor.mjs`
- `apps/control-plane-executor/src/runtime/server.mjs`
- `docs/reference/architecture/flow-schedule-management.md`
  (blob `cb954f1afdc696251265d56f4f999cc8ca943478`)
- `openspec/changes/fix-989-schedule-temporal-reconnect/proposal.md`
  (blob `94ee7be0c5376bc76bcb3abef6dbdc2305cce4bf`)

There are five management routes. Create/update are publication lifecycle operations,
not separate HTTP schedule routes. The two fixtures record their shared publish
endpoint, role gate, response and post-commit registration failures. The gateway's
create/update result is internal and is not the HTTP response. Publication may
succeed without a trigger registry; schedule-management calls then return 501.
Response schemas describe fields rather than executable JSON Schema. Identity
strings describe formats only; no captured identities or credentials are included.

The overlap test independently transcribes the complete pinned map (lines 64–80),
including the two alias pairs. Case normalization accepts SDK enum values too;
unknown values and non-strings use SKIP, with no trimming. The catch-up default is
source evidence, not a deployed inventory claim.

Code wins over documentation. Findings for gntik-ai/falcone, recorded in cron-text:
`flow-executor.mjs:1384–1386` falls back to SDK cronExpressions even though the
published documentation says unresolved published cron produces an empty array.
Also `1373–1375` does not clear supplied nextActionTimes when paused, despite the
documentation's promise. These are recorded differences, with no workaround here.
The original published cron string is retained unchanged, including whitespace.

The reconnect proposal describes the historical rejected-promise defect; the pinned
registry already contains its fix. The classified reconnect entry records that fixed
behavior and explicitly excludes failures on an already-connected client. In
particular, publication wraps registration errors as 502, whereas management
connection failures surface as sanitized 503 TEMPORAL_UNAVAILABLE.

No cluster requests were made. Source classifications do not claim deployed parity.
