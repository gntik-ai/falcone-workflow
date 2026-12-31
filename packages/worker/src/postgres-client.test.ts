import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
    await writeFile(executable, '#!/bin/sh\necho "pg_dump (PostgreSQL) 18.1"\n');
    assert.equal(await postgresClient('pg_dump', 16), executable);
    await assert.rejects(postgresClient('pg_dump', 19), /missing for PostgreSQL major 19/);
    await writeFile(executable, '#!/bin/sh\necho "pg_dump (PostgreSQL) 15.9"\n');
    await assert.rejects(postgresClient('pg_dump', 15), /missing for PostgreSQL major 15/);
    await writeFile(executable, '#!/bin/sh\necho "pg_dump (PostgreSQL) 16.2"\n');
    assert.equal(await postgresClient('pg_dump', 16), executable);
    await assert.rejects(postgresClient('pg_restore'), /pg_restore is missing/);
  } finally {
    if (previous === undefined) delete process.env.PG_BINDIR;
    else process.env.PG_BINDIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('PostgreSQL discovery passes over a newer PATH client for a matching major', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fw-pg-client-'));
  const previousPath = process.env.PATH;
  const previousBindir = process.env.PG_BINDIR;
  try {
    delete process.env.PG_BINDIR;
    const matching = join(directory, 'matching');
    await mkdir(matching);
    for (const [location, version] of [[directory, 100], [matching, 99]] as const) {
      const executable = join(location, 'pg_dump');
      await writeFile(executable, `#!/bin/sh\necho "pg_dump (PostgreSQL) ${version}.1"\n`);
      await chmod(executable, 0o700);
    }
    process.env.PATH = `${directory}:${matching}`;
    assert.equal(await postgresClient('pg_dump', 99), join(matching, 'pg_dump'));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousBindir === undefined) delete process.env.PG_BINDIR;
    else process.env.PG_BINDIR = previousBindir;
    await rm(directory, { recursive: true, force: true });
  }
});
