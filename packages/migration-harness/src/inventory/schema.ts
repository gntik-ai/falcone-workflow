/** Inventory v1 contains locations and allowlisted metadata, never source excerpts. */
export const KINDS = ["sdk-import", "workflow-type", "activity-registration", "task-adapter", "version-marker", "direct-client-caller", "temporal-endpoint", "secret-reference"] as const;
export type ItemKind = typeof KINDS[number];
export const REPOSITORIES = ["gntik-ai/falcone", "gntik-ai/falcone-charts", "gntik-ai/falcone-serverless"] as const;
export type Repository = typeof REPOSITORIES[number];
export interface InventoryRecord {
  schemaVersion: 1;
  provenance: "repository-inspection";
  repository: Repository;
  commit: string;
  inspectedFalconeCommit: string;
  kind: ItemKind;
  location: { path: string; line: number };
  owner: Repository;
  notes: "Pattern candidate; requires review";
  endpoint?: { host: string; port: number };
  secret?: { name: string; key: string };
}
export const SHA = /^[a-f0-9]{40}$/;
const name = /^[a-zA-Z0-9_.-]+$/;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid inventory object");
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, expected: string[]) {
  if (Object.keys(value).length !== expected.length || expected.some(key => !Object.hasOwn(value, key))) throw new Error("Invalid inventory fields");
}
/** Strict runtime validator for the versioned record schema. */
export function validateRecord(input: unknown): InventoryRecord {
  const r = object(input);
  keys(r, ["schemaVersion", "provenance", "repository", "commit", "inspectedFalconeCommit", "kind", "location", "owner", "notes", ...(r.kind === "temporal-endpoint" ? ["endpoint"] : []), ...(r.kind === "secret-reference" ? ["secret"] : [])]);
  if (r.schemaVersion !== 1 || r.provenance !== "repository-inspection" || !REPOSITORIES.includes(r.repository as Repository) || r.owner !== r.repository || !KINDS.includes(r.kind as ItemKind) || typeof r.commit !== "string" || !SHA.test(r.commit) || typeof r.inspectedFalconeCommit !== "string" || !SHA.test(r.inspectedFalconeCommit) || r.notes !== "Pattern candidate; requires review") throw new Error("Invalid inventory record");
  const l = object(r.location);
  keys(l, ["path", "line"]);
  if (typeof l.path !== "string" || !l.path || l.path.startsWith("/") || l.path.includes("\\") || l.path.split("/").some(p => p === ".." || p === "." || !p) || !Number.isSafeInteger(l.line) || (l.line as number) < 1) throw new Error("Invalid inventory location");
  if (r.kind === "temporal-endpoint") {
    const e = object(r.endpoint); keys(e, ["host", "port"]);
    if (typeof e.host !== "string" || !/^[a-zA-Z0-9.:[\]-]+$/.test(e.host) || !Number.isInteger(e.port) || (e.port as number) < 1 || (e.port as number) > 65535) throw new Error("Invalid endpoint");
  }
  if (r.kind === "secret-reference") {
    const s = object(r.secret); keys(s, ["name", "key"]);
    if (typeof s.name !== "string" || !name.test(s.name) || typeof s.key !== "string" || !name.test(s.key)) throw new Error("Invalid Secret reference");
  }
  return input as InventoryRecord;
}
