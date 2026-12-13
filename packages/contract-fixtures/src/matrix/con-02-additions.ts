import { readFileSync, readdirSync } from "node:fs";
import { INSPECTED_FALCONE_COMMIT, validateMatrix } from "../matrix-schema.js";

/** Normative proposals for matrix 1; publication is owned by CON-01.t9. */
export function con02AdditionsMatrix(entries: unknown[]) {
  return validateMatrix({
    schemaVersion: 1, matrixVersion: "con-02-additions-v1",
    inspectedFalconeCommit: INSPECTED_FALCONE_COMMIT, deployedBaseline: null, entries,
  });
}

/** Consumers replay examples by entry id, pinning the matrix version they implement. */
export function loadCon02AdditionsMatrix(directory: URL) {
  return con02AdditionsMatrix(readdirSync(directory).filter(name => name.endsWith(".json")).sort()
    .map(name => JSON.parse(readFileSync(new URL(name, directory), "utf8")) as unknown));
}
