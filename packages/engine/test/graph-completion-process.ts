import pg from 'pg';
import { completeTask, type TaskCompletion } from '../src/runs/index.js';
import type { ConnectionSettings, VerifiedScope } from '../src/persistence/index.js';
let message: { settings: ConnectionSettings; scope: VerifiedScope; completion: Omit<TaskCompletion, 'expectedRevision'> & { expectedRevision: string } };
process.on('message', async (data: typeof message | 'go') => {
  if (data !== 'go') { message = data; process.send?.('ready'); return; }
  const pool = new pg.Pool(message.settings);
  try {
    const result = await completeTask(pool, message.scope, { ...message.completion, expectedRevision: BigInt(message.completion.expectedRevision) });
    process.send?.(result.status);
  } catch { process.send?.('unexpected_error'); }
  finally { await pool.end(); process.disconnect?.(); }
});
