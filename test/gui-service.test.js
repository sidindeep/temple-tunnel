const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
async function fixture(t, options = {}) {
  const root = path.resolve(__dirname, '../diagnostics'); await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'gui-service-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const handlers = new Map(), windows = [], calls = [], errors = [], states = [], app = new EventEmitter();
  let startup, client, tray, stopRequest, confirmation = 1;
  app.disableHardwareAcceleration = () => {}; app.requestSingleInstanceLock = () => true;
  app.isPackaged = Boolean(options.updates);
  app.getPath = () => directory; app.getVersion = () => '0.15.0'; app.setAppUserModelId = () => {};
  app.whenReady = () => ({ then(callback) { startup = Promise.resolve().then(callback); return startup; } });
  app.quit = () => {
    app.emit('before-quit');
    for (const window of windows) window.close();
  };
  class Window extends EventEmitter {
    constructor(windowOptions) {
      super(); this.options = windowOptions; this.webContents = { mainFrame: {}, setWindowOpenHandler() {}, on() {},
        send: (event, state) => { if (event === 'state:changed') states.push(state); else options.events?.push(event); }, isDestroyed: () => false }; windows.push(this);
    }
    isDestroyed() { return Boolean(this.destroyed); } loadFile() {} isMinimized() { return false; }
    show() { this.hidden = false; } hide() { this.hidden = true; } focus() {}
    close() {
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      if (!prevented) this.destroyed = true;
    }
  }
  class FakeTray extends EventEmitter {
    constructor(icon) { super(); this.icon = icon; tray = this; }
    setToolTip() {}
    setContextMenu(items) { this.items = items; }
    destroy() { this.destroyed = true; }
  }
  class FakeClient extends EventEmitter {
    constructor() { super(); client = this; this.pending = new Map(); }
    async request(method, input) {
      calls.push({ method, input });
      const reply = options.request?.(method, input);
      if (reply !== undefined) return reply;
      return { serviceAvailable: true, activeSubscriptionId: 'test', servers: options.servers || [], subscriptionConfigured: true, subscriptions: [{ id: 'test', name: 'Синтетическая подписка' }], logs: [] };
    }
    close() { this.closed = true; }
  }
  const realRequire = createRequire(path.resolve(__dirname, '../src/gui.js'));
  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return { app, BrowserWindow: Window, ipcMain: { handle: (method, handler) => handlers.set(method, handler) },
        dialog: { showMessageBox: async () => ({ response: confirmation }), showErrorBox: (_, message) => errors.push(message) },
        clipboard: { readText: () => options.clipboard || '' }, shell: options.shell || {}, safeStorage: {}, nativeImage: {}, Notification: {}, Tray: FakeTray, Menu: { buildFromTemplate: items => items } };
      if (name === './signed-updates' && options.updates) return { ...realRequire(name), createUpdates: () => options.updates };
      if (name === 'node:timers/promises') return { setTimeout: async () => {} };
      if (name === './service-rpc') return { ServiceClient: FakeClient };
      if (name === './service-control') return { ...realRequire(name), requestServiceStop: executable =>
        new Promise((resolve, reject) => { stopRequest = { executable, resolve, reject }; }) };
      return realRequire(name);
    },
    process: { platform: 'win32', resourcesPath: directory }, AbortController, AbortSignal, Buffer, __dirname: path.resolve(__dirname, '../src'),
    setInterval: () => ({ unref() {} }), clearInterval() {}
  });
  vm.runInContext(await fs.readFile(path.resolve(__dirname, '../src/gui.js'), 'utf8'), context); await startup;
  const event = () => ({ sender: windows[0].webContents, senderFrame: windows[0].webContents.mainFrame });
  return { app, client, calls, windows, handlers, tray, errors, states, getStopRequest: () => stopRequest,
    invoke: (method, ...args) => handlers.get(method)(event(), ...args), confirm: value => { confirmation = value; } };
}
test('closing the window hides it until reopened, and tray exit leaves VPN running', async t => {
  const h = await fixture(t); await h.invoke('state:get');
  const [window] = h.windows;

  window.close();
  assert.equal(window.hidden, true);
  assert.equal(window.isDestroyed(), false);
  assert.equal(h.tray.destroyed, undefined);
  assert.equal(h.client.closed, undefined);

  h.tray.emit('click');
  assert.equal(window.hidden, false);

  window.close();
  h.tray.items.find(item => item.label === 'Выйти из приложения').click();
  assert.equal(window.isDestroyed(), true);
  assert.equal(h.client.closed, true);
  assert.equal(h.tray.destroyed, true);
  assert.deepEqual(h.calls.map(call => call.method), ['state:get']);
});
test('tray reopens the minimized window and stops the Windows service on request', async t => {
  const h = await fixture(t);
  await h.invoke('state:get');
  h.windows[0].emit('minimize');
  assert.equal(h.windows[0].hidden, true);
  h.tray.emit('click');
  assert.equal(h.windows[0].hidden, false);
  const stop = h.tray.items.find(item => item.label === 'Остановить службу');
  assert.equal(stop.enabled, true);
  const completion = stop.click();
  const request = h.getStopRequest();
  assert.equal(path.basename(request.executable), 'temple-service.exe');
  assert.equal(h.tray.items.find(item => item.label === 'Остановка службы…').enabled, false);
  assert.equal(stop.click(), undefined);
  assert.equal(h.getStopRequest(), request);
  assert.equal(h.client.closed, undefined);
  request.resolve();
  await completion;
  assert.equal(h.client.closed, true);
  assert.equal(h.states.at(-1).serviceState, 'stopped');
  assert.equal(h.states.at(-1).serviceAvailable, false);
  assert.equal(h.tray.items.find(item => item.label === 'Остановить службу').enabled, false);
  h.app.quit();
});
test('failed tray stop keeps the current service connection and allows retry', async t => {
  const h = await fixture(t);
  await h.invoke('state:get');
  const completion = h.tray.items.find(item => item.label === 'Остановить службу').click();
  h.getStopRequest().reject(new Error('Запрос Windows отменён.'));
  await completion;
  assert.deepEqual(h.errors, ['Запрос Windows отменён.']);
  assert.equal(h.client.closed, undefined);
  assert.equal(h.states.at(-1).serviceAvailable, true);
  assert.equal(h.tray.items.find(item => item.label === 'Остановить службу').enabled, true);
  h.app.quit();
});
test('GUI confirms destructive subscription deletion and rejects foreign IPC senders', async t => {
  const h = await fixture(t); await h.invoke('subscription:delete', 'test');
  assert.deepEqual(h.calls.map(call => call.method), ['state:get']);
  h.confirm(0); await h.invoke('subscription:delete', 'test');
  assert.equal(h.calls.at(-1).method, 'subscription:delete');
  assert.throws(() => h.handlers.get('tunnel:toggle')({ sender: {}, senderFrame: {} }), /Недопустимый/);
  h.app.quit();
});

