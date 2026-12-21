import assert from 'node:assert/strict';
import test from 'node:test';
import { dshUpgradeCommand, dshUpgradeScript, dshVersionCommand, parseDshVersion, normalizeDshVersion } from './ssh/dsh-upgrade.js';
import { SshService } from './ssh/ssh-service.js';

test('a remote DSH upgrade requires a DSH release version', () => {
  assert.equal(normalizeDshVersion('0.3.0-rc.3'), '0.3.0-rc.3');
  for (const invalid of ['', 'latest', '0.3.0; rm -rf ~', '0.3', undefined, null]) {
    assert.throws(() => normalizeDshVersion(invalid), TypeError);
  }
});

test('the remote DSH upgrade script verifies the result and tries nvm npm fallbacks', () => {
  const script = dshUpgradeScript('0.3.0-rc.3');
  assert.match(script, /^set -eu\n/m);
  assert.match(script, /wanted='0\.3\.0-rc\.3'/);
  assert.match(script, /"\$dsh_bin" --version/);
  assert.match(script, /npm_bin=\$\(command -v npm/);
  assert.match(script, /\.nvm\/versions\/node\/\*\/bin\/npm/);
  assert.match(script, /PATH="\$npm_dir:\$PATH" "\$npm_bin" install -g/);
  const command = dshUpgradeCommand('0.3.0-rc.3');
  assert.ok(command.startsWith('"\${SHELL:-/bin/sh}" -lc '));
  assert.ok(command.includes('wanted='));
});

test('remote DSH scripts use the saved executable and parse its version', () => {
  const script = dshUpgradeScript('0.3.0-rc.3', '~/bin/dsh');
  assert.ok(script.includes(`dsh_bin="$HOME"/'bin/dsh'`));
  assert.equal(parseDshVersion('0.3.0-rc.3\n'), '0.3.0-rc.3');
  assert.equal(parseDshVersion('DSH 0.3.0 (abcdef)\n'), '0.3.0');
  assert.equal(parseDshVersion('not a version\n'), null);
  const command = dshVersionCommand('/opt/dsh');
  assert.ok(command.startsWith('"\${SHELL:-/bin/sh}" -lc '));
  assert.match(command, /dsh_bin=.*\/opt\/dsh/);
});

function serviceFixture(connections) {
  const calls = [];
  const manager = {
    list: () => connections,
    upgradeDsh: async (options, version) => { calls.push(['upgrade', options.host, version]); return { version }; },
    disconnect: async id => { calls.push(['disconnect', id]); return { id }; },
    connect: options => { calls.push(['connect', options.host]); return { id: 'new-connection', status: 'connecting' }; },
  };
  const service = new SshService({ targets: {}, manager, localDshVersion: () => '0.3.0-rc.3' });
  service.targets.set('t1', { id: 't1', host: 'host-1', dshPath: 'dsh', profile: 'web', cwd: '' });
  return { service, calls };
}

test('upgrading a connected remote DSH reconnects it to the new release', async () => {
  const connection = { id: 'conn-1', host: 'host-1', dshPath: 'dsh', profile: 'web', cwd: '', status: 'connected' };
  const { service, calls } = serviceFixture([connection]);
  const result = await service.upgradeDsh('t1');
  assert.deepEqual(result, { upgraded: '0.3.0-rc.3', connection: { id: 'new-connection', status: 'connecting' } });
  assert.deepEqual(calls, [['upgrade', 'host-1', '0.3.0-rc.3'], ['disconnect', 'conn-1'], ['connect', 'host-1']]);
});

test('upgrading a disconnected remote DSH does not open a connection', async () => {
  const { service, calls } = serviceFixture([]);
  const result = await service.upgradeDsh('t1');
  assert.deepEqual(result, { upgraded: '0.3.0-rc.3' });
  assert.deepEqual(calls, [['upgrade', 'host-1', '0.3.0-rc.3']]);
});

test('upgrading one saved device leaves every other device alone', async () => {
  const calls = [];
  const manager = {
    list: () => [],
    probeDshVersion: async options => options.host === 'host-1' ? '0.2.0' : '0.3.0-rc.3',
    upgradeDsh: async (options, version) => { calls.push(['upgrade', options.host, version]); return { version }; },
  };
  const service = new SshService({ targets: {}, manager, localDshVersion: () => '0.3.0-rc.3' });
  service.targets.set('t1', { id: 't1', host: 'host-1', dshPath: 'dsh', profile: 'web', cwd: '' });
  service.targets.set('t2', { id: 't2', host: 'host-2', dshPath: 'dsh', profile: 'web', cwd: '' });
  const refreshed = await service.refresh();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(service.snapshot().remoteDshVersions.t1, '0.2.0');
  assert.equal(service.snapshot().remoteDshVersions.t2, '0.3.0-rc.3');
  assert.equal(service.snapshot().localDshVersion, '0.3.0-rc.3');
  const result = await service.upgradeDsh('t1');
  assert.deepEqual(result, { upgraded: '0.3.0-rc.3' });
  assert.deepEqual(calls, [['upgrade', 'host-1', '0.3.0-rc.3']]);
  assert.equal(service.snapshot().remoteDshVersions.t1, '0.3.0-rc.3');
  assert.equal(service.snapshot().remoteDshVersions.t2, '0.3.0-rc.3');
  assert.equal(refreshed.localDshVersion, '0.3.0-rc.3');
});

test('the upgrade-dsh SSH action reaches the same service path', async () => {
  const { service, calls } = serviceFixture([]);
  assert.deepEqual(await service.execute({ action: 'upgrade-dsh', id: 't1' }), { upgraded: '0.3.0-rc.3' });
  assert.deepEqual(calls, [['upgrade', 'host-1', '0.3.0-rc.3']]);
});
test('ConnectionManager.upgradeDsh spawns ssh with the upgrade command and resolves on success', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { ConnectionManager } = await import('./ssh/connection-manager.js');
  const calls = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const manager = new ConnectionManager({ sshPath: 'ssh', spawn: (_file, args) => { calls.push(args); return child; } });
  const result = manager.upgradeDsh({ host: 'host-1' }, '0.3.0-rc.3');
  child.stdout.write('session-harbor: installing @deepseek-ai/dsh@0.3.0-rc.3\n');
  child.emit('exit', 0, null);
  assert.deepEqual(await result, { version: '0.3.0-rc.3' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-2), 'host-1');
  assert.match(calls[0].at(-1), /@deepseek-ai\/dsh@\$wanted/);
  assert.ok(calls[0].at(-1).includes('0.3.0-rc.3'));
});

