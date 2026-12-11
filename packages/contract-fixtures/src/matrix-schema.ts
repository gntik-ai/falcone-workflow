import { assertRedacted } from "./redaction.js";

export const INSPECTED_FALCONE_COMMIT = "47674add95223e6ccd7f6f0dcd11106469a0a30e";
export const MATRIX_SCHEMA_VERSION = 1;
export type Area = "route" | "DSL" | "error" | "role" | "schedule" | "monitoring" | "task envelope";
export type Evidence =
  | { kind: "repository"; commit: string; path: string }
  | { kind: "deployed observation"; baseline: string; observation: string; readOnly: true };
export type Classification =
  | { classification: "preserved" | "intentionally versioned" }
  | { classification: "migration blocker"; owner: string; resolution: string };
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type MatrixEntry = { id: string; area: Area; evidence: Evidence; fixture: Json } & Classification;
export interface CompatibilityMatrix {
  schemaVersion: 1;
  matrixVersion: string;
  inspectedFalconeCommit: string;
  deployedBaseline: string | null;
  entries: MatrixEntry[];
}

export type MatrixDiagnosticField = "matrix" | "schemaVersion" | "matrixVersion" | "inspectedFalconeCommit" | "deployedBaseline" | "entries" | "entry" | "id" | "area" | "classification" | "owner" | "resolution" | "evidence" | "evidence.kind" | "evidence.commit" | "evidence.path" | "evidence.baseline" | "evidence.observation" | "evidence.readOnly" | "fixture";
export type MatrixDiagnosticCode = "EXPECTED_OBJECT" | "SCHEMA_FIELDS" | "EXPECTED_NONEMPTY_STRING" | "SCHEMA_VERSION" | "INSPECTED_COMMIT" | "EXPECTED_ENTRIES" | "DUPLICATE_ID" | "INVALID_AREA" | "INVALID_CLASSIFICATION" | "EVIDENCE_COMMIT" | "EVIDENCE_PATH" | "EVIDENCE_BASELINE" | "INVALID_EVIDENCE_KIND" | "REDACTION" | "DUPLICATE_VERSION";
/** Value-free diagnostic properties are additive to the existing Error messages. */
export class MatrixValidationError extends Error {
  inputIndex?: number;
  entryIndex?: number;
  field?: MatrixDiagnosticField;
  constructor(public readonly code: MatrixDiagnosticCode, message: string) { super(message); }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new MatrixValidationError("EXPECTED_OBJECT", "Expected schema object");
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, required: string[]): void {
  if (Object.keys(value).length !== required.length || required.some(key => !Object.hasOwn(value, key))) {
    throw new MatrixValidationError("SCHEMA_FIELDS", "Unexpected or missing schema field");
  }
}
function nonempty(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new MatrixValidationError("EXPECTED_NONEMPTY_STRING", "Expected nonempty string");
}
function json(value: unknown): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) { value.forEach(json); return; }
  for (const child of Object.values(object(value))) json(child);
}
/** Strict runtime schema, shared by Node and TypeScript consumers. */
export function validateMatrix(value: unknown): CompatibilityMatrix {
  let field: MatrixDiagnosticField = "matrix";
  let entryIndex: number | undefined;
  try {
    const matrix = object(value);
    fields(matrix, ["schemaVersion", "matrixVersion", "inspectedFalconeCommit", "deployedBaseline", "entries"]);
    field = "schemaVersion";
    if (matrix.schemaVersion !== MATRIX_SCHEMA_VERSION) throw new MatrixValidationError("SCHEMA_VERSION", "Unsupported schema version");
    field = "matrixVersion";
    nonempty(matrix.matrixVersion);
    field = "inspectedFalconeCommit";
    if (matrix.inspectedFalconeCommit !== INSPECTED_FALCONE_COMMIT) throw new MatrixValidationError("INSPECTED_COMMIT", "Unexpected inspected Falcone commit");
    field = "deployedBaseline";
    if (matrix.deployedBaseline !== null) nonempty(matrix.deployedBaseline);
    field = "entries";
    if (!Array.isArray(matrix.entries)) throw new MatrixValidationError("EXPECTED_ENTRIES", "Expected entries array");
    const ids = new Set<string>();
    for (const [index, value] of matrix.entries.entries()) {
      entryIndex = index;
      field = "entry";
      const entry = object(value);
      const blocker = entry.classification === "migration blocker";
      fields(entry, ["id", "area", "evidence", "fixture", "classification", ...(blocker ? ["owner", "resolution"] : [])]);
      field = "id";
      nonempty(entry.id);
      if (ids.has(entry.id)) throw new MatrixValidationError("DUPLICATE_ID", "Duplicate entry id");
      ids.add(entry.id);
      field = "area";
      if (!["route", "DSL", "error", "role", "schedule", "monitoring", "task envelope"].includes(entry.area as string)) throw new MatrixValidationError("INVALID_AREA", "Invalid area");
      field = "classification";
      if (!["preserved", "intentionally versioned", "migration blocker"].includes(entry.classification as string)) throw new MatrixValidationError("INVALID_CLASSIFICATION", "Invalid classification");
      if (blocker) { field = "owner"; nonempty(entry.owner); field = "resolution"; nonempty(entry.resolution); }
      field = "evidence";
      const evidence = object(entry.evidence);
      if (evidence.kind === "repository") {
        fields(evidence, ["kind", "commit", "path"]);
        field = "evidence.commit";
        if (evidence.commit !== matrix.inspectedFalconeCommit) throw new MatrixValidationError("EVIDENCE_COMMIT", "Repository evidence must use inspected commit");
        field = "evidence.path";
        nonempty(evidence.path);
        if (evidence.path.startsWith("/") || evidence.path.split("/").includes("..")) throw new MatrixValidationError("EVIDENCE_PATH", "Expected repository-relative path");
      } else if (evidence.kind === "deployed observation") {
        fields(evidence, ["kind", "baseline", "observation", "readOnly"]);
        field = "evidence.baseline";
        nonempty(evidence.baseline);
        field = "evidence.observation";
        nonempty(evidence.observation);
        field = evidence.baseline !== matrix.deployedBaseline ? "evidence.baseline" : "evidence.readOnly";
        if (evidence.readOnly !== true || evidence.baseline !== matrix.deployedBaseline) throw new MatrixValidationError("EVIDENCE_BASELINE", "Deployed evidence requires its own baseline and read-only observation");
      } else { field = "evidence.kind"; throw new MatrixValidationError("INVALID_EVIDENCE_KIND", "Invalid evidence kind"); }
      field = "fixture";
      json(entry.fixture);
    }
    entryIndex = undefined;
    field = "matrix";
    try { assertRedacted(matrix); }
    catch { throw new MatrixValidationError("REDACTION", "Fixture redaction violation"); }
    return structuredClone(matrix) as unknown as CompatibilityMatrix;
  } catch (error) {
    if (error instanceof MatrixValidationError) {
      error.field = field;
      if (entryIndex !== undefined) error.entryIndex = entryIndex;
    }
    throw error;
  }
}
