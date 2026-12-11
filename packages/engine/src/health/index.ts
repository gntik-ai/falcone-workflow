import type { RuntimeConfig } from '../config/index.js';

export interface DatabaseHealth {
  readonly reachable: boolean;
  readonly runtimeRole: boolean;
  readonly schemaCompatible: boolean;
}
export type DatabaseCheck = () => Promise<DatabaseHealth>;
export interface Readiness {
  readonly ready: boolean;
  readonly reason: 'ready' | 'config_not_loaded' | 'database_unavailable' | 'runtime_role_required' | 'schema_incompatible';
  readonly dispatchHold: boolean;
}
/** Liveness deliberately does not depend on configuration or external services. */
export function liveness(): { healthy: true } { return { healthy: true }; }
export async function readiness(config: RuntimeConfig | undefined, check: DatabaseCheck): Promise<Readiness> {
  const dispatchHold = config?.role === 'engine' && config.dispatchHold;
  const result = (reason: Readiness['reason']): Readiness => ({ ready: reason === 'ready', reason, dispatchHold });
  if (!config) return result('config_not_loaded');
  // Evaluators have no database access or database credential inputs.
  if (config.role === 'evaluator') return result('ready');
  try {
    const db = await check();
    if (!db.reachable) return result('database_unavailable');
    if (!db.runtimeRole) return result('runtime_role_required');
    if (!db.schemaCompatible) return result('schema_incompatible');
    return result('ready');
  } catch { return result('database_unavailable'); }
}
