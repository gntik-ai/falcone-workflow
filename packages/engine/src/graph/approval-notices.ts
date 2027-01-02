import { approvalText } from './approval-form.js';
import { duration } from './duration.js';
import { checkTemplates } from './expressions.js';
import { TASK_TYPES, type Evaluation, type TaskType } from './types.js';

export interface ApprovalNotices {
  task: { taskType: TaskType; input?: Record<string, unknown> };
  onStart?: boolean;
  remindAfter?: string;
  repeatEvery?: string;
  maxReminders?: number;
}
/** Reject text PostgreSQL jsonb cannot represent before any notice is persisted. */
function noticeText(value: unknown): boolean {
  if (typeof value === 'string') return approvalText(value);
  if (Array.isArray(value)) return value.every(noticeText);
  if (object(value)) return Object.entries(value).every(([key, item]) => approvalText(key) && noticeText(item));
  return true;
}
const MIN_INTERVAL = 300_000;
export const NOTICE_ATTEMPT_MS = 60_000;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, fields: string[]) => Object.keys(value).every(key => fields.includes(key));

/** A definition error exposes a path only, never task input or expression text. */
export function invalidApprovalNotices(value: unknown, timeout?: string): string | undefined {
  if (!object(value) || !only(value, ['task', 'onStart', 'remindAfter', 'repeatEvery', 'maxReminders'])) return 'notices';
  if (!object(value.task) || !only(value.task, ['taskType', 'input'])) return 'notices.task';
  if (!TASK_TYPES.includes(value.task.taskType as TaskType)) return 'notices.task.taskType';
  if (value.task.input !== undefined) {
    if (!object(value.task.input) || Buffer.byteLength(JSON.stringify(value.task.input)) > 1024 * 1024) return 'notices.task.input';
    try { checkTemplates(value.task.input); } catch { return 'notices.task.input'; }
  }
  if (value.onStart !== undefined && typeof value.onStart !== 'boolean') return 'notices.onStart';
  if (value.maxReminders !== undefined && (!Number.isInteger(value.maxReminders) || (value.maxReminders as number) < 1 || (value.maxReminders as number) > 10)) return 'notices.maxReminders';
  for (const key of ['remindAfter', 'repeatEvery'] as const) {
    if (value[key] !== undefined) {
      try { if (duration(value[key]) < MIN_INTERVAL) return `notices.${key}`; } catch { return `notices.${key}`; }
    }
  }
  if (value.remindAfter === undefined && (value.repeatEvery !== undefined || value.maxReminders !== undefined)) return 'notices.remindAfter';
  if (value.repeatEvery !== undefined && (value.maxReminders as number | undefined ?? 1) <= 1) return 'notices.maxReminders';
  if ((value.maxReminders as number | undefined ?? 1) > 1 && value.repeatEvery === undefined) return 'notices.repeatEvery';
  if (value.remindAfter !== undefined && timeout !== undefined) {
    try { if (duration(value.remindAfter) >= duration(timeout)) return 'notices.remindAfter'; } catch { return 'timeout'; }
  }
  return undefined;
}

export interface NoticeMetadata {
  kind: 'requested' | 'reminder'; number: number; nodeId: string; startedAt: string; dueAt: string;
}
export interface NoticeAttempt {
  /** Separate from node ids and stable across a JSON persistence/restart round trip. */
  operationId: string;
  metadata: NoticeMetadata;
  attempt: number;
  deadline: number;
  status: 'pending' | 'sent' | 'failed' | 'dropped';
  input?: Record<string, unknown>;
}
export interface ApprovalNoticeState {
  operationId: string;
  nodeId: string;
  startedAt: number;
  timeoutAt?: number;
  remindersSent: number;
  nextReminderAt?: number;
  closed?: true;
  attempts: NoticeAttempt[];
}
/** Definition node ids are arbitrary strings; auxiliary operations cannot reuse them. */
export function noticeNamespace(operationId: string, nodeIds: Iterable<string>): string {
  const reserved = new Set(nodeIds);
  for (;;) {
    let collision = false;
    for (const kind of ['requested','reminder']) for (let number=0;number<=10;number++) for (let attempt=1;attempt<=3;attempt++) {
      if (reserved.has(JSON.stringify(['approval-notice',operationId,kind,number,attempt]))) collision = true;
    }
    if (!collision) return operationId;
    operationId = JSON.stringify([operationId]);
  }
}

export function closeApprovalNoticeState(state: ApprovalNoticeState): void {
  state.closed = true; delete state.nextReminderAt;
  for (const attempt of state.attempts) if (attempt.status === 'pending') { attempt.status = 'dropped'; delete attempt.input; }
}

export interface NoticeDispatch {
  operationId: string; taskType: TaskType; input: Record<string, unknown>;
  /** Notice attempts always have a one minute total deadline, independent of the task type. */
  deadline: number; attempt: number;
}
export interface NoticeEvent {
  kind: 'notice.sent' | 'notice.failed'; nodeId: string; number: number;
  noticeKind: NoticeMetadata['kind']; code?: 'INVALID_EXPRESSION' | 'NOTICE_FAILED' | 'NOTICE_TIMEOUT';
}
export interface NoticeResult { state: ApprovalNoticeState; tasks: NoticeDispatch[]; events: NoticeEvent[] }
export type NoticeAction = {kind: 'tick'; now: number} | {kind: 'close'} |
  {kind: 'report'; operationId: string; now: number; outcome: 'completed' | 'failed'; retryable?: boolean; ambiguous?: boolean} |
  {kind: 'expired'; operationId: string; now: number; began: boolean};

/** This reducer does not activate nodes or decide the approval. Its caller owns the run lock.
 * It returns tasks/events to persist atomically with state; no effects happen here.
 */
