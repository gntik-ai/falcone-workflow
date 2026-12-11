import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ENGINE_METRICS, ENGINE_METRIC_CATALOGUE, guardMetricRegistration, validateMetricDefinitions,
} from '../../../src/metrics/index.js';

const counters = [
  [ENGINE_METRICS.businessKeyConflictsResolved, 'falcone_workflow_business_key_conflicts_resolved_total'],
  [ENGINE_METRICS.startOrSignalUnacknowledged, 'falcone_workflow_start_or_signal_unacknowledged_total'],
] as const;

for (const [counter, name] of counters) {
  test(`test/unit/metrics registers ${name} with help and only trigger kind`, () => {
    assert.ok(ENGINE_METRIC_CATALOGUE.includes(counter));
    assert.equal(counter.name, name);
    assert.equal(counter.type, 'counter');
    assert.ok(counter.help.trim().length > 0);
    assert.deepEqual(counter.labels, [{ name: 'trigger_kind', values: ['webhook', 'platform_event'] }]);
    assert.doesNotThrow(() => validateMetricDefinitions([counter]));
    for (const trigger_kind of ['webhook', 'platform_event']) {
      assert.doesNotThrow(() => guardMetricRegistration(name, { trigger_kind }));
    }
    assert.throws(() => guardMetricRegistration(name, {}));
    assert.throws(() => guardMetricRegistration(name, { trigger_kind: 'unknown' }));
  });

  test(`test/unit/metrics rejects labels outside trigger kind on ${name}`, () => {
    for (const forbidden of ['tenant', 'workspace', 'registration', 'flow', 'run', 'business_key',
      'tenant_id', 'workspace_id', 'registration_id', 'flow_id', 'run_id', 'business_key_value', 'outcome']) {
      const label = { name: forbidden, values: ['fixed'] };
      for (const labels of [[label], [...counter.labels, label]]) {
        assert.throws(() => validateMetricDefinitions([{ ...counter, labels }]), /only the closed trigger_kind label/);
      }
      assert.throws(() => guardMetricRegistration(name, { trigger_kind: 'webhook', [forbidden]: 'fixed' }));
    }
    for (const labels of [[], [{ name: 'trigger_kind', values: ['arbitrary'] }]]) {
      assert.throws(() => validateMetricDefinitions([{ ...counter, labels }]), /only the closed trigger_kind label/);
    }
  });
}
