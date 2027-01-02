import { checkMessageRequest } from '../runs/message-request.js';
import { postMessage } from '../runs/messages.js';
import { decideNode } from '../runs/decision.js';
import type pg from 'pg';
import { createTaskApi } from '../tasks/api.js';
import type { ClaimOptions } from '../tasks/index.js';
import { getDefinition, publishDefinition, type DefinitionScope } from '../definitions/index.js';
import { cancelRun, getRun, getRunEvents, getRunNodes, listRuns, rerunRun, startRun, type StartRunRequest, type RerunRequest } from '../runs/index.js';

export interface ApiRequest {
  method: string;
  /** Original path, including any query string. Segments are decoded exactly once. */
  path: string;
  /** Parsed JSON. The HTTP host must reject duplicate object keys before dispatch. */
  body?: unknown;
  /** Aborted when the engine stops or the caller disconnects; only waiting reads observe it. */
  signal?: AbortSignal;
}
export interface ApiResponse { status: number; body: unknown; headers?: Record<string,string> }
export type ContractValidator = (contract: 'definition' | 'run', schema: string, value: unknown) => boolean;
/**
 * Internal v1 transport handler. The host supplies administrator-approved service
 * authentication and the immutable contract validators. Neither headers nor JSON
 * establish scope here. No default identity or production authentication stub.
 */
