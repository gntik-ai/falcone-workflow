import pg from 'pg';
import { startRun, type StartRunRequest } from '../../src/runs/index.js';
import type { ConnectionSettings } from '../../src/persistence/index.js';
process.on('message', async (message: { settings: ConnectionSettings; input: StartRunRequest; mode: string }) => {
  const pool = new pg.Pool(message.settings);
  try {
    if (message.mode === 'before') {
      const connect = pool.connect.bind(pool);
      pool.connect = (async () => {
        const client = await connect();
        const query = client.query.bind(client);
        client.query = (async (...args: unknown[]) => {
          if (args[0] === 'COMMIT') {
            process.send?.('kill');
            await new Promise(() => {});
          }
          return Reflect.apply(query, client, args);
        }) as typeof client.query;
        return client;
      }) as typeof pool.connect;
    }
    const result = await startRun(pool, { tenantId: 'a', workspaceId: 'w' }, message.input);
    process.send?.(message.mode === 'after' ? 'kill' : result);
    if (message.mode === 'after') await new Promise(() => {});
  } finally { await pool.end(); process.disconnect?.(); }
});
