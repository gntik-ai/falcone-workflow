# Legacy v1.0 semantics

These source-only observations use Falcone commit
`47674add95223e6ccd7f6f0dcd11106469a0a30e`; they do not establish deployed behavior.
Each JSON file is one matrix entry with pinned path and inclusive line citations.
The matrix module loads the entries using the predecessor matrix schema. Tests
require all six CON-01 acceptance categories and exactly eight overlap aliases.

Canonical overlap values are the SDK enum spellings observed in the registry;
the absent DSL option is `skip`, which maps to `SKIP`. No alias is inferred from
its spelling. Retry defaults remain delegated to the SDK; numeric SDK defaults
are not established by the cited Falcone files. The absent-policy fixture covers
ordinary tasks and explicitly excludes the separate patched batch phase policies.

Findings for gntik-ai/falcone, recorded as migration blockers rather than resolved
by changing this engine:

- `triggers.json`: mapping lines 32–33 advertises SignalWithStart, while executor
  lines 909–970 and 973–993 implement start/deduplication. The registry supplies
  deterministic event keys. These sources do not establish a signal-with-start path.
- `flow-inputs.json`: schema lines 35–60 permits required/default descriptors,
  while interpreter lines 146–160 seeds state directly without enforcing them.
  Establish the authoritative enforcement boundary before freezing that promise.
- `task-inputs.json`: schema lines 218–235 accepts object input; interpreter
  lines 219–239 passes it literally. Establish any downstream reference resolver
  before claiming reference expansion or validation rules.

`retry.json` also retains the existing source discrepancy recorded by the runs
fixtures: executor lines 1123–1124 promises restored input, but line 1135 omits it.
No runtime behavior is implemented or corrected by these fixtures.
