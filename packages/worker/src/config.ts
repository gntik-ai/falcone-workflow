import type { SecretReference } from '@falcone-workflow/engine';

export const ALPHA_INVOKE_ROUTE_CONFIG_VERSION = 1 as const;

/** Installation data only. Never populate this from a task, run or workflow. */
export interface AlphaInvokeRouteConfig {
  readonly schemaVersion: typeof ALPHA_INVOKE_ROUTE_CONFIG_VERSION;
  readonly invokeRouteSecret: Readonly<SecretReference>;
}

const denied = (): never => { throw new Error('Invalid alpha invoke-route installation configuration'); };
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return denied();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key)) ||
    keys.some(key => !descriptors[key] || !Object.hasOwn(descriptors[key]!, 'value'))) return denied();
  return value as Record<string, unknown>;
}

/** Pure, fail-closed validation; performs no provider, file or network calls.
 * Unknown fields (including alternate references/overrides) are refused.
 * Errors never include supplied names, values or provider diagnostics. */
export function loadAlphaInvokeRouteConfig(input: unknown): AlphaInvokeRouteConfig {
  try {
    const config = record(input, ['schemaVersion', 'invokeRouteSecret']);
    if (config.schemaVersion !== ALPHA_INVOKE_ROUTE_CONFIG_VERSION) return denied();
    const reference = record(config.invokeRouteSecret, ['name', 'key']);
    const { name, key } = reference;
    if (typeof name !== 'string' || name.length > 253 ||
      !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/.test(name) ||
      typeof key !== 'string' || key.length > 253 || !/^[A-Za-z0-9._-]+$/.test(key)) return denied();
    return Object.freeze({ schemaVersion: ALPHA_INVOKE_ROUTE_CONFIG_VERSION,
      invokeRouteSecret: Object.freeze({ name, key }) });
  } catch { return denied(); }
}
