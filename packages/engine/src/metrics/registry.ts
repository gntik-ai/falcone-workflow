import { ENGINE_METRICS, LATENCY_BUCKETS_SECONDS, guardMetricRegistration } from './catalogue.js';
import type { MetricDefinition } from './index.js';

export const EXPORTED_METRICS = [ENGINE_METRICS.startLatency, ENGINE_METRICS.starts, ENGINE_METRICS.transitions,
  ENGINE_METRICS.queueAge, ENGINE_METRICS.timerLag, ENGINE_METRICS.leaseExpiry, ENGINE_METRICS.retries,
  ENGINE_METRICS.runningActivities, ENGINE_METRICS.waitingRuns, ENGINE_METRICS.databaseContention,
  ENGINE_METRICS.databaseUnavailable, ENGINE_METRICS.messagesKept, ENGINE_METRICS.messagesExpired] as const;

/** Deliberately coarse adapter classes. Unknown tenant strings never become dimensions. */
export function metricTaskType(value: unknown): string {
  if (value === 'functions.invoke') return 'serverless';
  if (['http.request', 'db.query', 'storage.put', 'storage.get', 'events.publish', 'email.send', 'llm.complete'].includes(typeof value === 'string' ? value : '')) return 'connector';
  return 'other';
}
const dimensions = (definition: MetricDefinition): Record<string, string>[] => definition.labels.reduce<Record<string, string>[]>(
  (sets, label) => sets.flatMap(set => label.values.map(value => ({ ...set, [label.name]: value }))), [{}]);
const key = (name: string, labels: Readonly<Record<string, string>>) => name + JSON.stringify(Object.entries(labels).sort());
const labelsText = (labels: Readonly<Record<string, string>>) => Object.keys(labels).length
  ? `{${Object.entries(labels).map(([name, value]) => `${name}="${value}"`).join(',')}}` : '';

export class MetricsRegistry {
  private readonly values = new Map<string, number>();
  add(definition: MetricDefinition, labels: Readonly<Record<string, string>>, value = 1): void {
    guardMetricRegistration(definition.name, labels);
    if (!Number.isFinite(value) || value < 0) return;
    const id = key(definition.name, labels);
    this.values.set(id, (this.values.get(id) ?? 0) + value);
  }
  set(definition: MetricDefinition, labels: Readonly<Record<string, string>>, value: number): void {
    guardMetricRegistration(definition.name, labels);
    if (Number.isFinite(value) && value >= 0) this.values.set(key(definition.name, labels), value);
  }
  observeStart(outcome: 'success' | 'failure' | 'timeout', seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    const labels = { outcome };
    for (const boundary of [...LATENCY_BUCKETS_SECONDS, Infinity]) {
      if (seconds <= boundary) {
        const id = key(`${ENGINE_METRICS.startLatency.name}_bucket`, { ...labels, le: String(boundary) });
        this.values.set(id, (this.values.get(id) ?? 0) + 1);
      }
    }
    for (const [suffix, amount] of [['_sum', seconds], ['_count', 1]] as const) {
      const id = key(ENGINE_METRICS.startLatency.name + suffix, labels);
      this.values.set(id, (this.values.get(id) ?? 0) + amount);
    }
  }
  render(ageSeconds: number): string {
    const lines: string[] = [];
    for (const definition of EXPORTED_METRICS) {
      const aggregate = [ENGINE_METRICS.queueAge, ENGINE_METRICS.timerLag, ENGINE_METRICS.runningActivities, ENGINE_METRICS.waitingRuns].some(d => d.name === definition.name);
      lines.push(`# HELP ${definition.name} ${definition.help}${aggregate ? ' Installation total; use max() across engine replicas.' : ''}`, `# TYPE ${definition.name} ${definition.type}`);
      for (const labels of dimensions(definition)) {
        const emit = (name: string, labels: Record<string, string>) => lines.push(`${name}${labelsText(labels)} ${this.values.get(key(name, labels)) ?? 0}`);
        if (definition.type === 'histogram') {
          for (const boundary of [...LATENCY_BUCKETS_SECONDS, Infinity]) {
            const numericLabels = { ...labels, le: String(boundary) };
            const value = this.values.get(key(definition.name + '_bucket', numericLabels)) ?? 0;
            lines.push(`${definition.name}_bucket${labelsText({ ...labels, le: boundary === Infinity ? '+Inf' : String(boundary) })} ${value}`);
          }
          emit(definition.name + '_sum', labels); emit(definition.name + '_count', labels);
        } else emit(definition.name, labels);
      }
    }
    lines.push('# HELP falcone_workflow_metrics_age_seconds Seconds since the last successful installation totals read; +Inf until the first success.',
      '# TYPE falcone_workflow_metrics_age_seconds gauge', `falcone_workflow_metrics_age_seconds ${Number.isFinite(ageSeconds) ? Math.max(0, ageSeconds) : '+Inf'}`);
    return lines.join('\n') + '\n';
  }
}
export const engineMetrics = new MetricsRegistry();
