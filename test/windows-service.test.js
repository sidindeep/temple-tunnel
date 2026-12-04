const test = require('node:test');
const assert = require('node:assert/strict');
const { VERSION, MAX_FRAME, normalizeRequest } = require('../src/windows-service/protocol');
const { createServiceRuntime } = require('../src/windows-service/runtime');
const { createDesktopServiceSession } = require('../src/windows-service/desktop-session');
const { createFileLog } = require('../src/file-log');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const first = 'a'.repeat(24);
const second = 'b'.repeat(24);
const request = (command, data) => ({ version: VERSION, command, ...data });
const connect = () => request('connect', {
  settings: {
    mode: 'selected', connectionStrategy: 'manual', russianSitesViaVpn: true, killSwitch: 'session',
    ipv6Policy: 'block', dnsPolicy: 'routing', dnsPreset: 'legacy',
    selectedApplications: [{ processName: 'Browser.exe', path: 'C:\\Apps\\Browser.exe' }]
  },
  serverId: first,
  servers: [first, second].map(id => ({
    id, protocol: 'vless', security: 'none', transport: 'tcp',
    host: 'vpn.example', port: 443, uuid: '97c75d14-033c-42d7-a317-4bdb795ab25b'
  }))
});

test('service projects typed settings and profiles without privileged file and command options', () => {
  const raw = connect();
  raw.settings.runtimeDir = 'C:\\Untrusted';
  raw.servers[0].resolvedAddress = '127.0.0.1';
  raw.servers[0].connectionEngine = 'xray';
  const result = normalizeRequest(raw);
  assert.equal(result.settings.runtimeDir, undefined);
  assert.equal(result.servers[0].connectionEngine, undefined);
  assert.equal(result.servers[0].resolvedAddress, undefined);
  assert.deepEqual(result.settings.selectedApplications, raw.settings.selectedApplications);
});

test('service refuses arbitrary commands, nested Xray config and nonlocal executable paths', () => {
  assert.throws(() => normalizeRequest(request('exec', { args: ['powershell'] })));
  const extra = connect();
  extra.servers[0].xhttpExtra = { downloadSettings: { sockopt: { mark: 7 } } };
  assert.throws(() => normalizeRequest(extra));
  extra.servers[0].transport = 'xhttp';
  assert.throws(() => normalizeRequest(extra));
  extra.servers[0].xhttpExtra = { downloadSettings: { tlsSettings: { certificates: [{ certificateFile: 'C:\\private.pem' }] } } };
  assert.throws(() => normalizeRequest(extra));
  for (const invalid of ['\\\\server\\share\\Browser.exe', 'C:\\Apps\\..\\Browser.exe', 'C:\\Apps\\Browser.exe:stream']) {
    const raw = connect();
    raw.settings.selectedApplications[0].path = invalid;
    assert.throws(() => normalizeRequest(raw));
  }
  const duplicate = connect();
  duplicate.servers[1].id = first;
  assert.throws(() => normalizeRequest(duplicate));
});

test('service preserves supported XHTTP extra, including split TLS downloads', () => {
  const raw = connect();
  const profile = raw.servers[0];
  profile.transport = 'xhttp';
  profile.xhttpExtra = { xPaddingBytes: '100-1000', xmux: { maxConcurrency: 8 },
    downloadSettings: { address: 'cdn.example', port: 443, network: 'xhttp', security: 'tls',
      tlsSettings: { serverName: 'cdn.example', alpn: ['h2'] }, xhttpSettings: { path: '/download' } } };
  assert.deepEqual(normalizeRequest(raw).servers[0].xhttpExtra, profile.xhttpExtra);
});

