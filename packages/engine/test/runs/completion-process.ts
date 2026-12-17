import pg from 'pg';
import { completeTask, type TaskCompletion } from '../../src/runs/index.js';
import type { ConnectionSettings } from '../../src/persistence/index.js';
process.on('message', async (message: { settings: ConnectionSettings; scope?: { tenantId: string; workspaceId: string }; completion: Omit<TaskCompletion, 'expectedRevision'> & { expectedRevision: string } }) => {
  const pool = new pg.Pool(message.settings);
  try {
    await completeTask(pool, message.scope ?? { tenantId: 'a', workspaceId: 'w' }, { ...message.completion, expectedRevision: BigInt(message.completion.expectedRevision) });
    process.send?.('committed');
    await new Promise(() => {});
  } finally { await pool.end(); }
});
