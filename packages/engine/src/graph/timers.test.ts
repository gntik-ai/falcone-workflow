import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import type pg from 'pg';
import { fireDueTimer } from './timers.js';

test('idle timer polling prepares no graph worker', async () => {
  let workers = 0;
  const hook = createHook({init(_id,type) { if (type === 'WORKER') workers++; }});
  const client = Object.assign(new EventEmitter(), {async query() { return {rows:[]}; }, release() {}});
  const pool = {async connect() { return client; }} as unknown as pg.Pool;
  hook.enable();
  try {
    assert.equal(await fireDueTimer(pool,{tenantId:'idle',workspaceId:'idle'}),false);
    assert.equal(workers,0);
  } finally { hook.disable(); }
});
