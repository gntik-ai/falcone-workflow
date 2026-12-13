import { readFileSync, readdirSync } from "node:fs";
import { INSPECTED_FALCONE_COMMIT, validateMatrix, type CompatibilityMatrix } from "../matrix-schema.js";

/** Source-only v1.0 contracts; classifications live alongside their cited observations. */
export function legacySemanticsMatrix(entries: unknown[]): CompatibilityMatrix {
  return validateMatrix({
    schemaVersion: 1, matrixVersion: "legacy-semantics-source-v1",
    inspectedFalconeCommit: INSPECTED_FALCONE_COMMIT, deployedBaseline: null, entries,
  });
}

/** Explicit directory keeps source and compiled consumers on the same fixtures. */
export function loadLegacySemanticsMatrix(directory: URL): CompatibilityMatrix {
  return legacySemanticsMatrix(readdirSync(directory).filter(name => name.endsWith(".json")).sort()
    .map(name => JSON.parse(readFileSync(new URL(name, directory), "utf8")) as unknown));
}