export function startApprovalNotices(config: ApprovalNotices, identity: {nodeId: string; operationId: string; now: number; timeoutAt?: number}, context: Record<string, unknown>, evaluator: Evaluation): NoticeResult {
  const state: ApprovalNoticeState = {
    operationId: identity.operationId, nodeId: identity.nodeId, startedAt: identity.now,
    ...(identity.timeoutAt === undefined ? {} : {timeoutAt: identity.timeoutAt}),
    remindersSent: 0, attempts: [],
    ...(config.remindAfter === undefined ? {} : {nextReminderAt: Math.ceil(identity.now + duration(config.remindAfter))}),
  };
  const result: NoticeResult = {state, tasks: [], events: []};
  if (config.onStart && identity.now < (identity.timeoutAt ?? Infinity)) enqueue(result, config, 'requested', 0, identity.now, identity.now, context, evaluator);
  return result;
}

function enqueue(result: NoticeResult, config: ApprovalNotices, kind: NoticeMetadata['kind'], number: number, dueAt: number, now: number, context: Record<string, unknown>, evaluator: Evaluation) {
  const state = result.state;
  const metadata: NoticeMetadata = {kind, number, nodeId: state.nodeId, startedAt: new Date(state.startedAt).toISOString(), dueAt: new Date(dueAt).toISOString()};
  const attempt: NoticeAttempt = {operationId: JSON.stringify(['approval-notice', state.operationId, kind, number, 1]), metadata, attempt: 1, deadline: Math.ceil(now + NOTICE_ATTEMPT_MS), status: 'pending'};
  state.attempts.push(attempt);
  try {
    const evaluated = evaluator.value(config.task.input ?? {}, context, input => {
      if (!object(input) || !noticeText(input) || Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024) throw new Error('INVALID_EXPRESSION');
    });
    if (config.task.taskType === 'functions.invoke' && (!object(evaluated) || typeof evaluated.actionId !== 'string' || !evaluated.actionId || !approvalText(evaluated.actionId) || (evaluated.params !== undefined && !object(evaluated.params)))) throw new Error('INVALID_EXPRESSION');
    // Metadata is engine-owned and cannot be replaced by an input expression.
    attempt.input = {...evaluated as Record<string, unknown>, notice: metadata};
    if (Buffer.byteLength(JSON.stringify(attempt.input)) > 1024 * 1024) throw new Error('INVALID_EXPRESSION');
    dispatch(result, config, attempt);
  } catch {
    attempt.status = 'failed'; delete attempt.input;
    result.events.push({kind:'notice.failed',nodeId:state.nodeId,number,noticeKind:kind,code:'INVALID_EXPRESSION'});
  }
}
function dispatch(result: NoticeResult, config: ApprovalNotices, attempt: NoticeAttempt) {
  result.tasks.push({operationId:attempt.operationId,taskType:config.task.taskType,input:structuredClone(attempt.input!),deadline:attempt.deadline,attempt:attempt.attempt});
}

export function advanceApprovalNotices(config: ApprovalNotices, previous: ApprovalNoticeState, action: NoticeAction, context: Record<string, unknown>, evaluator: Evaluation): NoticeResult {
  const state = structuredClone(previous);
  const result: NoticeResult = {state,tasks:[],events:[]};
  const close = () => closeApprovalNoticeState(state);
  if (state.closed) return result;
  if (action.kind === 'close' || action.now >= (state.timeoutAt ?? Infinity)) { close(); return result; }
  if (action.kind === 'tick') {
    if (state.nextReminderAt === undefined || action.now < state.nextReminderAt) return result;
    const dueAt = state.nextReminderAt;
    const number = ++state.remindersSent;
    delete state.nextReminderAt;
    // Deliberately advance from now, not from dueAt: missed intervals never burst after an outage.
    if (number < (config.maxReminders ?? 1) && config.repeatEvery !== undefined) {
      const next = Math.ceil(action.now + duration(config.repeatEvery));
      if (next < (state.timeoutAt ?? Infinity)) state.nextReminderAt = next;
    }
    enqueue(result, config, 'reminder', number, dueAt, action.now, context, evaluator);
    return result;
  }
  const attempt = state.attempts.find(a => a.operationId === action.operationId);
  // Old attempts and late/duplicate reports have no effect, even when a later attempt is pending.
  if (!attempt || attempt.status !== 'pending') return result;
  if (action.kind === 'expired' && action.now < attempt.deadline) return result;
  if (action.kind === 'report' && action.outcome === 'completed' && action.now < attempt.deadline) {
    attempt.status = 'sent'; delete attempt.input;
    result.events.push({kind:'notice.sent',nodeId:state.nodeId,number:attempt.metadata.number,noticeKind:attempt.metadata.kind});
    return result;
  }
  const retry = action.kind === 'expired' ? !action.began : action.now < attempt.deadline && action.retryable === true && action.ambiguous !== true;
  attempt.status = 'failed';
  if (retry && attempt.attempt < 3) {
    const next: NoticeAttempt = {...attempt,status:'pending',attempt:attempt.attempt + 1,deadline:Math.ceil(action.now + NOTICE_ATTEMPT_MS)};
    next.operationId = JSON.stringify(['approval-notice',state.operationId,next.metadata.kind,next.metadata.number,next.attempt]);
    state.attempts.push(next);
    dispatch(result,config,next);
  } else {
    result.events.push({kind:'notice.failed',nodeId:state.nodeId,number:attempt.metadata.number,noticeKind:attempt.metadata.kind,code:action.kind === 'expired' || action.now >= attempt.deadline ? 'NOTICE_TIMEOUT' : 'NOTICE_FAILED'});
  }
  delete attempt.input;
  return result;
}
