export const NAMESPACE = "in-falcone-staging" as const;
export type RecordKind = "component" | "definition" | "open-execution" | "schedule" | "task-adapter";
export interface Fields {
  component: { imageReference: string; imageDigest: string; sourceRevision: string };
  definition: { identifier: string; version: string };
  "open-execution": { workflowType: string; version?: string; patchMarker?: string; count: number };
  schedule: { identifier: string; owningComponent: string };
  "task-adapter": { identifier: string };
}
export type DeployedRecord = { [K in RecordKind]: {
  kind: K;
  provenance: "deployed-observation";
  namespace: typeof NAMESPACE;
  collectedAt: string;
  /** Safe run-local location, independent of source-provided identifiers. */
  location: string;
  values: Partial<Fields[K]>;
} }[RecordKind];
export interface EvidenceGap {
  location: string;
  field: string;
  reason: "missing" | "invalid" | "credential-shaped" | "read-failed";
}
/** Bindings must return complete inventories (including all pages), or reject.
 * This port limits collector calls; it does not constrain a binding's identity.
 */
export interface DeployedSource {
  readComponent(namespace: typeof NAMESPACE, selector: string): Promise<unknown>;
  readDefinitions(namespace: typeof NAMESPACE): Promise<unknown>;
  readOpenExecutions(namespace: typeof NAMESPACE): Promise<unknown>;
  readSchedules(namespace: typeof NAMESPACE): Promise<unknown>;
  readTaskAdapters(namespace: typeof NAMESPACE): Promise<unknown>;
}
