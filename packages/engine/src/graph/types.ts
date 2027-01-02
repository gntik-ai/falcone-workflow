import type { ApprovalNotices, ApprovalNoticeState, NoticeAction } from './approval-notices.js';
import type { ApprovalField } from './approval-form.js';
export const TASK_LEASE_MS = { 'functions.invoke': 60_000, 'http.request': 60_000, 'db.query': 60_000, 'storage.put': 60_000, 'storage.get': 60_000, 'events.publish': 60_000, 'email.send': 60_000, 'llm.complete': 120_000 } as const;
export type TaskType = keyof typeof TASK_LEASE_MS;
export const TASK_TYPES = Object.keys(TASK_LEASE_MS) as TaskType[];
/** A child is at most this many sub-flow levels below the root run. */
export const MAX_SUB_FLOW_DEPTH = 5;
export interface ChildPlan { flowRef: string; definitionVersion: string; compiledPlanHash: string }
/** The step that follows when this one has failed for good, instead of `next`. */
export interface ErrorEdge { next: string }
export type Node = { id: string; name?: string; description?: string } & (
  ({ type: 'sub-flow'; input?: unknown; next?: string; onError?: ErrorEdge } & ChildPlan) |
  { type: 'task'; taskType: typeof TASK_TYPES[number]; input?: unknown; retryPolicy?: RetryPolicy; next?: string; onError?: ErrorEdge } |
  { type: 'map'; collection: string; maxItems: number; maxConcurrency: number; failurePolicy: { mode: 'fail-fast' | 'continue' }; body: Extract<Node, {type: 'task'}> | Extract<Node, {type: 'sub-flow'}>; next?: string; onError?: ErrorEdge } |
  { type: 'approval'; form?: ApprovalField[]; notices?: ApprovalNotices; next?: string; timeout?: string; onTimeout?: 'fail' | 'reject'; onError?: ErrorEdge } |
  { type: 'message-wait'; message: string; key: string; timeout: string; onTimeout?: 'fail' | 'continue'; next?: string; onError?: ErrorEdge } |
  { type: 'wait'; duration: string; next?: string } |
  { type: 'sequence'; steps: string[]; next?: string } |
  { type: 'branch'; arms: { when: string; next: string }[]; default?: string } |
  { type: 'parallel'; branches: string[]; next?: string });
export interface InputField { type: 'string' | 'number' | 'boolean' | 'object' | 'array'; required?: boolean; default?: unknown; description?: string }
export interface Graph { timeout?: string; onFailure?: Extract<Node, {type: 'task'}>; name?: string; description?: string; inputs?: Record<string, InputField>; nodes: Node[] }
export interface GraphPlan { interpreterVersion: 'beta-graph-v1'; graph: Graph }
export interface RetryPolicy {
  maxAttempts?: number; initialInterval?: string; backoffCoefficient?: number; maximumInterval?: string;
  nonRetryableErrors?: string[]; retryAmbiguous?: boolean;
  timeouts?: { startToClose?: string; scheduleToClose?: string; heartbeat?: string };
}
export type TimerKind = 'notice' | 'noticeAttempt' | 'child' | 'runTimeout' | 'failureTimeout' | 'approval' | 'message' | 'wait' | 'retry' | 'scheduleToClose' | 'startToClose' | 'heartbeat' | 'lease';
export interface GraphTimer { nodeId: string; operationId: string; kind: TimerKind; token?: string }
export interface Activation {
  /** A closed activation copied into a continuation, never dispatched again. */
  reused?: boolean;
  /** Internal, consumed by the first continuation transition. */
  restart?: boolean;
  id: string; chainId: string; parent: string | null; pending: string[]; remaining: string[];
  output?: unknown; done: boolean;
  notices?: ApprovalNoticeState;
  message?: { message: string; key: string };
  map?: { collection: unknown[]; cursor: number; items: unknown[] };
  mapIndex?: number;
  task?: Extract<Command, {kind: 'start_task'}>;
  /** Pinned child and its input, evaluated once when the sub-flow step starts. */
  child?: ChildPlan & { input: Record<string, unknown> };
  attempt?: number; operationId?: string; phase?: 'message' | 'approval' | 'subflow' | 'task' | 'wait' | 'retry'; nextAt?: number;
  scheduledAt?: number; scheduleOperationId?: string; deadline?: number;
  /** Closed by a failure elsewhere or by cancellation, never completed. */
  aborted?: boolean;
  /** Set when the step failed; on a done, not aborted step the failure was caught by onError. */
  error?: unknown;
}
/** All that later expressions learn about a caught error: never its text. */
export interface CaughtError { code: string; nodeId: string; index?: number }
export interface GraphState {
  /** Item results remain in their parent map; only reuse identities are retained here. */
  reusedMapItems?: string[];
  continuation?: { rerunOf: string; resumedFrom: string[] };
  runDeadline?: number; failureDeadline?: number; failureStarted?: boolean; originalError?: GraphState['error'];
  decisions?: Record<string, unknown>;
  counts?: Record<string, number>;
  /** Operations of map items dropped by a caught failure; their queued tasks must never run. */
  abandoned?: string[];
  input: Record<string, unknown>; nodes: Record<string, { output?: unknown; error?: CaughtError }>;
  activations: Record<string, Activation>; status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  output?: unknown; error?: { code: string; nodeId: string; index?: number; reason?: unknown; retryable?: boolean };
}
export type GraphEvent = ({ kind: 'notice'; nodeId: string; action: NoticeAction } | { kind: 'start'; input: Record<string, unknown> } |
  { kind: 'resume'; containers: string[]; resumedFrom: string[] } |
  { kind: 'completed'; nodeId: string; output: unknown } | { kind: 'failed'; nodeId: string; error?: unknown } | { kind: 'timer'; nodeId: string; operationId: string; timerKind: TimerKind; error?: unknown }) & { now?: number };
export type Command = { kind: 'start_task'; taskType: typeof TASK_TYPES[number]; operationId?: string; nodeId: string; target?: string; input: unknown; attempt?: number; retryPolicy?: RetryPolicy; notice?: true } |
  { kind: 'timer'; id: string; dueAt: number; payload: GraphTimer } |
  { kind: 'finish'; output: unknown } | { kind: 'fail'; code: string; nodeId: string };
export interface GraphResult { state: GraphState; commands: Command[]; events: { kind: 'notice.sent' | 'notice.failed' | 'node.waiting' | 'node.decided' | 'node.started' | 'node.ended' | 'task.failed' | 'task.scheduled' | 'task.retry_scheduled'; nodeId: string; number?: number; noticeKind?: 'requested' | 'reminder'; code?: string; error?: unknown; outcome?: 'failed'; attempt?: number; nextAt?: number; operationId?: string; input?: unknown; output?: unknown }[] }
export interface Evaluation { observe?(event: GraphResult['events'][number]): void; expression(source: string, context: Record<string, unknown>, accept?: (result: unknown) => void): unknown; value(value: unknown, context: Record<string, unknown>, accept?: (result: unknown) => void): unknown }