function controllerFixture({ occupied = false, foreign = false, stored = null, holdFirstStart = false, beforeFirstSave, fileLog, failManual = false } = {}) {
  const actions = [];
  let guardActive = occupied;
  let releaseStart;
  const store = {
    async owner() { return '97c75d14-033c-42d7-a317-4bdb795ab25b'; },
    async load() { return stored; },
    async save(value) {
      if (beforeFirstSave) {
        const wait = beforeFirstSave;
        beforeFirstSave = undefined;
        await wait;
      }
      stored = value;
      actions.push('save');
    },
    async clear() { stored = null; actions.push('clear'); }
  };
  const runtime = createServiceRuntime('C:\\Protected', (state, host) => ({
    async initializeGuard(_executable, owner) {
      assert.equal(owner, await store.owner());
      actions.push('guard');
      return foreign ? 'GUARD_FOREIGN' : undefined;
    },
    guardKnown: () => !foreign,
    guardActive: () => guardActive,
    recovering: () => false,
    retryAt: () => 0,
    isTunnelActive: () => state.status !== 'disconnected',
    startMonitoring() { actions.push('monitor'); },
    async startTunnel() {
      actions.push(state.selectedServerId);
      if (holdFirstStart) {
        holdFirstStart = false;
        await new Promise(resolve => { releaseStart = resolve; });
        if (state.status === 'disconnected') return;
      }
      state.status = 'connected';
      guardActive = state.killSwitch !== 'off';
      assert.equal(host.servers().length, 2);
      host.log('Connected to private server', 'connected');
      await host.saveState();
    },
    beginServerSwitch: () => () => {},
    journalProfileLabel: id => id,
    async startManualConnection() {
      if (!failManual || state.selectedServerId !== second) return this.startTunnel();
      actions.push(state.selectedServerId);
      state.status = 'disconnected';
      state.error = 'VPN отключён.';
      guardActive = state.killSwitch === 'always';
      host.onConnectionFailure('MANUAL_CONNECTION_FAILED');
      return false;
    },
    validateGuardSettings() {},
    async applyGuardSettings(settings, running) {
      guardActive = settings.killSwitch === 'always' || (running && settings.killSwitch === 'session');
      actions.push('apply:' + settings.killSwitch);
    },
    verifyServerBeforeSwitch: async server => ({ ok: server.id === second }),
    async manualDisconnect() {
      state.status = 'disconnected';
      guardActive = state.killSwitch === 'always';
      actions.push('disconnect');
      releaseStart?.();
    },
    async beginShutdown() { actions.push('begin-shutdown'); },
    async shutdown() { actions.push('shutdown'); },
    finishShutdown() { actions.push('finish-shutdown'); }
  }), store, fileLog);
  return { runtime, actions };
}

test('desktop reads recent service diagnostics from encrypted history and a live connection', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'temple-recent-log-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const protection = { protect: async value => Buffer.from(value), unprotect: async value => value, maxBytes: 96 * 1024 };
  const priorLog = await createFileLog(directory, protection);
  for (let index = 0; index < 60; index++) priorLog.write(`Проверка ${index} ${'сбой '.repeat(400)} password=private-secret`);
  await priorLog.flush();
  const fileLog = await createFileLog(directory, protection);
  const { runtime } = controllerFixture({ fileLog });
  await runtime.initialize();
  await runtime.dispatch(connect());
  const desktop = createDesktopServiceSession(async (command, data) => {
    const response = await runtime.dispatch(request(command, data));
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < MAX_FRAME);
    return response;
  }, { getState: () => ({}), getServers: () => [], pushState() {} });
  const entries = await desktop.recentLog();
  assert.ok(entries.length > 23, 'the snapshot includes entries from rotated files');
  assert.ok(entries.length < 61, 'older entries are omitted to fit the pipe');
  assert.match(entries.at(-2).message, /^Проверка 59 .*password=\[REDACTED\]$/u);
  assert.equal(entries.at(-1).message, 'Connected to private server');
  assert.doesNotMatch(JSON.stringify(entries), /private-secret|\uFFFD/);
  await runtime.shutdown();
});

