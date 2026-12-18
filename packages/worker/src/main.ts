import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { runWorker, type WorkerOptions } from './index.js';

/** Same deployment-injection convention as the engine host: operator-owned code
 * supplies verified authentication and lineage policy. Never load workflow modules. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.FW_ALPHA_FUNCTIONS_INVOKE !== 'true') return;
  const modulePath = env.FW_WORKER_BOOTSTRAP_MODULE;
  if (!modulePath || !isAbsolute(modulePath)) throw new Error('Approved worker bootstrap module required');
  const bootstrap = await import(pathToFileURL(modulePath).href) as { configure?: () => Promise<Omit<WorkerOptions, 'alpha'>> };
  if (typeof bootstrap.configure !== 'function') throw new Error('Invalid worker bootstrap');
  const options = await bootstrap.configure();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try { await runWorker({ ...options, alpha: true }, controller.signal); }
  finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('WORKER_FAILED'); process.exitCode = 1; });
}
