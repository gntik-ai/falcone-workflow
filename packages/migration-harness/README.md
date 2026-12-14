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
