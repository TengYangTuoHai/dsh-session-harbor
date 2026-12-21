import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConnectionManager } from './ssh/connection-manager.js';
import { createSshSettingsHandler } from './ssh/host.js';
import { pluginName, pluginVersion } from './ssh/plugin-sync.js';

// Execute the actual SSH wrapper with a fixture that stands in for DSH and pnpm.
const fakeDsh = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const [command] = args;
const env = process.env;
const trace = value => appendFileSync(env.HARBOR_TEST_TRACE, JSON.stringify(value) + '\\n');
const versionFile = env.HARBOR_TEST_DSH_VERSION_FILE;
let reportedVersion = env.HARBOR_TEST_DSH_VERSION ?? '0.2.2-rc.5';
if (versionFile) {
  try { reportedVersion = readFileSync(versionFile, 'utf8').trim() || reportedVersion; } catch {}
}
if (command === '--version') {
  trace(['version']);
  process.stdout.write(reportedVersion + '\\n');
  process.exit(0);
} else if (command === 'plugin') {
  assert.deepEqual(args.slice(0, 6), ['plugin', '--profile', env.HARBOR_TEST_PROFILE, 'exec', 'node', '-e']);
  assert.equal(env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN, 'false');
  assert.equal(env.npm_config_verify_deps_before_run, 'false');
  assert.equal(process.cwd(), env.HARBOR_TEST_CWD);
  const result = spawnSync(process.execPath, args.slice(5), {
    cwd: env.HARBOR_TEST_PROFILE_DIR, env: { ...env, npm_execpath: process.argv[1] }, stdio: 'inherit',
  });
  process.exitCode = result.status ?? 1;
  if (process.exitCode && env.HARBOR_TEST_COMPAT_FAILURE === '1') {
    console.error('dsh: to accept the risk, run: dsh plugin --profile web allow-version @test/old-bundle@0.1.0 --dsh-version 0.2.2-rc.5 --accept-risk');
  }
} else if (command === 'add' || command === 'remove') {
  const [, spec, ...flags] = args;
  assert.ok(flags.includes('--ignore-scripts'));
  trace([command, spec]);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  if (command === 'add') {
    assert.ok(flags.includes('--save-exact'));
    const storeArg = flags.indexOf('--store-dir');
    if (storeArg !== -1) {
      assert.equal(flags[storeArg + 1], env.HARBOR_TEST_STORE);
      trace(['use-recorded-store']);
    }
    if (env.HARBOR_TEST_FAIL_ADD === '1' || (env.HARBOR_TEST_STORE && storeArg === -1)) {
      process.stderr.write('session-harbor ssh: plugin check complete\\nENOENT\\n');
      process.stderr.write('Error: ERR_PNPM_UNEXPECTED_STORE\\n  fixture-private-install-output');
      process.exit(1);
    }
    const [name, version] = spec.split('@');
    const directory = join('node_modules', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version }));
    manifest.dependencies ??= {};
    manifest.dependencies[name] = version;
  } else {
    assert.ok(!manifest.dsh.profile.bundles.includes(spec), 'legacy is inactive before unlinking');
    assert.ok(manifest.dsh.profile.bundles.includes('dsh-session-harbor'));
    if (env.HARBOR_TEST_FAIL_REMOVE === '1') process.exit(1);
    delete manifest.dependencies[spec];
    rmSync(join('node_modules', spec), { recursive: true, force: true });
  }
  writeFileSync('package.json', JSON.stringify(manifest));
} else {
  assert.equal(process.cwd(), env.HARBOR_TEST_CWD);
  assert.deepEqual(args.slice(0, 2), ['--profile', env.HARBOR_TEST_PROFILE]);
  assert.equal(env.DSH_SESSION_HARBOR_SSH_HOST, '1');
  trace(['start']);
  process.stdout.write('dsh web: http://127.0.0.1:12345/?token=fixture\\n');
  setInterval(() => {}, 1000);
}
`;

const legacyName = '@local/dsh-t3-session-sidebar';

async function fixture(t, { installed, legacy, fail = false, compatibilityFailure = false, failRemove = false, recordedStore = null, localDshVersion, dshVersion, upgradeNpm = false, failUpgradeNpm = false, home }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harbor-ssh-')));
  const path = join(root, "dsh's executable");
  const cwd = await mkdir(join(root, "device's workspace"), { recursive: true });
  const profileDir = await mkdir(join(root, 'profile'), { recursive: true });
  const profile = "web's profile";
  const trace = join(root, 'trace.jsonl');
  const manifestPath = join(profileDir, 'package.json');
  const manifest = { dependencies: {}, dsh: { profile: { bundles: ['base', ...(legacy ? [legacyName] : []), 'web'] } } };
  for (const [name, version] of [[pluginName, installed], [legacyName, legacy]]) {
    if (!version) continue;
    const directory = join(profileDir, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version }));
    manifest.dependencies[name] = version;
  }
  let store = '';
  if (recordedStore) {
    store = join(root, "previous store's directory", 'v11');
    await mkdir(store, { recursive: true });
    await mkdir(join(profileDir, 'node_modules'), { recursive: true });
    const metadata = recordedStore === 'json' ? JSON.stringify({ storeDir: store }) : `storeDir: ${JSON.stringify(store)}\n`;
    await writeFile(join(profileDir, 'node_modules', '.modules.yaml'), metadata);
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(path, fakeDsh, { mode: 0o700 });
  let fakeNpmDir = '';
  let versionFile = '';
  if (dshVersion !== undefined || localDshVersion !== undefined || upgradeNpm) {
    versionFile = join(root, 'dsh-version');
    await writeFile(versionFile, dshVersion ?? localDshVersion ?? '0.2.2-rc.5');
  }
  if (upgradeNpm) {
    fakeNpmDir = join(root, 'fake-npm');
    await mkdir(fakeNpmDir, { recursive: true });
    const npmScript = failUpgradeNpm
      ? `#!/bin/sh