test('clipboard import rejects foreign IPC senders and validates Electron clipboard text', async t => {
  const options = { clipboard: '  https://example.com/sub  ' };
  const h = await fixture(t, options);
  assert.throws(() => h.handlers.get('subscription:paste')({ sender: {}, senderFrame: {} }), /Недопустимый/);
  assert.equal((await h.invoke('subscription:paste')).source, 'https://example.com/sub');
  options.clipboard = '';
  assert.throws(() => h.invoke('subscription:paste'), /В буфере обмена нет текста/);
  h.app.quit();
});
test('online update downloads only after confirmation and records Windows launch', async t => {
  const events = [];
  const generation = { id: 'test', directory: 'verified', manifest: { version: '0.16.0', expiresAt: '2099-01-01T00:00:00Z' } };
  const h = await fixture(t, {
    events,
    updates: {
      async reconcilePreviewInstall() {},
      async checkOnline() { events.push('manifest'); return { status: 'available', version: '0.16.0' }; },
      async stageOnline() { events.push('download'); return generation; },
      async readGeneration() { return generation; },
      async recordPreviewInstall() { events.push('record'); }
    },
    request(method) { if (method === 'state:get') return { status: 'disconnected', killSwitch: 'off', guardKnown: true }; },
    shell: { async openPath() { events.push('windows'); return ''; } }
  });
  assert.equal(await h.invoke('update:check'), 'Отменено.');
  assert.deepEqual(events, ['manifest']);
  h.confirm(0);
  assert.equal(await h.invoke('update:check'), 'Установщик запущен.');
  assert.deepEqual(events, ['manifest', 'manifest', 'update:status', 'download', 'record', 'windows']);
  assert.equal(h.windows[0].isDestroyed(), true);
});
function diagnosticsOptions(results) {
  return {
    servers: ['a', 'b', 'c'].map(id => ({ id, name: id, supported: true })),
    request(method) {
      if (method === 'diagnostic:start') return { id: 'test' };
      if (method === 'diagnostic:poll') return { phase: 'done', result: results.shift() };
    }
  };
}
test('Google queue continues after a CAPTCHA and timeout and pauses on HTTP 429', async t => {
  const h = await fixture(t, diagnosticsOptions([
    { status: 'ok', measurement: { status: 'challenge' } }, { status: 'timeout' },
    { status: 'ok', measurement: { status: 'rate-limited' } }
  ]));
  await h.invoke('state:get');
  const result = await h.invoke('google-region:start', ['a', 'b', 'c']);
  assert.equal(result.status, 'rate-limited');
  assert.deepEqual(Array.from(result.results, item => item.status), ['challenge', 'tunnel-timeout', 'rate-limited']);
  assert.equal((await h.invoke('google-region:start', ['b'])).retryAt, result.retryAt);
  assert.deepEqual(h.calls.filter(call => call.method === 'diagnostic:start').map(call => call.input.serverId), ['a', 'b', 'c']);
  h.app.quit();
});
test('Google queue pauses after three consecutive CAPTCHAs', async t => {
  const h = await fixture(t, diagnosticsOptions(Array.from({ length: 3 }, () => ({ status: 'ok', measurement: { status: 'challenge' } }))));
  await h.invoke('state:get');
  const result = await h.invoke('google-region:start', ['a', 'b', 'c']);
  assert.equal(result.status, 'rate-limited');
  assert.equal(result.reason, 'challenge');
  assert.equal(result.results.length, 3);
  h.app.quit();
});
