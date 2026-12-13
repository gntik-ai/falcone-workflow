These source-derived contracts pin Falcone commit
`47674add95223e6ccd7f6f0dcd11106469a0a30e`; they do not claim deployed observations.
No staging requests were made. Request parameters and responses use synthetic data.

`schema-v1.json` pins ctr-dsl-schema-v1, including the closed `apiVersion: v1.0`
enum. `diagnostics.json` preserves the mapping's nine normative entries verbatim.
The schema digest and independently transcribed diagnostics in the tests detect drift.

The unpublished matrix in `src/matrix/definitions.ts` explicitly lists definition
and catalog files with their FR-CON-02 classifications. The catalog response is a
representative descriptor; `catalog/registry.json` lists every registration and its
schema export names. `catalog/echo-fallback.json` records both unknown task types
and phase-less legacy llm.batch behavior as a migration blocker. This does not
implement native worker dispatch or change the published loader.