test('service leaves a failed manual target selected and clears the active session', async () => {
  const { runtime, actions } = controllerFixture({ failManual: true });
  await runtime.initialize();
  await runtime.dispatch(connect());
  const response = await runtime.dispatch(request('switch', { serverId: second }));
  assert.equal(response.ok, true);
  assert.equal(response.result.status, 'disconnected');
  assert.equal(response.result.failure, 'MANUAL_CONNECTION_FAILED');
  assert.equal(response.result.serverId, second);
  assert.equal(response.result.guardActive, false);
  assert.equal(actions.at(-1), 'clear');
  assert.equal(actions.filter(action => action === first).length, 1);
  await runtime.shutdown();
});

test('service accepts a manual switch while waiting to restore a saved connection', async () => {
  const { runtime, actions } = controllerFixture({ occupied: true, stored: connect() });
  await runtime.initialize();
  assert.equal((await runtime.dispatch(request('status'))).result.status, 'reconnecting');
  const result = await runtime.dispatch(request('switch', { serverId: second }));
  assert.equal(result.ok, true);
  assert.equal(result.result.status, 'connected');
  assert.equal(result.result.serverId, second);
  assert.ok(actions.includes(second));
});

test('service owns the session across independent commands and releases session protection on disconnect', async () => {
  const { runtime, actions } = controllerFixture();
  await runtime.initialize();
  let reply = await runtime.dispatch(connect());
  assert.equal(reply.result.status, 'connected');
  assert.equal(reply.result.guardActive, true);
  reply = await runtime.dispatch(request('status'));
  assert.equal(reply.result.serverId, first);
  reply = await runtime.dispatch(connect());
  assert.equal(reply.error, 'disconnect-first');
  reply = await runtime.dispatch(request('switch', { serverId: second }));
  assert.equal(reply.result.serverId, second);
  reply = await runtime.dispatch(request('disconnect'));
  assert.equal(reply.result.guardActive, false);
  await runtime.shutdown();
  assert.deepEqual(actions, ['guard', 'monitor', 'save', first, 'save', second, 'save',
    'clear', 'disconnect', 'clear', 'begin-shutdown', 'shutdown', 'finish-shutdown']);
});

test('deferred connect acknowledges startup and disconnect cancels before the next start', async () => {
  const { runtime, actions } = controllerFixture({ holdFirstStart: true });
  await runtime.initialize();
  const initial = await runtime.dispatch({ ...connect(), defer: true });
  assert.equal(initial.result.status, 'connecting');
  assert.equal(actions.includes(first), true);
  assert.equal((await runtime.dispatch(request('status'))).result.status, 'connecting');
  const cancellation = await runtime.dispatch(request('disconnect'));
  assert.equal(cancellation.result.status, 'disconnected');
  assert.equal(cancellation.result.guardActive, false);
  assert.equal((await runtime.dispatch(request('status'))).result.status, 'disconnected');
  assert.deepEqual(actions, ['guard', 'monitor', 'save', first, 'clear', 'disconnect']);
  const next = connect();
  next.serverId = second;
  assert.equal((await runtime.dispatch(next)).result.status, 'connected');
  assert.equal((await runtime.dispatch(request('status'))).result.serverId, second);
});

test('cancellation while saving a connection prevents the cores from starting', async () => {
  let release;
  const beforeFirstSave = new Promise(resolve => { release = resolve; });
  const { runtime, actions } = controllerFixture({ beforeFirstSave });
  await runtime.initialize();
  assert.equal((await runtime.dispatch({ ...connect(), defer: true })).result.status, 'connecting');
  const cancellation = runtime.dispatch(request('disconnect'));
  release();
  assert.equal((await cancellation).result.status, 'disconnected');
  assert.equal(actions.includes(first), false);
});

test('service applies routing edits during an active session and persists permanent protection without a session', async () => {
  const { runtime, actions } = controllerFixture();
  await runtime.initialize();
  await runtime.dispatch(connect());
  const changed = connect();
  changed.command = 'configure';
  changed.settings.customRouting = { direct: ['example.org'] };
  assert.equal((await runtime.dispatch(changed)).result.status, 'connected');
  assert.equal(actions.filter(action => action === first).length, 2);
  changed.settings.killSwitch = 'always';
  assert.equal((await runtime.dispatch(changed)).result.guardActive, true);
  const disconnected = await runtime.dispatch(request('disconnect'));
  assert.equal(disconnected.result.status, 'disconnected');
  assert.equal(disconnected.result.guardActive, true);
  assert.equal((await runtime.dispatch({ ...changed, command: 'connect' })).result.status, 'connected');
  changed.settings.killSwitch = 'off';
  assert.equal((await runtime.dispatch(changed)).result.guardActive, false);
});

