import { execFile } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Distribution packages do not always expose versioned PostgreSQL tools on PATH.
// PG_BINDIR also supports sandbox-provided clients without changing global PATH.
export async function postgresClient(program: 'pg_dump' | 'pg_restore'): Promise<string> {
  const candidates: string[] = [];
  if (process.env.PG_BINDIR) candidates.push(join(process.env.PG_BINDIR, program));
  else {
    for (const directory of (process.env.PATH ?? '').split(':').filter(Boolean)) candidates.push(join(directory, program));
    try {
      const { stdout } = await exec('pg_config', ['--bindir'], { timeout: 5000 });
      candidates.push(join(stdout.trim(), program));
    } catch { /* pg_config is optional; client availability is checked below. */ }
    try {
      const versions = (await readdir('/usr/lib/postgresql')).filter(v => /^\d+$/.test(v)).sort((a, b) => Number(b) - Number(a));
      for (const version of versions) candidates.push(join('/usr/lib/postgresql', version, 'bin', program));
    } catch { /* Not a Debian-style installation. */ }
  }
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; }
    catch { /* Try the next installed location. */ }
  }
  throw new Error(`${program} is missing; install PostgreSQL clients >=16 and put them on PATH or set PG_BINDIR to their bin directory (tests never skip)`);
}
