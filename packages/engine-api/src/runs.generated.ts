// Generated from openapi/runs.yaml by scripts/runs-types.mjs. Do not edit.

export type CompensationRunStatus = "failed" | "compensating" | "compensated" | "compensation-failed";

export type CompensationOccurrenceStatus = "failed" | "compensating" | "compensated" | "compensation-failed";

export type StartRunRequest = {
  "idempotencyKey": string;
  "flowRef": string;
  "definitionVersion": string;
  "compiledPlanHash": string;
};

export type RunReceipt = {
  "runId": string;
  "acceptance": "accepted";
};

export type StartRejection = {
  "reason": "unknown_plan" | "unsupported_version";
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
};

export type RunNotFound = {
  "reason": "not_found";
};

export interface RunOperations {
  startRun: { request: StartRunRequest; responses: {
    200: RunReceipt;
    201: RunReceipt;
    409: IdempotencyConflict;
    422: StartRejection;
    503: RetryableUnavailable;
  } };
  getRun: { request: { runId: string }; responses: {
    200: RunView;
    404: RunNotFound;
  } };
}
