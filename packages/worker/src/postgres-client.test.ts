import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { postgresClient } from './postgres-client.js';

test('PostgreSQL clients can use an explicit installation outside PATH', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fw-pg-client-'));
  const previous = process.env.PG_BINDIR;
  try {
    process.env.PG_BINDIR = directory;
    await assert.rejects(postgresClient('pg_dump'), /pg_dump is missing.*PG_BINDIR.*never skip/);
    const executable = join(directory, 'pg_dump');
    await writeFile(executable, '#!/bin/sh\nexit 0\n');
    await chmod(executable, 0o700);
    assert.equal(await postgresClient('pg_dump'), executable);
    await assert.rejects(postgresClient('pg_restore'), /pg_restore is missing/);
  } finally {
    if (previous === undefined) delete process.env.PG_BINDIR;
    else process.env.PG_BINDIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
