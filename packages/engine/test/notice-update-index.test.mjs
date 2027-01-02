import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('saveGraph notice cleanup only touches open notices using the ready-occurrences partial index (#494)', () => {
  // Inspect the production SQL directly: this regression must run offline without
  // PostgreSQL or a build. With 400,000 finished occurrences from older runs,
  // these predicates let PostgreSQL exclude that history even for a wait-only run.
  const source = readFileSync(new URL('../src/graph/persistence.ts', import.meta.url), 'utf8');
  const noticeUpdates = [...source.matchAll(/`(UPDATE\s+node_occurrences\b[^`]+)`/g)]
    .map(match => match[1])
    .filter(sql => /state\s*->>\s*'notice'\s*=\s*'true'/.test(sql));
  assert.ok(noticeUpdates.length > 0, 'Locate the production notice-cancellation UPDATE');

  for (const sql of noticeUpdates) {
    const where = sql.slice(sql.indexOf('WHERE'));
    const missing = [];
    if (!/state\s*->>\s*'status'\s*=\s*'ready'/i.test(where)) missing.push("state->>'status'='ready'");
    if (!/state\s*->>\s*'cancelRequested'\s+IS\s+DISTINCT\s+FROM\s+'true'/i.test(where)) {
      missing.push("state->>'cancelRequested' IS DISTINCT FROM 'true'");
    }
    assert.deepEqual(missing, [],
      'Notice cleanup must restrict writes to open notices and qualify for metrics_ready_occurrences; '
      + 'otherwise every wait-only transition can scan finished steps from older runs. Missing predicates:\n' + sql);
  }
});
