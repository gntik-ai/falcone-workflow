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
