import { readFileSync } from "node:fs";
import { INSPECTED_FALCONE_COMMIT, validateMatrix } from "../matrix-schema.js";

interface MigrationItem {
  path: string;
  area: string;
  owner: string;
  resolutionKind: "move behind the facade" | "drain" | "approved exception";
  resolution: string;
  note: string;
  id?: string;
  designReferences?: string[];
}
export interface TemporalInventory {
  provenance: "source-derived";
  repository: string;
  commit: string;
  deployedBaseline: null;
  scope: string;
  adr: string;
  openQuestion: string;
  callers: MigrationItem[];
  reviewedNonCallers: { path: string; reason: string }[];
  drainItems: MigrationItem[];
}
export interface TemporalScan {
  repository: string;
  commit: string;
  scannedFiles: number;
  candidates: { path: string; blob: string; hits: Record<string, number[]> }[];
}

/** Fail closed when an independently captured scan has an untriaged caller. */
export function migrationItemsMatrix(inventory: TemporalInventory, scan: TemporalScan) {
  if (inventory.commit !== INSPECTED_FALCONE_COMMIT || scan.commit !== inventory.commit ||
      inventory.repository !== "gntik-ai/falcone" || scan.repository !== inventory.repository ||
      inventory.provenance !== "source-derived" || inventory.deployedBaseline !== null) {
    throw new Error("Temporal inventory must use the inspected source baseline");
  }
  if (inventory.adr !== "docs/adr/0001-native-falcone-workflow.md" ||
      !inventory.scope.includes("Raw Temporal SDK and server compatibility is out of scope") ||
      !inventory.openQuestion.includes("MIG-01")) {
    throw new Error("Temporal inventory requires scope, ADR and deployed-inventory caveat");
  }
  const paths = new Set<string>();
  for (const item of [...inventory.callers, ...inventory.reviewedNonCallers]) {
    if (paths.has(item.path)) throw new Error("Duplicate Temporal inventory path");
    paths.add(item.path);
    if ("reason" in item && !item.reason.trim()) throw new Error("Non-callers require review rationale");
  }
  const scanned = new Set(scan.candidates.map(item => item.path));
  if (scan.scannedFiles <= 0 || !scan.candidates.length || scanned.size !== scan.candidates.length ||
      paths.size !== scanned.size || [...scanned].some(path => !paths.has(path)) ||
      [...paths].some(path => !scanned.has(path))) {
    throw new Error("Temporal scan and inventory coverage differ");
  }
  return validateMatrix({
    schemaVersion: 1, matrixVersion: "migration-items-source-v1",
    inspectedFalconeCommit: INSPECTED_FALCONE_COMMIT, deployedBaseline: null,
    entries: [...inventory.callers, ...inventory.drainItems].map(item => {
      if (!["move behind the facade", "drain", "approved exception"].includes(item.resolutionKind)) {
        throw new Error("Unknown Temporal migration resolution");
      }
      // An exception requires a concrete approval citation, not merely a label.
      if (item.resolutionKind === "approved exception") throw new Error("No Temporal exceptions approved in this inventory");
      return {
        id: item.id ?? `temporal.${item.path}`, area: item.area,
        classification: "migration blocker", owner: item.owner, resolution: item.resolution,
        evidence: { kind: "repository", commit: inventory.commit, path: item.path },
        fixture: {
          provenance: inventory.provenance, scope: inventory.scope, adr: inventory.adr,
          openQuestion: inventory.openQuestion, resolutionKind: item.resolutionKind, note: item.note,
          designReferences: item.designReferences ?? [],
        },
      };
    }),
  });
}

/** Kept separate from the published loader until CON-01.t9 publication. */
export function loadMigrationItemsMatrix(directory: URL) {
  const read = (name: string) => JSON.parse(readFileSync(new URL(name, directory), "utf8"));
  return migrationItemsMatrix(read("temporal-callers.json") as TemporalInventory, read("temporal-scan.json") as TemporalScan);
}
