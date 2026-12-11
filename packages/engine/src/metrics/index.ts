import { ENGINE_METRICS, METRIC_LABEL_VALUES } from './catalogue.js';

/** A metric label must enumerate every allowed value to bound cardinality. */
export interface MetricLabel {
  readonly name: string;
  readonly values: readonly string[];
}

export interface MetricDefinition {
  readonly name: string;
  readonly type: 'gauge' | 'counter' | 'histogram';
  readonly unit: string;
  readonly help: string;
  readonly labels: readonly MetricLabel[];
}

/** Validate a complete registry, including names shared across metric families. */
export function validateMetricDefinitions(definitions: readonly MetricDefinition[]): void {
  const names = new Set<string>();
  for (const definition of definitions) {
    if (names.has(definition.name)) throw new Error(`Duplicate metric name: ${definition.name}`);
    names.add(definition.name);
    if ([ENGINE_METRICS.businessKeyConflictsResolved.name, ENGINE_METRICS.startOrSignalUnacknowledged.name].includes(definition.name)) {
      const label = definition.labels[0];
      if (definition.labels.length !== 1 || label?.name !== 'trigger_kind' ||
          label.values.length !== METRIC_LABEL_VALUES.trigger_kind.length ||
          !METRIC_LABEL_VALUES.trigger_kind.every(value => label.values.includes(value))) {
        throw new Error('Start-or-signal metrics require only the closed trigger_kind label');
      }
    }
    for (const label of definition.labels) {
      const normalized = label.name.replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (/^((tenant|workspace|run|event|attempt)(id|identifier)?|operation(id|identifier))$/.test(normalized)) {
        throw new Error(`Identifier metric label is forbidden: ${label.name}`);
      }
      if (!Array.isArray(label.values) || label.values.length === 0 ||
          !label.values.every(value => typeof value === 'string' && value.length > 0)) {
        throw new Error(`Metric label requires a closed, non-empty value set: ${label.name}`);
      }
    }
  }
}

export { OUTBOX_METRICS } from './outbox.js';
export * from './catalogue.js';
