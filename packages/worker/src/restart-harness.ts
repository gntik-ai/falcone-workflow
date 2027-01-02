import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as tcpServer, connect, type Socket, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimePool, transaction, type ClaimedTask } from '@falcone-workflow/engine';
import { token, type Installation } from './restart-process.js';
const entry = import.meta.resolve('@falcone-workflow/engine');
const { dropTestDatabase, observeTestPool } = await import(new URL('./persistence/test-cleanup.js', entry).href) as typeof import('../../engine/dist/persistence/test-cleanup.js');
const { migrate } = await import(new URL('./persistence/migrate.js', entry).href) as typeof import('../../engine/dist/persistence/migrate.js');
export async function until<T>(label: string, probe: () => Promise<T> | T, timeout = 20_000): Promise<Exclude<T, false | null | undefined>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await probe(); if (result) return result as Exclude<T, false | null | undefined>; await delay(25); }
  throw new Error(`Timed out: ${label}`);
}
const listen = async (server: Server | ReturnType<typeof tcpServer>) => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); return (server.address() as AddressInfo).port;
};
export class RestartHarness {
  readonly scope = { tenantId: 'restart', workspaceId: 'workspace' };
  readonly suffix = randomBytes(8).toString('hex');
  readonly database = `fw_test_${this.suffix}`;
  readonly owner = `fw_m_${this.suffix}`;
  readonly runtime = `fw_r_${this.suffix}`;
  readonly password = randomBytes(24).toString('hex');
  readonly admin = runtimePool({ host: process.env.PGHOST!, port: Number(process.env.PGPORT), user: process.env.PGUSER!, password: process.env.PGPASSWORD!, database: process.env.PGDATABASE!, max: 2 });
  pool!: ReturnType<typeof runtimePool>;
  control!: ReturnType<typeof runtimePool>;
  installation!: Installation;
  engines: (ChildProcess | undefined)[] = [];
  workers: (ChildProcess | undefined)[] = [];
  ports: (number | undefined)[] = [];
  children: ChildProcess[] = [];
  logs: string[] = [];
  claims: { worker: number; engine: number; bothEnginesUp: boolean; task: ClaimedTask }[] = [];
  calls = new Map<string, number>();
  inputs: Record<string, unknown>[] = [];
  pending: ServerResponse[] = [];
  holdCalls = false;
  callDelayMs = 0;
  holdBegin = false;
  holdBeginResponse = false;
  acceptedBegins: number[] = [];
  holdAfterCompletions = Infinity;
  completions = 0;
  cut = false;
  sockets = new Set<Socket>();
  servers: Server[] = [];
  // Compatibility tests select an archived build without changing runtime code.
  processEntry = new URL('./restart-process.js', import.meta.url);
  constructor() { this.observePool(this.admin); }
  private observePool(pool: ReturnType<typeof runtimePool>) {
    // Backend termination can reach an idle client after its query has returned.
    // pg removes that client; retain the diagnostic without an unhandled event.
    observeTestPool(pool, error => this.logs.push(`${error.stack ?? String(error)}\n`));
  }
  forwarder = tcpServer(socket => {
    if (this.cut) { socket.destroy(); return; }
    const upstream = connect(Number(process.env.PGPORT), process.env.PGHOST!);
    for (const s of [socket, upstream]) { this.sockets.add(s); s.on('error', () => {}); s.on('close', () => this.sockets.delete(s)); }
    socket.pipe(upstream); upstream.pipe(socket);
    socket.on('close', () => upstream.destroy()); upstream.on('close', () => socket.destroy());
  });
  async init(options: { restore?: (h: RestartHarness) => Promise<void>; workers?: boolean; migrate?: typeof migrate } = {}) {
    for (const key of ['PGHOST','PGPORT','PGUSER','PGPASSWORD','PGDATABASE']) assert.ok(process.env[key], `Missing ${key}; PostgreSQL restart tests cannot be skipped`);
    await this.admin.query(`CREATE ROLE ${this.owner} LOGIN PASSWORD '${this.password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await this.admin.query(`CREATE ROLE ${this.runtime} LOGIN PASSWORD '${this.password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await this.admin.query(`CREATE DATABASE ${this.database} OWNER ${this.owner}`);
    const base = { host: process.env.PGHOST!, port: Number(process.env.PGPORT), database: this.database, user: this.runtime, password: this.password, max: 2 };
    if (options.restore) await options.restore(this);
    await (options.migrate ?? migrate)({ ...base, user: this.owner }, this.runtime);
    this.control = runtimePool({ ...base, user: process.env.PGUSER!, password: process.env.PGPASSWORD! });
    this.pool = runtimePool(base);
    this.observePool(this.control);
    this.observePool(this.pool);
    const port = await listen(this.forwarder);
    const keys = generateKeyPairSync('ed25519');
    const falcone = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
        this.inputs.push((JSON.parse(Buffer.concat(chunks).toString()) as { parameters: Record<string, unknown> }).parameters);
        const key = String(req.headers['idempotency-key']); assert.match(key, /^[a-f0-9]{64}$/);
        this.calls.set(key, (this.calls.get(key) ?? 0) + 1);
        if (this.holdCalls) this.pending.push(res); else { await delay(this.callDelayMs); this.respond(res); }
      } else res.end(JSON.stringify({ activationId: 'act_test', status: 'available', result: { ok: true } }));
    });
    this.servers.push(falcone);
    this.installation = { role: 'engine', settings: { ...base, port, host: '127.0.0.1' }, scope: this.scope,
      publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      engineOrigin: '', falconeOrigin: `http://127.0.0.1:${await listen(falcone)}` };
    for (let i = 0; i < 2; i++) await this.startEngine(i);
    for (let i = 0; i < 2; i++) {
      const proxy = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
          if (req.url === '/worker/begin' && this.holdBegin) {
            await until('release begin gate', () => !this.holdBegin, 120_000);
            if (res.destroyed) return;
          }
          const engine = this.ports[i] ? i : 1 - i;
          const port = this.ports[engine];
          const bothEnginesUp = this.ports.every(Boolean);
          if (!port) { res.writeHead(503).end(); return; }
          const response = await fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method!,
            headers: { authorization: String(req.headers.authorization), 'content-type': 'application/json' },
            ...(req.method === 'POST' ? { body: Buffer.concat(chunks).toString() } : {}), signal: AbortSignal.timeout(15_000) });
          const body = await response.text();
          if (req.url === '/worker/complete' && response.ok && ++this.completions >= this.holdAfterCompletions) this.holdBegin = true;
          if (req.url === '/worker/claim' && response.ok) { const task = JSON.parse(body) as ClaimedTask | null; if (task) this.claims.push({ worker: i, engine, bothEnginesUp, task }); }
          if (req.url === '/worker/begin' && response.ok && JSON.parse(body).accepted === true) {
            this.acceptedBegins.push(i);
            await until('release accepted begin response', () => !this.holdBeginResponse, 120_000);
          }
          res.writeHead(response.status, { 'content-type': 'application/json' }).end(body);
        } catch { res.writeHead(503).end(); }
      });
      this.servers.push(proxy);
      const origin = `http://127.0.0.1:${await listen(proxy)}`;
      this.origins[i] = origin;
      if (options.workers !== false) await this.startWorker(i, origin);
    }
  }
  respond(res: ServerResponse) { res.end(JSON.stringify({ invocationId: 'act_test', resourceId: 'res_function', status: 'completed' })); }
  release() { this.holdCalls = false; this.holdBegin = false; this.holdBeginResponse = false; for (const res of this.pending.splice(0)) this.respond(res); }
  origins: string[] = [];
  async spawn(c: Installation) {
    const child = fork(this.processEntry, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    this.children.push(child);
    child.stdout!.on('data', data => this.logs.push(String(data))); child.stderr!.on('data', data => this.logs.push(String(data)));
    const ready = once(child, 'message', { signal: AbortSignal.timeout(15_000) }); child.send(c);
    const [message] = await Promise.race([ready, once(child, 'exit').then(() => { throw new Error('Child exited before readiness'); })]);
    return { child, message: message as { port: number } };
  }
  async startEngine(i: number) { const { child, message } = await this.spawn({ ...this.installation, role: 'engine' }); this.engines[i] = child; this.ports[i] = message.port; }
  async startWorker(i: number, origin = this.origins[i]!) { this.origins[i] = origin; this.workers[i] = (await this.spawn({ ...this.installation, role: 'worker', engineOrigin: origin })).child; }
  async kill(role: 'engine' | 'worker', i: number) {
    const list = role === 'engine' ? this.engines : this.workers; const child = list[i];
    if (role === 'engine') this.ports[i] = undefined;
    if (child && child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
    list[i] = undefined;
  }
  async api(path: string, body?: unknown, port = this.ports.find(Boolean)) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token(this.installation, 'facade')}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as Record<string, any>;
    if (!response.ok) throw Object.assign(new Error(`API ${path}: ${response.status} ${JSON.stringify(result)}`), { status: response.status }); return result;
  }
  async definition(flowRef: string, definition: unknown) { const p = await this.api('/definitions', { flowRef, definitionVersion: '1', definition }); return { flowRef, definitionVersion: '1', compiledPlanHash: p.compiledPlanHash }; }
  async start(flowRef: string, definition: unknown, key = 'one') { const spec = await this.definition(flowRef, definition); const request = { ...spec, idempotencyKey: key }; return { run: await this.api('/runs', request), request }; }
  async end(runId: string, outcome = 'succeeded', timeout = 20_000) { return until(`run ${runId} ${outcome}`, async () => { let r: Record<string, any>; try { r = await this.api(`/runs/${runId}`); } catch (error) { if ((error instanceof TypeError && error.message === 'fetch failed') || (error && typeof error === 'object' && 'status' in error && Number(error.status) >= 500)) return false; throw error; } if (r.terminalOutcome && r.terminalOutcome !== 'none') { assert.equal(r.terminalOutcome, outcome); return r; } return false; }, timeout); }
  async expire(task: ClaimedTask) { await transaction(this.pool, this.scope, async client => {
    await client.query(`UPDATE node_occurrences SET state=jsonb_set(state,'{lease,until}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE run_id=$1 AND id=$2`, [task.runId, JSON.stringify([task.runId, task.operationId])]);
    await client.query("UPDATE timers SET due_at='2000-01-01' WHERE run_id=$1 AND payload->>'kind'='lease'", [task.runId]);
  }); }
  async snapshot(runId: string) { return transaction(this.pool, this.scope, async c => (await c.query('SELECT * FROM run_events WHERE run_id=$1 ORDER BY sequence', [runId])).rows); }
  disconnect() { this.cut = true; for (const s of this.sockets) s.destroy(); }
  async close() {
    this.release();
    await Promise.all(this.children.map(async child => { if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGKILL'); await done; } }));
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map(async s => { s.closeAllConnections(); await new Promise<void>(resolve => s.close(() => resolve())); }));
    await new Promise<void>(resolve => this.forwarder.close(() => resolve()));
    await this.pool?.end(); await this.control?.end();
    try { await dropTestDatabase(this.admin, this.database); }
    finally { try { await this.admin.query(`DROP ROLE IF EXISTS ${this.runtime}`); } finally { try { await this.admin.query(`DROP ROLE IF EXISTS ${this.owner}`); } finally { await this.admin.end(); } } }
  }
}
export async function withRestartHarness(body: (h: RestartHarness) => Promise<void>) {
  for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) assert.ok(process.env[key], `Missing ${key}; PostgreSQL restart tests cannot be skipped`);
  const h = new RestartHarness();
  try { await h.init(); await body(h); }
  catch (error) { throw new Error(`${error instanceof Error ? error.stack : String(error)}\nChild output:\n${h.logs.join('').slice(-8000)}`); }
  finally { await h.close(); }
}
export const invoke = (retryAmbiguous = false, maxAttempts = 2) => ({ apiVersion: 'v1.0', graph: { nodes: [{ id: 'work', type: 'task', taskType: 'functions.invoke', input: { actionId: 'res_function', params: { x: 21 } }, retryPolicy: { maxAttempts, initialInterval: 'PT0S', retryAmbiguous } }] } });
