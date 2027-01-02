// Generated from openapi/messages.yaml by scripts/runs-types.mjs. Do not edit.

export type MessageRequest = {
  "idempotencyKey": string;
  "message": string;
  "key": string;
  "flowRef"?: string;
  "payload": unknown;
};

export type MessageReceipt = ({
  "messageId": string;
  "delivered": false;
}) | ({
  "messageId": string;
  "delivered": true;
  "runId": string;
});

export type MessageConflict = {
  "reason": "idempotency_conflict";
};

export type MessageCapacity = {
  "reason": "message_capacity";
};

export type MessageBusy = {
  "reason": "message_busy";
};

export type MessageInvalid = {
  "reason": "invalid_request";
};

export type MessageIdentityRequired = {
  "reason": "identity_required";
};

export interface RunOperations {
  postMessage: { request: MessageRequest; responses: {
    202: MessageReceipt;
    400: MessageInvalid;
    401: MessageIdentityRequired;
    409: MessageConflict;
    429: MessageCapacity;
    503: MessageBusy;
  } };
  getRun: { request: { runId: string; include: "data" }; responses: {
    200: unknown;
    404: unknown;
  } };
}
