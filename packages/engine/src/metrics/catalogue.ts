import { OUTBOX_METRICS } from './outbox.js';
import type { MetricDefinition, MetricLabel } from './index.js';

/** Closed dimensions for ctr-engine-metrics. IDs and tenant tiers are never dimensions. */
export const METRIC_LABEL_VALUES = {
  process_role: ['engine', 'scheduler', 'timer', 'worker', 'outbox'],
  operation: ['start', 'transition', 'dispatch', 'publish', 'lease'],
  outcome: ['success', 'failure', 'timeout'],
  wait_kind: ['timer', 'signal', 'approval', 'activity', 'retry', 'sub-flow'],
  task_type: ['interpreter', 'connector', 'serverless', 'other'],
  trigger_kind: ['webhook', 'platform_event'],
} as const;

/** Provisional ADR-0013 default; callers can override it with a positive finite duration. */
export const DEFAULT_STALLED_ADAPTER_THRESHOLD_SECONDS = 300;
export function stalledAdapterThresholdSeconds(value = DEFAULT_STALLED_ADAPTER_THRESHOLD_SECONDS): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error('Stalled adapter threshold must be positive and finite');
  return value;
}

/** Fixed histogram boundaries in seconds; exporters must use these to preserve the bound. */
export const LATENCY_BUCKETS_SECONDS = [0.01, 0.1, 1, 10, 60, 300] as const;
const label = (name: keyof typeof METRIC_LABEL_VALUES): MetricLabel => ({ name, values: METRIC_LABEL_VALUES[name] });
const metric = (suffix: string, type: MetricDefinition['type'], unit: string, help: string,
  labels: readonly MetricLabel[] = []): MetricDefinition => ({ name: `falcone_workflow_${suffix}`, type, unit, help, labels });

export const ENGINE_METRICS = {
  messagesKept: metric('messages_kept_total', 'counter', 'messages', 'Messages durably kept until a matching wait starts.'),
  messagesExpired: metric('messages_expired_total', 'counter', 'messages', 'Kept messages removed after their retention deadline.'),
  startLatency: metric('start_acknowledgement_seconds', 'histogram', 'seconds', 'Time until a durable start acknowledgement.', [label('outcome')]),
  starts: metric('starts_total', 'counter', 'starts', 'New workflow runs durably committed, including child runs.', [label('outcome')]),
  transitions: metric('transitions_total', 'counter', 'transitions', 'Committed state transitions.', [label('outcome')]),
  queueAge: metric('ready_task_queue_age_seconds', 'gauge', 'seconds', 'Age of the oldest ready task.', [label('task_type')]),
  timerLag: metric('timer_lag_seconds', 'gauge', 'seconds', 'Delay of the oldest due timer.'),
  leaseExpiry: metric('lease_expiries_total', 'counter', 'leases', 'Expired task leases.', [label('task_type')]),
  retries: metric('retries_total', 'counter', 'retries', 'Task retries.', [label('task_type')]),
  outboxLag: OUTBOX_METRICS[1],
  outboxBacklog: OUTBOX_METRICS[0],
  outboxMessages: metric('outbox_messages_total', 'counter', 'messages', 'Outbox publication attempts.', [label('outcome')]),
  databaseContention: metric('database_contention_total', 'counter', 'events', 'Database lock conflicts or serialization retries.', [label('operation')]),
  businessKeyConflictsResolved: metric('business_key_conflicts_resolved_total', 'counter', 'conflicts', 'Start-or-signal business-key conflicts resolved by retry.', [label('trigger_kind')]),
  startOrSignalUnacknowledged: metric('start_or_signal_unacknowledged_total', 'counter', 'deliveries', 'Start-or-signal deliveries left unacknowledged for inbox redelivery.', [label('trigger_kind')]),
  runningActivities: metric('running_activities', 'gauge', 'activities', 'Currently running activities.', [label('task_type')]),
  waitingRuns: metric('waiting_runs', 'gauge', 'runs', 'Runs waiting by wait kind.', [label('wait_kind')]),
  metricsAge: metric('metrics_age_seconds', 'gauge', 'seconds', 'Seconds since the last successful installation totals read; +Inf until the first success.'),
  databaseUnavailable: metric('database_unavailable', 'gauge', 'boolean', 'Database unavailable signal.', [label('process_role')]),
  brokerPublishFailure: metric('broker_publish_failures_total', 'counter', 'failures', 'Broker publication failures.'),
  stalledAdapter: metric('stalled_adapters', 'gauge', 'adapters', 'Adapters exceeding the configured provisional stalled threshold.', [label('task_type')]),
} as const;
export const ENGINE_METRIC_CATALOGUE: readonly MetricDefinition[] = Object.values(ENGINE_METRICS);

/** Pure guard for registering a label set on a known catalogue metric. */
export function guardMetricRegistration(name: string, labels: Readonly<Record<string, string>>): void {
  const definition = ENGINE_METRIC_CATALOGUE.find(metric => metric.name === name);
  if (!definition) throw new Error(`Unknown metric: ${name}`);
  for (const [key, value] of Object.entries(labels)) {
    const allowed = definition.labels.find(label => label.name === key);
    if (!allowed || !allowed.values.includes(value)) throw new Error(`Disallowed metric label or value: ${key}`);
  }
  for (const label of definition.labels) {
    if (!Object.hasOwn(labels, label.name)) throw new Error(`Missing metric label: ${label.name}`);
  }
}

/** Includes histogram finite buckets, +Inf, sum and count; counters/gauges have one series. */
export function maximumMetricSeriesCount(): number {
  return ENGINE_METRIC_CATALOGUE.reduce((sum, metric) => sum +
    metric.labels.reduce((product, label) => product * label.values.length, 1) *
    (metric.type === 'histogram' ? LATENCY_BUCKETS_SECONDS.length + 3 : 1), 0);
}
/** Provisional budget of 100 exposed series, including histogram expansion, pending M0. */
export const MAX_ENGINE_METRIC_SERIES = 100;
