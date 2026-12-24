import pg from 'pg';
import { fireDueTimer } from '../src/graph/timers.js';
import { prepareGraphWorker } from '../src/graph/host.js';
import type { ConnectionSettings, VerifiedScope } from '../src/persistence/index.js';
let message: { settings: ConnectionSettings; scope: VerifiedScope };
process.on('message', async (data: typeof message | 'go') => {
  if (data !== 'go') { message = data; const worker = await prepareGraphWorker(); await worker.close(); process.send?.('ready'); return; }
  const pool = new pg.Pool(message.settings);
  try { process.send?.(await fireDueTimer(pool,message.scope)); }
  catch { process.send?.('unexpected_error'); }
  finally { await pool.end(); process.disconnect?.(); }
});
