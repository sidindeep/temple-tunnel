const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
async function fixture(t) {
  const root = path.resolve(__dirname, '../diagnostics'); await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'gui-service-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const handlers = new Map(), windows = [], calls = [], errors = [], states = [], app = new EventEmitter();
  let startup, client, tray, stopRequest, confirmation = 1;
  app.disableHardwareAcceleration = () => {}; app.requestSingleInstanceLock = () => true;
  app.getPath = () => directory; app.getVersion = () => '0.15.0'; app.setAppUserModelId = () => {};
  app.whenReady = () => ({ then(callback) { startup = Promise.resolve().then(callback); return startup; } });
  app.quit = () => app.emit('before-quit');
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.webContents = { mainFrame: {}, setWindowOpenHandler() {}, on() {},
        send: (event, state) => { if (event === 'state:changed') states.push(state); } }; windows.push(this);
    }
    isDestroyed() { return false; } loadFile() {} isMinimized() { return false; }
    show() { this.hidden = false; } hide() { this.hidden = true; } focus() {}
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
      return { serviceAvailable: true, subscriptionConfigured: true, subscriptions: [{ id: 'test', name: 'Синтетическая подписка' }], logs: [] };
    }
    close() { this.closed = true; }
  }
  const realRequire = createRequire(path.resolve(__dirname, '../src/gui.js'));
  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return { app, BrowserWindow: Window, ipcMain: { handle: (method, handler) => handlers.set(method, handler) },
        dialog: { showMessageBox: async () => ({ response: confirmation }), showErrorBox: (_, message) => errors.push(message) },
        shell: {}, safeStorage: {}, nativeImage: {}, Notification: {}, Tray: FakeTray, Menu: { buildFromTemplate: items => items } };
      if (name === './service-rpc') return { ServiceClient: FakeClient };
      if (name === './service-control') return { ...realRequire(name), requestServiceStop: executable =>
        new Promise((resolve, reject) => { stopRequest = { executable, resolve, reject }; }) };
      return realRequire(name);
    },
    process: { platform: 'win32' }, Buffer, __dirname: path.resolve(__dirname, '../src'),
    setInterval: () => ({ unref() {} }), clearInterval() {}
  });
  vm.runInContext(await fs.readFile(path.resolve(__dirname, '../src/gui.js'), 'utf8'), context); await startup;
  const event = () => ({ sender: windows[0].webContents, senderFrame: windows[0].webContents.mainFrame });
  return { app, client, calls, windows, handlers, tray, errors, states, getStopRequest: () => stopRequest,
    invoke: (method, input) => handlers.get(method)(event(), input), confirm: value => { confirmation = value; } };
}
test('closing GUI drops only its service connection and never disconnects VPN', async t => {
  const h = await fixture(t); await h.invoke('state:get');
  h.app.emit('window-all-closed'); assert.equal(h.client.closed, true);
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
