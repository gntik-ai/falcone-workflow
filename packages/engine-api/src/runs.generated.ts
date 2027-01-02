// Generated from openapi/runs.yaml by scripts/runs-types.mjs. Do not edit.

export type CompensationRunStatus = "failed" | "compensating" | "compensated" | "compensation-failed";

export type CompensationOccurrenceStatus = "failed" | "compensating" | "compensated" | "compensation-failed";

export type StartRunRequest = {
  "idempotencyKey": string;
  "flowRef": string;
  "definitionVersion": string;
  "compiledPlanHash": string;
  "labels"?: Record<string, string>;
  "attributes"?: Record<string, StartAttribute>;
  "input"?: Record<string, unknown>;
  "startBefore"?: string;
};

export type RunReceipt = {
  "runId": string;
  "acceptance": "accepted";
};

export type StartRejection = {
  "reason": "unknown_plan" | "unsupported_version" | "invalid_input" | "start_expired";
  "field"?: string;
};

export type IdempotencyConflict = {
  "reason": "idempotency_conflict";
};

export type RetryableUnavailable = {
  "reason": "commit_not_performed";
};

export type RunView = {
  "runId": string;
  "acceptance": "accepted";
  "executionStatus": "pending" | "running" | "waiting" | "terminal";
  "terminalOutcome": "none" | "succeeded" | "failed" | "cancelled" | "terminated";
  "rerunOf"?: string;
  "resumedFrom"?: Array<string>;
};

export type RunNotFound = {
  "reason": "not_found";
};

export type StartAttribute = ({
  "type": "string";
  "value": string;
}) | ({
  "type": "number";
  "value": number;
}) | ({
  "type": "boolean";
  "value": boolean;
}) | ({
  "type": "datetime";
  "value": string;
});

export type AttributesLimitViolation = ({
  "field": "labels" | "attributes";
  "kind": "attribute_count";
  "key"?: string;
  "limit": number;
  "actual": number;
}) | ({
  "field": "labels" | "attributes";
  "kind": "key_length";
  "key": string;
  "limit": number;
  "actual": number;
}) | ({
  "field": "labels" | "attributes";
  "kind": "value_size";
  "key": string;
  "limit": number;
  "actual": number;
});

export type AttributesLimitExceeded = {
  "code": "attributes_limit_exceeded";
  "violations": Array<AttributesLimitViolation>;
};

export interface RunOperations {
  startRun: { request: StartRunRequest; responses: {
    200: RunReceipt;
    201: RunReceipt;
    409: IdempotencyConflict;
    422: (StartRejection) | (AttributesLimitExceeded);
    503: RetryableUnavailable;
  } };
  getRun: { request: { runId: string }; responses: {
    200: RunView;
    404: RunNotFound;
  } };
}