export function createEngineApi<Context>(pool: pg.Pool, options: {
  authenticate(context: Context): Promise<DefinitionScope | undefined>;
  valid: ContractValidator;
  tasks?: ClaimOptions & {
    /** Verify signed worker service identities only, scoped to one workspace.
     * Public API identities must be rejected by this authenticator. */
    authenticateWorker(context: Context): Promise<DefinitionScope | undefined>;
  };
}) {
  return async (request: ApiRequest, context: Context): Promise<ApiResponse> => {
    if (request.path.startsWith('/worker/')) {
      if (!options.tasks) return { status: 404, body: { reason: 'not_found' } };
      return createTaskApi(pool, { ...options.tasks, authenticate: options.tasks.authenticateWorker })(request, context);
    }
    // Service identities have no authority over public definition/run routes,
    // even if the host's public authenticator would also accept them.
    if (options.tasks && await options.tasks.authenticateWorker(context)) return { status: 401, body: { reason: 'identity_required' } };
    const scope = await options.authenticate(context);
    if (!scope || !options.valid('definition', 'Scope', scope)) return { status: 401, body: { reason: 'identity_required' } };
    // Only the read routes that document query parameters accept a query string.
    const mark = request.path.indexOf('?');
    const pathname = mark < 0 ? request.path : request.path.slice(0, mark);
    let segments: string[];
    try { segments = pathname.split('/').map(decodeURIComponent); }
    catch { return { status: 400, body: { reason: 'invalid_request' } }; }
    const readsWithQuery = request.method === 'GET' && ((segments.length === 2 && segments[1] === 'runs') ||
      (segments.length === 3 && segments[1] === 'runs') ||
      (segments.length === 4 && segments[1] === 'runs' && ['events', 'nodes'].includes(segments[3]!)));
    let query: Record<string, string> | undefined = {};
    if (mark >= 0) {
      if (!readsWithQuery) return { status: 400, body: { reason: 'invalid_request' } };
      query = parseQuery(request.path.slice(mark + 1), segments[3] === 'events' ? ['after', 'limit', 'wait', 'include'] : (segments[3] === 'nodes' || segments.length === 3) ? ['include'] : ['flowRef', 'status', 'limit', 'cursor', 'startedAfter', 'startedBefore']);
      if (!query) return { status: 400, body: { reason: 'invalid_request' } };
    }
    const runRoute = segments.length === 4 && segments[1] === 'runs' && !!segments[2] ? segments[3] : undefined;
    const controlBody = (request.method === 'POST' && (runRoute === 'cancel' || runRoute === 'rerun')) ? request.body : undefined;
    let result: ApiResponse;
    let contract: 'definition' | 'run';
    let schema: string;
    if (request.method === 'POST' && request.path === '/messages') {
      const checked = checkMessageRequest(request.body);
      if (!checked || !options.valid('run','MessageRequest',request.body)) return {status:400,body:{reason:'invalid_request'}};
      const accepted = await postMessage(pool,scope,checked);
      result = {status:accepted.status,body:accepted.body,...('retryAfter' in accepted ? {headers:{'Retry-After':String(accepted.retryAfter)}} : {})};
      contract = 'run'; schema = accepted.status === 202 ? 'MessageReceipt' : accepted.status === 409 ? 'IdempotencyConflict' : accepted.status === 429 ? 'MessageCapacity' : 'MessageBusy';
    } else if (request.method === 'POST' && request.path === '/definitions') {
      result = await publishDefinition(pool, scope, request.body);
      contract = 'definition'; schema = result.status < 300 ? 'Publication' : 'Refusal';
    } else if (request.method === 'GET' && segments.length === 5 && segments[1] === 'definitions' && segments[3] === 'plans') {
      result = await getDefinition(pool, scope, { flowRef: segments[2], compiledPlanHash: segments[4] });
      contract = 'definition'; schema = result.status === 200 ? 'Publication' : 'Refusal';
    } else if (request.method === 'POST' && request.path === '/runs') {
      const checkedBody = request.body && typeof request.body === 'object' && !Array.isArray(request.body) && Object.hasOwn(request.body, 'input')
        ? { ...request.body, input: {} } : request.body;
      const deadline = !!request.body && typeof request.body === 'object' && Object.hasOwn(request.body, 'startBefore');
      if (!options.valid('run', deadline ? 'DeadlineStartRequest' : 'StartRunRequest', checkedBody) ||
        (deadline && !validStartBefore((request.body as StartRunRequest).startBefore))) return { status: 400, body: { reason: 'invalid_request' } };
      result = await startRun(pool, scope, request.body as StartRunRequest);
      if (result.status === 400) return result;
      contract = 'run'; schema = result.status < 300 ? 'RunReceipt' : result.status === 409 ? 'IdempotencyConflict' :
        (result.body as { reason: string }).reason === 'start_expired' ? 'DeadlineStartRejection' : 'StartRejection';
    } else if (request.method === 'GET' && segments.length === 3 && segments[1] === 'runs' && segments[2]) {
      if (query.include !== undefined && query.include !== 'data') return {status:400,body:{reason:'invalid_request'}};
      result = await getRun(pool, scope, segments[2], query.include === 'data');
      contract = 'run'; schema = result.status === 200 ? 'RunView' : 'RunNotFound';
    } else if (request.method === 'GET' && segments.length === 2 && segments[1] === 'runs') {
      result = await listRuns(pool, scope, { ...query, ...(query.status === undefined ? {} : { status: new URLSearchParams(request.path.slice(mark + 1)).getAll('status') }) });
      if (result.status === 400) return result;
      contract = 'run'; schema = 'RunList';
    } else if (request.method === 'GET' && runRoute === 'events') {
      result = await getRunEvents(pool, scope, segments[2]!, query, request.signal);
      if (result.status === 400) return result;
      contract = 'run'; schema = result.status === 200 ? 'RunEvents' : 'RunNotFound';
    } else if (request.method === 'GET' && runRoute === 'nodes') {
      result = await getRunNodes(pool, scope, segments[2]!, query);
      if (result.status === 400) return result;
      contract = 'run'; schema = result.status === 200 ? 'RunNodes' : 'RunNotFound';
    } else if (request.method === 'POST' && segments.length === 6 && segments[1] === 'runs' && segments[3] === 'nodes' && segments[5] === 'decision' && segments[2] && segments[4]) {
      // Shape errors in values are field-validation refusals (422), not body errors.
      const checkedDecision = request.body && typeof request.body === 'object' && !Array.isArray(request.body) && Object.hasOwn(request.body, 'values')
        ? {...request.body,values:{}} : request.body;
      if (!options.valid('run', 'DecisionRequest', checkedDecision)) return { status: 400, body: { reason: 'invalid_request' } };
      result = await decideNode(pool, scope, segments[2], segments[4], request.body);
      contract = 'run'; schema = result.status === 200 ? 'DecisionReceipt' : result.status === 422 ? 'InvalidValues' : result.status === 400 ? 'InvalidRequest' : result.status === 404 ? 'RunNotFound' : (result.body as Record<string, unknown>).reason === 'already_decided' ? 'AlreadyDecided' : 'NotWaiting';
    } else if (request.method === 'POST' && runRoute === 'cancel') {
      if (!options.valid('run', 'CancelRunRequest', controlBody)) return { status: 400, body: { reason: 'invalid_request' } };
      result = await cancelRun(pool, scope, segments[2]!, controlBody as { idempotencyKey: string; reason?: string });
      contract = 'run'; schema = result.status === 200 ? 'CancelReceipt' : result.status === 409 ? 'AlreadyTerminal' : 'RunNotFound';
    } else if (request.method === 'POST' && runRoute === 'rerun') {
      if (!options.valid('run', 'RerunRequest', controlBody)) return { status: 400, body: { reason: 'invalid_request' } };
      result = await rerunRun(pool, scope, segments[2]!, controlBody as RerunRequest);
      contract = 'run'; schema = result.status < 300 ? 'RerunReceipt' : result.status === 404 ? 'RunNotFound' : result.status === 409 ? 'RerunUnavailable' : 'StartRejection';
    } else return { status: 404, body: { reason: 'not_found' } };
    if (!options.valid(contract, schema, result.body)) throw new Error('Engine response violates pinned contract');
    return result;
  };
}

