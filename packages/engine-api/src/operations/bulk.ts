/** Tenant, workspace and actor are supplied only by the verified service context. */
export const bulkOperations = ["cancel", "terminate", "pause", "resume", "retry"] as const;
export const bulkOutcomes = ["applied", "not_eligible", "stale_revision", "failed"] as const;
export const bulkBatchStates = ["pending", "running", "paused", "completed", "cancelled"] as const;
export type BulkOperation = typeof bulkOperations[number];
export type BulkOutcome = typeof bulkOutcomes[number];
export type BulkBatchState = typeof bulkBatchStates[number];

export interface CreateBulkBatchRequest {
  operation: BulkOperation;
  rateLimitPerSecond: number;
  reason: string;
  /** Placeholder until OBS-05 defines the filter vocabulary. */
  filter: Record<string, unknown>;
}
export interface CancelBulkBatchRequest {
  reason: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectScope(value: unknown, seen = new Set<object>()): void {
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  for (const [key, nested] of Object.entries(value)) {
    if (key === "tenantId" || key === "workspaceId") throw new TypeError(`${key} must come from verified service context`);
    rejectScope(nested, seen);
  }
}

function validateBase(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  rejectScope(value);
  if (!isObject(value)) throw new TypeError("Request must be an object");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`Unknown field: ${key}`);
  }
  if (typeof value.reason !== "string" || value.reason.trim().length === 0) {
    throw new TypeError("A non-blank reason is required");
  }
}

export function validateCreateBulkBatchRequest(value: unknown): CreateBulkBatchRequest {
  validateBase(value, ["operation", "rateLimitPerSecond", "reason", "filter"]);
  if (!bulkOperations.includes(value.operation as BulkOperation)) throw new TypeError("Unknown operation");
  if (typeof value.rateLimitPerSecond !== "number" || !Number.isSafeInteger(value.rateLimitPerSecond) || value.rateLimitPerSecond <= 0) {
    throw new TypeError("rateLimitPerSecond must be a positive safe integer");
  }
  if (!isObject(value.filter)) throw new TypeError("filter must be an object");
  return value as unknown as CreateBulkBatchRequest;
}

export function validateCancelBulkBatchRequest(value: unknown): CancelBulkBatchRequest {
  validateBase(value, ["reason"]);
  return value as unknown as CancelBulkBatchRequest;
}
