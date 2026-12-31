import { execFile } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Distribution packages do not always expose versioned PostgreSQL tools on PATH.
// PG_BINDIR also supports sandbox-provided clients without changing global PATH.
export async function postgresClient(program: 'pg_dump' | 'pg_restore', major?: number): Promise<string> {
  const candidates: string[] = [];
  if (process.env.PG_BINDIR) candidates.push(join(process.env.PG_BINDIR, program));
  else {
    if (major !== undefined) candidates.push(join('/usr/lib/postgresql', String(major), 'bin', program));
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
  let fallback: string | undefined;
  for (const candidate of new Set(candidates)) {
    try {
      await access(candidate, constants.X_OK);
      if (major !== undefined) {
        const { stdout } = await exec(candidate, ['--version'], { timeout: 5000 });
        const version = Number(stdout.match(/(\d+)\./)?.[1]);
        if (!Number.isFinite(version) || version < Math.max(16, major)) continue;
        if (version !== major) { fallback ??= candidate; continue; }
      }
      return candidate;
    }
    catch { /* Try the next installed location. */ }
  }
  if (fallback) return fallback;
  throw new Error(`${program} is missing${major === undefined ? '' : ` for PostgreSQL major ${major} (requires a client >=${Math.max(16, major)})`}; install PostgreSQL clients >=16 and put them on PATH or set PG_BINDIR to their bin directory (tests never skip)`);
}
