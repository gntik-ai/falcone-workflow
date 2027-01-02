import { createServer } from 'node:http';
import pg from 'pg';
import { ENGINE_METRICS, METRIC_LABEL_VALUES } from './catalogue.js';
import { engineMetrics, type MetricsRegistry } from './registry.js';

export interface InstallationTotals {
  timer_lag_seconds: number;
  task_types: Partial<Record<string, { queue_age_seconds: number; running: number }>>;
  waiting: Partial<Record<string, number>>;
}
export type TotalsReader = (signal: AbortSignal) => Promise<InstallationTotals>;

/** A separate, short-lived connection cannot occupy or queue behind the runtime pool. */
export function postgresTotalsReader(settings: pg.ClientConfig): TotalsReader {
  return async signal => {
    const client = new pg.Client({ ...settings, connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 2000 });
    client.on('error', () => { /* Never emit connection strings or server error text. */ });
    const cancel = () => { void client.end().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) throw new Error('METRICS_READ_CANCELLED');
      await client.connect();
      if (signal.aborted) throw new Error('METRICS_READ_CANCELLED');
      return (await client.query<{ totals: InstallationTotals }>('SELECT public.workflow_metrics_totals() AS totals')).rows[0]!.totals;
    } finally {
      signal.removeEventListener('abort', cancel);
      await client.end().catch(() => {});
    }
  };
}

/** Scrapes share one read, throttled even on failure. Cached values survive outages. */
export class MetricsPage {
  private lastAttempt = -Infinity;
  private lastSuccess = -Infinity;
  private inFlight: Promise<void> | undefined;
  constructor(private readonly read: TotalsReader, private readonly registry: MetricsRegistry = engineMetrics,
    private readonly now: () => number = Date.now, private readonly timeoutMs = 2000) {}
  private refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.now() - this.lastAttempt < 15000) return Promise.resolve();
    this.lastAttempt = this.now();
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error('METRICS_READ_TIMEOUT')); }, this.timeoutMs);
    });
    const read = Promise.resolve().then(() => this.read(abort.signal));
    const update = Promise.race([read, timeout]).then(totals => {
      // Validate and stage the entire result before changing any cached value.
      const updates: (() => void)[] = [];
      const finite = (value: number) => {
        if (!Number.isFinite(value) || value < 0) throw new Error('METRICS_TOTALS_INVALID');
        return value;
      };
      const lag = finite(totals.timer_lag_seconds);
      updates.push(() => this.registry.set(ENGINE_METRICS.timerLag, {}, lag));
      for (const task_type of METRIC_LABEL_VALUES.task_type) {
        const age = finite(totals.task_types[task_type]?.queue_age_seconds ?? 0);
        const running = finite(totals.task_types[task_type]?.running ?? 0);
        updates.push(() => this.registry.set(ENGINE_METRICS.queueAge, { task_type }, age),
          () => this.registry.set(ENGINE_METRICS.runningActivities, { task_type }, running));
      }
      for (const wait_kind of METRIC_LABEL_VALUES.wait_kind) {
        const value = finite(totals.waiting[wait_kind] ?? 0);
        updates.push(() => this.registry.set(ENGINE_METRICS.waitingRuns, { wait_kind }, value));
      }
      for (const update of updates) update();
      this.lastSuccess = this.now();
      this.registry.set(ENGINE_METRICS.databaseUnavailable, { process_role: 'engine' }, 0);
    }).catch(() => {
      this.registry.set(ENGINE_METRICS.databaseUnavailable, { process_role: 'engine' }, 1);
    }).finally(() => { clearTimeout(timer); });
    this.inFlight = update;
    // If a reader ignores cancellation, continue serving the cache but do not overlap reads.
    void Promise.allSettled([read, update]).then(() => { this.inFlight = undefined; });
    return update;
  }
  async render(): Promise<string> {
    await this.refresh();
    return this.registry.render((this.now() - this.lastSuccess) / 1000);
  }
}
export function metricsServer(page: MetricsPage) {
  return createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') { response.statusCode = 404; response.end(); return; }
    void page.render().then(body => {
      response.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
      response.end(body);
    }, () => { response.statusCode = 503; response.end(); });
  });
}
