import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLoader, validateMatrix, loadMatrix, MATRIX_VERSION } from '@falcone-workflow/contract-fixtures';

const examples = new URL('../examples/', import.meta.url);
for (const name of ['repository', 'deployed-observation', 'migration-blocker']) {
  test(`cookbook ${name} matrix validates and loads by explicit id/version`, async () => {
    const matrix = validateMatrix(JSON.parse(await readFile(new URL(`${name}.json`, examples), 'utf8')));
    assert.equal(matrix.entries.length, 1);
    assert.deepEqual(createLoader([matrix]).loadFixture(`synthetic-${name}`, `authoring-${name}-v1`), matrix.entries[0]);
    assert.deepEqual(loadMatrix(MATRIX_VERSION).entries, []);
  });
}

test('documented Node ESM walkthrough validates and loads an edited JSON copy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fixture-authoring-'));
  try {
    const matrix = JSON.parse(await readFile(new URL('repository.json', examples), 'utf8'));
    matrix.entries[0].fixture.expected.status = 204;
    const path = join(directory, 'edited.json');
    await writeFile(path, JSON.stringify(matrix));
    const output = execFileSync(process.execPath, [new URL('load-fixture.mjs', examples).pathname, path], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), matrix.entries[0]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
