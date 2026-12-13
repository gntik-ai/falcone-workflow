import { readFileSync } from "node:fs";
import { INSPECTED_FALCONE_COMMIT, validateMatrix } from "../matrix-schema.js";

/** Unpublished CON-01 definition/catalog slice. Every fixture has exactly one classification. */
export const definitionFixtures = [
  {
    "file": "definitions/create.json",
    "id": "definitions.create",
    "classification": "preserved"
  },
  {
    "file": "definitions/read.json",
    "id": "definitions.read",
    "classification": "preserved"
  },
  {
    "file": "definitions/update.json",
    "id": "definitions.update",
    "classification": "preserved"
  },
  {
    "file": "definitions/delete.json",
    "id": "definitions.delete",
    "classification": "preserved"
  },
  {
    "file": "definitions/list.json",
    "id": "definitions.list",
    "classification": "preserved"
  },
  {
    "file": "definitions/publish.json",
    "id": "definitions.publish",
    "classification": "preserved"
  },
  {
    "file": "definitions/validate.json",
    "id": "definitions.validate",
    "classification": "preserved"
  },
  {
    "file": "catalog/catalog.json",
    "id": "catalog.catalog",
    "classification": "preserved"
  },
  {
    "file": "definitions/diagnostics.json",
    "id": "definitions.diagnostics",
    "classification": "preserved"
  },
  {
    "file": "definitions/schema-v1.json",
    "id": "definitions.schema-v1",
    "classification": "preserved"
  },
  {
    "file": "catalog/registry.json",
    "id": "catalog.registry",
    "classification": "preserved"
  },
  {
    "file": "catalog/echo-fallback.json",
    "id": "catalog.echo-fallback",
    "classification": "migration blocker"
  }
] as const;

export function assertDefinitionProvenance(value: unknown): void {
  if (!value || typeof value !== "object") throw new Error("Missing fixture");
  const f = value as Record<string, any>;
  const p = f.provenance;
  if (p?.kind === "source-derived") {
    if (p.commit !== INSPECTED_FALCONE_COMMIT || typeof p.path !== "string" ||
        !p.path.trim() || p.path.startsWith("/") || p.path.split("/").includes("..")) throw new Error("Invalid source provenance");
  } else if (p?.kind === "staging-observed") {
    if (["create", "update", "delete", "publish"].includes(f.operation) ||
        !["GET", "HEAD"].includes(p.method) || p.method !== f.method ||
        p.namespace !== "in-falcone-staging" || p.route !== f.route ||
        !Number.isFinite(Date.parse(p.capturedAt)) || !p.request) throw new Error("Invalid staging provenance");
    // Retain only explicitly allowlisted headers in sanitized captures.
    for (const name of Object.keys(p.request.headers ?? {})) {
      if (!["accept", "content-type", "x-correlation-id"].includes(name.toLowerCase())) throw new Error("Unapproved capture header");
    }
  } else throw new Error("Missing provenance");
  function inspect(item: unknown): void {
    if (typeof item === "string" && /bearer\s+\S+|\b[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\b/i.test(item)) throw new Error("Credential pattern");
    if (Array.isArray(item)) item.forEach(inspect);
    else if (item && typeof item === "object") for (const [key, child] of Object.entries(item)) {
      if (/^(authorization|cookie|set-cookie)$/i.test(key)) throw new Error("Forbidden header");
      inspect(child);
    }
  }
  inspect(value);
}

export function definitionsMatrix(entries: unknown[]) {
  for (const entry of entries) assertDefinitionProvenance((entry as { fixture: unknown }).fixture);
  return validateMatrix({ schemaVersion: 1, matrixVersion: "definitions-source-v1",
    inspectedFalconeCommit: INSPECTED_FALCONE_COMMIT, deployedBaseline: null, entries });
}

export function loadDefinitionsMatrix(directory: URL) {
  return definitionsMatrix(definitionFixtures.map(spec => {
    const entry = JSON.parse(readFileSync(new URL(spec.file, directory), "utf8"));
    if (entry.id !== spec.id || entry.classification !== spec.classification) throw new Error("Definition matrix mismatch");
    return entry;
  }));
}

