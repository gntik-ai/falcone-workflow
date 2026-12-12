# Contract fixtures

Shared contract `ctr-contract-fixtures` for engine TypeScript and facade Node ESM tests.
Run `pnpm build` before importing `@falcone-workflow/contract-fixtures`.
Consumers explicitly pin `loadFixture(id, matrixVersion)` or `loadMatrix(matrixVersion)`.
Unknown ids and versions throw. Returned values are independent copies.

Schema version 1 is defined and validated by `src/matrix-schema.ts`. Matrix version
`1` is deliberately empty: CON-01.t2–t8 will add observed behavior. Synthetic test
entries are never shipped as evidence. `createLoader(matrices)` validates externally
supplied versioned copies with the same schema and redaction rules.

Each entry contains an id, area, evidence, exactly one classification and a JSON
fixture. Migration blockers require nonempty owner and resolution strings.
Repository evidence must use the inspected Falcone commit recorded in
`docs/sources.md` and a repository-relative path. Deployment evidence instead
requires a read-only observation and a separate deployed image or source baseline;
null means no deployed baseline has been established.

Identity fields (`tenant`, `workspace`, `run`, with optional `Id`/`_id` suffix),
credential fields, and strings anywhere beneath payload/body fields must contain
only `<redacted:name>` placeholders, including nested arrays. Never capture real
secrets even temporarily. Bearer strings, recognizable key and JWT formats are
rejected everywhere. Use structured synthetic expectations outside payload/body
fields for public contract literals. Automated checks are conservative guards;
review fixture additions for identifying data in free text and unusual field names.
Validation errors never echo rejected values.

Build and tests reuse the existing engine package's installed TypeScript toolchain;
no additional dependencies are required. The package's compiled ESM and declarations
are self-contained and need no runtime dependencies.

`validateMatrix` throws `MatrixValidationError` (an `Error`) for schema and
redaction failures. Its additive, enumerable properties are a stable `code`,
`field` (a fixed schema field name), and, for entry schema failures, a zero-based
`entryIndex`. `createLoader` also sets the zero-based `inputIndex` of the failing
matrix, including duplicate matrix versions (`DUPLICATE_VERSION`, `matrixVersion`).
For example, an invalid area has `code: "INVALID_AREA"`, `field: "area"` and an
`entryIndex`; mismatched deployed evidence has `code: "EVIDENCE_BASELINE"` and
`field: "evidence.baseline"`.

Key-set mismatches use `SCHEMA_FIELDS` and identify the containing schema as
`matrix`, `entry` or `evidence`, including missing blocker metadata. They never
name unknown keys. Nested fixture schema failures identify `fixture`, without
payload paths. Redaction failures use `REDACTION` and `matrix`, with no entry
index or sensitive path. Diagnostics never contain rejected values or arbitrary
payload keys. Direct validation has no input index; lookup errors remain generic
`Error` instances. Existing schema validation order and acceptance rules apply.

## Authoring cookbook

These complete, copyable matrices are **synthetic authoring aids**, not evidence
of Falcone behavior. They live outside the shipped evidence matrix. From a repository
checkout, start with one of these files (each includes its own envelope and entry):

| Example | What it demonstrates |
| --- | --- |
| [Repository evidence](examples/repository.json) | `preserved`, matching inspected and evidence commits, a repository-relative path, and no deployed baseline |
| [Deployed observation](examples/deployed-observation.json) | `intentionally versioned`, a separate matching deployed baseline and `readOnly: true` observation |
| [Migration blocker](examples/migration-blocker.json) | Repository evidence plus required `owner` and `resolution` metadata |

Every example includes redacted tenant, workspace, run and credential references,
nested payload/body placeholders, and structured public expectations outside the
payload. The expectations illustrate placement only; they make no compatibility
claim. Keep placeholders when editing; never paste real identities or secrets.

For an actual contribution, replace the synthetic id, version, path, expectations
and evidence with reviewed findings. Repository evidence must reference a real
path at the inspected commit pinned in `docs/sources.md`; update both commit fields
together only when that pin changes. For deployed evidence, replace the synthetic
image label with the observed image or source baseline in both baseline fields and
record the read-only check. The inspected commit alone does not establish a deployed
baseline. Blockers must name the responsible owner and a concrete resolution.

To validate and load an edited copy using plain Node ESM, run from the repository
root with Node.js 22 and installed workspace dependencies:

```sh
pnpm --filter @falcone-workflow/contract-fixtures build
cp packages/contract-fixtures/examples/repository.json packages/contract-fixtures/examples/edited.json
# Edit edited.json, retaining the example id and matrixVersion for this walkthrough.
node packages/contract-fixtures/examples/load-fixture.mjs packages/contract-fixtures/examples/edited.json
```

[load-fixture.mjs](examples/load-fixture.mjs) reads the JSON with `readFile`, calls
`validateMatrix`, then calls `createLoader([matrix])` and explicitly selects
`loadFixture('synthetic-repository', 'authoring-repository-v1')`. It prints the
selected entry. If you change the id or version, update those explicit arguments
as well. Remove your temporary `edited.json` when finished. Package tests validate
all three linked JSON files and execute this same walkthrough against an edited copy.