test('service restores permanent protection without starting a VPN session', async () => {
  const saved = connect();
  saved.settings.killSwitch = 'always';
  const { runtime, actions } = controllerFixture({ stored: { ...saved, command: 'configure', servers: [], serverId: '' } });
  await runtime.initialize();
  const status = (await runtime.dispatch(request('status'))).result;
  assert.equal(status.status, 'disconnected');
  assert.equal(status.guardActive, true);
  assert.deepEqual(actions, ['guard', 'monitor', 'apply:always']);
});

test('background subscription refresh updates the reserve pool without changing the running tunnel', async () => {
  const { runtime, actions } = controllerFixture();
  await runtime.initialize();
  await runtime.dispatch(connect());
  const updated = { ...connect(), command: 'configure', background: true };
  updated.servers[1].host = 'new-reserve.example';
  assert.equal((await runtime.dispatch(updated)).result.status, 'connected');
  const expected = ['guard', 'monitor', 'save', first, 'save', 'save'];
  assert.deepEqual(actions, expected);

  updated.servers[0].host = 'new-current.example';
  assert.equal((await runtime.dispatch(updated)).error, 'stale-session');
  assert.deepEqual(actions, expected);
});

test('service journal returns the filtered activity snapshot without raw connection messages', async () => {
  const { runtime } = controllerFixture();
  await runtime.initialize();
  await runtime.dispatch(connect());
  const activity = (await runtime.dispatch(request('journal', { filter: 'timeout', minutes: 1440 }))).result;
  assert.equal(activity.filter, 'timeout');
  assert.equal(activity.minutes, 1440);
  assert.equal(activity.buckets.length, 24);
  assert.equal(activity.events.length, 1);
  assert.equal(activity.buckets.reduce((total, bucket) => total + bucket.vpnEvents, 0), 1);
  assert.doesNotMatch(JSON.stringify(activity), /Connected to private server/);
});

test('service refuses to take over existing WFP protection', async () => {
  const { runtime, actions } = controllerFixture({ foreign: true });
  await runtime.initialize();
  assert.equal((await runtime.dispatch(request('status'))).result.failure, 'GUARD_FOREIGN');
  assert.equal((await runtime.dispatch(request('disconnect'))).error, 'operation-failed');
  await runtime.shutdown();
  assert.deepEqual(actions, ['guard']);
});

test('service resumes the recorded server with its WFP filters after restart', async () => {
  const { runtime, actions } = controllerFixture({ occupied: true, stored: { ...connect(), serverId: second } });
  await runtime.initialize();
  const recovering = await runtime.dispatch(request('status'));
  assert.equal(recovering.result.status, 'reconnecting');
  assert.equal(recovering.result.guardActive, true);
  await new Promise(resolve => setImmediate(resolve));
  const restored = await runtime.dispatch(request('status'));
  assert.equal(restored.result.status, 'connected');
  assert.equal(restored.result.serverId, second);
  assert.deepEqual(actions, ['guard', 'monitor', second, 'save']);
});

test('owned filters survive an unreadable checkpoint and can be removed explicitly', async () => {
  const { runtime, actions } = controllerFixture({ occupied: true, stored: request('status') });
  await runtime.initialize();
  const failed = await runtime.dispatch(request('status'));
  assert.equal(failed.result.failure, 'SESSION_UNREADABLE');
  assert.equal(failed.result.guardActive, true);
  const disconnected = await runtime.dispatch(request('disconnect'));
  assert.equal(disconnected.result.guardActive, false);
  assert.deepEqual(actions, ['guard', 'monitor', 'clear', 'disconnect']);
});
