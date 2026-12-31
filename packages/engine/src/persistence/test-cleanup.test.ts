import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { observeTestPool } from './test-cleanup.js';

test('test pool handles backend termination while end waits for a checked-out client', { timeout: 15_000 }, async () => {
  const pool = observeTestPool(new pg.Pool({ max: 1 }));
  const admin = new pg.Client();
  await admin.connect();
  try {
    const client = await pool.connect();
    let released = false;
    const release = () => { if (!released) { released = true; client.release(true); } };
    try {
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const guarded = client.listenerCount('error') > 0;
      const terminated = new Promise<void>(resolve => client.once('error', () => { release(); resolve(); }));
      const closing = pool.end();
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
      await terminated;
      await closing;
      assert.ok(guarded, 'test helper must retain a client error listener');
    } finally { release(); }
  } finally {
    if (!pool.ending) await pool.end();
    await admin.end();
  }
});

test('test pool accepts only administrator termination after closing begins', async () => {
  const pool = observeTestPool(new pg.Pool());
  const termination = Object.assign(new Error('terminated'), { code: '57P01' });
  assert.throws(() => pool.emit('error', termination), error => error === termination);
  await pool.end();
  assert.doesNotThrow(() => pool.emit('error', termination));
  const unexpected = Object.assign(new Error('unexpected'), { code: '08006' });
  assert.throws(() => pool.emit('error', unexpected), error => error === unexpected);
});
