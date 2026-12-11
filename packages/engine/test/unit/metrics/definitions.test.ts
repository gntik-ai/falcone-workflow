import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OUTBOX_METRICS, validateMetricDefinitions, type MetricDefinition } from '../../../src/metrics/index.js';

test('test/unit/metrics defines the unpublished backlog size gauge in records', () => {
  assert.deepEqual(OUTBOX_METRICS[0], {
    name: 'falcone_workflow_outbox_backlog_size',
    type: 'gauge', unit: 'records',
    help: 'Number of unpublished outbox records.', labels: [],
  });
});

test('test/unit/metrics defines the oldest unpublished age gauge in seconds', () => {
  assert.equal(OUTBOX_METRICS[1].name, 'falcone_workflow_outbox_oldest_unpublished_age_seconds');
  assert.equal(OUTBOX_METRICS[1].type, 'gauge');
  assert.equal(OUTBOX_METRICS[1].unit, 'seconds');
  assert.ok(OUTBOX_METRICS[1].help.length > 0);
  assert.deepEqual(OUTBOX_METRICS[1].labels, []);
  assert.doesNotThrow(() => validateMetricDefinitions(OUTBOX_METRICS));
});

test('test/unit/metrics accepts closed enumerated labels', () => {
  assert.doesNotThrow(() => validateMetricDefinitions([
    { ...OUTBOX_METRICS[0], labels: [{ name: 'status', values: ['pending', 'retrying'] }] },
  ]));
});

for (const name of ['tenant_id', 'workspace_id', 'run_id', 'event_id', 'operation_id', 'tenant', 'runId']) {
  test(`test/unit/metrics rejects identifier label ${name}`, () => {
    assert.throws(() => validateMetricDefinitions([
      { ...OUTBOX_METRICS[0], labels: [{ name, values: ['fixed'] }] },
    ]), /Identifier metric label/);
  });
}

for (const values of [undefined, [], '*', [42], ['']]) {
  test(`test/unit/metrics rejects unbounded or invalid label values ${JSON.stringify(values)}`, () => {
    const invalid = { ...OUTBOX_METRICS[0], labels: [{ name: 'status', values }] };
    assert.throws(() => validateMetricDefinitions([invalid as unknown as MetricDefinition]), /closed, non-empty value set/);
  });
}

test('test/unit/metrics rejects duplicate metric names', () => {
  assert.throws(() => validateMetricDefinitions([OUTBOX_METRICS[0], OUTBOX_METRICS[0]]), /Duplicate metric name/);
});
