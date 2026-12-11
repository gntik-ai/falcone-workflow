import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ENGINE_METRICS, ENGINE_METRIC_CATALOGUE, METRIC_LABEL_VALUES, guardMetricRegistration,
  maximumMetricSeriesCount, MAX_ENGINE_METRIC_SERIES, LATENCY_BUCKETS_SECONDS,
  stalledAdapterThresholdSeconds, validateMetricDefinitions,
} from '../../src/metrics/index.js';

test('metrics catalogue covers required measurements with distinct Prometheus names', () => {
  for (const key of ['startLatency', 'starts', 'transitions', 'queueAge', 'timerLag', 'leaseExpiry',
    'retries', 'outboxLag', 'outboxBacklog', 'outboxMessages', 'databaseContention',
    'runningActivities', 'waitingRuns', 'databaseUnavailable', 'brokerPublishFailure', 'stalledAdapter']) {
    assert.ok(Object.hasOwn(ENGINE_METRICS, key), key);
  }
  validateMetricDefinitions(ENGINE_METRIC_CATALOGUE);
  assert.equal(new Set(ENGINE_METRIC_CATALOGUE.map(metric => metric.name)).size, ENGINE_METRIC_CATALOGUE.length);
  for (const metric of ENGINE_METRIC_CATALOGUE) {
    assert.match(metric.name, /^[a-zA-Z_:][a-zA-Z0-9_:]*$/);
    for (const label of metric.labels) {
      assert.deepEqual(label.values, METRIC_LABEL_VALUES[label.name as keyof typeof METRIC_LABEL_VALUES]);
    }
  }
});

test('registration guard enforces complete enumerated labels and rejects identifiers', () => {
  const name = ENGINE_METRICS.starts.name;
  assert.doesNotThrow(() => guardMetricRegistration(name, { outcome: 'success' }));
  for (const key of ['run_id', 'operation_id', 'attempt_id', 'tenant_id', 'unlisted', 'process_role']) {
    assert.throws(() => guardMetricRegistration(name, { outcome: 'success', [key]: 'engine' }));
  }
  assert.throws(() => guardMetricRegistration(name, { outcome: 'arbitrary' }));
  assert.throws(() => guardMetricRegistration(name, {}));
  assert.throws(() => guardMetricRegistration('unknown', {}));
  for (const metric of ENGINE_METRIC_CATALOGUE) {
    assert.doesNotThrow(() => guardMetricRegistration(metric.name,
      Object.fromEntries(metric.labels.map(label => [label.name, label.values[0]!]))));
  }
});

test('maximum series count includes histogram expansion and stays within the documented budget', () => {
  const expected = ENGINE_METRIC_CATALOGUE.reduce((sum, metric) => {
    let combinations = 1;
    for (const label of metric.labels) combinations *= label.values.length;
    return sum + combinations * (metric.type === 'histogram' ? LATENCY_BUCKETS_SECONDS.length + 3 : 1);
  }, 0);
  assert.equal(maximumMetricSeriesCount(), expected);
  assert.ok(Number.isFinite(expected) && expected > 0 && expected <= MAX_ENGINE_METRIC_SERIES);
});

test('stalled adapter threshold has a provisional configurable finite default', () => {
  assert.equal(stalledAdapterThresholdSeconds(), 300);
  assert.equal(stalledAdapterThresholdSeconds(600), 600);
  for (const value of [0, -1, Infinity, NaN]) assert.throws(() => stalledAdapterThresholdSeconds(value));
});
