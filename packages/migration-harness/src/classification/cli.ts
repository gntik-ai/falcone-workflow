import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scanInventory } from "../inventory/scanner.js";
import { inventoryId, renderPlan, type Plan } from "./plan.js";
const root = new URL("../../../../../", import.meta.url);
export function renderCheckedPlan(planPath = fileURLToPath(new URL("packages/migration-harness/classification-v1.json", root)), args: string[] = []): string {
  const inventory = JSON.parse(readFileSync(new URL("packages/contract-fixtures/inventory/temporal-callers.json", root), "utf8"));
  const ids = [
    ...inventory.callers.map((e: { path: string }) => `temporal.${e.path}`),
    ...inventory.drainItems.map((e: { id: string }) => e.id),
    ...inventory.reviewedNonCallers.map((e: { path: string }) => `reviewed.${e.path}`),
  ];
  if (args.length) {
    if (args.length !== 4) throw new Error("Expected matrix and three pinned checkouts");
    const [matrix, falcone, charts, serverless] = args as [string, string, string, string];
    ids.push(...scanInventory({ matrix, trees: { "gntik-ai/falcone": falcone, "gntik-ai/falcone-charts": charts, "gntik-ai/falcone-serverless": serverless } }).map(inventoryId));
  }
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as Plan;
  if (plan.inspectedFalconeCommit !== inventory.commit) throw new Error("Classification source pin mismatch");
  const scan = JSON.parse(readFileSync(new URL("packages/contract-fixtures/inventory/temporal-scan.json", root), "utf8"));
  if (scan.commit !== plan.inspectedFalconeCommit) throw new Error("Scan source pin mismatch");
  const reviewedPaths = new Set([...inventory.callers, ...inventory.reviewedNonCallers].map((e: { path: string }) => e.path));
  if (scan.candidates.some((e: { path: string }) => !reviewedPaths.has(e.path))) throw new Error("Unreviewed Temporal dependency");
  return renderPlan(plan, ids);
}
try {
  process.stdout.write(renderCheckedPlan(process.argv[2], process.argv.slice(3)) + "\n");
} catch {
  process.stderr.write("Classification failed: check schema, inventory coverage, source pins and move dependencies.\n");
  process.exitCode = 1;
}
