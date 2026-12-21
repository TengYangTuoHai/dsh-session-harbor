import { randomUUID } from 'node:crypto';
import { readSshConfig } from './ssh-config.js';
import { ConnectionManager, validateConnectOptions } from './connection-manager.js';
import { AutoConnect } from './auto-connect.js';
import { normalizeDshVersion } from './dsh-upgrade.js';

const MAX_TARGETS = 200;
const MAX_LABEL = 120;
const REMOTE_VERSION_TTL_MS = 30000;
const REMOTE_VERSION_CONCURRENCY = 4;

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value;
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(value)) throw new Error('Invalid target or connection ID');
  return value;
}

export function normalizeTarget(value) {
  object(value, 'Target');
  const options = validateConnectOptions(value);
  const label = value.label === undefined || value.label === '' ? options.host : value.label;
  if (typeof label !== 'string' || label.length > MAX_LABEL || /[\x00-\x1f\x7f]/u.test(label)) {
    throw new Error('Connection name must be at most 120 characters without control characters');
  }
  return { id: value.id === undefined ? randomUUID() : identifier(value.id), label: label.trim() || options.host, ...options };
}

/** Saved device settings and connection lifecycle. Only connection options are persisted. */
export class SshService {
  constructor({ targets, manager, configPath, readConfig = readSshConfig, localDshVersion, remoteDshVersion, onDshUpgraded, remoteVersionTtlMs = REMOTE_VERSION_TTL_MS, ...managerOptions }) {
    this.table = targets;
    const onDshAligned = async (settings, version) => {
      for (const target of this.targets.values()) {
        if (target.host !== settings.host || (target.dshPath ?? 'dsh') !== (settings.dshPath ?? 'dsh')) continue;
        this.versionGeneration.set(target.id, (this.versionGeneration.get(target.id) ?? 0) + 1);
        this.remoteVersions.set(target.id, { key: targetVersionKey(target), version, error: null, checkedAt: Date.now() });
        try { await this.onDshUpgraded?.(target.id, version); } catch { /* the upgrade itself succeeded */ }
      }
    };
    this.manager = manager ?? new ConnectionManager({
      ...managerOptions,
      ...(configPath ? { configPath } : {}),
      ...(localDshVersion === undefined ? {} : { localDshVersion }),
      onDshAligned,
    });
    this.configPath = configPath;
    this.readConfig = readConfig;
    this.localDshVersion = localDshVersion;
    this.remoteDshVersion = remoteDshVersion;
    this.onDshUpgraded = onDshUpgraded;
    this.remoteVersionTtlMs = remoteVersionTtlMs;
    this.targets = new Map();
    this.config = { path: configPath ?? '~/.ssh/config', hosts: [], warnings: [] };
    this.writeQueue = Promise.resolve();
    this.disposed = false;
    this.autoConnect = undefined;
    this.autoConnectFollow = undefined;
    this.remoteVersions = new Map();
    this.versionGeneration = new Map();
    this.versionProbes = new Map();
    this.versionQueue = [];
    this.versionQueued = new Set();
    this.versionActive = 0;
  }

  async initialize() {
    for (const [id, value] of this.table.entries()) {
      const target = normalizeTarget({ ...object(value, 'Saved target'), id });
      this.targets.set(id, target);
    }
    await this.reloadConfig();
    return this;
  }

  async reloadConfig() {
    this.config = await this.readConfig(this.configPath ? { configPath: this.configPath } : {});
  }

  snapshot() {
    const remoteDshVersions = {};
    for (const target of this.targets.values()) {
      const version = this.remoteVersionOf(target);
      if (version) remoteDshVersions[target.id] = version;
    }
    return {
      config: structuredClone(this.config),
      targets: [...this.targets.values()].map(value => ({ ...value })),
      connections: this.manager.list(),
      ...(this.autoConnect ? { autoConnect: this.autoConnect.status() } : {}),
      localDshVersion: this.localVersionOf(),
      remoteDshVersions,
    };
  }

  async refresh() {
    await this.reloadConfig();
    this.scheduleVersionProbes(true);
    return this.snapshot();
  }

  localVersionOf() {
    const source = this.localDshVersion;
    try {
      const value = typeof source === 'function' ? source() : source;
      return normalizeDshVersion(value);
    } catch {
      return null;
    }
  }

  remoteVersionOf(target) {
    const key = targetVersionKey(target);
    const cached = this.remoteVersions.get(target.id);
    if (cached && cached.key === key) return cached.version ?? this.fallbackRemoteVersion(target.id);
    return this.fallbackRemoteVersion(target.id);
  }

