const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { parseGoogleRegion } = require('../src/google-region');

test('Google country requires an explicit IP location marker in the search footer', () => {
  assert.deepEqual(parseGoogleRegion('Germany\nFrankfurt - From your IP address - Update location'),
    { status: 'ok', countryCode: 'DE', country: 'Германия' });
  assert.deepEqual(parseGoogleRegion('Россия\nКраснодарский край — Определено по IP-адресу'),
    { status: 'ok', countryCode: 'RU', country: 'Россия' });
  assert.deepEqual(parseGoogleRegion('Germany\nFrankfurt - Based on your past activity'), { status: 'unknown' });
  assert.deepEqual(parseGoogleRegion('Frankfurt - From your IP address'), { status: 'unknown' });
});

test('Google verification and consent are not recorded as a country', () => {
  const footer = 'Germany\nBerlin - From your internet address';
  assert.deepEqual(parseGoogleRegion(footer, 'Verifying your request'), { status: 'challenge' });
  assert.deepEqual(parseGoogleRegion(footer, 'Before you continue to Google'), { status: 'consent' });
});

test('consent only opens on an interactive recheck and the same proxy reads the search result', async () => {
  const source = readFileSync(require.resolve('../src/google-region'), 'utf8');
  const session = new EventEmitter();
  const proxySettings = [];
  Object.assign(session, {
    setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
    async closeAllConnections() {}, async clearStorageData() {},
    async setProxy(settings) { proxySettings.push(settings); }
  });
  const windows = [];
  class BrowserWindow {
    constructor() {
      windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, {
        setWindowOpenHandler() {}, getURL: () => this.url,
        executeJavaScriptInIsolatedWorld: async () => ({ footer: 'Germany\nBerlin - From your internet address', notice: '' })
      });
    }
    async loadURL(searchUrl) {
      this.searchUrl = searchUrl;
      const event = { isMainFrame: true, url: 'https://consent.google.com/m', preventDefault() { this.blocked = true; } };
      this.webContents.emit('will-redirect', event);
      if (!event.blocked) this.url = event.url;
    }
    removeMenu() {}
    show() { this.shown = true; }
    isDestroyed() { return Boolean(this.destroyed); }
    destroy() { this.destroyed = true; }
  }
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, AbortSignal, URL,
    require: name => name === 'electron' ? { BrowserWindow, session: { fromPartition: () => session } } : require(name)
  });
  const { checkGoogleRegion } = module.exports;
  const signal = new AbortController().signal;
  assert.equal((await checkGoogleRegion(1234, signal)).status, 'consent');
  assert.equal(windows[0].shown, undefined);
  const result = await checkGoogleRegion(2345, signal, {
    interactiveConsent: true,
    onConsent: () => {
      assert.equal(windows[1].shown, true);
      windows[1].url = windows[1].searchUrl;
    }
  });
  assert.equal(result.countryCode, 'DE');
  assert.equal(proxySettings[1].proxyRules, 'http://127.0.0.1:2345');
  assert.ok(windows.every(window => window.destroyed));
  assert.equal(session.listenerCount('will-download'), 0);
});
