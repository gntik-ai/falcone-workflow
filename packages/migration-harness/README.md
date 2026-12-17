# Repository migration inventory

Build with `pnpm --filter @falcone-workflow/migration-harness build`, then run:

```sh
pnpm --filter @falcone-workflow/migration-harness inventory /path/to/matrix.json /path/to/falcone /path/to/falcone-charts /path/to/falcone-serverless
```

The first argument is a JSON compatibility matrix delivered by
`@falcone-workflow/contract-fixtures` (see its `examples/repository.json`). The
scanner consumes its `schemaVersion`, `matrixVersion` and
`inspectedFalconeCommit` metadata; it does not introduce another pin format or
use `deployedBaseline` as source evidence. All three arguments must be Git
repository roots with a resolvable HEAD commit. Falcone HEAD must match that
matrix's inspected commit. Output is a JSON array, written once after the whole
scan succeeds. Errors produce a nonzero exit, a value-free diagnostic on stderr
and no stdout.

Only committed Git blobs at HEAD are inspected. Working changes and untracked
files are excluded, as are symlinks, submodules, node_modules, vendor and dist.
Nothing is changed in the inspected trees. No runtime or cluster is contacted.
Records carry schema version 1, each repository's commit, the shared inspected
Falcone commit and repository-inspection provenance. The repository is the
initial owner pending human triage. `validateRecord` enforces the closed record
schema. Notes are fixed text; source excerpts and extracted identifiers are
never included.

JavaScript and TypeScript syntax is inspected for Temporal SDK imports (including
literal require/import calls), exported workflow functions in Temporal workflow
modules, workflow registrations and workflowsPath, activity registration and
Worker.create activities, explicit task-adapter registration/declarations,
patch/version calls, client construction, connections and workflow client calls.
These are pattern candidates requiring review, not a proof of complete coverage:
wrappers, computed imports, unusual aliases, other languages and generated code
can hide dependencies. Some similarly named APIs can be false positives.

YAML/JSON manifests yield only concrete Temporal host/port pairs and
secretKeyRef name/key pairs. URL credentials, paths and queries are discarded.
Secret data/stringData and literal env contents are never copied. Helm template
expressions are masked without rendering; unresolved template names/addresses
are omitted and need manual review. Other invalid YAML fails the entire scan.
Names and key names are references, not resolved Secret contents. The synthetic
fixture tests guard against accidental extraction of sensitive values.

## Temporal data/configuration classification v1

`classification-v1.json` is the reviewed, source-derived disposition ledger.
It covers every caller, reviewed non-caller and drain obligation in the existing
Temporal dependency inventory, plus namespaces/retention, definitions, schedule
overlap/catch-up/pause, trigger/webhook registration, worker routing, search
attributes, credential references, open runs and closed history. It is not a
claim that deployed instances or configuration values have been enumerated.

After building, render and validate it with:

```sh
node packages/migration-harness/dist/src/classification/cli.js
```

To additionally validate read-only pinned checkouts, pass a reviewed ledger,
compatibility matrix and the three repository roots:

```sh
node packages/migration-harness/dist/src/classification/cli.js /path/to/reviewed-plan.json /path/to/matrix.json /path/to/falcone /path/to/falcone-charts /path/to/falcone-serverless
```

This uses the existing committed-blob scanner and its source pin checks. Every
scanned record needs a ledger entry identified by `inventoryId(record)`
(`repository@commit:path:line:kind`); no disposition is inferred for new records.
Record IDs pin charts and serverless evidence to the exact inspected commits as
well as pinning Falcone to the matrix. Add explicit entries after review, never
source excerpts or Secret contents. Missing coverage fails before rendering.
The source-only ledger shipped here does not contain these additional scans;
MIG-01 must supply them and deployed configuration evidence before cutover.

`python3 tools/build_docs.py` builds the tool and refreshes the marked section
of `docs/migration.md` before embedding it in the combined design. The existing
`git diff --exit-code -- docs/` build check therefore detects stale output.
Move ordering rejects cycles and missing/non-move predecessors. Native targets
apply to future admissions; legacy runs drain per ADR-0010, retained data remains
under #336, and no removal or Temporal history conversion is authorized.
