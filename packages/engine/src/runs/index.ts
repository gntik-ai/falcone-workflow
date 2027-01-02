import { engineMetrics } from '../metrics/registry.js';
export { decideNode } from './decision.js';
import { prepareGraphWorker, type GraphWorker } from '../graph/host.js';
import { mapItemId } from '../graph/map-items.js';
import type { Continuation } from '../graph/resume.js';
import { runInput } from '../graph/validate.js';
import type { GraphPlan } from '../graph/types.js';
import { databaseNow, graphTasks, graphTimers, graphView, saveGraph } from '../graph/persistence.js';
import { compileDefinition, canonical, digest, type Publication } from '../definitions/index.js';
import { randomUUID, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';

export interface StartRunRequest {
  idempotencyKey: string; flowRef: string; definitionVersion: string; compiledPlanHash: string;
  startBefore?: string;
  input?: Record<string, unknown>;
  labels?: Record<string, string>;
  attributes?: Record<string, { type: 'string' | 'number' | 'boolean' | 'datetime'; value: string | number | boolean }>;
}
/** Published, trusted interpreter data for the alpha task sequence. */
export interface PlanNode {
  operationId: string; dependencies: string[];
  type?: 'functions.invoke'; target?: string;
  input?: { kind: 'literal'; value: unknown } | { kind: 'previous_output' };
}
export interface PinnedPlan { nodes: PlanNode[] }
export interface RunView {
  runId: string; acceptance: 'accepted';
  executionStatus: 'pending' | 'running' | 'waiting' | 'terminal';
  terminalOutcome: 'none' | 'succeeded' | 'failed' | 'cancelled' | 'terminated';
  output?: unknown;
  error?: unknown;
  rerunOf?: string;
  resumedFrom?: string[];
}
export type StartResult = { status: 200 | 201; body: { runId: string; acceptance: 'accepted' } }
  | { status: 400; body: { reason: 'invalid_request' } }
  | { status: 409; body: { reason: 'idempotency_conflict' } }
  | { status: 422; body: { reason: 'unknown_plan' | 'unsupported_version' | 'invalid_input' | 'start_expired'; field?: string } };

export async function startRun(pool: pg.Pool, scope: VerifiedScope, input: StartRunRequest): Promise<StartResult> {
  const started = performance.now();
  const observe = (outcome: 'success' | 'failure') => {
    try { engineMetrics.observeStart(outcome, (performance.now() - started) / 1000); }
    catch { /* An observation cannot change a start acknowledgement. */ }
  };
  try {
    const result = await createRun(pool, scope, input);
    observe(result.status < 300 ? 'success' : 'failure');
    return result;
  } catch (error) {
    observe('failure');
    throw error;
  }
}

/** Engine-only lineage of a sub-flow child; never built from request or workflow data. */
export interface ChildRun {
  parentRunId: string; rootRunId: string; operationId: string; nodeId: string; index?: number;
  /** The parent's warmed worker: acquiring a second one inside its transition could exhaust the pool. */
  worker: GraphWorker;
}
/** Shared by start, rerun and sub-flow children. Only an external start has a start idempotency record. */
export async function createRun(pool: pg.Pool, scope: VerifiedScope, input: StartRunRequest, rerunOf?: string, inside?: pg.PoolClient, child?: ChildRun, resume?: Continuation): Promise<StartResult> {
  // Copy only contract fields. Scope is exclusively supplied by the authenticated facade.
  const request = JSON.stringify({ idempotencyKey: input.idempotencyKey, flowRef: input.flowRef,
    definitionVersion: input.definitionVersion, compiledPlanHash: input.compiledPlanHash,
    ...(rerunOf || input.startBefore === undefined ? {} : { startBefore: input.startBefore }),
    ...(input.input === undefined ? {} : { input: input.input }),
    ...(input.labels === undefined ? {} : { labels: input.labels }),
    ...(input.attributes === undefined ? {} : { attributes: input.attributes }) });
  input = JSON.parse(request) as StartRunRequest;
  let worker: GraphWorker | undefined = child?.worker;
  const keyed = !rerunOf && !child;
  const link = async (client: pg.PoolClient, runId: string) => {
    if (child) await client.query('UPDATE runs SET root_id=$4,parent_id=$5,parent_operation_id=$6,parent_node_id=$7,parent_item_index=$8 WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3',
      [scope.tenantId, scope.workspaceId, runId, child.rootRunId, child.parentRunId, child.operationId, child.nodeId, child.index ?? null]);
  };
  try {
  const run = (client: pg.PoolClient) => (async (): Promise<StartResult> => {
    // Standalone starts can be replayed after transaction contention. Never reuse
    // the worker lease released by an earlier attempt before saving its graph.
    if (!child) { await worker?.close(); worker = undefined; }
    const key = [scope.tenantId, scope.workspaceId, input.flowRef, input.idempotencyKey];
    // Serialize the entire scoped key before looking up or creating any rows.
    const existing = !keyed ? { rows: [] } : await (async () => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(key)]);
      return client.query<{ run_id: string; same: boolean }>(
        'SELECT run_id, request=$5::jsonb AS same FROM start_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND key=$4', [...key, request]);
    })();
    if (existing.rows[0]) return existing.rows[0].same
      ? { status: 200, body: { runId: existing.rows[0].run_id, acceptance: 'accepted' } }
      : { status: 409, body: { reason: 'idempotency_conflict' } };
    if (input.startBefore !== undefined) {
      // Parse the offset separately: RFC 3339 permits offsets beyond PostgreSQL's zone limit.
      const zone = /([+-])(\d{2}):(\d{2})$/.exec(input.startBefore);
      const offset = zone ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) : 0;
      const civil = input.startBefore.replace(/(?:[Zz]|[+-]\d{2}:\d{2})$/, '');
      // RFC 3339 uses astronomical year zero; PostgreSQL names it 1 BC.
      const local = civil.startsWith('0000-') ? `0001${civil.slice(4)} BC` : civil;
      if ((await client.query<{ expired: boolean }>(
        "SELECT clock_timestamp() >= ($1::timestamp AT TIME ZONE 'UTC') - make_interval(mins => $2) AS expired", [local, offset])).rows[0]!.expired)
        return { status: 422, body: { reason: 'start_expired' } };
    }
    const resolved = await client.query<{ definition_version: string; interpreter_version: string; plan: PinnedPlan | GraphPlan; publication: Publication | null }>(
      'SELECT definition_version, interpreter_version, plan, publication FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND hash=$4',
      [scope.tenantId, scope.workspaceId, input.flowRef, input.compiledPlanHash]);
    const plan = resolved.rows[0];
    if (!plan) return { status: 422, body: { reason: 'unknown_plan' } };
    if (plan.definition_version !== input.definitionVersion) return { status: 422, body: { reason: 'unsupported_version' } };
    if (plan.publication) {
      const p = plan.publication;
      if (p.plan.interpreterVersion === 'beta-graph-v1') {
        const domain = { contractVersion: 'ctr-engine-definition-api/v1', tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: p.flowRef, definitionVersion: p.definitionVersion };
        if (digest({ ...domain, definition: p.definition }) !== p.definitionHash || digest({ ...domain, plan: p.plan }) !== p.compiledPlanHash || p.compiledPlanHash !== input.compiledPlanHash || p.flowRef !== input.flowRef || p.definitionVersion !== plan.definition_version || p.plan.interpreterVersion !== plan.interpreter_version || canonical(p.plan) !== canonical(plan.plan)) throw new Error('Corrupt stored publication');
      } else {
      const expected = compileDefinition({ ...scope, actorSubject: 'engine' }, { flowRef: p.flowRef, definitionVersion: p.definitionVersion, definition: p.definition });
      if (canonical(expected) !== canonical(p) || p.compiledPlanHash !== input.compiledPlanHash || p.flowRef !== input.flowRef || p.definitionVersion !== plan.definition_version || p.plan.interpreterVersion !== plan.interpreter_version || canonical(p.plan) !== canonical(plan.plan)) throw new Error('Corrupt stored publication');
      }
    }
    if (plan.interpreter_version === 'beta-graph-v1' && 'graph' in plan.plan) {
      const checked = runInput(plan.plan.graph, input.input);
      if ('field' in checked) return { status: 422, body: { reason: 'invalid_input', field: checked.field } };
      const runId = randomUUID();
      worker ??= await prepareGraphWorker();
      if (resume && rerunOf) resume.state.continuation = { rerunOf, resumedFrom: resume.resumedFrom };
      const now = await databaseNow(client);
      const result = resume
        ? await worker.transition(plan.plan, resume.state, { kind: 'resume', containers: resume.containers, resumedFrom: resume.resumedFrom, now })
        : await worker.transition(plan.plan, undefined, { kind: 'start', input: checked.input, now });
      const state = graphView(runId, result);
      await client.query('INSERT INTO runs (tenant_id,workspace_id,id,root_id,state,plan_hash,interpreter_version,flow_ref,definition_version,rerun_of,request) VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10)', [scope.tenantId, scope.workspaceId, runId, JSON.stringify(state), input.compiledPlanHash, plan.interpreter_version, input.flowRef, plan.definition_version, rerunOf ?? null, request]);
      if (resume && rerunOf) {
        const reused = [...Object.values(result.state.activations).filter(a => a.reused).map(a => a.id), ...result.state.reusedMapItems ?? []];
        // A caught map may have compacted its results, but its closed item history
        // is still part of the reused error path, including dropped items.
        for (const node of plan.plan.graph.nodes) if (node.type === 'map' && result.state.activations[node.id]?.reused)
          for (let index = 0; index < node.maxItems; index++) reused.push(mapItemId([...plan.plan.graph.nodes, ...(plan.plan.graph.onFailure ? [plan.plan.graph.onFailure] : [])], node.id, index));
        // A restarted activation may also have earlier completed sequence visits.
        // Keep their history up to (but excluding) the last visit's start.
        await client.query(`INSERT INTO run_events (tenant_id,workspace_id,run_id,sequence,payload,at)
          SELECT tenant_id,workspace_id,$4,row_number() OVER (ORDER BY sequence),payload || '{"reused":true}'::jsonb,at
          FROM run_events AS source WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
            AND (payload->>'nodeId'=ANY($5::text[]) OR (
              payload->>'nodeId'=ANY($6::text[]) AND sequence < (
                SELECT max(visit.sequence) FROM run_events AS visit
                WHERE visit.tenant_id=source.tenant_id AND visit.workspace_id=source.workspace_id
                  AND visit.run_id=source.run_id AND visit.payload->>'nodeId'=source.payload->>'nodeId'
                  AND visit.payload->>'kind'='node.started'
              )
            ))`,
          [scope.tenantId, scope.workspaceId, rerunOf, runId, reused, resume.resumedFrom]);
      }
      await link(client, runId);
      await client.query('INSERT INTO execution_authorities (tenant_id,workspace_id,run_id,reference) VALUES ($1,$2,$3,$4)', [scope.tenantId, scope.workspaceId, runId, randomBytes(32).toString('base64url')]);
      if (keyed) await client.query('INSERT INTO start_idempotency (tenant_id,workspace_id,flow_id,key,run_id,request) VALUES ($1,$2,$3,$4,$5,$6)', [...key, runId, request]);
      await worker.close();
      await applyTransition(client, scope, { runId, expectedRevision: 0n, state, events: [{ kind: 'run.started', flowRef: input.flowRef }, ...result.events], tasks: graphTasks(result), timers: graphTimers(result), outbox: [], audit: [] }, { async append() {} });
      await saveGraph(client, scope, runId, result.state);
      return { status: 201, body: { runId, acceptance: 'accepted' } };
    }
    if ('graph' in plan.plan) return { status: 422, body: { reason: 'unsupported_version' } };
    if (input.input !== undefined) return { status: 400, body: { reason: 'invalid_request' } };
    const alphaPlan = plan.plan;
    // Alpha supports a single ordered sequence only. Refuse unsupported graphs.
    if (!alphaPlan.nodes.length || new Set(alphaPlan.nodes.map(n => n.operationId)).size !== alphaPlan.nodes.length ||
      alphaPlan.nodes.some((node, i) => i === 0 ? node.dependencies.length !== 0 :
        node.dependencies.length !== 1 || node.dependencies[0] !== alphaPlan.nodes[i - 1]!.operationId))
      return { status: 422, body: { reason: 'unsupported_version' } };
    const runId = randomUUID();
    const state: RunView = { runId, acceptance: 'accepted', executionStatus: 'pending', terminalOutcome: 'none' };
    await client.query('INSERT INTO runs (tenant_id,workspace_id,id,root_id,state,plan_hash,interpreter_version,flow_ref,definition_version,rerun_of,request) VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10)',
      [scope.tenantId, scope.workspaceId, runId, JSON.stringify(state), input.compiledPlanHash, plan.interpreter_version, input.flowRef, plan.definition_version, rerunOf ?? null, request]);
    await link(client, runId);
    await client.query('INSERT INTO execution_authorities (tenant_id,workspace_id,run_id,reference) VALUES ($1,$2,$3,$4)',
      [scope.tenantId, scope.workspaceId, runId, randomBytes(32).toString('base64url')]);
    if (keyed) await client.query('INSERT INTO start_idempotency (tenant_id,workspace_id,flow_id,key,run_id,request) VALUES ($1,$2,$3,$4,$5,$6)', [...key, runId, request]);
    await applyTransition(client, scope, { runId, expectedRevision: 0n, state,
      events: [{ kind: 'run.started', flowRef: input.flowRef }],
      tasks: alphaPlan.nodes.filter(node => node.dependencies.length === 0).map(node => ({ operationId: node.operationId, occurrence: { status: 'ready', type: node.type, target: node.target, input: node.input?.kind === 'literal' ? node.input.value : null, remaining: alphaPlan.nodes.slice(1) } })),
      timers: [], outbox: [], audit: [{ id: randomUUID(), payload: { kind: 'run.started' } }] },
    { async append(_client, _scope, _runId, records) {
      if (records.length) throw new Error('Run start does not publish outbox records');
    } });
    return { status: 201, body: { runId, acceptance: 'accepted' } };
  })();
  return await (inside ? run(inside) : transaction(pool, scope, run, 'BEGIN', 'start'));
  } finally { if (!child) await worker?.close(); }
}

