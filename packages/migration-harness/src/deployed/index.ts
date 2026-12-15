import { sanitizeRecord } from "../sanitize/index.js";
import { NAMESPACE, type DeployedRecord, type DeployedSource, type EvidenceGap, type RecordKind } from "./schema.js";
export * from "./schema.js";

export interface CollectionOptions {
  namespace: string;
  componentSelectors: readonly string[];
}
export interface CollectionResult {
  records: DeployedRecord[];
  gaps: EvidenceGap[];
}

/** Performs no live binding or repository inspection. Empty arrays are observed
 * empty inventories; unavailable inventories must be omitted or rejected.
 */
export async function collectDeployed(source: DeployedSource, options: CollectionOptions): Promise<CollectionResult> {
  if (options.namespace !== NAMESPACE) throw new Error("Deployed collection requires in-falcone-staging");
  const collectedAt = new Date().toISOString();
  const result: CollectionResult = { records: [], gaps: [] };
  async function read(kind: RecordKind, location: string, operation: () => Promise<unknown>, list: boolean) {
    let input: unknown;
    try { input = await operation(); }
    catch { result.gaps.push({ location, field: "read", reason: "read-failed" }); return; }
    if (list && !Array.isArray(input)) {
      result.gaps.push({ location, field: "inventory", reason: input == null ? "missing" : "invalid" });
      return;
    }
    const items: unknown[] = list ? input as unknown[] : [input];
    items.forEach((item, index) => {
      const sanitized = sanitizeRecord(kind, item, list ? `${location}/${index}` : location, collectedAt);
      result.records.push(sanitized.record);
      result.gaps.push(...sanitized.gaps);
    });
  }
  if (options.componentSelectors.length === 0) result.gaps.push({ location: "component", field: "selectors", reason: "missing" });
  for (const [index, selector] of options.componentSelectors.entries()) {
    await read("component", `component/${index}`, () => source.readComponent(NAMESPACE, selector), false);
  }
  await read("definition", "definition", () => source.readDefinitions(NAMESPACE), true);
  await read("open-execution", "open-execution", () => source.readOpenExecutions(NAMESPACE), true);
  await read("schedule", "schedule", () => source.readSchedules(NAMESPACE), true);
  await read("task-adapter", "task-adapter", () => source.readTaskAdapters(NAMESPACE), true);
  return result;
}
