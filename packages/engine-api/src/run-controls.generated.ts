// Generated from openapi/run-controls.yaml by scripts/runs-types.mjs. Do not edit.

export type CancelRunRequest = {
  "idempotencyKey": string;
  "reason"?: string;
};

export type RerunRequest = {
  "idempotencyKey": string;
  "from"?: "failed";
  "repeatUnknown"?: boolean;
};

export type CancelReceipt = {
  "runId": string;
  "executionStatus": "terminal";
  "terminalOutcome": "cancelled" | "failed";
};

export type AlreadyTerminal = {
  "reason": "already_terminal";
  "runId": string;
  "executionStatus": "terminal";
  "terminalOutcome": "none" | "succeeded" | "failed" | "cancelled" | "terminated";
};

export type RerunReceipt = {
  "runId": string;
  "acceptance": "accepted";
  "rerunOf": string;
  "resumedFrom"?: Array<string>;
};

export type RerunUnavailable = {
  "reason": "rerun_unavailable" | "run_not_failed" | "child_run" | "state_unavailable" | "start_request_unavailable" | "unsupported_plan" | "outcome_unknown" | "idempotency_conflict";
  "stepIds"?: Array<string>;
};

export type RunSummary = {
  "runId": string;
  "flowRef"?: string;
  "definitionVersion"?: string;
  "status": "pending" | "running" | "waiting" | "terminal";
  "outcome": "none" | "succeeded" | "failed" | "cancelled" | "terminated";
  "startedAt"?: string;
  "finishedAt"?: string;
  "rerunOf"?: string;
};

export type RunList = {
  "runs": Array<RunSummary>;
  "nextCursor"?: string;
};

export type RunEvent = {
  "sequence": number;
  "at"?: string;
  "kind": "run.started" | "run.cancelled" | "node.started" | "node.ended" | "task.scheduled" | "task.failed" | "task.retry_scheduled" | "task.completed" | "unknown" | "node.waiting" | "node.decided" | "notice.sent" | "notice.failed";
  "nodeId"?: string;
  "attempt"?: number;
  "truncated"?: true;
  "reused"?: boolean;
  "number"?: number;
  "noticeKind"?: "requested" | "reminder";
  "code"?: string;
  [key: string]: unknown;
};

export type RunEvents = {
  "events": Array<RunEvent>;
  "nextAfter": number;
  "terminal": boolean;
};

export type RunNode = {
  "nodeId": string;
  "status": "pending" | "ready" | "running" | "waiting" | "done" | "failed" | "skipped" | "cancelled";
  "attempt"?: number;
  "startedAt"?: string;
  "endedAt"?: string;
  "decision"?: ApprovalDecision;
  "output"?: unknown;
  "children"?: Array<ChildRunLink>;
  "reused"?: boolean;
  "error"?: unknown;
  "truncated"?: true;
  "remindersSent"?: number;
  "nextReminderAt"?: string;
  "message"?: string;
  "key"?: string;
};

export type RunNodes = {
  "runId": string;
  "nodes": Array<RunNode>;
  "parent"?: ParentRunLink;
};

export type InvalidRequest = {
  "reason": "invalid_request";
};

export type RunNotFound = {
  "reason": "not_found";
};

export type StartRejection = {
  "reason": "unknown_plan" | "unsupported_version" | "invalid_input";
  "field"?: string;
  [key: string]: unknown;
};

export type ApprovalDecision = {
  "approved": boolean;
  "comment"?: string | null;
  "decidedBy": string | null;
  "decidedAt": string;
  "values"?: Record<string, unknown>;
};

export type DecisionRequest = {
  "idempotencyKey": string;
  "approved": boolean;
  "comment"?: string;
  "decidedBy": string;
  "values"?: Record<string, unknown>;
};

export type DecisionReceipt = ApprovalDecision;

export type AlreadyDecided = {
  "reason": "already_decided";
  "decidedBy": string | null;
  "decidedAt": string;
};

export type NotWaiting = {
  "reason": "not_waiting";
};

export type ChildRunLink = {
  "runId": string;
  "index"?: number;
};

export type ParentRunLink = {
  "runId": string;
  "nodeId": string;
  "index"?: number;
};

export type RunLineage = {
  "rerunOf"?: string;
  "resumedFrom"?: Array<string>;
};

export type InvalidValues = {
  "reason": "invalid_values";
  "field": string;
  "detail": "required" | "unknown_field" | "invalid_type" | "invalid_date" | "invalid_choice" | "too_long" | "invalid_text" | "too_large" | "expected_object" | "no_form";
};

export interface RunOperations {
  listRuns: { request: { flowRef: string; status: Array<"pending" | "running" | "waiting" | "terminal" | "succeeded" | "failed" | "cancelled" | "terminated">; limit: number; cursor: string; startedAfter: string; startedBefore: string }; responses: {
    200: RunList;
    400: InvalidRequest;
  } };
  getRunEvents: { request: { runId: string; after: number; limit: number; wait: number; include: "data" }; responses: {
    200: RunEvents;
    400: InvalidRequest;
    404: RunNotFound;
  } };
  getRunNodes: { request: { runId: string; include: "data" }; responses: {
    200: RunNodes;
    400: InvalidRequest;
    404: RunNotFound;
  } };
  cancelRun: { request: CancelRunRequest; responses: {
    200: CancelReceipt;
    400: InvalidRequest;
    404: RunNotFound;
    409: AlreadyTerminal;
  } };
  rerunRun: { request: RerunRequest; responses: {
    200: RerunReceipt;
    201: RerunReceipt;
    400: InvalidRequest;
    404: RunNotFound;
    409: RerunUnavailable;
    422: StartRejection;
  } };
  decideNode: { request: DecisionRequest; responses: {
    200: DecisionReceipt;
    400: InvalidRequest;
    404: RunNotFound;
    409: (AlreadyDecided) | (NotWaiting);
    422: InvalidValues;
  } };
}
