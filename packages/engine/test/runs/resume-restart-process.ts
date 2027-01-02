/** Test subprocess: continues a committed run with no state from the request process. */
import assert from 'node:assert/strict';
import pg from 'pg';
import { beginTaskInvoke, claimTask } from '../../src/tasks/index.js';
import { completeTask } from '../../src/runs/index.js';

const pool = new pg.Pool(JSON.parse(process.env.FW_RESUME_TEST_DATABASE!));
const scope = { tenantId: 'continuation', workspaceId: 'w', actorSubject: 'test' };
const calls: string[] = [];
try {
  for (const [nodeId, output] of [['b', 'B'], ['c', 'C']]) {
    const claim = await claimTask(pool, scope, { alpha: true, omitInvokeReferences: true,
      async credentialForRun() { throw Error('Hosted claims must not resolve an invoke credential'); } }, ['http.request']);
    assert.ok(claim);
    assert.equal(claim.runId, process.env.FW_RESUME_TEST_RUN);
    assert.equal(claim.nodeId, nodeId);
    if (nodeId === 'b') assert.deepEqual(claim.input, { previous: { value: 'A' } });
    assert.equal(await beginTaskInvoke(pool, scope, claim), true);
    calls.push(claim.nodeId!);
    assert.equal((await completeTask(pool, scope, { ...claim, expectedRevision: BigInt(claim.expectedRevision),
      result: { status: 'completed', output } })).status, 'committed');
  }
  process.stdout.write(JSON.stringify(calls));
} finally { await pool.end(); }
