import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve, extname } from "node:path";
import { MATRIX_SCHEMA_VERSION, type CompatibilityMatrix } from "@falcone-workflow/contract-fixtures";
import ts from "typescript";
import { isMap, isScalar, isSeq, LineCounter, parseAllDocuments } from "yaml";
import { REPOSITORIES, SHA, validateRecord, type InventoryRecord, type ItemKind, type Repository } from "./schema.js";

export interface ScanOptions {
  /** JSON compatibility matrix delivered by ctr-contract-fixtures, not a separate pin file. */
  matrix: string;
  trees: Record<Repository, string>;
}
function git(tree: string, ...args: string[]): string {
  return execFileSync("git", ["-C", tree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}
function readPin(file: string): string {
  // Consume the delivered matrix fields. The matrix publisher owns entry validation;
  // inventory only needs its source baseline (never its deployed baseline).
  const matrix = JSON.parse(readFileSync(file, "utf8")) as CompatibilityMatrix;
  if (!matrix || matrix.schemaVersion !== MATRIX_SCHEMA_VERSION || typeof matrix.matrixVersion !== "string" || !matrix.matrixVersion.trim() || !Array.isArray(matrix.entries) || !(matrix.deployedBaseline === null || typeof matrix.deployedBaseline === "string") || typeof matrix.inspectedFalconeCommit !== "string" || !SHA.test(matrix.inspectedFalconeCommit)) throw new Error("Missing matrix source pin");
  return matrix.inspectedFalconeCommit;
}

/** All validation and scanning completes before the caller receives any records. */
export function scanInventory(options: ScanOptions): InventoryRecord[] {
  try { return scan(options); }
  catch { throw new Error("Repository inventory failed; check matrix pin, Git trees and source syntax"); }
}
function scan(options: ScanOptions): InventoryRecord[] {
  const pin = readPin(options.matrix);
  const commits = new Map<Repository, string>();
  for (const repo of REPOSITORIES) {
    const tree = options.trees[repo];
    if (realpathSync(git(tree, "rev-parse", "--show-toplevel").trim()) !== realpathSync(resolve(tree))) throw new Error("Expected repository root");
    const commit = git(tree, "rev-parse", "--verify", "HEAD^{commit}").trim();
    if (!SHA.test(commit) || (repo === "gntik-ai/falcone" && commit !== pin)) throw new Error("Commit mismatch");
    commits.set(repo, commit);
  }
  const records: InventoryRecord[] = [];
  for (const repo of REPOSITORIES) {
    const tree = options.trees[repo];
    const commit = commits.get(repo)!;
    for (const entry of git(tree, "ls-tree", "-r", "-z", commit).split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      const header = entry.slice(0, tab);
      const path = entry.slice(tab + 1);
      // Do not follow symlinks, submodules or generated dependency trees.
      if (!header.startsWith("100") || /(^|\/)(node_modules|dist|vendor|\.git)(\/|$)/.test(path)) continue;
      const extension = extname(path);
      if (!/\.(?:[cm]?[jt]sx?|ya?ml|json)$/.test(extension)) continue;
      const source = git(tree, "show", `${commit}:${path}`);
      const seen = new Set<string>();
      const emit = (kind: ItemKind, line: number, extra: Pick<InventoryRecord, "endpoint" | "secret"> = {}) => {
        const record = validateRecord({ schemaVersion: 1, provenance: "repository-inspection", repository: repo, commit, inspectedFalconeCommit: pin, kind, location: { path, line }, owner: repo, notes: "Pattern candidate; requires review", ...extra });
        const key = JSON.stringify(record);
        if (!seen.has(key)) { seen.add(key); records.push(record); }
      };
      if (/\.[cm]?[jt]sx?$/.test(extension)) scanSource(source, path, emit);
      else scanManifest(source, emit);
    }
  }
  return records;
}
type Emit = (kind: ItemKind, line: number, extra?: Pick<InventoryRecord, "endpoint" | "secret">) => void;
function scanSource(source: string, path: string, emit: Emit) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const workflowModule = /["']@temporalio\/workflow["']/.test(source);
  const bindings = new Map<string, string>();
  function visit(node: ts.Node) {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.startsWith("@temporalio/")) {
      emit("sdk-import", line);
      const imports = node.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports)) for (const e of imports.elements) bindings.set(e.name.text, (e.propertyName ?? e.name).text);
    }
    if (ts.isCallExpression(node)) {
      const expression = node.expression.getText(file).split(".").map(part => bindings.get(part) ?? part).join(".");
      const method = ts.isIdentifier(node.expression) ? (bindings.get(expression) ?? expression) : expression;
      if (/^(?:require|import)$/.test(method) && node.arguments.some(a => ts.isStringLiteral(a) && a.text.startsWith("@temporalio/"))) emit("sdk-import", line);
      if (/(?:^|\.)(?:patched|deprecatePatch|getVersion)$/.test(method)) emit("version-marker", line);
      if (/(?:^|\.)(?:registerActivities|registerActivity)$/.test(method) || /(?:^|\.)(?:Worker\.create)$/.test(method) && node.arguments.some(a => ts.isObjectLiteralExpression(a) && a.properties.some(p => p.name?.getText(file) === "activities"))) emit("activity-registration", line);
      if (/(?:^|\.)(?:registerTaskAdapter|registerAdapter|defineTaskAdapter)$/.test(method)) emit("task-adapter", line);
      if (/(?:^|\.)(?:(?:Connection|NativeConnection)\.connect|client\.connect|[a-zA-Z_$][\w$]*\.workflow\.(?:start|execute|getHandle|signal|query|cancel|terminate)|client\.(?:start|execute))$/i.test(method)) emit("direct-client-caller", line);
      if (/(?:^|\.)(?:defineWorkflow|registerWorkflow)$/.test(method)) emit("workflow-type", line);
    }
    if (ts.isNewExpression(node) && /(?:^|\.)Client$/.test(node.expression.getText(file))) emit("direct-client-caller", line);
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === "workflowsPath") emit("workflow-type", line);
    if (workflowModule && ts.isFunctionDeclaration(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) emit("workflow-type", line);
    if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name && /TaskAdapter$/.test(node.name.text)) emit("task-adapter", line);
    ts.forEachChild(node, visit);
  }
  visit(file);
}
function endpoint(value: string): InventoryRecord["endpoint"] {
  try {
    const url = new URL(value.includes("://") ? value : `temporal://${value}`);
    if (!url.hostname || !url.port || !/^[a-zA-Z0-9.:[\]-]+$/.test(url.hostname)) return;
    const port = Number(url.port);
    if (port < 1 || port > 65535) return;
    return { host: url.hostname, port };
  } catch { return; }
}
function scanManifest(source: string, emit: Emit) {
  const counter = new LineCounter();
  // Helm is inspected as text, never rendered. Preserve line numbers while
  // masking template expressions; unresolved names/addresses are not evidence.
  const masked = source.replace(/{{[\s\S]*?}}/g, (match: string, offset: number) => {
    const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
    const lineEnd = source.indexOf("\n", offset + match.length);
    const standalone = !source.slice(lineStart, offset).trim() && !source.slice(offset + match.length, lineEnd < 0 ? source.length : lineEnd).trim();
    return standalone ? match.replace(/[^\n]/g, " ") : "inventory-template" + "\n".repeat(match.split("\n").length - 1);
  });
  const documents = parseAllDocuments(masked, { lineCounter: counter, uniqueKeys: true });
  if (documents.some(d => d.errors.length)) throw new Error("Invalid manifest");
  // Walk the YAML AST, never materialize Secret data or expand aliases.
  function visit(node: unknown, temporal = false) {
    if (isSeq(node)) { for (const item of node.items) visit(item, temporal); return; }
    if (!isMap(node)) return;
    const scalar = (key: string) => {
      const value = node.get(key, true);
      return isScalar(value) && typeof value.value === "string" && !value.value.includes("inventory-template") ? value.value : undefined;
    };
    const line = (n: { range?: readonly number[] | null }) => counter.linePos(n.range?.[0] ?? 0).line;
    const context = temporal || /temporal/i.test(scalar("name") ?? "");
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
      const field = pair.key.value;
      if (["data", "stringData"].includes(field) && scalar("kind") === "Secret") continue;
      if (field === "secretKeyRef" && isMap(pair.value)) {
        const refName = pair.value.get("name"); const refKey = pair.value.get("key");
        if (typeof refName === "string" && typeof refKey === "string" && !refName.includes("inventory-template") && !refKey.includes("inventory-template") && /^[\w.-]+$/.test(refName) && /^[\w.-]+$/.test(refKey)) emit("secret-reference", line(pair.value), { secret: { name: refName, key: refKey } });
        continue;
      }
      if (isScalar(pair.value) && typeof pair.value.value === "string" && !pair.value.value.includes("inventory-template") && (context || /temporal/i.test(field))) {
        const parsed = endpoint(pair.value.value);
        if (parsed) emit("temporal-endpoint", line(pair.value), { endpoint: parsed });
      } else visit(pair.value, context || /temporal/i.test(field));
    }
  }
  for (const doc of documents) visit(doc.contents);
}
