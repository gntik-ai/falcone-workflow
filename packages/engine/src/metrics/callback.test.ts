import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CALLBACK_METRICS, guardCallbackMetricDefinition } from './callback.js';
import type { MetricDefinition } from './index.js';

const expected = [
  ['callback_completions_total', 'outcome', ['accepted', 'rejected']],
  ['callback_completion_rejections_total', 'reason',
    ['already_consumed', 'expired', 'revoked', 'wrong_tenant', 'wrong_occurrence', 'oversized', 'schema_invalid']],
] as const;

for (const [index, [name, label, values]] of expected.entries()) {
  test(`callback defines ${name} with exactly its closed dimension`, () => {
    const definition = CALLBACK_METRICS[index]!;
    assert.equal(definition.name, name);
    assert.equal(definition.type, 'counter');
    assert.ok(definition.help.trim().length > 0);
    assert.deepEqual(definition.labels.map(item => item.name), [label]);
    assert.deepEqual([...definition.labels[0].values].sort(), [...values].sort());
    assert.doesNotThrow(() => guardCallbackMetricDefinition(definition));
  });
}

for (const segment of ['token', 'digest', 'tenant', 'workspace', 'run', 'occurrence']) {
  test(`callback guard rejects the ${segment} label segment`, () => {
    for (const name of [segment, `${segment}_id`, `callback_${segment}`, `callback_${segment}_id`]) {
      assert.throws(() => guardCallbackMetricDefinition({
        ...CALLBACK_METRICS[0], labels: [{ name, values: ['fixed'] }],
      }), /forbidden/);
    }
  });
}

test('callback guard rejects missing, empty and invalid value sets', () => {
  for (const values of [undefined, [], [''], [1], 'accepted']) {
    const definition = { ...CALLBACK_METRICS[0], labels: [{ name: 'outcome', values }] };
    assert.throws(() => guardCallbackMetricDefinition(definition as MetricDefinition), /closed, non-empty/);
  }
});

test('callback guard matches whole snake_case segments', () => {
  assert.doesNotThrow(() => guardCallbackMetricDefinition({
    ...CALLBACK_METRICS[0], labels: [{ name: 'runtime', values: ['fixed'] }],
  }));
});