  fallbackRemoteVersion(targetId) {
    if (typeof this.remoteDshVersion !== 'function') return null;
    try {
      const value = this.remoteDshVersion(targetId);
      return typeof value === 'string' && value ? value : null;
    } catch {
      return null;
    }
  }

  /** Refresh remote DSH versions in the background so the settings list can align actions. */
  scheduleVersionProbes(force = false) {
    if (this.disposed || typeof this.manager?.probeDshVersion !== 'function') return;
    const now = Date.now();
    for (const target of this.targets.values()) {
      if (this.versionProbes.has(target.id) || this.versionQueued.has(target.id)) continue;
      const key = targetVersionKey(target);
      const cached = this.remoteVersions.get(target.id);
      if (!force && cached && cached.key === key && now - cached.checkedAt < this.remoteVersionTtlMs) continue;
      this.versionQueued.add(target.id);
      this.versionQueue.push({ id: target.id, key, target: { ...target }, generation: this.versionGeneration.get(target.id) ?? 0 });
    }
    this.drainVersionQueue();
  }

  drainVersionQueue() {
    while (!this.disposed && this.versionActive < REMOTE_VERSION_CONCURRENCY && this.versionQueue.length) {
      const job = this.versionQueue.shift();
      this.versionQueued.delete(job.id);
      if (this.versionProbes.has(job.id)) continue;
      this.versionActive += 1;
      const promise = Promise.resolve()
        .then(() => this.manager.probeDshVersion(validateConnectOptions(job.target)))
        .then(version => {
          let normalized = null;
          let failure = null;
          try { if (typeof version === 'string' && version) normalized = normalizeDshVersion(version); } catch { failure = 'Invalid remote DSH version'; }
          this.recordVersion(job, normalized, failure);
        }, error => {
          this.recordVersion(job, null, error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          this.versionActive -= 1;
          this.versionProbes.delete(job.id);
          this.drainVersionQueue();
        });
      this.versionProbes.set(job.id, { key: job.key, promise });
    }
  }

  recordVersion(job, version, error) {
    const current = this.targets.get(job.id);
    if (!current || targetVersionKey(current) !== job.key) return;
    if ((this.versionGeneration.get(job.id) ?? 0) !== job.generation) return;
    this.remoteVersions.set(job.id, { key: job.key, version, error, checkedAt: Date.now() });
  }

  serialize(operation) {
    const pending = this.writeQueue.then(() => {
      if (this.disposed) throw new Error('SSH plugin has stopped');
      return operation();
    });
    this.writeQueue = pending.catch(() => {});
    return pending;
  }

  async execute(request) {
    if (this.disposed) throw new Error('SSH plugin has stopped');
    object(request, 'Request');
    switch (request.action) {
      case 'list': return this.snapshot();
      case 'refresh': return this.refresh();
      case 'save': return this.serialize(async () => {
        const target = normalizeTarget(request.target);
        const matchingId = this.targetIdForConnection(target);
        if (matchingId && matchingId !== target.id) return { target: { ...this.targets.get(matchingId) } };
        if (this.targets.has(target.id) && matchingId !== target.id) throw new Error('Remove the saved SSH target before changing its connection options');
        if (!this.targets.has(target.id) && this.targets.size >= MAX_TARGETS) throw new Error('At most 200 saved SSH connections are supported');
        await this.table.put(target.id, target);
        this.targets.set(target.id, target);
        return { target: { ...target } };
      });
      case 'remove': return this.serialize(async () => {
        const id = identifier(request.id);
        if (!this.targets.has(id)) return { removed: false };
        await this.table.delete(id);
        this.autoConnect?.suppress(id);
        const live = this.connectionFor(id);
        const stopping = live && this.manager.disconnect(live.id);
        this.targets.delete(id);
        this.remoteVersions.delete(id);
        this.versionGeneration.delete(id);
        await stopping;
        return { removed: true };
      });
      case 'connect': return this.connectTarget(request.id);
      case 'disconnect': return this.serialize(async () => {
        const id = identifier(request.id);
        const state = this.manager.get(id);
        if (!state) throw new Error('SSH connection was not found');
        const targetId = this.targetIdForConnection(state);
        if (targetId) this.autoConnect?.suppress(targetId);
        await this.manager.disconnect(id);
        return { connection: this.manager.get(id) };
      });
      case 'upgrade-dsh': return this.upgradeDsh(request.id);
      default: throw new Error('Unknown SSH action');
    }
  }

  /**
   * Upgrade the remote DSH CLI to the local DSH version, then reconnect a live
   * connection so the new release is what the device runtime talks to.
   * @param targetId - saved target ID.
   * @returns the upgraded version and the replacement connection when one was live.
   */
  async upgradeDsh(targetId) {
    return this.serialize(async () => {
      const id = identifier(targetId);
      const target = this.targets.get(id);
      if (!target) throw new Error('Saved SSH target was not found');
      const source = this.localDshVersion;
      const version = typeof source === 'function' ? await source() : source;
      await this.manager.upgradeDsh(validateConnectOptions(target), version);
      const upgradedIds = [id];
      for (const other of this.targets.values()) {
        if (other.id === id) continue;
        if (other.host !== target.host || (other.dshPath ?? 'dsh') !== (target.dshPath ?? 'dsh')) continue;
        upgradedIds.push(other.id);
      }
      for (const upgradedId of upgradedIds) {
        const upgradedTarget = this.targets.get(upgradedId);
        this.versionGeneration.set(upgradedId, (this.versionGeneration.get(upgradedId) ?? 0) + 1);
        this.remoteVersions.set(upgradedId, { key: targetVersionKey(upgradedTarget), version, error: null, checkedAt: Date.now() });
        try { await this.onDshUpgraded?.(upgradedId, version); } catch { /* the upgrade itself succeeded */ }
      }
      const live = this.connectionFor(id);
      if (!live) return { upgraded: version };
      await this.manager.disconnect(live.id);
      const connection = this.manager.connect(validateConnectOptions(target));
      return { upgraded: version, connection };
    });
  }


  /** Resolve a saved target to its live (connecting or connected) connection state. */
  connectionFor(targetId) {
    const target = this.targets.get(identifier(targetId));
    if (!target) return undefined;
    const options = validateConnectOptions(target);
    return this.manager.list().find(state => (state.status === 'connected' || state.status === 'connecting')
      && Object.entries(options).every(([key, value]) => state[key] === value));
  }

  /** Connections are keyed by their settings, so map a connection back to the saved target that owns it. */
  targetIdForConnection(state) {
    if (!state) return undefined;
    for (const target of this.targets.values()) {
      const options = validateConnectOptions(target);
      if (Object.entries(options).every(([key, value]) => state[key] === value)) return target.id;
    }
    return undefined;
  }

  /** Connect one saved target and report the outcome to the reconnect policy. */
  connectTarget(targetId, autoConnect) {
    return this.serialize(() => {
      if (autoConnect && this.autoConnect !== autoConnect) return {};
      const target = this.targets.get(identifier(targetId));
      if (!target) throw new Error('Saved SSH target was not found');
      const connection = this.manager.connect(validateConnectOptions(target));
      if (!autoConnect) this.autoConnect?.noteTarget(target.id);
      return { connection };
    });
  }

  /**
   * Keep every saved target reachable. Opt-out is per target: a deliberate
   * disconnect is respected until the user connects that target again.
   */
  startAutoConnect(options = {}) {
    if (this.autoConnect) return this.autoConnect.status();
    const autoConnect = new AutoConnect({
      targets: () => [...this.targets.keys()],
      connect: async targetId => {
        const { connection } = await this.connectTarget(targetId, autoConnect);
        if (connection) await this.manager.waitConnected(connection.id);
      },
      isActive: targetId => Boolean(this.connectionFor(targetId)),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
      ...(options.staggerMs === undefined ? {} : { staggerMs: options.staggerMs }),
      ...(options.backoffMs === undefined ? {} : { backoffMs: options.backoffMs }),
    });
    this.autoConnect = autoConnect;
    this.autoConnectFollow = this.manager.onChange(state => {
      const targetId = this.targetIdForConnection(state);
      if (!targetId || !this.autoConnect) return;
      if (state.status === 'connected') this.autoConnect.noteSuccess(targetId);
      else if (state.status === 'error') this.autoConnect.noteFailure(targetId);
    });
    return this.autoConnect.start().status();
  }

  stopAutoConnect() {
    this.autoConnectFollow?.();
    this.autoConnectFollow = undefined;
    this.autoConnect?.stop();
    this.autoConnect = undefined;
  }

  async dispose() {
    this.stopAutoConnect();
    this.disposed = true;
    this.versionQueue.length = 0;
    this.versionQueued.clear();
    await this.writeQueue;
    await this.manager.dispose();
  }
}

function targetVersionKey(target) {
  return JSON.stringify([target.host, target.dshPath ?? 'dsh', target.profile ?? 'web', target.cwd ?? '']);
}
