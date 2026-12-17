import assert from 'node:assert/strict';
import { access, readdir } from 'node:fs/promises';
import { test } from 'node:test';

// Compiled location: <package>/dist/test-build/test/metrics/build-output.test.js.
const packageDirectory = new URL('../../../../', import.meta.url);

test('production build emits the package entry point and metrics without JavaScript in test sources', async () => {
  for (const path of ['dist/index.js', 'dist/index.d.ts', 'dist/metrics/index.js']) {
    await access(new URL(path, packageDirectory));
  }
  const entry = await import(new URL('dist/index.js', packageDirectory).href) as { ENGINE_NAME: string };
  assert.equal(entry.ENGINE_NAME, 'falcone-workflow');
  const files = await readdir(new URL('test/', packageDirectory), { recursive: true });
  assert.deepEqual(files.filter(file => !file.startsWith('dist/') && file.endsWith('.js')), []);
});

test('production build excludes transition test fixtures', async () => {
  for (const fixture of ['transitions/contract', 'transitions/race-process', 'persistence/outbox-simulator']) {
    for (const extension of ['js', 'd.ts', 'js.map']) {
      await assert.rejects(access(new URL('dist/' + fixture + '.' + extension, packageDirectory)), { code: 'ENOENT' });
    }
  }
});
