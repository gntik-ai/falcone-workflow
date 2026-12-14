/** Standalone ctr-engine-runtime-config role contract; no credential or connector routes. */
export interface TestDispatcherConfig {
  readonly role: 'test-dispatcher';
  readonly engineProtocolEndpoint: string;
}

export type TestDispatcherConfigResult =
  | { readonly accepted: true; readonly config: TestDispatcherConfig }
  | { readonly accepted: false; readonly code: 'INVALID_OBJECT' | 'UNKNOWN_KEY' | 'MISSING_KEY' | 'INVALID_VALUE'; readonly key: PropertyKey };

/** Pure, deny-by-default validation. Rejections identify keys, never their values. */
export function validateTestDispatcherConfig(input: unknown): TestDispatcherConfigResult {
  const reject = (code: Extract<TestDispatcherConfigResult, { accepted: false }>['code'], key: PropertyKey): TestDispatcherConfigResult => ({ accepted: false, code, key });
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return reject('INVALID_OBJECT', 'config');
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return reject('INVALID_OBJECT', 'config');
  for (const key of Reflect.ownKeys(input)) {
    if (key !== 'role' && key !== 'engineProtocolEndpoint') return reject('UNKNOWN_KEY', key);
  }
  // Read only own data properties: inherited values and accessors are not configuration.
  const values: Record<string, unknown> = {};
  for (const key of ['role', 'engineProtocolEndpoint'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor) return reject('MISSING_KEY', key);
    if (!('value' in descriptor)) return reject('INVALID_VALUE', key);
    values[key] = descriptor.value;
  }
  if (values.role !== 'test-dispatcher') return reject('INVALID_VALUE', 'role');
  const endpoint = values.engineProtocolEndpoint;
  if (typeof endpoint !== 'string' || /[\s\\]/.test(endpoint) || !/^https?:\/\//.test(endpoint)) return reject('INVALID_VALUE', 'engineProtocolEndpoint');
  try {
    const url = new URL(endpoint);
    if (!url.hostname || url.username || url.password || endpoint.includes('@') || /[?#]/.test(endpoint)) return reject('INVALID_VALUE', 'engineProtocolEndpoint');
  } catch {
    return reject('INVALID_VALUE', 'engineProtocolEndpoint');
  }
  return { accepted: true, config: Object.freeze({ role: 'test-dispatcher', engineProtocolEndpoint: endpoint }) };
}
