import type { InventoryRecord } from "../inventory/schema.js";

export const CATEGORIES = ["namespaces", "definitions", "schedules", "triggers", "worker-routing", "search-attributes", "credential-references", "open-runs", "closed-run-history"] as const;
export interface Entry {
  id: string;
  category: typeof CATEGORIES[number] | "dependency";
  disposition: "move" | "drain" | "leave-behind";
  owner: string;
  detail: string;
  target?: string;
  predecessors?: string[];
}
export interface Plan { schemaVersion: 1; inspectedFalconeCommit: string; entries: Entry[] }
export function inventoryId(record: InventoryRecord): string {
  return `${record.repository}@${record.commit}:${record.location.path}:${record.location.line}:${record.kind}`;
}
/** Exact coverage is intentional: new discoveries require explicit human classification. */
export function orderMoves(plan: Plan, inventoriedIds: string[]): Entry[] {
  if (!/^[a-f0-9]{40}$/.test(plan.inspectedFalconeCommit) || plan.schemaVersion !== 1 || !Array.isArray(plan.entries)) throw new Error("Unsupported classification schema");
  const entries = new Map<string, Entry>();
  for (const entry of plan.entries) {
    if (!entry.id || entries.has(entry.id) || !entry.owner?.trim() || !entry.detail?.trim() ||
        ![...CATEGORIES, "dependency"].includes(entry.category) ||
        !["move", "drain", "leave-behind"].includes(entry.disposition)) throw new Error("Invalid or duplicate classification");
    if ((entry.category === "open-runs" && entry.disposition !== "drain") ||
        (entry.category === "closed-run-history" && entry.disposition !== "leave-behind")) throw new Error("Runs and history cannot move; preserve drain and retention");
    if (entry.disposition === "move") {
      if (!entry.target?.trim() || !Array.isArray(entry.predecessors) || entry.predecessors.some(p => typeof p !== "string") || new Set(entry.predecessors).size !== entry.predecessors.length) throw new Error("Move requires target and predecessors");
    } else if (entry.target !== undefined || entry.predecessors !== undefined) throw new Error("Only moves have targets and predecessors");
    entries.set(entry.id, entry);
  }
  for (const category of CATEGORIES) if (!plan.entries.some(e => e.category === category)) throw new Error(`Missing category: ${category}`);
  for (const id of inventoriedIds) if (!entries.has(id)) throw new Error(`Missing disposition: ${id}`);
  const result: Entry[] = [], visiting = new Set<string>(), done = new Set<string>();
  function visit(entry: Entry) {
    if (visiting.has(entry.id)) throw new Error("Move dependency cycle");
    if (done.has(entry.id)) return;
    visiting.add(entry.id);
    for (const id of entry.predecessors!) {
      const predecessor = entries.get(id);
      if (!predecessor || predecessor.disposition !== "move") throw new Error("Missing move predecessor");
      visit(predecessor);
    }
    visiting.delete(entry.id); done.add(entry.id); result.push(entry);
  }
  for (const entry of [...plan.entries].sort((a, b) => a.id.localeCompare(b.id))) if (entry.disposition === "move") visit(entry);
  return result;
}
export function renderPlan(plan: Plan, ids: string[]): string {
  const moves = orderMoves(plan, ids);
  const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
  return [
    "<!-- temporal-classification:start -->", "## Temporal data and configuration classification (v1)", "",
    "Generated from `packages/migration-harness/classification-v1.json`. Source-derived planning only; deployed values and completeness require MIG-01 evidence. Read-only pinned checkout scans must be classified before cohort approval. No secrets or history payloads belong in this plan.", "",
    "Existing runs drain on Temporal under [ADR-0010](adr/0010-dual-engine-migration.md). Closed history and retained configuration stay under the [#336 retention manifest](https://github.com/gntik-ai/falcone-workflow/issues/336). Temporal history is never converted. This plan authorizes no removal of Temporal.", "",
    "### Dependency-ordered native move sequence", "",
    "Targets are tenant-scoped native configuration for future admissions. Legacy workers, routing and credential references required by draining runs remain available. Schedule handover uses [TIM-03](https://github.com/gntik-ai/falcone-workflow/issues/27); backend ownership uses [MIG-02](https://github.com/gntik-ai/falcone-workflow/issues/47). This sequence supplies prerequisites, not replacement cutover protocols.", "",
    ...moves.map((e, i) => `${i + 1}. **${cell(e.id)}** → ${cell(e.target!)}. Owner: ${cell(e.owner)}. Predecessors: ${e.predecessors!.join(", ") || "none"}. ${cell(e.detail)}`), "",
    "### Complete classification", "", "| Item | Disposition | Owner | Scope |", "|---|---|---|---|",
    ...plan.entries.map(e => `| ${cell(e.id)} | ${e.disposition} | ${cell(e.owner)} | ${cell(e.detail)} |`), "", "<!-- temporal-classification:end -->",
  ].join("\n");
}
