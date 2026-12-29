import type pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { readSnapshot, transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';
import { graphStateId, saveGraph } from '../graph/persistence.js';
import type { GraphPlan, GraphState } from '../graph/types.js';
import { createRun, type PinnedPlan, type RunView, type StartRunRequest } from './index.js';
import type { Occurrence } from './completion.js';

/** Closed list of event kinds returned by the events route. Anything else is reported as `unknown`. */
export const EVENT_KINDS = ['node.waiting', 'node.decided', 'run.started', 'run.cancelled', 'node.started', 'node.ended', 'task.scheduled', 'task.failed', 'task.retry_scheduled', 'task.completed', 'unknown'] as const;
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
const encodeCursor = (value: [string | null, string]) => Buffer.from(JSON.stringify(value)).toString('base64url');
function decodeCursor(raw: string): [string | null, string] | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && (value[0] === null || (typeof value[0] === 'string' && !Number.isNaN(Date.parse(value[0])))) && typeof value[1] === 'string') return value as [string | null, string];
  } catch { /* invalid */ }
  return undefined;
}
/** Newest first by database creation time, then run id. The cursor is a keyset, so it is stable while runs are added. */
export async function listRuns(pool: pg.Pool, scope: VerifiedScope, query: Record<string, string>): Promise<
  { status: 200; body: { runs: RunSummary[]; nextCursor?: string } } | BadRequest> {
  const limit = integer(query.limit, 1, MAX_LIST_LIMIT, 50);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (limit === undefined || (query.cursor !== undefined && !cursor) || (query.status !== undefined && !STATUS_FILTERS.includes(query.status)) || (query.flowRef !== undefined && !query.flowRef)) return badRequest;
  const outcome = query.status && !['pending', 'running', 'waiting', 'terminal'].includes(query.status);
  const params: unknown[] = [scope.tenantId, scope.workspaceId];
  const where: string[] = [];
  const add = (value: unknown) => `$${params.push(value)}`;
  if (query.flowRef !== undefined) where.push(`COALESCE(r.flow_ref,p.flow_id)=${add(query.flowRef)}`);
  if (query.status) where.push(outcome ? `r.state->>'terminalOutcome'=${add(query.status)}` : `r.state->>'executionStatus'=${add(query.status)}`);
  if (cursor) where.push(`(COALESCE(r.created_at,'-infinity'::timestamptz), r.id) < (COALESCE(${add(cursor[0])}::timestamptz,'-infinity'::timestamptz), ${add(cursor[1])}::text)`);
  const rows = await transaction(pool, scope, async client => (await client.query<{ id: string; state: RunView; flow: string | null; version: string | null; created: string | null; created_at: Date | null; finished_at: Date | null; rerun_of: string | null }>(
    `SELECT r.id, r.state, COALESCE(r.flow_ref,p.flow_id) AS flow, COALESCE(r.definition_version,p.definition_version) AS version,
       to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created, r.created_at, r.finished_at, r.rerun_of
     FROM runs r LEFT JOIN LATERAL (SELECT flow_id,definition_version FROM pinned_plans p WHERE (p.tenant_id,p.workspace_id,p.hash)=(r.tenant_id,r.workspace_id,r.plan_hash) ORDER BY flow_id LIMIT 1) p ON true
     WHERE r.tenant_id=$1 AND r.workspace_id=$2 ${where.map(w => 'AND ' + w).join(' ')}
     ORDER BY COALESCE(r.created_at,'-infinity'::timestamptz) DESC, r.id DESC LIMIT ${add(limit + 1)}`, params)).rows);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { status: 200, body: {
    runs: page.map(r => ({ runId: r.id, ...(r.flow ? { flowRef: r.flow } : {}), ...(r.version ? { definitionVersion: r.version } : {}),
      status: r.state.executionStatus, outcome: r.state.terminalOutcome, ...(r.created_at ? { startedAt: iso(r.created_at)! } : {}),
      ...(r.finished_at ? { finishedAt: iso(r.finished_at)! } : {}), ...(r.rerun_of ? { rerunOf: r.rerun_of } : {}) })),
    ...(rows.length > limit && last ? { nextCursor: encodeCursor([last.created, last.id]) } : {}) } };
}

