// Test subprocess: credentials arrive through IPC and are never logged or written.
import pg from 'pg';
import { commitTransition, RevisionConflict, type Transition } from '../../src/transitions/index.js';
import { nonProductionOutboxSimulator } from './outbox-simulator.js';
import type { ConnectionSettings } from '../../src/persistence/index.js';
process.on('message', async (message: { settings: ConnectionSettings; change: Omit<Transition, 'expectedRevision' | 'timers'> }) => {
  const pool = new pg.Pool(message.settings);
  try {
    await commitTransition(pool, { tenantId: 'a', workspaceId: 'w' },
      { ...message.change, expectedRevision: 0n, timers: [{ id: 'timer', dueAt: new Date() }] }, nonProductionOutboxSimulator);
    process.send?.('committed');
  } catch (error) {
    process.send?.(error instanceof RevisionConflict ? 'conflict' : 'unexpected error');
  } finally { await pool.end(); process.disconnect?.(); }
});
