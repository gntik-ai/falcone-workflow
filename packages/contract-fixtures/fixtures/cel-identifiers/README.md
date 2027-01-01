# CEL identifier compatibility fixture

`v1.json` is a synthetic, standalone fixture for the engine adapter and Falcone's
publication check. It is not an observed legacy-semantics matrix entry. Consumers
can read this JSON directly without building the contract-fixtures package.

`acceptedNames` are CEL identifiers, including reserved-word prefixes;
`refusedNames` are exact reserved words that cannot be used in dotted name
positions. Apply both lists as step names (`nodes.NAME.output.text`), input names
(`input.NAME`) and field names (`record.NAME`), including inside lists, comparisons
and conditionals. Quoted string/map keys are not identifier positions.

`acceptedExpressions` gives source and expected value with context
`{ "x": 2, "input": { "x": 2 } }`, covering membership spacing, literals and the
pinned library's supported macros. Engine tests consume every fixture entry.

`refusedExpressions` lists malformed or reserved-name expressions that must fail
parsing and evaluation, regardless of context. A repaired identifier must never
consume only part of a numeric token and discard the remaining source.

Known follow-up for the engine-definition-v1 independent publication oracle:
`packages/engine-api/contracts/engine-definition-v1/contract.mjs` still uses the
upstream lexer/parser and refuses `nodes.ask.output.text` as `unsupported_node`.
The engine adapter accepts it. Aligning that oracle and its manifest hash is
tracked here as separate contract work outside #485's adapter/tests/fixture scope.
This fixture does not yet imply oracle conformance. Falcone's publication check
also needs its own repository issue, as specified by #485.
