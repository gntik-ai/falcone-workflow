import type { TransactionOutbox } from '../../src/transitions/index.js';
/** NON-PRODUCTION fixture. Does not establish STO-03 durability or relay coverage.
 * The test owns its table; this is deliberately absent from engine migrations.
 */
export const nonProductionOutboxSimulator: TransactionOutbox = {
  async append(client, scope, runId, records) {
    for (const record of records) await client.query(
      'INSERT INTO test_outbox_simulator (tenant_id,workspace_id,run_id,id,payload) VALUES ($1,$2,$3,$4,$5)',
      [scope.tenantId, scope.workspaceId, runId, record.id, JSON.stringify(record.payload)]);
  }
};
