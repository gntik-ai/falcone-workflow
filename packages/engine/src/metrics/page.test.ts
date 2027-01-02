import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { MetricsPage, metricsServer, type InstallationTotals } from './page.js';
import { MetricsRegistry, metricTaskType, EXPORTED_METRICS } from './registry.js';
import { ENGINE_METRICS, MAX_ENGINE_METRIC_SERIES, maximumMetricSeriesCount } from './catalogue.js';
import { startRuntime } from '../main.js';
import { validFixtures } from '../config/fixtures.js';
import { loadRuntimeConfig } from '../config/index.js';
import { beginMetricTransaction, afterMetricCommit, finishMetricTransaction, metricSavepoint } from './commit.js';
import type pg from 'pg';

const totals: InstallationTotals = { timer_lag_seconds: 7, task_types: { connector: { queue_age_seconds: 12, running: 2 } }, waiting: { retry: 3, 'sub-flow': 1 } };
const env = () => ({ ...validFixtures.engine, FW_DB_RUNTIME_USER: 'unused', FW_DB_RUNTIME_PASSWORD: 'unused' });

/** Parse every emitted line and validate unique series, finite samples, labels and histogram invariants. */
function parse(body: string): Map<string, number> {
  const samples = new Map<string, number>();
  const types = new Map<string, string>();
  for (const line of body.trim().split('\n')) {
    if (line.startsWith('# HELP ')) { assert.match(line, /^# HELP [a-z_]+ [^\n]+$/); continue; }
    if (line.startsWith('# TYPE ')) {
      const match = /^# TYPE ([a-z_]+) (counter|gauge|histogram)$/.exec(line); assert.ok(match);
      assert.ok(!types.has(match[1]!)); types.set(match[1]!, match[2]!); continue;
    }
    const match = /^([a-z_]+)(\{(?:[a-z_]+="[^"\\\n]*"(?:,[a-z_]+="[^"\\\n]*")*)\})? (-?(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Inf)|\+Inf)$/.exec(line);
    assert.ok(match, line);
    const name = match[1]!;
    assert.ok(types.has(name) || types.get(name.replace(/_(bucket|sum|count)$/, '')) === 'histogram');
    const id = name + (match[2] ?? ''); assert.ok(!samples.has(id));
    samples.set(id, Number(match[3]!.replace('+Inf', 'Infinity')));
  }
  return samples;
}

test('closed Prometheus exposition, fixed fallback and histogram buckets fit the budget', () => {
  const registry = new MetricsRegistry();
  const marker = 'tenant-secret-task-marker';
  assert.equal(metricTaskType(marker), 'other');
  assert.equal(metricTaskType('functions.invoke'), 'serverless');
  assert.equal(metricTaskType('http.request'), 'connector');
  registry.add(ENGINE_METRICS.retries, { task_type: metricTaskType(marker) });
  registry.observeStart('success', 0.05); registry.observeStart('success', 2);
  const body = registry.render(4), values = parse(body);
  assert.ok(!body.includes(marker));
  assert.equal(values.get('falcone_workflow_start_acknowledgement_seconds_bucket{outcome="success",le="0.01"}'), 0);
  assert.equal(values.get('falcone_workflow_start_acknowledgement_seconds_bucket{outcome="success",le="0.1"}'), 1);
  assert.equal(values.get('falcone_workflow_start_acknowledgement_seconds_bucket{outcome="success",le="+Inf"}'), 2);
  assert.equal(values.get('falcone_workflow_start_acknowledgement_seconds_count{outcome="success"}'), 2);
  assert.equal(values.get('falcone_workflow_retries_total{task_type="other"}'), 1);
  for (const outcome of ['success', 'failure', 'timeout']) {
    let previous = 0;
    for (const le of ['0.01', '0.1', '1', '10', '60', '300', '+Inf']) {
      const value = values.get(`falcone_workflow_start_acknowledgement_seconds_bucket{outcome="${outcome}",le="${le}"}`)!;
      assert.ok(value >= previous); previous = value;
    }
    assert.equal(previous, values.get(`falcone_workflow_start_acknowledgement_seconds_count{outcome="${outcome}"}`));
  }
  assert.equal(EXPORTED_METRICS.length, 13);
  assert.ok(maximumMetricSeriesCount() <= MAX_ENGINE_METRIC_SERIES);
});

test('concurrent scrapes share one read and retain totals with growing age during failure', async () => {
  let now = 0, calls = 0, fail = false;
  const page = new MetricsPage(async () => { calls++; if (fail) throw new Error('marker'); return totals; }, new MetricsRegistry(), () => now);
  const bodies = await Promise.all(Array.from({ length: 50 }, () => page.render()));
  assert.equal(calls, 1); assert.ok(bodies.every(body => body === bodies[0]));
  assert.match(bodies[0]!, /falcone_workflow_waiting_runs\{wait_kind="retry"\} 3/);
  now = 14000; await page.render(); assert.equal(calls, 1);
  fail = true; now = 15000;
  const broken = await page.render();
  assert.equal(calls, 2);
  assert.match(broken, /falcone_workflow_metrics_age_seconds 15/);
  assert.match(broken, /falcone_workflow_timer_lag_seconds 7/);
  assert.match(broken, /falcone_workflow_database_unavailable\{process_role="engine"\} 1/);
  now = 19000; assert.match(await page.render(), /falcone_workflow_metrics_age_seconds 19/);
  assert.equal(calls, 2);
});

test('timeout aborts the read, serves the page and never overlaps an uncooperative reader', async () => {
  let now = 0, calls = 0, aborted = false;
  let complete!: (value: InstallationTotals) => void;
  const page = new MetricsPage(signal => { calls++; signal.addEventListener('abort', () => { aborted = true; }); return new Promise(resolve => { complete = resolve; }); }, new MetricsRegistry(), () => now, 20);
  const body = await page.render(); assert.equal(aborted, true);
  assert.match(body, /falcone_workflow_metrics_age_seconds \+Inf/);
  now = 30000; await page.render(); assert.equal(calls, 1);
  complete(totals); await new Promise(resolve => setImmediate(resolve));
  // Late completion must not overwrite the previous cache or mark the database healthy.
  assert.match(await new MetricsPage(async () => { throw Error(); }, new MetricsRegistry()).render(), /database_unavailable\{process_role="engine"\} 1/);
});

test('only committed work publishes counts, including savepoint rollback', () => {
  const client = {} as pg.PoolClient;
  let count = 0;
  beginMetricTransaction(client); afterMetricCommit(client, () => { count++; });
  finishMetricTransaction(client, false); assert.equal(count, 0);
  beginMetricTransaction(client); afterMetricCommit(client, () => { count++; });
  const rollback = metricSavepoint(client); afterMetricCommit(client, () => { count += 10; }); rollback();
  afterMetricCommit(client, () => { throw Error('instrumentation'); });
  finishMetricTransaction(client, true); assert.equal(count, 1);
  finishMetricTransaction(client, true); assert.equal(count, 1);
});

test('metrics port defaults to 9464, accepts 0 and refuses the API/health port', () => {
  assert.equal(loadRuntimeConfig(env()).metricsPort, 9464);
  assert.equal(loadRuntimeConfig({ ...env(), FW_METRICS_PORT: '0' }).metricsPort, 0);
  assert.throws(() => startRuntime({ env: { ...env(), FW_METRICS_PORT: '8080' }, listen: false, log() {} }), /INVALID_VALUE: FW_METRICS_PORT/);
  const runtime = startRuntime({ env: { ...env(), FW_METRICS_PORT: '0' }, listen: false, log() {} });
  assert.equal(runtime.metricsServer, undefined);
});

test('HTTP metrics use their own listener and continue answering on database failure', async () => {
  let reads = 0;
  const runtime = startRuntime({ env: env(), listen: false, log() {}, metricsRead: async () => { reads++; throw Error('tenant-marker'); } });
  assert.ok(runtime.metricsServer);
  runtime.server.listen(0, '127.0.0.1'); runtime.metricsServer.listen(0, '127.0.0.1');
  await Promise.all([once(runtime.server, 'listening'), once(runtime.metricsServer, 'listening')]);
  try {
    const health = runtime.server.address(), metrics = runtime.metricsServer.address();
    assert.ok(health && typeof health !== 'string' && metrics && typeof metrics !== 'string');
    assert.equal((await fetch(`http://127.0.0.1:${health.port}/metrics`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${metrics.port}/livez`)).status, 404);
    const responses = await Promise.all(Array.from({ length: 30 }, () => fetch(`http://127.0.0.1:${metrics.port}/metrics`)));
    assert.equal(reads, 1);
    const response = responses[0]!;
    for (const other of responses.slice(1)) await other.arrayBuffer();
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type')!, /version=0.0.4/);
    const text = await response.text(); parse(text); assert.ok(!text.includes('tenant-marker'));
    assert.match(text, /database_unavailable\{process_role="engine"\} 1/);
  } finally {
    await new Promise<void>(resolve => runtime.metricsServer!.close(() => resolve()));
    await new Promise<void>(resolve => runtime.server.close(() => resolve()));
  }
});


test('message retention metrics are monotone counters without identity labels', () => {
  const registry = new MetricsRegistry();
  for (const definition of [ENGINE_METRICS.messagesKept, ENGINE_METRICS.messagesExpired]) {
    assert.equal(definition.type, 'counter');
    assert.deepEqual(definition.labels, []);
    registry.add(definition, {}, 2);
    registry.add(definition, {}, -1);
    assert.equal(parse(registry.render(0)).get(definition.name), 2);
    assert.throws(() => registry.add(definition, {run_id:'private'}));
  }
});
