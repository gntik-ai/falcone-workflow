import { readFileSync, readdirSync } from "node:fs";
import { INSPECTED_FALCONE_COMMIT, validateMatrix } from "../matrix-schema.js";

/** Source-derived runs slice. Kept separate from the published loader until CON-01 publication. */
export function runsMatrix(entries: unknown[]) {
  return validateMatrix({
    schemaVersion: 1, matrixVersion: "runs-source-v1",
    inspectedFalconeCommit: INSPECTED_FALCONE_COMMIT, deployedBaseline: null, entries,
  });
}

/** The caller supplies the fixture directory so source and compiled consumers use the same data. */
export function loadRunsMatrix(directory: URL) {
  return runsMatrix(readdirSync(directory).filter(name => name.endsWith(".json")).sort()
    .map(name => JSON.parse(readFileSync(new URL(name, directory), "utf8")) as unknown));
}