export interface NodeView { nodeId: string; status: NodeStatus; attempt?: number; startedAt?: string; endedAt?: string; decision?: unknown; output?: unknown }
export async function getRunNodes(pool: pg.Pool, scope: VerifiedScope, runId: string, query: Record<string,string> = {}): Promise<
  { status: 200; body: { runId: string; nodes: NodeView[] } } | NotFound | BadRequest> {
  if (query.include !== undefined && query.include !== 'data') return badRequest;
  return readSnapshot(pool, scope, async client => {
    const run = (await client.query<{ state: RunView; interpreter_version: string; plan_hash: string }>('SELECT state,interpreter_version,plan_hash FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId, scope.workspaceId, runId])).rows[0];
    if (!run) return notFound;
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
      for (let id: string | null | undefined = state?.error?.nodeId; id && Object.hasOwn(state!.activations, id) && !failing.has(id); id = state!.activations[id]!.parent) failing.add(id);
      return { status: 200, body: { runId, nodes: [...plan.graph.nodes, ...(plan.graph.onFailure ? [plan.graph.onFailure] : [])].map((node): NodeView => {
        const activation = state && Object.hasOwn(state.activations, node.id) ? state.activations[node.id] : undefined;
        let status: NodeStatus;
        if (!activation) status = unreached;
        else if (activation.done) status = !activation.aborted ? 'done' : failing.has(node.id) || activation.error !== undefined ? 'failed' : 'cancelled';
        else if (activation.phase === 'approval' || activation.phase === 'wait' || activation.phase === 'retry') status = 'waiting';
        else if (activation.phase === 'task') status = leased.has(node.id) ? 'running' : 'ready';
        else status = 'running';
        const decision = node.type === 'approval' && activation?.done && !activation.aborted && activation.output ? {...activation.output as Record<string,unknown>} : undefined;
        if (decision && query.include !== 'data') delete decision.comment;
        return { nodeId: node.id, status, ...(decision ? {decision} : {}), ...(activation?.attempt !== undefined ? { attempt: activation.attempt } : {}), ...(query.include === 'data' && node.id === plan.graph.onFailure?.id && activation?.output !== undefined ? {output:activation.output} : {}), ...times.get(node.id) };
      }) } };
    }
    // Alpha sequence: operation ids are the nodes.
    const operations = plan && 'nodes' in plan ? plan.nodes.map(n => n.operationId) : [];
    const done = new Map((await client.query<{ op: string; kind: string; status: string }>(
      `SELECT payload->>'operationId' AS op, payload->>'kind' AS kind, payload->>'status' AS status FROM run_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
       AND payload->>'kind' IN ('task.completed','task.failed') AND payload->>'operationId' IS NOT NULL`, [scope.tenantId, scope.workspaceId, runId])).rows.map(r => [r.op, r.kind === 'task.completed' ? 'done' : 'failed'] as const));
    const ready = new Map((await client.query<{ op: string; state: Occurrence }>(
      `SELECT t.operation_id AS op, n.state FROM tasks t JOIN node_occurrences n ON (n.tenant_id,n.workspace_id,n.id)=(t.tenant_id,t.workspace_id,t.id)
       WHERE t.tenant_id=$1 AND t.workspace_id=$2 AND t.run_id=$3`, [scope.tenantId, scope.workspaceId, runId])).rows.map(r => [r.op, r.state] as const));
    return { status: 200, body: { runId, nodes: operations.map((nodeId): NodeView => {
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
    const state: RunView = { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'cancelled' };
    const events: unknown[] = [];
    if (run.interpreter_version === 'beta-graph-v1') {
      const graph = (await client.query<{ state: GraphState }>('SELECT state FROM node_occurrences WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND id=$4', [...key, graphStateId(runId)])).rows[0]?.state;
      if (graph) {
        for (const activation of Object.values(graph.activations)) if (!activation.done) { activation.done = true; activation.aborted = true; events.push({ kind: 'node.ended', nodeId: activation.id, outcome: 'cancelled' }); }
        graph.status = graph.failureStarted ? 'failed' : 'cancelled';
        if (graph.failureStarted) { state.terminalOutcome = 'failed'; state.error = graph.originalError; }
        await saveGraph(client, scope, runId, graph);
      }
    }
    events.push({ kind: 'run.cancelled', ...(request.reason === undefined ? {} : { reason: request.reason }) });
    await applyTransition(client, scope, { runId, expectedRevision: BigInt(run.revision), state, events, tasks: [], timers: [], outbox: [], audit: [] }, { async append() {} });
    // Nothing more is handed out and no timer may fire for this run.
    await client.query('DELETE FROM timers WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3', key);
    return remember(200, { runId, executionStatus: 'terminal', terminalOutcome: state.terminalOutcome });
  });
}

export type RerunResult = { status: 200 | 201; body: { runId: string; acceptance: 'accepted'; rerunOf: string } }
  | { status: 409; body: { reason: 'rerun_unavailable' } } | { status: 422; body: Record<string, unknown> } | NotFound;
/** New run of the same pinned plan with the same input, labels and attributes. Authority is the caller's present scope. */
export async function rerunRun(pool: pg.Pool, scope: VerifiedScope, runId: string, request: { idempotencyKey: string }): Promise<RerunResult> {
  return transaction(pool, scope, async (client): Promise<RerunResult> => {
    const key = [scope.tenantId, scope.workspaceId, runId];
    // The source run's row lock serializes concurrent reruns that use the same key.
    const run = (await client.query<{ request: StartRunRequest | null; fallback: StartRunRequest | null }>(
      `SELECT r.request, (SELECT s.request FROM start_idempotency s WHERE (s.tenant_id,s.workspace_id,s.run_id)=(r.tenant_id,r.workspace_id,r.id)) AS fallback
       FROM runs r WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND r.id=$3 FOR UPDATE OF r`, key)).rows[0];
    if (!run) return notFound;
    const replay = (await client.query<{ response: { runId: string; acceptance: 'accepted'; rerunOf: string } }>('SELECT response FROM run_control_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND action=$4 AND key=$5', [...key, 'rerun', request.idempotencyKey])).rows[0];
    if (replay) return { status: 200, body: replay.response };
    const original = run.request ?? run.fallback;
    if (!original) return { status: 409, body: { reason: 'rerun_unavailable' } };
    const started = await createRun(pool, scope, { ...original, idempotencyKey: request.idempotencyKey }, runId, client);
    if (started.status !== 201 && started.status !== 200) return started.status === 422 ? { status: 422, body: started.body } : { status: 409, body: { reason: 'rerun_unavailable' } };
    const body = { runId: started.body.runId, acceptance: 'accepted' as const, rerunOf: runId };
    await client.query('INSERT INTO run_control_idempotency (tenant_id,workspace_id,run_id,action,key,status,response) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...key, 'rerun', request.idempotencyKey, 201, JSON.stringify(body)]);
    return { status: 201, body };
  });
}