export async function getRun(pool: pg.Pool, scope: VerifiedScope, runId: string, includeData = true): Promise<
  { status: 200; body: RunView } | { status: 404; body: { reason: 'not_found' } }> {
  return transaction(pool, scope, async client => {
    const result = await client.query<{ state: RunView }>('SELECT state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId, scope.workspaceId, runId]);
    if (!result.rows[0]) return {status:404,body:{reason:'not_found'}};
    const state = result.rows[0].state;
    if (!includeData && Object.hasOwn(state,'output')) {
      // Include earlier run trees: a continuation can reuse a completed sub-flow result.
      // Keep both lateral lookups parameterized (OFFSET 0 prevents flattening):
      // JSON predicates must run only on graph rows in these indexed run trees.
      const messageBearing = (await client.query<{found:boolean}>(`WITH RECURSIVE lineage AS (
        SELECT id,root_id,rerun_of FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3
        UNION
        SELECT r.id,r.root_id,r.rerun_of FROM runs r JOIN lineage l ON r.id=l.rerun_of
        WHERE r.tenant_id=$1 AND r.workspace_id=$2
      ) SELECT EXISTS (
        SELECT 1 FROM lineage l
        CROSS JOIN LATERAL (
          SELECT '[' || to_json(r.id)::text || ',null]' AS graph_id FROM runs r
          WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND r.root_id=l.root_id
          OFFSET 0
        ) tree
        CROSS JOIN LATERAL (
          SELECT n.state FROM node_occurrences n
          WHERE n.tenant_id=$1 AND n.workspace_id=$2
            AND n.id=tree.graph_id
          OFFSET 0
        ) graph
        WHERE graph.state->'activations' @? '$.*.message'
      ) AS found`,[scope.tenantId,scope.workspaceId,runId])).rows[0]!.found;
      // Preserve the pinned RunView shape (successful output is required).
      if (messageBearing) return {status:200,body:{...state,output:null}};
    }
    return {status:200,body:state};
  });
}

export * from './completion.js';
export * from './controls.js';
