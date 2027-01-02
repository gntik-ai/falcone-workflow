import { MetricsPage, metricsServer, postgresTotalsReader, type TotalsReader } from './metrics/page.js';
import { createServer, type RequestListener } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadRuntimeConfig, RuntimeConfigError } from './config/index.js';
import { liveness, readiness, type DatabaseCheck } from './health/index.js';

/** No concrete DB client yet: absent an injected check, readiness fails closed. */
export function startRuntime(options: {
  env?: Readonly<Record<string, string | undefined>>;
  databaseCheck?: DatabaseCheck;
  metricsRead?: TotalsReader;
  /** Internal API configured with approved authentication and pinned validators. */
  engineApi?: RequestListener;
  /** Embedders may bind the returned server themselves. */
  listen?: boolean;
  log?: (line: string) => void;
} = {}) {
  const config = loadRuntimeConfig(options.env, undefined, options.log);
  const check = options.databaseCheck ?? (async () => ({ reachable: false, runtimeRole: false, schemaCompatible: false }));
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/livez') {
      response.end(JSON.stringify(liveness()));
    } else if (request.url === '/readyz') {
      const status = await readiness(config, check);
      response.statusCode = status.ready ? 200 : 503;
      response.end(JSON.stringify(status));
    } else if (options.engineApi && config.role === 'engine') { options.engineApi(request, response); }
    else { response.statusCode = 404; response.end(); }
  });
  const metrics = config.role === 'engine' && config.metricsPort !== 0
    ? metricsServer(new MetricsPage(options.metricsRead ?? postgresTotalsReader({
      host: new URL(config.dbRuntimeUrl).hostname.replace(/^\[|\]$/g, ''),
      port: Number(new URL(config.dbRuntimeUrl).port || 5432), database: decodeURIComponent(new URL(config.dbRuntimeUrl).pathname.slice(1)),
      user: config.dbRuntimeUser.reveal(), password: config.dbRuntimePassword.reveal(),
    }))) : undefined;
  if (options.listen !== false) { server.listen(config.healthPort); metrics?.listen(config.metricsPort); }
  server.once('close', () => { metrics?.close(); });
  (options.log ?? console.log)(JSON.stringify({ event: 'runtime_starting', version: config.version, role: config.role, dispatchHold: config.role === 'engine' && config.dispatchHold }));
  return { config, server, metricsServer: metrics };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { startRuntime(); } catch (error) {
    console.error(error instanceof RuntimeConfigError ? error.message : 'RUNTIME_START_FAILED');
    process.exitCode = 1;
  }
}
