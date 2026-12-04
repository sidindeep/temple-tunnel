const { setTimeout: delay } = require('node:timers/promises');

const SEARCH_URL = 'https://www.google.com/search?q=weather&hl=en';
const SEARCH_ORIGIN = 'https://www.google.com';
const CONSENT_ORIGIN = 'https://consent.google.com';
const SEARCH_TIMEOUT_MS = 8500;
const CONSENT_TIMEOUT_MS = 60000;
const IP_SOURCE = /(?:from your (?:ip|internet) address|based on your (?:ip|internet) address|определено по ip-адресу|по вашему ip-адресу)/iu;
const CHALLENGE = /our systems have detected unusual traffic|verifying your request|verify (?:that )?you(?:'re| are) (?:a human|not a robot)|подтвердите, что вы не робот/iu;
const russianRegions = new Intl.DisplayNames('ru', { type: 'region', fallback: 'none' });
const englishRegions = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
const countries = new Map();
for (const first of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
  for (const second of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const code = first + second;
    if (code === 'ZZ' || new Intl.Locale(`und-${code}`).region !== code) continue;
    for (const regions of [englishRegions, russianRegions]) {
      const name = regions.of(code);
      if (name) countries.set(name.toLowerCase(), code);
    }
  }
}

function parseGoogleRegion(footer, notice = '') {
  if (CHALLENGE.test(notice)) return { status: 'challenge' };
  if (/before you continue to google/i.test(notice)) return { status: 'consent' };
  const source = IP_SOURCE.exec(footer);
  if (!source) return { status: 'unknown' };
  const lines = footer.slice(Math.max(0, source.index - 300), source.index).trimEnd().split(/\r?\n/).slice(-5);
  for (const line of lines.reverse()) {
    const countryCode = countries.get(line.trim().toLowerCase());
    if (countryCode) return { status: 'ok', countryCode, country: russianRegions.of(countryCode) };
  }
  return { status: 'unknown' };
}

function readSearchPage() {
  const footer = document.getElementById('foot') || document.getElementById('fbar')
    || document.querySelector('footer, [role="contentinfo"]');
  return {
    footer: (footer?.innerText || '').slice(-1800),
    notice: (document.body?.innerText || '').slice(0, 1200)
  };
}

async function checkGoogleRegion(port, signal, { interactiveConsent = false, onConsent = () => {}, proxyCredentials } = {}) {
  const { app, BrowserWindow, session } = require('electron');
  const isolated = session.fromPartition('temple-google-region', { cache: false });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_sender, _permission, respond) => respond(false));
  const blockDownload = event => event.preventDefault();
  isolated.on('will-download', blockDownload);
  let window;
  let deadline;
  let onAbort;
  let authenticateProxy;
  let result;
  let consentVisible = false;
  let searchLoaded = false;
  try {
    await isolated.closeAllConnections();
    await isolated.clearStorageData();
    await isolated.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
    if (signal.aborted) return { status: 'cancelled' };
    deadline = AbortSignal.any([signal, AbortSignal.timeout(interactiveConsent ? CONSENT_TIMEOUT_MS : SEARCH_TIMEOUT_MS)]);
    window = new BrowserWindow({
      show: false, skipTaskbar: !interactiveConsent, autoHideMenuBar: true,
      webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, webviewTag: false }
    });
    if (interactiveConsent) window.removeMenu();
    const contents = window.webContents;
    if (proxyCredentials) {
      authenticateProxy = (event, requester, details, auth, reply) => {
        if (requester !== contents || !auth.isProxy || auth.host !== '127.0.0.1' || auth.port !== port) return;
        event.preventDefault();
        if (details.firstAuthAttempt === false) reply();
        else reply(proxyCredentials.username, proxyCredentials.password);
      };
      app.on('login', authenticateProxy);
    }
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const showConsent = () => {
      if (consentVisible) return;
      consentVisible = true;
      window.show();
      onConsent();
    };
    const keepSearch = (event, legacyUrl) => {
      if (event.isMainFrame === false) return;
      const url = URL.parse(event.url || legacyUrl || '');
      if (url?.origin === SEARCH_ORIGIN && url.pathname === '/search') return;
      const isConsent = url?.origin === CONSENT_ORIGIN;
      if (isConsent && interactiveConsent) return;
      event.preventDefault();
      if (isConsent) result = { status: 'consent' };
      else if (url?.origin === SEARCH_ORIGIN && /^\/sorry(?:\/|$)/.test(url.pathname)) result = { status: 'challenge' };
      else if (!consentVisible) result = { status: 'unexpected-page' };
    };
    contents.on('will-navigate', keepSearch);
    contents.on('will-redirect', keepSearch);
    contents.on('did-navigate', (_event, _url, responseCode) => {
      if (responseCode === 429) result = { status: 'rate-limited' };
      else if (responseCode >= 400) result = { status: 'http-error', httpStatus: responseCode };
    });
    contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) result ??= { status: 'page-error' };
    });
    function deadlineResult() {
      if (signal.aborted) return { status: 'cancelled' };
      return result ?? { status: searchLoaded ? 'unknown' : consentVisible ? 'consent' : 'timeout' };
    }
    const aborted = new Promise(resolve => {
      onAbort = () => resolve(deadlineResult());
      deadline.addEventListener('abort', onAbort, { once: true });
    });
    async function inspect() {
      window.loadURL(SEARCH_URL).catch(error => {
        if (error?.code !== 'ERR_ABORTED') result ??= { status: 'page-error' };
      });
      while (!deadline.aborted) {
        await delay(250, undefined, { signal: deadline });
        if (result) return result;
        if (window.isDestroyed()) return { status: 'consent' };
        const url = URL.parse(contents.getURL());
        if (interactiveConsent && url?.origin === CONSENT_ORIGIN) showConsent();
        if (url?.origin !== SEARCH_ORIGIN || url.pathname !== '/search') continue;
        const page = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(${readSearchPage})()` }]).catch(() => null);
        if (!page || deadline.aborted || result) continue;
        const parsed = parseGoogleRegion(page.footer, page.notice);
        if (parsed.status === 'consent' && interactiveConsent) showConsent();
        else if (parsed.status !== 'unknown') return parsed;
        else searchLoaded ||= !contents.isLoadingMainFrame();
      }
      return deadlineResult();
    }
    return await Promise.race([inspect(), aborted]);
  } catch {
    if (signal.aborted) return { status: 'cancelled' };
    return result ?? { status: 'page-error' };
  } finally {
    if (authenticateProxy) app.removeListener('login', authenticateProxy);
    deadline?.removeEventListener('abort', onAbort);
    if (window && !window.isDestroyed()) window.destroy();
    isolated.removeListener('will-download', blockDownload);
    await isolated.closeAllConnections().catch(() => {});
    await isolated.clearStorageData().catch(() => {});
  }
}

module.exports = { checkGoogleRegion, parseGoogleRegion, SEARCH_TIMEOUT_MS, CONSENT_TIMEOUT_MS };