echo "fake npm: registry unavailable" >&2
exit 1
`
      : `#!/bin/sh
case "$3" in *@*) printf '%s\\n' "\${3##*@}" > "$HARBOR_TEST_DSH_VERSION_FILE" ;; esac
`;
    await writeFile(join(fakeNpmDir, 'npm'), npmScript, { mode: 0o700 });
  }
  const manager = new ConnectionManager({
    allocatePort: async () => 43210,
    ...(localDshVersion === undefined ? {} : { localDshVersion }),
    spawn: (_file, args, options) => args.includes('-N')
      ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options)
      : spawn('/bin/sh', ['-c', args.at(-1)], { ...options, env: {
        ...process.env, ...(home ? { HOME: home } : {}), SHELL: '/bin/sh', HARBOR_TEST_PROFILE: profile, HARBOR_TEST_CWD: cwd,
        HARBOR_TEST_PROFILE_DIR: profileDir, HARBOR_TEST_TRACE: trace,
        HARBOR_TEST_FAIL_ADD: String(Number(fail)), HARBOR_TEST_FAIL_REMOVE: String(Number(failRemove)),
        HARBOR_TEST_COMPAT_FAILURE: String(Number(compatibilityFailure)), HARBOR_TEST_STORE: store,
        PATH: fakeNpmDir ? `${fakeNpmDir}:${process.env.PATH}` : process.env.PATH,
        ...(versionFile ? { HARBOR_TEST_DSH_VERSION_FILE: versionFile } : {}),
      } }),
    fetch: async () => new Response(null, {
      status: 303, headers: { location: './', 'set-cookie': ['dsh-auth-fixture', 'test; HttpOnly'].join('=') },
    }),
  });
  t.after(async () => {
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const { id } = manager.connect({ host: 'test-device', dshPath: path, profile, cwd });
  const connection = await manager.waitConnected(id).catch(error => {
    throw new Error(manager.get(id).logs.join('\n'), { cause: error });
  });
  const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { connection, events, manager, manifest: JSON.parse(await readFile(manifestPath, 'utf8')) };
}

const install = ['add', `${pluginName}@${pluginVersion}`];
for (const { name, installed, expected } of [
  { name: 'installs a missing plugin', expected: [install, ['start']] },
  { name: 'upgrades an older plugin', installed: '0.0.1', expected: [install, ['start']] },
  { name: 'skips the same version', installed: pluginVersion, expected: [['start']] },
  { name: 'keeps a newer remote version', installed: '9999.0.0', expected: [['start']] },
]) {
  test(`SSH ${name} before starting the remote host`, async t => {
    const { connection, events } = await fixture(t, { installed });
    assert.deepEqual(events, expected);
    assert.equal(connection.pluginSyncFailedVersion, undefined);
  });
}

test('SSH installs and selects Session Harbor before removing the legacy package', async t => {
  const { events, manifest, connection } = await fixture(t, { legacy: '0.2.3' });
  assert.deepEqual(events, [install, ['remove', legacyName], ['start']]);
  assert.deepEqual(manifest.dsh.profile.bundles, ['base', pluginName, 'web']);
  assert.deepEqual(manifest.dependencies, { [pluginName]: pluginVersion });
  assert.equal(connection.pluginSyncFailedVersion, undefined);
});

test('failed replacement install leaves the legacy package selected', async t => {
  const { events, manifest, connection } = await fixture(t, { legacy: '0.2.3', fail: true });
  assert.deepEqual(events, [install, ['start']]);
  assert.deepEqual(manifest.dsh.profile.bundles, ['base', legacyName, 'web']);
  assert.deepEqual(manifest.dependencies, { [legacyName]: '0.2.3' });
  assert.equal(connection.pluginSyncFailedVersion, pluginVersion);
});

test('legacy migration reuses a staged newer version and tolerates a cleanup failure', async t => {
  const { events, manifest, connection } = await fixture(t, { legacy: '0.2.3', installed: '9999.0.0', failRemove: true });
  assert.deepEqual(events, [['remove', legacyName], ['start']]);
  assert.deepEqual(manifest.dsh.profile.bundles, ['base', pluginName, 'web']);
  assert.deepEqual(manifest.dependencies, { [legacyName]: '0.2.3', [pluginName]: '9999.0.0' });
  assert.equal(connection.pluginSyncFailedVersion, undefined);
});

test('a newer legacy package remains selected when the replacement would be older', async t => {
  const { events, manifest } = await fixture(t, { legacy: '9999.0.0' });
  assert.deepEqual(events, [['start']]);
  assert.deepEqual(manifest.dsh.profile.bundles, ['base', legacyName, 'web']);
});

test('SSH upgrades an older remote DSH before starting the host', async t => {
  const { events, connection } = await fixture(t, {
    installed: pluginVersion, localDshVersion: '0.3.0-rc.4', dshVersion: '0.3.0-rc.3', upgradeNpm: true,
  });
  assert.equal(connection.status, 'connected');
  assert.deepEqual(events, [['version'], ['version'], ['version'], ['start']]);
});

test('SSH keeps an equal or newer remote DSH release', async t => {
  const equal = await fixture(t, {
    installed: pluginVersion, localDshVersion: '0.3.0-rc.4', dshVersion: '0.3.0-rc.4',
  });
  assert.deepEqual(equal.events, [['version'], ['start']]);
  const newer = await fixture(t, {
    installed: pluginVersion, localDshVersion: '0.3.0-rc.4', dshVersion: '0.3.0',
  });
  assert.deepEqual(newer.events, [['version'], ['start']]);
});

test('a failed remote DSH upgrade still starts the existing release', async t => {
  const home = await mkdtemp(join(tmpdir(), 'harbor-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { events, connection, manager } = await fixture(t, {
    installed: pluginVersion, localDshVersion: '0.3.0-rc.4', dshVersion: '0.3.0-rc.3',
    upgradeNpm: true, failUpgradeNpm: true, home,
  });
  assert.equal(connection.status, 'connected');
  assert.deepEqual(events, [['version'], ['version'], ['start']]);
  assert.ok(manager.get(connection.id).logs.some(line => line.includes('Remote DSH upgrade to 0.3.0-rc.4 failed')));
});

test('a plugin install failure leaves the SSH connection usable and surfaces the warning', async t => {
  const { connection, events, manager } = await fixture(t, { fail: true });
  assert.deepEqual(events, [install, ['start']]);
  const settings = createSshSettingsHandler({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, () => ({
    snapshot: () => ({ config: { hosts: [] }, targets: [], connections: manager.list() }),
  }));
  let payload;
  await settings({ method: 'GET' }, {
    writeHead(status) { assert.equal(status, 200); },
    end(body) { payload = JSON.parse(body); },
  });
  assert.equal(payload.connections[0].status, 'connected');
  assert.equal(payload.connections[0].pluginSyncFailedVersion, pluginVersion);
  assert.equal(payload.connections[0].pluginSyncErrorCode, 'ERR_PNPM_UNEXPECTED_STORE');
  assert.doesNotMatch(JSON.stringify(payload), /fixture-private-install-output/);
  const disconnected = await manager.disconnect(connection.id);
  assert.equal(disconnected.pluginSyncFailedVersion, undefined);
  assert.equal(disconnected.pluginSyncErrorCode, undefined);
});

for (const recordedStore of ['json', 'yaml']) {
  test(`an unexpected pnpm store retries with the recorded ${recordedStore} path`, async t => {
    const { connection, events } = await fixture(t, { recordedStore });
    assert.deepEqual(events, [install, install, ['use-recorded-store'], ['start']]);
    assert.equal(connection.pluginSyncFailedVersion, undefined);
    assert.equal(connection.pluginSyncErrorCode, undefined);
  });
}

test('a DSH compatibility rejection identifies the package and runtime', async t => {
  const { connection } = await fixture(t, { fail: true, compatibilityFailure: true });
  assert.equal(connection.pluginSyncErrorCode, 'DSH_INCOMPATIBLE_PLUGIN (@test/old-bundle@0.1.0, DSH 0.2.2-rc.5)');
});
