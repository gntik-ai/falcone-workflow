/** Credential values are supplied in memory by the caller, never stored in fixtures. */
export const validFixtures = {
  engine: { FW_ROLE: 'engine', FW_CONFIG_VERSION: '1', FW_DB_RUNTIME_URL: 'postgresql://db/workflow', FW_KAFKA_BROKERS: 'kafka:9092', FW_DB_BUDGET_TOTAL: '20' },
  worker: { FW_ROLE: 'worker', FW_CONFIG_VERSION: '1', FW_DB_RUNTIME_URL: 'postgresql://db/workflow', FW_KAFKA_BROKERS: 'kafka:9092', FW_S3_ENDPOINT: 'https://s3.example', FW_CREDENTIAL_SERVICE_URL: 'https://credentials.example', FW_SERVERLESS_URL: 'https://serverless.example' },
  evaluator: { FW_ROLE: 'evaluator', FW_CONFIG_VERSION: '1' },
} as const;
export const invalidFixtures = [
  { values: { FW_UNRECOGNIZED: 'x' }, code: 'UNKNOWN_KEY', key: 'FW_UNRECOGNIZED' },
  { values: { FW_DB_RUNTIME_URL: 'postgresql://db/workflow' }, code: 'ROLE_KEY_NOT_ALLOWED', key: 'FW_DB_RUNTIME_URL' },
  { values: { FW_CONFIG_VERSION: '2' }, code: 'UNSUPPORTED_VERSION', key: 'FW_CONFIG_VERSION' },
] as const;
