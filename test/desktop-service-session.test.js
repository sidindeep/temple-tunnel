const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopServiceSession } = require('../src/windows-service/desktop-session');
const initialServer = 'a'.repeat(24);

test('tray stop serializes service control and only changes the state after confirmed SCM stop', async () => {
  const state = { status: 'disconnected' };
  const request = async command => {
    assert.equal(command, 'status');
    return { ok: true, result: { status: 'connected' } };
  };
  request.stop = async () => false;
  const session = createDesktopServiceSession(request, { getState: () => state, pushState() {} });
  await session.refresh();
  assert.equal(session.canStopService(), true);
  await session.stopService();
  assert.equal(state.status, 'connected');
  request.stop = async () => { throw new Error('SCM refused'); };
  await assert.rejects(session.stopService(), /SCM refused/);
  assert.equal(state.status, 'connected');
  let stops = 0;
  request.stop = async () => { stops++; return true; };
  await Promise.all([session.stopService(), session.stopService()]);
  assert.equal(stops, 1);
  assert.equal(state.status, 'disconnected');
  assert.equal(session.canStopService(), false);
  assert.equal(session.canStartService(), true);
});

test('only a stopped service offers startup and a cancelled prompt leaves it stopped', async () => {
  let status = 'missing';
  let cancel = true;
  let starts = 0;
  const state = { status: 'disconnected' };
  const request = async command => {
    assert.equal(command, 'status');
    if (status !== 'running') throw Object.assign(new Error('unavailable'), { code: 'SERVICE_UNAVAILABLE' });
    return { ok: true, result: { status: 'disconnected' } };
  };
  request.status = async () => status;
  request.start = async () => {
    starts++;
    if (cancel) return false;
    status = 'running';
    return true;
  };
  const session = createDesktopServiceSession(request, { getState: () => state, pushState() {} });
  await session.refresh();
  assert.equal(session.canStartService(), false);
  status = 'stopped';
  await session.refresh();
  assert.equal(session.canStartService(), true);
  await session.startService();
  assert.equal(session.canStartService(), true);
  cancel = false;
  await Promise.all([session.startService(), session.startService()]);
  assert.equal(starts, 2);
  assert.equal(session.canStartService(), false);
  assert.equal(session.warning(), '');
});
const profile = id => ({ id, host: 'vpn.example', port: 443, transport: 'tcp', protocol: 'vless', security: 'none',
  uuid: '97c75d14-033c-42d7-a317-4bdb795ab25b' });

function fixture(initial = 'disconnected', profiles = [profile(initialServer)]) {
  const state = { status: 'disconnected', selectedServerId: initialServer, killSwitch: 'session' };
  let actual = { status: initial, serverId: initialServer, guardActive: initial === 'connected', guardKnown: true };
  const commands = [];
  let lastConnect;
  const request = async (command, input) => {
    commands.push(command);
    if (command === 'connect') {
      lastConnect = input;
      actual = { ...actual, status: 'connected', guardActive: true };
    }
    if (command === 'switch') {
      if (input.serverId === 'unreachable') return { ok: false, error: 'unreachable-server' };
      if (input.serverId === 'failed') {
        actual = { ...actual, serverId: input.serverId, status: 'disconnected', guardActive: false, failure: 'MANUAL_CONNECTION_FAILED' };
        return { ok: true, result: actual };
      }
      if (input.serverId !== 'rollback') actual = { ...actual, status: 'connected', serverId: input.serverId };
    }
    if (command === 'disconnect') actual = { ...actual, status: 'disconnected', guardActive: false };
    return { ok: true, result: actual };
  };
  const open = () => createDesktopServiceSession(request, {
    getState: () => state, getServers: () => profiles, pushState() {}
  });
  return { state, commands, open, connectInput: () => lastConnect };
}

test('closing a desktop session leaves the service connected and a reopened session reads it', async () => {
  const { open, state, commands } = fixture();
  const first = open();
  await first.toggle();
  assert.equal(state.status, 'connected');
  await first.switchServer('other');
  first.close();
  state.status = 'disconnected';
  state.selectedServerId = initialServer;
  const second = open();
  await second.refresh();
  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'other');
  assert.equal(second.guardActive(), true);
  assert.ok(!commands.includes('disconnect'));
  await second.toggle();
  assert.equal(state.status, 'disconnected');
  assert.equal(state.killSwitch, 'session');
});

test('a failed manual connection shows the service failure while disconnected', async () => {
  const { open, state } = fixture('connected');
  const session = open();
  await session.switchServer('failed', () => { state.selectedServerId = 'failed'; });
  assert.equal(state.status, 'disconnected');
  assert.equal(state.selectedServerId, 'failed');
  assert.equal(state.error, 'Не удалось подключиться к выбранному серверу. VPN отключён.');
  await session.refresh();
  assert.match(state.error, /VPN отключён/);
});

test('desktop switch preserves the actual server if the service rolls back', async () => {
  const { open, state } = fixture('connected');
  const session = open();
  const saved = [];
  await session.switchServer('rollback', id => saved.push(id));
  assert.equal(state.selectedServerId, initialServer);
  assert.deepEqual(saved, [initialServer]);
  assert.match(session.warning(), /предыдущий сервер/);
});

test('desktop sends a manual switch while the service is reconnecting', async () => {
  const { open, state, commands } = fixture('reconnecting');
  await open().switchServer('other');
  assert.deepEqual(commands, ['status', 'switch']);
  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'other');
});