/** Node HTTP host adapter; authentication remains a required deployment injection. */
export function createEngineHttpHandler(pool: pg.Pool, options: {
  authenticate(request: import('node:http').IncomingMessage): Promise<DefinitionScope | undefined>;
  valid: ContractValidator;
  tasks?: ClaimOptions & {
    authenticateWorker(request: import('node:http').IncomingMessage): Promise<DefinitionScope | undefined>;
  };
  /** Aborted on engine shutdown: waiting reads answer at once with what exists. */
  signal?: AbortSignal;
}): import('node:http').RequestListener {
  return createHttpTransport(createEngineApi(pool, options), options.signal);
}

/** Shared JSON transport; identity is established by the supplied dispatcher. */
export function createHttpTransport(dispatch: (request: ApiRequest, context: import('node:http').IncomingMessage) => Promise<ApiResponse>, stopping?: AbortSignal): import('node:http').RequestListener {
  return async (request, response) => {
    const gone = new AbortController();
    const stop = () => gone.abort();
    stopping?.addEventListener('abort', stop, { once: true });
    if (stopping?.aborted) stop();
    response.on('close', () => { stopping?.removeEventListener('abort', stop); gone.abort(); });
    response.setHeader('content-type', 'application/json');
    const send = (result: ApiResponse) => { response.statusCode = result.status; for (const [name,value] of Object.entries(result.headers ?? {})) response.setHeader(name,value); response.end(JSON.stringify(result.body)); };
    try {
      let body: unknown;
      if (request.method === 'POST') {
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
          send({ status: 400, body: { reason: 'invalid_request' } }); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of request) {
          const bytes = Buffer.from(chunk); size += bytes.length;
          if (size > (request.url === '/worker/complete' ? 16 : 1) * 1024 * 1024) { send({ status: request.url === '/messages' ? 400 : 413, body: { reason: 'invalid_request' } }); return; }
          chunks.push(bytes);
        }
        try { body = parseJson(Buffer.concat(chunks).toString('utf8')); }
        catch { send({ status: 400, body: { reason: 'invalid_request' } }); return; }
      }
      send(await dispatch({ method: request.method ?? '', path: request.url ?? '', signal: gone.signal, ...(body === undefined ? {} : { body }) }, request));
    } catch { send({ status: 500, body: { reason: 'internal_error' } }); }
  };
}

/** JSON.parse establishes grammar; the token walk rejects duplicate decoded keys. */
export function parseJson(source: string): unknown {
  const result: unknown = JSON.parse(source);
  const stack: (Set<string> | null)[] = [];
  const tokens = [...source.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/g)].map(m => m[0]);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const keys = stack.at(-1)!;
      const key = JSON.parse(token) as string;
      if (keys!.has(key)) throw new Error('Duplicate JSON key');
      keys!.add(key);
    }
  }
  return result;
}

/** Strict query parsing: only listed names; only the run-list status may repeat. */
function parseQuery(source: string, allowed: string[]): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  if (source === '') return result;
  for (const part of source.split('&')) {
    const eq = part.indexOf('=');
    let name: string; let value: string;
    try { name = decodeURIComponent((eq < 0 ? part : part.slice(0, eq)).replaceAll('+', ' ')); value = eq < 0 ? '' : decodeURIComponent(part.slice(eq + 1).replaceAll('+', ' ')); }
    catch { return undefined; }
    if (!allowed.includes(name) || (Object.hasOwn(result, name) && name !== 'status')) return undefined;
    result[name] = value;
  }
  return result;
}

/** Calendar-aware RFC 3339 validation; AJV format checks are disabled in the pinned loader. */
function validStartBefore(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!m) return false;
  const [, year, month, day, hour, minute, second, oh, om] = m;
  const y = Number(year), mo = Number(month), d = Number(day);
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1]!
    && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 60
    && Number(oh ?? 0) <= 23 && Number(om ?? 0) <= 59;
}
