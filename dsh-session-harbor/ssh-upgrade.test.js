import assert from 'node:assert/strict';
import test from 'node:test';
import { dshUpgradeCommand, dshUpgradeScript, normalizeDshVersion } from './ssh/dsh-upgrade.js';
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
  assert.match(script, /dsh --version/);
  assert.match(script, /npm_bin=\$\(command -v npm/);
  assert.match(script, /\.nvm\/versions\/node\/\*\/bin\/npm/);
  const command = dshUpgradeCommand('0.3.0-rc.3');
  assert.ok(command.startsWith('"\${SHELL:-/bin/sh}" -lc '));
  assert.ok(command.includes('wanted='));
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
