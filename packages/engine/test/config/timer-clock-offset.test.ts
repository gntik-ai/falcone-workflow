import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadRuntimeConfig, RuntimeConfigError } from '../../src/config/index.js';
import { validFixtures } from '../../src/config/fixtures.js';
import { startRuntime } from '../../src/main.js';

const env = { ...validFixtures.engine, FW_DB_RUNTIME_USER: randomUUID(), FW_DB_RUNTIME_PASSWORD: randomUUID() };
const key = 'FW_TEST_TIMER_CLOCK_OFFSET_MS';

test('timer clock offset is unset by default in production and test profiles', () => {
  for (const profile of [undefined, 'production', 'test', 'unknown']) {
    const config = loadRuntimeConfig({ ...env, FW_PROFILE: profile });
    assert.equal(config.profile, profile === 'test' ? 'test' : 'production');
    assert.ok(config.role === 'engine');
    assert.equal(config.testTimerClockOffsetMs, undefined);
  }
});

test('test profile loads and logs valid timer clock offsets including zero', () => {
  for (const offset of [0, 31_536_000_000, Number.MAX_SAFE_INTEGER]) {
    const lines: string[] = [];
    const { config, server } = startRuntime({ env: { ...env, FW_PROFILE: 'test', [key]: String(offset) }, listen: false, log: line => lines.push(line) });
    assert.ok(config.role === 'engine');
    assert.equal(config.testTimerClockOffsetMs, offset);
    assert.ok(lines.map(line => JSON.parse(line)).some(entry => entry.event === 'test_timer_clock_offset_configured' && entry.testTimerClockOffsetMs === offset));
    server.close();
  }
});

test('timer clock offset fails closed outside explicit test profile', () => {
  for (const profile of [undefined, 'production', 'unknown', 'TEST', ' test ']) {
    assert.throws(() => loadRuntimeConfig({ ...env, FW_PROFILE: profile, [key]: '0' }), error => error instanceof RuntimeConfigError && error.code === 'INVALID_VALUE' && error.key === key);
  }
});

test('test profile rejects malformed and negative timer clock offsets', () => {
  for (const offset of ['', '-1', '1.5', 'NaN', 'Infinity', '1e3', ' 1', '+1', '9007199254740992']) {
    assert.throws(() => loadRuntimeConfig({ ...env, FW_PROFILE: 'test', [key]: offset }), error => error instanceof RuntimeConfigError && error.code === 'INVALID_VALUE' && error.key === key);
  }
});

test('timer clock offset changes no other runtime settings', () => {
  const input = { ...env, FW_PROFILE: 'test' };
  const baseline = loadRuntimeConfig(input);
  const configured = loadRuntimeConfig({ ...input, [key]: '31536000000' }, undefined, () => {});
  assert.ok(configured.role === 'engine');
  const { testTimerClockOffsetMs, ...rest } = configured;
  assert.equal(testTimerClockOffsetMs, 31_536_000_000);
  assert.deepEqual(rest, { ...baseline });
});
