import type { MetricDefinition } from './index.js';

/** Database-wide gauges; no tenant or per-record dimensions. */
export const OUTBOX_METRICS = [
  {
    name: 'falcone_workflow_outbox_backlog_size',
    type: 'gauge',
    unit: 'records',
    help: 'Number of unpublished outbox records.',
    labels: [],
  },
  {
    name: 'falcone_workflow_outbox_oldest_unpublished_age_seconds',
    type: 'gauge',
    unit: 'seconds',
    help: 'Age in seconds of the oldest unpublished outbox record; zero when the backlog is empty.',
    labels: [],
  },
] as const satisfies readonly MetricDefinition[];
