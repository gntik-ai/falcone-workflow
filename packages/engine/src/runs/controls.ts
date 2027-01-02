import type pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { readSnapshot, transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';
import { cancelLocked, graphStateId } from '../graph/persistence.js';
import { completedMapItems } from '../graph/map-items.js';
import { continuation } from '../graph/resume.js';
import type { Continuation } from '../graph/resume.js';
import type { GraphPlan, GraphState } from '../graph/types.js';
import { createRun, type PinnedPlan, type RunView, type StartRunRequest } from './index.js';
import type { Occurrence } from './completion.js';

/** Closed list of event kinds returned by the events route. Anything else is reported as `unknown`. */
export const EVENT_KINDS = ['notice.sent', 'notice.failed', 'node.waiting', 'node.decided', 'run.started', 'run.cancelled', 'node.started', 'node.ended', 'task.scheduled', 'task.failed', 'task.retry_scheduled', 'task.completed', 'unknown'] as const;
export type EventKind = typeof EVENT_KINDS[number];
export const NODE_STATUSES = ['pending', 'ready', 'running', 'waiting', 'done', 'failed', 'skipped', 'cancelled'] as const;
export type NodeStatus = typeof NODE_STATUSES[number];
export const EVENT_DATA_LIMIT = 16 * 1024;
export const MAX_EVENT_LIMIT = 500;
export const MAX_WAIT_SECONDS = 20;
export const MAX_LIST_LIMIT = 200;
const POLL_MS = 200;
const DATA_FIELDS = ['input', 'output', 'result'] as const;

type NotFound = { status: 404; body: { reason: 'not_found' } };
type BadRequest = { status: 400; body: { reason: 'invalid_request' } };
const notFound: NotFound = { status: 404, body: { reason: 'not_found' } };
const badRequest: BadRequest = { status: 400, body: { reason: 'invalid_request' } };
const iso = (value: Date | string | null | undefined) => value ? new Date(value).toISOString() : undefined;

export interface RunEvent { sequence: number; at?: string; kind: EventKind; nodeId?: string; attempt?: number; truncated?: true; [field: string]: unknown }

const integer = (raw: string | undefined, min: number, max: number, fallback: number): number | undefined => {
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return value >= min && value <= max ? value : undefined;
};
/** Cut a value to the data limit; the cut is a prefix of its JSON text. */
function cut(value: unknown): { value: unknown; truncated: boolean } {
  const text = JSON.stringify(value);
  if (text === undefined || Buffer.byteLength(text) <= EVENT_DATA_LIMIT) return { value, truncated: false };
  let end = EVENT_DATA_LIMIT;
  const bytes = Buffer.from(text);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { value: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

export async function getRunEvents(pool: pg.Pool, scope: VerifiedScope, runId: string, query: Record<string, string>, signal?: AbortSignal): Promise<
  { status: 200; body: { events: RunEvent[]; nextAfter: number; terminal: boolean } } | NotFound | BadRequest> {
  const after = integer(query.after, 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = integer(query.limit, 1, MAX_EVENT_LIMIT, 100);
  const wait = integer(query.wait, 0, MAX_WAIT_SECONDS, 0);
  if (after === undefined || limit === undefined || wait === undefined || (query.include !== undefined && query.include !== 'data')) return badRequest;
  const data = query.include === 'data';
  const deadline = Date.now() + wait * 1000;
  for (;;) {
    // One short transaction per poll: no database connection is held while waiting.
    const answer = await readSnapshot(pool, scope, async client => {
      // One snapshot for state and events, so `terminal` always agrees with the events returned.
      const run = (await client.query<{ state: RunView }>('SELECT state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId, scope.workspaceId, runId])).rows[0];
      if (!run) return undefined;
      const rows = (await client.query<{ sequence: string; at: Date | null; payload: Record<string, unknown> }>(
        'SELECT sequence,at,payload FROM run_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND sequence>$4 ORDER BY sequence LIMIT $5',
        [scope.tenantId, scope.workspaceId, runId, String(after), limit + 1])).rows;
      const page = rows.slice(0, limit);
      return { terminal: run.state.executionStatus === 'terminal' && rows.length <= limit, page };
    });
    if (!answer) return notFound;
    if (answer.page.length || answer.terminal || Date.now() >= deadline || signal?.aborted)
      return { status: 200, body: { events: answer.page.map(row => shape(row, data)), nextAfter: answer.page.length ? Number(answer.page.at(-1)!.sequence) : after, terminal: answer.terminal } };
    try { await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())), undefined, signal ? { signal } : undefined); } catch { /* stop requested: answer with what exists */ }
  }
}

function shape(row: { sequence: string; at: Date | null; payload: Record<string, unknown> }, data: boolean): RunEvent {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const kind = (EVENT_KINDS as readonly unknown[]).includes(payload.kind) ? payload.kind as EventKind : 'unknown';
  const event: RunEvent = { ...payload, sequence: Number(row.sequence), ...(row.at ? { at: iso(row.at)! } : {}), kind };
  if (payload.kind === 'node.decided' && payload.output && typeof payload.output === 'object') {
    const o = payload.output as Record<string,unknown>;
    Object.assign(event,{approved:o.approved,decidedBy:o.decidedBy,decidedAt:o.decidedAt});
  }
  for (const field of DATA_FIELDS) delete event[field];
  if (data) {
    const carried: Record<string, unknown> = {};
    for (const field of DATA_FIELDS) if (Object.hasOwn(payload, field)) carried[field] = payload[field];
    for (const [field, value] of Object.entries(carried)) {
      const result = cut(value);
      event[field] = result.value;
      if (result.truncated) event.truncated = true;
    }
  }
  return event;
}

export interface RunSummary { runId: string; flowRef?: string; definitionVersion?: string; status: RunView['executionStatus']; outcome: RunView['terminalOutcome']; startedAt?: string; finishedAt?: string; rerunOf?: string }
const STATUS_FILTERS = ['pending', 'running', 'waiting', 'terminal', 'succeeded', 'failed', 'cancelled', 'terminated'];
type Cursor = [string | null, string, string];
const encodeCursor = (value: Cursor) => Buffer.from(JSON.stringify(value)).toString('base64url');
function decodeCursor(raw: string): Cursor | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 3 && (value[0] === null || (typeof value[0] === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value[0]) && runListTime(value[0]) !== undefined)) && typeof value[1] === 'string' && value[1].length > 0 && typeof value[2] === 'string') return value as Cursor;
  } catch { /* invalid */ }
  return undefined;
}

