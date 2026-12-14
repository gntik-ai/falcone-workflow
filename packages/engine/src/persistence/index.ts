import pg from 'pg';

export interface ConnectionSettings {
  host: string; port: number; database: string; user: string; password: string; max: number;
}
/** Scope must come from the caller's verified authorization context, never workflow input. */
export interface VerifiedScope { tenantId: string; workspaceId: string }
export function runtimePool(settings: ConnectionSettings): pg.Pool { return new pg.Pool(settings); }
export async function transaction<T>(pool: pg.Pool, scope: VerifiedScope | undefined,
  work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  if (!scope?.tenantId || !scope.workspaceId) throw new Error('Verified tenant/workspace scope is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('fw.tenant', $1, true), set_config('fw.workspace', $2, true)", [scope.tenantId, scope.workspaceId]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
