import type { DeployedRecord, EvidenceGap, RecordKind } from "../deployed/schema.js";
import { NAMESPACE } from "../deployed/schema.js";

const allowlists = {
  component: ["imageReference", "imageDigest", "sourceRevision"],
  definition: ["identifier", "version"],
  "open-execution": ["workflowType", "version", "patchMarker", "count"],
  schedule: ["identifier", "owningComponent"],
  "task-adapter": ["identifier"],
} as const;

function credentialShaped(value: string): boolean {
  // URI userinfo is credential material regardless of the record field.
  return /[a-z][a-z0-9+.-]*:\/\/[^/\s]+:[^/\s]+@|bearer\s|-----BEGIN|(?:password|passwd|secret|token|api[_-]?key)\s*[:=]|\b(?:sk|ghp|github_pat)[_-]|\bAKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\./i.test(value);
}

/** Rebuild from scalar allowlists; never spread source objects or retain errors. */
export function sanitizeRecord(kind: RecordKind, input: unknown, location: string, collectedAt: string): { record: DeployedRecord; gaps: EvidenceGap[] } {
  const source = input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const values: Record<string, string | number> = {};
  const gaps: EvidenceGap[] = [];
  for (const field of allowlists[kind]) {
    const value = Object.hasOwn(source, field) ? source[field] : undefined;
    // Either version or patch marker is sufficient; when supplied both are retained.
    if (kind === "open-execution" && (field === "version" || field === "patchMarker") && value === undefined) continue;
    let reason: EvidenceGap["reason"] | undefined;
    if (value === undefined || value === null || value === "") reason = "missing";
    else if (typeof value === "string" && credentialShaped(value)) reason = "credential-shaped";
    // An image's only permitted @ separates its name/tag from a digest.
    // Reject extra separators too: userinfo can precede a valid tag@digest.
    else if (field === "imageReference" && typeof value === "string" && value.includes("@") &&
      (value.indexOf("@") !== value.lastIndexOf("@") || !/^sha256:[a-f0-9]{64}$/.test(value.slice(value.lastIndexOf("@") + 1)))) reason = "credential-shaped";
    else if (field === "count") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) reason = "invalid";
    } else if (typeof value !== "string" || value.length > 1024 || !/^[A-Za-z0-9_.:/@+-]+$/.test(value)) reason = "invalid";
    else if (field === "imageDigest" && !/^sha256:[a-f0-9]{64}$/.test(value)) reason = "invalid";
    if (reason) gaps.push({ location, field, reason });
    else values[field] = value as string | number;
  }
  if (kind === "open-execution" && values.version === undefined && values.patchMarker === undefined) {
    gaps.push({ location, field: "version-or-patchMarker", reason: "missing" });
  }
  return {
    record: { kind, provenance: "deployed-observation", namespace: NAMESPACE, collectedAt, location, values } as DeployedRecord,
    gaps,
  };
}
