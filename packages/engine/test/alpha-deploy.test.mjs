import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('both alpha Dockerfiles configure deploy for the pnpm version installed in the image', () => {
  const { packageManager } = JSON.parse(read('package.json'));
  const ci = read('.github/workflows/ci.yml');
  const ciVersion = ci.match(/PNPM_VERSION:\s*'([^']+)'/)?.[1];
  assert.equal(packageManager, `pnpm@${ciVersion}`);
  let imageVersion;

  for (const role of ['engine', 'worker']) {
    const path = `deploy/alpha/Dockerfile.${role}`;
    const dockerfile = read(path).replace(/\\\r?\n/g, ' ');
    const build = dockerfile.split(/^FROM /m)[1];
    assert.ok(build, `${path} must have a build stage`);
    const deploy = build.match(/^RUN .*\bdeploy\b.*$/m)?.[0];
    assert.ok(deploy, `${path} must deploy its production package to /out`);
    assert.match(deploy, /--prod\b/);
    assert.match(deploy, /\/out\b/);

    assert.match(build, /\bcorepack enable\b/);
    assert.match(build, /^ENV COREPACK_ENABLE_PROJECT_SPEC=0$/m);
    const version = build.match(/corepack prepare pnpm@([\d.]+) --activate/)?.[1];
    assert.ok(version, `${path} must explicitly select its deploy pnpm`);
    imageVersion ??= version;
    assert.equal(version, imageVersion, 'both images must use the same deploy pnpm');
    assert.match(deploy, /--config\.force-legacy-deploy=true\s+deploy\b/);
  }
});