test('ConnectionManager.upgradeDsh rejects with the ssh output tail on failure', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { ConnectionManager } = await import('./ssh/connection-manager.js');
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const manager = new ConnectionManager({ sshPath: 'ssh', spawn: () => child });
  const result = manager.upgradeDsh({ host: 'host-1' }, '0.3.0-rc.3');
  child.stderr.write('npm ERR! network blocked\n');
  child.emit('exit', 1, null);
  await assert.rejects(result, /DSH upgrade failed \(exit 1\): npm ERR! network blocked/);
});


test('ConnectionManager.probeDshVersion reads and validates dsh --version', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { ConnectionManager } = await import('./ssh/connection-manager.js');
  const calls = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const manager = new ConnectionManager({ sshPath: 'ssh', spawn: (_file, args) => { calls.push(args); return child; } });
  const result = manager.probeDshVersion({ host: 'host-1', dshPath: '/opt/dsh' });
  child.stdout.write('0.3.0-rc.3\n');
  child.emit('exit', 0, null);
  assert.equal(await result, '0.3.0-rc.3');
  assert.equal(calls[0].at(-2), 'host-1');
  assert.match(calls[0].at(-1), /dsh_bin=.*\/opt\/dsh/);
});

test('ConnectionManager.probeDshVersion rejects unreadable versions', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { ConnectionManager } = await import('./ssh/connection-manager.js');
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const manager = new ConnectionManager({ sshPath: 'ssh', spawn: () => child });
  const result = manager.probeDshVersion({ host: 'host-1' });
  child.stderr.write('dsh was not found\n');
  child.emit('exit', 127, null);
  await assert.rejects(result, /Could not read remote DSH version \(exit 127\)/);
});