test('a failed server precheck warns without changing the active connection or saving the target', async () => {
  const { open, state, commands } = fixture('connected');
  const session = open();
  await session.switchServer('unreachable', () => assert.fail('Rejected server must not be saved'));
  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, initialServer);
  assert.equal(session.warning(), 'Не удалось проверить выбранный сервер. VPN работает через прежний сервер.');
  await session.refresh();
  assert.match(session.warning(), /VPN работает/);
  assert.ok(!commands.includes('disconnect'));

  await session.switchServer('other');
  assert.equal(state.selectedServerId, 'other');
  assert.equal(session.warning(), '');

  await session.switchServer('unreachable');
  await session.disconnect();
  assert.equal(session.warning(), '');
});

test('Preview settings use the service both before connection and during an active session', async () => {
  const { open, state, commands, connectInput } = fixture();
  const session = open();
  await session.editConfiguration(() => { state.mode = 'selected'; });
  await session.toggle();
  assert.equal(connectInput().settings.mode, 'selected');
  await session.editConfiguration(() => { state.mode = 'bypass'; });
  assert.equal(commands.filter(command => command === 'configure').length, 2);
});

test('Preview sends only compatible profiles and keeps the selected server in a full list', async () => {
  const compatible = Array.from({ length: 40 }, (_, index) => profile(index.toString(16).padStart(24, '0')));
  const unsupported = { ...profile(initialServer), xhttpExtra: { downloadSettings: {} } };
  const { open, state, connectInput } = fixture('disconnected', [unsupported, ...compatible]);
  // Use the last profile despite the service limit on a single connect request.
  state.selectedServerId = compatible.at(-1).id;
  const session = open();
  // The fake service initially reports disconnected and holds no live selection.
  await session.toggle();
  assert.equal(connectInput().serverId, compatible.at(-1).id);
  assert.equal(connectInput().servers.length, 32);
  assert.ok(!connectInput().servers.some(server => server.id === unsupported.id));
});

test('desktop exposes explicit shutdown for an owned guard after failed recovery', async () => {
  const state = {};
  const commands = [];
  const request = async command => {
    commands.push(command);
    return { ok: true, result: command === 'status'
      ? { status: 'error', failure: 'SESSION_UNREADABLE', guardKnown: true, guardActive: true }
      : { status: 'disconnected', guardKnown: true, guardActive: false } };
  };
  const session = createDesktopServiceSession(request, { getState: () => state, getServers: () => [], pushState() {} });
  await session.refresh();
  assert.equal(session.canReleaseGuard(), true);
  assert.match(state.error, /снять её блокировку/);
  await session.disconnect();
  assert.deepEqual(commands, ['status', 'status', 'disconnect']);
  assert.equal(session.canReleaseGuard(), false);
});

test('desktop displays each new notice once and ignores notices from before it opened', async () => {
  const state = {};
  const notices = [];
  let actual = { status: 'connected', notice: { id: 'old', title: 'old', body: 'old' } };
  const session = createDesktopServiceSession(async () => ({ ok: true, result: actual }), {
    getState: () => state, getServers: () => [], pushState() {},
    notify: (title, body) => notices.push([title, body])
  });
  await session.refresh();
  actual = { status: 'reconnecting', notice: { id: 'new', title: 'VPN', body: 'Reconnecting' } };
  await session.refresh();
  await session.refresh();
  assert.deepEqual(notices, [['VPN', 'Reconnecting']]);
});

test('Preview update requires an idle service and a fresh read-only protection check', async () => {
  const commands = [];
  let state = { status: 'connected', guardKnown: true, guardActive: false };
  let ready = false;
  const session = createDesktopServiceSession(async command => {
    commands.push(command);
    return { ok: true, result: command === 'status' ? state : ready };
  }, { getState: () => ({}), getServers: () => [], pushState() {} });
  const installer = () => { commands.push('installer'); };
  await assert.rejects(session.withIdleServiceForUpdate(installer), /отключите VPN/);
  assert.deepEqual(commands.splice(0), ['status']);
  state = { ...state, status: 'disconnected' };
  await assert.rejects(session.withIdleServiceForUpdate(installer), /активный TUN/);
  assert.deepEqual(commands.splice(0), ['status', 'update-ready']);
  ready = true;
  await session.withIdleServiceForUpdate(installer);
  assert.deepEqual(commands, ['status', 'update-ready', 'installer']);
  commands.length = 0;
  state = { ...state, status: 'error' };
  await session.withIdleServiceForUpdate(installer);
  assert.deepEqual(commands, ['status', 'update-ready', 'installer']);
});

test('the next server can be selected after a failed connection and stays selected after polling', async () => {
  const selected = 'b'.repeat(24);
  const profiles = [profile(initialServer), profile(selected)];
  const state = { selectedServerId: initialServer, status: 'error' };
  let actual = { status: 'error', failure: 'NETWORK_FAILED', guardKnown: true, guardActive: false, serverId: initialServer };
  let connection;
  const commands = [];
  const session = createDesktopServiceSession(async (command, input) => {
    commands.push(command);
    if (command === 'connect') {
      connection = input.serverId;
      actual = { ...actual, status: 'connected', serverId: connection };
    }
    return { ok: true, result: actual };
  }, { getState: () => state, getServers: () => profiles, pushState() {} });
  await session.switchServer(selected, () => { state.selectedServerId = selected; });
  await session.refresh();
  assert.equal(state.selectedServerId, selected);
  await session.toggle();
  assert.equal(connection, selected);
  assert.deepEqual(commands, ['status', 'status', 'status', 'connect']);
});
