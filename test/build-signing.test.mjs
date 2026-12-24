import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function buildWithSigningMode(t, { adhoc = false } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lg-build-signing-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fsp.mkdir(bin);
  const securityLog = path.join(root, 'security.log');
  const codesignLog = path.join(root, 'codesign.log');

  await fsp.writeFile(
    path.join(bin, 'swiftc'),
    '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then shift; mkdir -p "$(dirname "$1")"; printf "#!/bin/sh\\nexit 0\\n" > "$1"; chmod +x "$1"; exit 0; fi; shift; done\nexit 2\n',
    { mode: 0o755 },
  );
  await fsp.writeFile(
    path.join(bin, 'codesign'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${codesignLog}"\n`,
    { mode: 0o755 },
  );
  await fsp.writeFile(
    path.join(bin, 'security'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${securityLog}"\ncase "$*" in *"find-certificate"*) echo 'SHA-1 hash: FAKE-CI-IDENTITY'; exit 0;; esac\nexit 0\n`,
    { mode: 0o755 },
  );

  const appBundle = path.join(root, 'LocalGravity.app');
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    APP_BUNDLE_OVERRIDE: appBundle,
    ...(adhoc ? { LOCALGRAVITY_ADHOC_SIGNING: '1' } : {}),
  };
  const result = spawnSync('bash', [path.join(repoRoot, 'scripts/build-app.sh')], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return {
    securityCalls: fs.existsSync(securityLog) ? fs.readFileSync(securityLog, 'utf8') : '',
    codesignCalls: fs.readFileSync(codesignLog, 'utf8'),
  };
}

test('CI ad-hoc signing skips local signing-identity setup', async (t) => {
  const { securityCalls, codesignCalls } = await buildWithSigningMode(t, { adhoc: true });
  assert.equal(securityCalls, '', 'CI build must not query or mutate the login keychain');
  assert.match(codesignCalls, /--sign - /, 'CI output is still ad-hoc signed for verification');
  assert.match(codesignCalls, /--options runtime/, 'hardened runtime flags apply in CI mode too');
});

test('normal local builds keep the stable signing-identity path', async (t) => {
  const { securityCalls, codesignCalls } = await buildWithSigningMode(t);
  assert.match(securityCalls, /find-certificate/, 'local build checks for its stable certificate');
  assert.match(codesignCalls, /--sign FAKE-CI-IDENTITY /);
  assert.match(codesignCalls, /--options runtime/, 'hardened runtime flags apply to identity signing');
});

for (const [failure, tool, script] of [
  ['does not compile', 'swiftc', 'echo "error: does not compile" >&2\nexit 1'],
  // Only the last step, moving the finished app into place, fails.
  ['cannot be moved into place', 'mv', 'case "$1 $2" in *-build.*/LocalGravity.app\\ *) exit 1;; esac\nexec /bin/mv "$@"'],
]) test(`a build that ${failure} leaves the installed app as it was`, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lg-build-fail-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fsp.mkdir(bin);
  const compiles = 'while [ "$1" != "-o" ]; do shift; done\nprintf "#!/bin/sh\\n" > "$2"\nchmod +x "$2"';
  for (const [name, body] of [['swiftc', compiles], ['codesign', 'exit 0'], [tool, script]]) {
    await fsp.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const appBundle = path.join(root, 'apps', 'LocalGravity.app');
  await fsp.mkdir(path.join(appBundle, 'Contents'), { recursive: true });
  await fsp.writeFile(path.join(appBundle, 'Contents', 'working-version'), 'yes');

  const result = spawnSync('bash', [path.join(repoRoot, 'scripts/build-app.sh')], {
    cwd: repoRoot,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APP_BUNDLE_OVERRIDE: appBundle, LOCALGRAVITY_ADHOC_SIGNING: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(appBundle, 'Contents', 'working-version'), 'utf8'), 'yes');
  assert.deepEqual(await fsp.readdir(path.join(root, 'apps')), ['LocalGravity.app'], 'no half-built copy is left behind');
});
