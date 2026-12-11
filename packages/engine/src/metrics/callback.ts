import type { MetricDefinition } from './index.js';

/** Callback completion attempts, with no bearer-token or per-record dimensions. */
export const CALLBACK_METRICS = [
  {
    name: 'callback_completions_total',
    type: 'counter',
    unit: 'completions',
    help: 'Callback terminal completion attempts by outcome.',
    labels: [{ name: 'outcome', values: ['accepted', 'rejected'] }],
  },
  {
    name: 'callback_completion_rejections_total',
    type: 'counter',
    unit: 'rejections',
    help: 'Rejected callback terminal completion attempts by reason.',
    labels: [{
      name: 'reason',
      values: ['already_consumed', 'expired', 'revoked', 'wrong_tenant', 'wrong_occurrence', 'oversized', 'schema_invalid'],
    }],
  },
] as const satisfies readonly MetricDefinition[];

/** Reject open dimensions and token or identifier segments before registration. */
export function guardCallbackMetricDefinition(definition: MetricDefinition): void {
  const forbidden = new Set(['token', 'digest', 'tenant', 'workspace', 'run', 'occurrence']);
  for (const label of definition.labels) {
    if (label.name.split('_').some(segment => forbidden.has(segment))) {
      throw new Error(`Token or identifier metric label is forbidden: ${label.name}`);
    }
    if (!Array.isArray(label.values) || label.values.length === 0 ||
        !label.values.every(value => typeof value === 'string' && value.length > 0)) {
      throw new Error(`Metric label requires a closed, non-empty value set: ${label.name}`);
    }
  }
}