/** Validate calendar and zone, then round the bound UP to PostgreSQL's microsecond grid.
 * Both >= after and < before require the ceiling, including sub-microsecond bounds. */
function runListTime(raw: string, ceiling = true): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!m || m[0] !== raw) return undefined;
  const [, year, month, day, hour, minute, second, fraction = '', zone] = m;
  const y = Number(year), mo = Number(month), d = Number(day);
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (mo < 1 || mo > 12 || d < 1 || d > days[mo - 1]! || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 60) return undefined;
  const offset = zone!.toUpperCase() === 'Z' ? 0 : (zone![0] === '-' ? -1 : 1) * (Number(zone!.slice(1, 3)) * 60 + Number(zone!.slice(4)));
  if (zone!.length > 1 && (Number(zone!.slice(1, 3)) > 23 || Number(zone!.slice(4)) > 59)) return undefined;
  const base = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second === '60' ? '59' : second}Z`) - offset * 60000 + (second === '60' ? 1000 : 0);
  if (!ceiling) return new Date(base).toISOString().replace(/\.000Z$/, `.${fraction.replace(/0+$/, '').padEnd(6, '0')}Z`);
  const micros = Number(fraction.slice(0, 6).padEnd(6, '0')) + (/[1-9]/.test(fraction.slice(6)) ? 1 : 0);
  return new Date(base + Math.floor(micros / 1000000) * 1000).toISOString().replace(/\.000Z$/, `.${String(micros % 1000000).padStart(6, '0')}Z`);
}
function compareTimes(a: string, b: string): number {
  const seconds = (value: string) => Date.parse(value.replace(/\.\d+Z$/, 'Z'));
  const delta = seconds(a) - seconds(b);
  if (delta) return delta;
  const af = a.split('.')[1]!.slice(0, -1), bf = b.split('.')[1]!.slice(0, -1);
  const width = Math.max(af.length, bf.length);
  return af.padEnd(width, '0').localeCompare(bf.padEnd(width, '0'));
}
function postgresTime(value: string): string {
  const m = /^([+-]?\d+)-(.*)$/.exec(value)!;
  const year = Number(m[1]);
  return year <= 0 ? `${String(1 - year).padStart(4, '0')}-${m[2]} BC` : `${String(year).padStart(4, '0')}-${m[2]}`;
}
/** Newest first by database creation time, then run id. The cursor is a keyset, so it is stable while runs are added. */
export async function listRuns(pool: pg.Pool, scope: VerifiedScope, query: { status?: string | string[]; flowRef?: string; limit?: string; cursor?: string; startedAfter?: string; startedBefore?: string }): Promise<
  { status: 200; body: { runs: RunSummary[]; nextCursor?: string } } | BadRequest> {
  const limit = integer(query.limit, 1, MAX_LIST_LIMIT, 50);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const statuses = query.status === undefined ? [] : Array.isArray(query.status) ? query.status : [query.status];
  const after = query.startedAfter === undefined ? undefined : runListTime(query.startedAfter, false);
  const before = query.startedBefore === undefined ? undefined : runListTime(query.startedBefore, false);
  if (limit === undefined || (query.cursor !== undefined && !cursor) || statuses.length > 7 || statuses.some(s => !STATUS_FILTERS.includes(s)) ||
    (query.flowRef !== undefined && !query.flowRef) || (query.startedAfter !== undefined && !after) || (query.startedBefore !== undefined && !before) ||
    (after !== undefined && before !== undefined && compareTimes(after, before) >= 0)) return badRequest;
  const filters = JSON.stringify([scope.tenantId, scope.workspaceId, query.flowRef ?? null, [...new Set(statuses)].sort(), after ?? null, before ?? null]);
  if (cursor && cursor[2] !== filters) return badRequest;
  const params: unknown[] = [scope.tenantId, scope.workspaceId];
  const where: string[] = [];
  const add = (value: unknown) => `$${params.push(value)}`;
  const flow = query.flowRef === undefined ? undefined : add(query.flowRef);
  // Expand terminal before branching: each run has exactly one elementary state.
  const states = [...new Set(statuses.flatMap(status => status === 'terminal'
    ? ['succeeded', 'failed', 'cancelled', 'terminated'] : [status]))];
  const stateBranches = states.length ? states.map(state => [`r.list_state=${add(state)}`]) : [[]];
  if (after) where.push(`r.created_at>=${add(postgresTime(runListTime(query.startedAfter!)!))}::timestamptz`);
  if (before) where.push(`r.created_at<${add(postgresTime(runListTime(query.startedBefore!)!))}::timestamptz`);
  // Disjoint branches keep flow equality and deep keysets in index conditions.
  // Legacy runs still resolve their flow from the first pinned plan, as before.
  const timeBranches: string[][] = [[]];
  if (cursor) {
    const id = add(cursor[1]);
    if (cursor[0] === null) timeBranches[0] = ['r.created_at IS NULL', `r.id < ${id}::text`];
    else {
      timeBranches[0] = [`(r.created_at, r.id) < (${add(cursor[0])}::timestamptz, ${id}::text)`];
      if (!after && !before) timeBranches.push(['r.created_at IS NULL']);
    }
  }
  const flowBranches = flow === undefined ? [[]] : [[`r.flow_ref=${flow}`], ['r.flow_ref IS NULL', `p.flow_id=${flow}`]];
  const pageLimit = add(limit + 1);
  const branches = stateBranches.flatMap(stateWhere => flowBranches.flatMap(flowWhere => timeBranches.map(timeWhere =>
    `(SELECT r.id, r.state, COALESCE(r.flow_ref,p.flow_id) AS flow, COALESCE(r.definition_version,p.definition_version) AS version,
       to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created, r.created_at, r.finished_at, r.rerun_of
     FROM runs r LEFT JOIN LATERAL (SELECT flow_id,definition_version FROM pinned_plans p WHERE (p.tenant_id,p.workspace_id,p.hash)=(r.tenant_id,r.workspace_id,r.plan_hash) ORDER BY flow_id LIMIT 1) p ON true
     WHERE r.tenant_id=$1 AND r.workspace_id=$2 ${[...where, ...stateWhere, ...flowWhere, ...timeWhere].map(w => 'AND ' + w).join(' ')}
     ORDER BY r.created_at DESC NULLS LAST, r.id DESC LIMIT ${pageLimit})`)));
  const rows = await transaction(pool, scope, async client => (await client.query<{ id: string; state: RunView; flow: string | null; version: string | null; created: string | null; created_at: Date | null; finished_at: Date | null; rerun_of: string | null }>(
    `SELECT * FROM (${branches.join(' UNION ALL ')}) listed
     ORDER BY created_at DESC NULLS LAST, id DESC LIMIT ${pageLimit}`, params)).rows);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { status: 200, body: {
    runs: page.map(r => ({ runId: r.id, ...(r.flow ? { flowRef: r.flow } : {}), ...(r.version ? { definitionVersion: r.version } : {}),
      status: r.state.executionStatus, outcome: r.state.terminalOutcome, ...(r.created_at ? { startedAt: iso(r.created_at)! } : {}),
      ...(r.finished_at ? { finishedAt: iso(r.finished_at)! } : {}), ...(r.rerun_of ? { rerunOf: r.rerun_of } : {}) })),
    ...(rows.length > limit && last ? { nextCursor: encodeCursor([last.created, last.id, filters]) } : {}) } };
}

export interface ChildLink { runId: string; index?: number }
export interface ParentLink { runId: string; nodeId: string; index?: number }
export interface NodeView { message?: string; key?: string; remindersSent?: number; nextReminderAt?: string; children?: ChildLink[]; nodeId: string; status: NodeStatus; attempt?: number; startedAt?: string; endedAt?: string; decision?: unknown; output?: unknown; truncated?: true; reused?: boolean; error?: unknown }
export async function getRunNodes(pool: pg.Pool, scope: VerifiedScope, runId: string, query: Record<string,string> = {}): Promise<
  { status: 200; body: { runId: string; parent?: ParentLink; nodes: NodeView[] } } | NotFound | BadRequest> {
  if (query.include !== undefined && query.include !== 'data') return badRequest;
  return readSnapshot(pool, scope, async client => {
    const run = (await client.query<{ state: RunView; interpreter_version: string; plan_hash: string; parent_id: string | null; parent_node_id: string | null; parent_item_index: number | null }>('SELECT state,interpreter_version,plan_hash,parent_id,parent_node_id,parent_item_index FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId, scope.workspaceId, runId])).rows[0];
    if (!run) return notFound;
    const parent: { parent?: ParentLink } = run.parent_id && run.parent_node_id ? { parent: { runId: run.parent_id, nodeId: run.parent_node_id, ...(run.parent_item_index === null ? {} : { index: run.parent_item_index }) } } : {};
    const children = new Map<string, ChildLink[]>();
    for (const child of (await client.query<{ id: string; parent_node_id: string; parent_item_index: number | null }>(
      `SELECT id,parent_node_id,parent_item_index FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND parent_id=$3 AND parent_node_id IS NOT NULL
       ORDER BY parent_item_index, created_at, id`, [scope.tenantId, scope.workspaceId, runId])).rows)
      children.set(child.parent_node_id, [...children.get(child.parent_node_id) ?? [], { runId: child.id, ...(child.parent_item_index === null ? {} : { index: child.parent_item_index }) }]);
    const plan = (await client.query<{ plan: GraphPlan | PinnedPlan }>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3 LIMIT 1', [scope.tenantId, scope.workspaceId, run.plan_hash])).rows[0]?.plan;
    const times = new Map<string, { startedAt?: string; endedAt?: string }>();
    // A node may be activated more than once: status and attempt describe the latest activation, so the times do too.
    // Sequence, not time, orders the events; an end that precedes the latest start belongs to an earlier activation.
    const events = (await client.query<{ node: string; kind: string; sequence: string; at: Date | null }>(
      `SELECT DISTINCT ON (payload->>'nodeId', payload->>'kind') payload->>'nodeId' AS node, payload->>'kind' AS kind, sequence, at FROM run_events
       WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND payload->>'kind' IN ('node.started','node.ended') AND payload->>'nodeId' IS NOT NULL
       ORDER BY payload->>'nodeId', payload->>'kind', sequence DESC`, [scope.tenantId, scope.workspaceId, runId])).rows;
    const startSequence = new Map<string, number>();
    for (const e of events) if (e.kind === 'node.started') {
      startSequence.set(e.node, Number(e.sequence));
      if (e.at) times.set(e.node, { startedAt: iso(e.at)! });
    }
    for (const e of events) if (e.kind === 'node.ended' && e.at && Number(e.sequence) > (startSequence.get(e.node) ?? 0))
      times.set(e.node, { ...times.get(e.node), endedAt: iso(e.at)! });
    const outcome = run.state.terminalOutcome;
    const finished = run.state.executionStatus === 'terminal';
    const unreached: NodeStatus = !finished ? 'pending' : outcome === 'cancelled' || outcome === 'terminated' ? 'cancelled' : 'skipped';
    if (run.interpreter_version === 'beta-graph-v1' && plan && 'graph' in plan) {
      const state = (await client.query<{ state: GraphState }>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [scope.tenantId, scope.workspaceId, runId, graphStateId(runId)])).rows[0]?.state;
      const leased = new Set((await client.query<{ node: string }>(
        `SELECT state->>'graphNodeId' AS node FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND state->>'status'='ready'
         AND (state->'lease'->>'until')::timestamptz>clock_timestamp()`, [scope.tenantId, scope.workspaceId, runId])).rows.map(r => r.node));
      const failing = new Set<string>();
      for (const a of Object.values(state?.activations ?? {})) if (a.mapIndex !== undefined && a.parent === state?.error?.nodeId && a.mapIndex === state.error.index) failing.add(a.id);
      for (let id: string | null | undefined = state?.error?.nodeId; id && Object.hasOwn(state!.activations, id) && !failing.has(id); id = state!.activations[id]!.parent) failing.add(id);
      const items = Object.values(state?.continuation ? state.activations : {}).flatMap(a => {
        if (a.mapIndex === undefined) return [];
        const map = plan.graph.nodes.find(n => n.id === a.parent);
        return map?.type === 'map' ? [{ ...map.body, id: a.id }] : [];
      });
      return { status: 200, body: { runId, ...parent, nodes: [...plan.graph.nodes, ...items, ...(plan.graph.onFailure ? [plan.graph.onFailure] : [])].map((node): NodeView => {
        const activation = state && Object.hasOwn(state.activations, node.id) ? state.activations[node.id] : undefined;
        let status: NodeStatus;
        if (!activation) status = unreached;
        else if (activation.done) status = !activation.aborted ? (activation.error === undefined ? 'done' : 'failed') : failing.has(node.id) || activation.error !== undefined ? 'failed' : 'cancelled';
        else if (activation.phase === 'message' || activation.phase === 'approval' || activation.phase === 'wait' || activation.phase === 'retry' || activation.phase === 'subflow') status = 'waiting';
        else if (activation.phase === 'task') status = leased.has(node.id) ? 'running' : 'ready';
        else status = 'running';
        const error = activation?.error ?? (state?.error && (state.error.nodeId === node.id || (activation?.mapIndex !== undefined && activation.parent === state.error.nodeId && activation.mapIndex === state.error.index)) ? state.error : undefined);
        const decision = node.type === 'approval' && activation?.done && !activation.aborted && activation.error === undefined && activation.output ? {...activation.output as Record<string,unknown>} : undefined;
        if (decision && query.include !== 'data') { delete decision.comment; delete decision.values; }
        const output = query.include === 'data' && activation?.output !== undefined && (node.id === plan.graph.onFailure?.id || (activation.done && !activation.aborted && activation.error === undefined)) ? cut(activation.output) : undefined;
        return { nodeId: node.id, status, ...(activation?.message ? activation.message : {}), ...(activation?.notices ? {remindersSent:activation.notices.remindersSent,...(!activation.done && !finished && !activation.notices.closed && activation.notices.nextReminderAt !== undefined ? {nextReminderAt:new Date(activation.notices.nextReminderAt).toISOString()} : {})} : {}), ...(activation?.reused ? { reused: true } : {}), ...(error !== undefined ? { error } : {}), ...(children.has(node.id) ? { children: children.get(node.id)! } : {}), ...(decision ? {decision} : {}), ...(activation?.attempt !== undefined ? { attempt: activation.attempt } : {}), ...(output ? { output: output.value, ...(output.truncated ? { truncated: true as const } : {}) } : {}), ...times.get(node.id) };
      }).concat(state?.continuation ? completedMapItems(plan, state).filter(item => state.reusedMapItems?.includes(item.id)).map(item => {
        const output = query.include === 'data' ? cut(item.output) : undefined;
        return {
        nodeId: item.id, status: 'done' as const,
        ...(state.reusedMapItems?.includes(item.id) ? { reused: true } : {}),
        ...(output ? { output: output.value, ...(output.truncated ? { truncated: true as const } : {}) } : {}), ...times.get(item.id),
      }; }) : []) } };
    }
    // Alpha sequence: operation ids are the nodes.
    const operations = plan && 'nodes' in plan ? plan.nodes.map(n => n.operationId) : [];
    const done = new Map((await client.query<{ op: string; kind: string; status: string }>(
      `SELECT payload->>'operationId' AS op, payload->>'kind' AS kind, payload->>'status' AS status FROM run_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
       AND payload->>'kind' IN ('task.completed','task.failed') AND payload->>'operationId' IS NOT NULL`, [scope.tenantId, scope.workspaceId, runId])).rows.map(r => [r.op, r.kind === 'task.completed' ? 'done' : 'failed'] as const));
    const ready = new Map((await client.query<{ op: string; state: Occurrence }>(
      `SELECT t.operation_id AS op, n.state FROM tasks t JOIN node_occurrences n ON (n.tenant_id,n.workspace_id,n.id)=(t.tenant_id,t.workspace_id,t.id)
       WHERE t.tenant_id=$1 AND t.workspace_id=$2 AND t.run_id=$3`, [scope.tenantId, scope.workspaceId, runId])).rows.map(r => [r.op, r.state] as const));
    return { status: 200, body: { runId, ...parent, nodes: operations.map((nodeId): NodeView => {
      const occurrence = ready.get(nodeId);
      const status: NodeStatus = done.get(nodeId) ?? (occurrence?.status === 'ready' ? (finished ? (outcome === 'cancelled' ? 'cancelled' : 'failed') : occurrence.lease ? 'running' : 'ready') : unreached);
      return { nodeId, status };
    }) } };
  });
}

export type CancelResult = { status: 200 | 409; body: Record<string, unknown> } | NotFound;
/** Terminal cancel under the run row lock. Work already handed out is not undone; its late completion is stale. */
export async function cancelRun(pool: pg.Pool, scope: VerifiedScope, runId: string, request: { idempotencyKey: string; reason?: string }): Promise<CancelResult> {
  return transaction(pool, scope, async (client): Promise<CancelResult> => {
    const key = [scope.tenantId, scope.workspaceId, runId];
    const run = (await client.query<{ revision: string; state: RunView; interpreter_version: string }>('SELECT revision,state,interpreter_version FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE', key)).rows[0];
    if (!run) return notFound;
    const replay = (await client.query<{ status: number; response: Record<string, unknown> }>('SELECT status,response FROM run_control_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND action=$4 AND key=$5', [...key, 'cancel', request.idempotencyKey])).rows[0];
    if (replay) return { status: replay.status as 200 | 409, body: replay.response };
    const remember = async (status: 200 | 409, body: Record<string, unknown>): Promise<CancelResult> => {
      await client.query('INSERT INTO run_control_idempotency (tenant_id,workspace_id,run_id,action,key,status,response) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...key, 'cancel', request.idempotencyKey, status, JSON.stringify(body)]);
      return { status, body };
    };
    if (run.state.executionStatus === 'terminal') return remember(409, { reason: 'already_terminal', runId, executionStatus: 'terminal', terminalOutcome: run.state.terminalOutcome });
    const terminalOutcome = await cancelLocked(client, scope, runId, run, request.reason);
    return remember(200, { runId, executionStatus: 'terminal', terminalOutcome });
  });
}

export interface RerunRequest { idempotencyKey: string; from?: 'failed'; repeatUnknown?: boolean }
export type RerunResult = { status: 200 | 201; body: { runId: string; acceptance: 'accepted'; rerunOf: string; resumedFrom?: string[] } }
  | { status: 409; body: { reason: 'rerun_unavailable' | 'run_not_failed' | 'child_run' | 'state_unavailable' | 'start_request_unavailable' | 'unsupported_plan' | 'outcome_unknown' | 'idempotency_conflict'; stepIds?: string[] } } | { status: 422; body: Record<string, unknown> } | NotFound;
/** New run of the same pinned plan with the same input, labels and attributes. Authority is the caller's present scope. */
export async function rerunRun(pool: pg.Pool, scope: VerifiedScope, runId: string, request: RerunRequest): Promise<RerunResult> {
  return transaction(pool, scope, async (client): Promise<RerunResult> => {
    const key = [scope.tenantId, scope.workspaceId, runId];
    // The source run's row lock serializes concurrent reruns that use the same key.
    const run = (await client.query<{ request: StartRunRequest | null; fallback: StartRunRequest | null; state: RunView; parent_id: string | null; interpreter_version: string; plan_hash: string }>(
      `SELECT r.request,r.state,r.parent_id,r.interpreter_version,r.plan_hash, (SELECT s.request FROM start_idempotency s WHERE (s.tenant_id,s.workspace_id,s.run_id)=(r.tenant_id,r.workspace_id,r.id)) AS fallback
       FROM runs r WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND r.id=$3 FOR UPDATE OF r`, key)).rows[0];
    if (!run) return notFound;
    const options = { ...(request.from ? { from: request.from } : {}), ...(request.from && request.repeatUnknown ? { repeatUnknown: true } : {}) };
    const replay = (await client.query<{ response: { runId: string; acceptance: 'accepted'; rerunOf: string } }>('SELECT response FROM run_control_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND action=$4 AND key=$5', [...key, 'rerun', request.idempotencyKey])).rows[0];
    if (replay) {
      const saved = replay.response as typeof replay.response & { options?: { from?: 'failed'; repeatUnknown?: boolean } };
      if (saved.options?.from !== options.from || !!saved.options?.repeatUnknown !== !!options.repeatUnknown) return { status: 409, body: { reason: 'idempotency_conflict' } };
      const { options: _, ...body } = saved;
      return { status: 200, body };
    }
    let resume: Continuation | undefined;
    if (request.from === 'failed') {
      if (run.state.executionStatus !== 'terminal' || run.state.terminalOutcome !== 'failed') return { status: 409, body: { reason: 'run_not_failed' } };
      if (run.parent_id) return { status: 409, body: { reason: 'child_run' } };
      const plan = (await client.query<{ plan: GraphPlan }>('SELECT plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND hash=$3 AND interpreter_version=$4 LIMIT 1', [scope.tenantId, scope.workspaceId, run.plan_hash, 'beta-graph-v1'])).rows[0]?.plan;
      if (run.interpreter_version !== 'beta-graph-v1' || !plan || !('graph' in plan)) return { status: 409, body: { reason: 'unsupported_plan' } };
      const state = (await client.query<{ state: GraphState }>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, graphStateId(runId)])).rows[0]?.state;
      if (!state || !(resume = continuation(plan, state))) return { status: 409, body: { reason: 'state_unavailable' } };
      // Descendants are engine-owned lineage, never references supplied in input.
      // Lock them before inspecting their task outcomes, so a late completion cannot
      // race the decision to repeat a child from its beginning.
      const descendants = (await client.query<{ id: string }>(`WITH RECURSIVE tree AS (
        SELECT id FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND parent_id=$3 AND parent_operation_id=ANY($4::text[])
        UNION ALL SELECT r.id FROM runs r JOIN tree t ON r.parent_id=t.id WHERE r.tenant_id=$1 AND r.workspace_id=$2
      ) SELECT r.id FROM runs r JOIN tree t ON r.id=t.id WHERE r.tenant_id=$1 AND r.workspace_id=$2 ORDER BY r.id FOR UPDATE OF r`, [...key, resume.resumedFrom.map(id => state.activations[id]?.phase === 'subflow' ? state.activations[id]?.operationId : undefined).filter(Boolean)])).rows;
      const unknown = new Set<string>();
      const states = (await client.query<{ run_id: string; state: GraphState }>(`SELECT run_id,state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=ANY($3::text[]) AND state ? 'activations'`, [scope.tenantId, scope.workspaceId, [runId, ...descendants.map(d => d.id)]])).rows;
      for (const row of states) for (const a of Object.values(row.state.activations)) {
        if (row.run_id === runId && !resume.resumedFrom.includes(a.id)) continue;
        const error = a.error ?? ((row.state.error?.nodeId === a.id || (row.state.error?.nodeId === a.parent && row.state.error?.index === a.mapIndex)) ? row.state.error : undefined);
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (['AMBIGUOUS_INVOKE', 'LEASE_EXPIRED', 'TASK_TIMEOUT'].includes(String(code))) unknown.add(a.id);
        // node.started is already a begun step, even if a worker never recorded
        // begin-invoke. A cut-off leaf has no result; a retry wait, by contrast,
        // follows a known failed attempt. Containers and unvisited branches have
        // no operation and are not external outcomes of their own. Message waits
        // only receive data and have no external effect to repeat.
        if (a.aborted && a.operationId && a.phase !== 'retry' && a.phase !== 'message' && !error) unknown.add(a.id);
      }
      const tasks = (await client.query<{ run_id: string; operation_id: string; state: Occurrence }>(`SELECT n.run_id,COALESCE(t.operation_id,n.id) AS operation_id,n.state
        FROM node_occurrences n LEFT JOIN tasks t ON (t.tenant_id,t.workspace_id,t.run_id,t.id)=(n.tenant_id,n.workspace_id,n.run_id,n.id)
        WHERE n.tenant_id=$1 AND n.workspace_id=$2 AND n.run_id=ANY($3::text[])
        AND (n.state->>'status'='ready' OR n.state->'result'->'error'->>'code' IN ('AMBIGUOUS_INVOKE','LEASE_EXPIRED','TASK_TIMEOUT'))`, [scope.tenantId, scope.workspaceId, [runId, ...descendants.map(d => d.id)]])).rows;
      for (const task of tasks) {
        // Alpha child occurrences have no graph node id. They still represent
        // effects that a restarted child would repeat from its beginning.
        if (task.run_id !== runId) unknown.add(task.state.graphNodeId ?? task.operation_id);
        else if (task.state.graphNodeId && resume.resumedFrom.includes(task.state.graphNodeId)) unknown.add(task.state.graphNodeId);
      }
      if (unknown.size && !request.repeatUnknown) return { status: 409, body: { reason: 'outcome_unknown', stepIds: [...unknown].sort() } };
    }
    const original = run.request ?? run.fallback;
    if (!original) return { status: 409, body: { reason: request.from ? 'start_request_unavailable' : 'rerun_unavailable' } };
    if (request.from && original.compiledPlanHash !== run.plan_hash) return { status: 409, body: { reason: 'unsupported_plan' } };
    const started = await createRun(pool, scope, { ...original, idempotencyKey: request.idempotencyKey }, runId, client, undefined, resume);
    if (request.from && started.status !== 201 && started.status !== 200) return { status: 409, body: { reason: 'unsupported_plan' } };
    if (started.status !== 201 && started.status !== 200) return started.status === 422 ? { status: 422, body: started.body } : { status: 409, body: { reason: 'rerun_unavailable' } };
    const body = { runId: started.body.runId, acceptance: 'accepted' as const, rerunOf: runId, ...(resume ? { resumedFrom: resume.resumedFrom } : {}) };
    await client.query('INSERT INTO run_control_idempotency (tenant_id,workspace_id,run_id,action,key,status,response) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...key, 'rerun', request.idempotencyKey, 201, JSON.stringify({ ...body, ...(Object.keys(options).length ? { options } : {}) })]);
    return { status: 201, body };
  });
}
