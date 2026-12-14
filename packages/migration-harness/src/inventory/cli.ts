import { scanInventory } from "./scanner.js";
// One JSON array is written only after every validation and scan succeeds.
try {
  const args = process.argv.slice(2);
  if (args.length !== 4) throw new Error("arguments");
  const [matrix, falcone, charts, serverless] = args as [string, string, string, string];
  const records = scanInventory({ matrix, trees: { "gntik-ai/falcone": falcone, "gntik-ai/falcone-charts": charts, "gntik-ai/falcone-serverless": serverless } });
  process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
} catch {
  process.stderr.write("Inventory failed. Usage: inventory <matrix.json> <falcone> <falcone-charts> <falcone-serverless>; verify source pins and Git checkouts.\n");
  process.exitCode = 1;
}
