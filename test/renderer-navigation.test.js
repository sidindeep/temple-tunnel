const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createJournalActivity } = require('../src/journal-activity');

// Small DOM adapter exercises renderer events without Electron or a real VPN.
class Element {
  constructor() {
    this.children = []; this.listeners = {}; this.attributes = {};
    this.dataset = {}; this.value = ''; this.textContent = ''; this.className = '';
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.classList = {
      contains: name => this.className.split(' ').includes(name),
      toggle: (name, enabled) => {
        const names = new Set(this.className.split(' ').filter(Boolean));
        if (enabled ?? !names.has(name)) names.add(name); else names.delete(name);
        this.className = [...names].join(' ');
      },
      add: name => this.classList.toggle(name, true),
      remove: name => this.classList.toggle(name, false)
    };
  }
  append(...children) { this.children.push(...children); }
  get options() { return this.children; }
  cloneNode() { return Object.assign(new Element(), { className: this.className, style: { ...this.style } }); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  focus() { this.focused = true; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  querySelector() { return this.children[0]; }
  querySelectorAll() { return []; }
  click() { if (!this.disabled) return this.listeners.click?.({ target: this }); }
}

async function fixture(overrides = {}) {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], new Element()]));
  const nav = [...html.matchAll(/class="nav[^"]*" data-page="([^"]+)"><span>(.*?)<\/span>(.*?)<\/button>/g)].map(match => {
    const node = new Element(); node.dataset.page = match[1]; node.textContent = match[2] + match[3];
    const icon = new Element(); icon.textContent = match[2]; node.append(icon); return node;
  });
  const modes = ['full', 'selected', 'bypass'].map(mode => {
    const node = new Element(); node.dataset.mode = mode; return node;
  });
  const connectionTabs = [...html.matchAll(/id="([^"]+)"[^>]+data-connection-tab="([^"]+)" aria-controls="([^"]+)"/g)].map(match => {
    const node = nodes.get(match[1]);
    node.dataset.connectionTab = match[2];
    node.setAttribute('aria-controls', match[3]);
    return node;
  });
  nodes.get('statusBadge').append(new Element());
  const calls = [];
  let changed;
  let state = {
    version: '9.8.7',
    activeSubscriptionId: 'primary',
    status: 'disconnected', mode: 'full', applications: [], logs: [], subscriptions: [],
    servers: [
      { id: 'a', name: 'Finland', transport: 'tcp', security: 'reality', supported: true, latencyStatus: 'unmeasured' },
      { id: 'b', name: 'Germany', transport: 'tcp', security: 'reality', supported: true, latencyStatus: 'unmeasured' }
    ], selectedServerId: 'a'
  };
  const temple = {
    getState: async () => state,
    onUpdateStatus: () => {},
    getSessionTelemetry: async () => null,
    onStateChanged: fn => { changed = fn; },
    updateSettings: async patch => { calls.push(patch); state = { ...state, ...patch }; return state; },
    setServerFavorite: async (subscriptionId, serverId, favorite) => {
      calls.push({ subscriptionId, serverId, favorite });
      state = { ...state, servers: state.servers.map(server => server.id === serverId ? { ...server, favorite } : server) };
      return state;
    },
    setTunnelEnabled: async () => { calls.push('power'); return state; },
    pingServers: async () => { calls.push('ping'); return state; },
    startService: async () => {
      calls.push('start-service');
      state = { ...state, serviceAvailable: true, canStartService: false, serviceState: 'running', status: 'disconnected' };
      return state;
    },
    openProcessPicker: async () => { calls.push('process-picker'); },
    addDirectRoute: async domain => {
      calls.push({ addDirectRoute: domain });
      state = { ...state, customRouting: { ...state.customRouting, direct: [...(state.customRouting?.direct || []), domain] } };
      return state;
    },
    removeDirectRoute: async domain => {
      calls.push({ removeDirectRoute: domain });
      state = { ...state, customRouting: { ...state.customRouting, direct: state.customRouting.direct.filter(item => item !== domain) } };
      return state;
    },
    restoreSettingsBackup: async () => { calls.push('restore-backup'); state = { ...state, storageReadOnly:false, storageBackupAvailable:false }; return state; }
  };
  Object.assign(temple, overrides);
  const document = {
    getElementById: id => { assert.ok(nodes.has(id), `Unknown HTML id ${id}`); return nodes.get(id); },
    querySelectorAll: selector => selector === '.nav' ? nav : selector === '[data-mode]' ? modes
      : selector === '[data-connection-tab]' ? connectionTabs : [],
    createElement: () => new Element(),
    createElementNS: namespaceURI => Object.assign(new Element(), { namespaceURI }),
    addEventListener() {}
  };
  const intervals = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8'), {
    document, window: { temple }, setInterval: callback => intervals.set(callback.name, callback), console
  });
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, nav, calls, intervals, snapshot: () => state, update: patch => { state = { ...state, ...patch }; changed(state); } };
}

test('Home shows local country flags and offers service startup only while stopped', async () => {
  let starts = 0;
  const { nodes, update } = await fixture({ startService: async () => { starts++; } });
  const children = nodes.get('homeServerList').children;
  assert.equal(children[0].children[1].children[0].children[0].src, 'flags/fi.svg');
  assert.equal(children[1].children[1].children[0].children[0].src, 'flags/de.svg');
  assert.ok(fs.existsSync(path.join(__dirname, '../src/renderer/flags/fi.svg')));
  const start = nodes.get('serviceStartButton');
  assert.equal(start.hidden, true);
  update({ canStartService: true });
  assert.equal(start.hidden, false);
  await start.click();
  assert.equal(starts, 1);
  update({ canStartService: false });
  assert.equal(start.hidden, true);
});

test('connection log loads service diagnostics on navigation and refreshes only while visible', async () => {
  let requests = 0;
  const startup = '18:50:50  Запуск Temple Tunnel';
  const { nodes, nav, intervals, update } = await fixture({
    getRecentLogs: async () => [startup, `18:50:52  Запись службы ${++requests}`]
  });
  const refresh = intervals.get('refreshRecentLogs');
  const output = nodes.get('logOutput');
  update({ serviceMode: true, logs: [startup] });
  await refresh();
  assert.equal(requests, 0);
  nav.find(button => button.dataset.page === 'logs').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(output.textContent, `${startup}\n18:50:52  Запись службы 1`);
  update({ status: 'connected' });
  assert.match(output.textContent, /Запись службы 1$/);
  await refresh();
  assert.match(output.textContent, /Запись службы 2$/);
  nav.find(button => button.dataset.page === 'home').click();
  await refresh();
  assert.equal(requests, 2);
});

test('subscription card shows remaining quota and paste fills a masked field without submitting', async () => {
  let clipboardReads = 0;
  const source = 'https://example.com/sub';
  const { nodes, update } = await fixture({
    pasteSubscription: async () => { clipboardReads += 1; return { source, report: 'Ссылка распознана.' }; },
    setSubscription: async () => assert.fail('Paste must not submit the form')
  });
  const gib = 1024 ** 3;
  const subscription = { id: 'primary', name: 'Основная', active: true, serverCount: 2,
    metadata: { upload: 2 * gib, download: 3 * gib, total: 8 * gib } };
  const cardText = node => [node.textContent, ...node.children.map(cardText)].join(' ');
  update({ subscriptions: [subscription] });
  const list = nodes.get('subscriptionList');
  assert.match(cardText(list), /Осталось: 3 ГиБ/);
  const exhausted = { ...subscription, metadata: { ...subscription.metadata, total: gib } };
  update({ subscriptions: [exhausted] });
  assert.match(cardText(list), /Осталось: 0 ГиБ · Лимит исчерпан/);
  await nodes.get('pasteSubscriptionButton').click();
  assert.equal(clipboardReads, 1);
  assert.equal(nodes.get('subscriptionUrl').value, source);
  assert.equal(nodes.get('subscriptionUrl').classList.contains('masked-secret'), true);
  assert.match(nodes.get('importReport').textContent, /Ссылка распознана/);
});

test('live session on Home displays values and clears them on disconnect', async () => {
  const { nodes, nav, update } = await fixture({
    getSessionTelemetry: async () => ({ elapsedSeconds: 3661, downloadTotal: 1024, uploadTotal: 1024,
      downloadRate: 1024, uploadRate: 0, exit: { ip: '192.0.2.1', country: 'DE' } })
  });
  nav.find(button => button.dataset.page === 'home').click();
  update({ status: 'connected' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.get('homeSession').hidden, false);
  assert.equal(nodes.get('sessionDuration').textContent, '01:01:01');
  assert.equal(nodes.get('sessionDownload').textContent, '1 КиБ/с');
  assert.equal(nodes.get('sessionUpload').textContent, '0 Б/с');
  assert.equal(nodes.get('sessionTraffic').textContent, '2 КиБ');
  assert.match(nodes.get('sessionExit').textContent, /192\.0\.2\.1 · Германия/);
  update({ status: 'disconnected' });
  assert.equal(nodes.get('homeSession').hidden, true);
  assert.equal(nodes.get('sessionExit').textContent, '—');
});

test('navigation moves management to its own page and home lists all servers', async () => {
  const { nodes, nav, calls, update } = await fixture();
  assert.equal(nodes.get('appVersion').textContent, 'Версия 9.8.7');
  await nodes.get('homeManageButton').click();
  assert.equal(nodes.get('connectionPage').classList.contains('active'), true);
  assert.equal(nodes.get('pageTitle').textContent, 'Управление подключением');
  await nav.find(node => node.dataset.page === 'home').click();
  assert.equal(nodes.get('homePage').classList.contains('active'), true);
  assert.equal(nodes.has('serverSearch'), false);
  assert.equal(nodes.get('homeServerList').children.length, 2);
  assert.equal(nodes.get('homeServerCount').textContent, '2');
  assert.equal(nodes.has('serverList'), false);
  assert.equal(nodes.has('powerButton'), false);
  assert.equal(calls.length, 0);
  await nodes.get('homeServerList').children[1].children[1].click();
  assert.equal(calls[0].selectedServerId, 'b');
  assert.equal(nodes.get('homeServerName').textContent, 'Germany');
  assert.equal(nodes.get('selectedServerName').textContent, 'Germany');
  update({ servers: [] });
  assert.equal(nodes.get('homeEmptyServers').hidden, false);
  assert.match(nodes.get('homeEmptyServers').textContent, /Добавьте подписку/);
});

test('home favorites reorder the list without changing the connection or speed choices', async () => {
  const { nodes, calls, update } = await fixture();
  update({ activeSubscriptionId: 'primary', servers: [
    {id:'a', name:'Finland', transport:'tcp', security:'reality', supported:true, latencyStatus:'ok', latencyMs:120},
    {id:'b', name:'Germany', transport:'tcp', security:'reality', supported:true, latencyStatus:'ok', latencyMs:20},
    {id:'c', name:'Unknown', transport:'tcp', security:'reality', supported:true, latencyStatus:'timeout', latencyMs:null}
  ] });
  const list = nodes.get('homeServerList');
  assert.deepEqual(list.children.map(row => row.dataset.serverId), ['b','a','c']);
  assert.equal(nodes.get('speedStart').disabled, true);
  const checkbox = list.children[0].children[0]; checkbox.checked = true; checkbox.listeners.change();
  assert.equal(calls.length, 0);
  assert.equal(nodes.get('speedStart').disabled, false);
  assert.match(nodes.get('speedStart').textContent, /\(1\)/);
  await list.children[2].children[2].click();
  assert.deepEqual(calls, [{ subscriptionId: 'primary', serverId: 'c', favorite: true }]);
  assert.deepEqual(list.children.map(row => row.dataset.serverId), ['c','b','a']);
  assert.deepEqual(nodes.get('speedServerList').children.map(row => row.dataset.serverId), ['b','a','c']);
  assert.equal(list.children[0].children[2].getAttribute('aria-pressed'), 'true');
  assert.equal(nodes.get('homeServerName').textContent, 'Finland');
  assert.match(nodes.get('speedStart').textContent, /\(1\)/);
  await list.children[0].children[2].click();
  assert.deepEqual(calls[1], { subscriptionId: 'primary', serverId: 'c', favorite: false });
  assert.deepEqual(list.children.map(row => row.dataset.serverId), ['b','a','c']);
  update({ activeSubscriptionId: 'other' });
  assert.equal(nodes.get('speedStart').disabled, true);
});

test('home starts and cancels the shared speed queue without changing page or connection', async () => {
  let finish;
  const requests = [];
  const { nodes, nav, calls, update } = await fixture({
    startSpeedTest: (mode, ids) => { requests.push({mode, ids: Array.from(ids)}); return new Promise(resolve => { finish = resolve; }); },
    cancelSpeedTest: () => { finish({status:'cancelled',results:[]}); }
  });
  update({activeSubscriptionId:'primary'});
  await nav.find(node => node.dataset.page === 'home').click();
  assert.equal(nodes.get('homeSpeedButton').disabled, true);
  const checkbox = nodes.get('homeServerList').children[1].children[0];
  checkbox.checked = true; checkbox.listeners.change();
  nodes.get('homeSpeedMode').value = 'full';
  nodes.get('homeSpeedMode').listeners.change();
  const running = nodes.get('homeSpeedButton').click();
  assert.deepEqual(requests, [{mode:'full',ids:['b']}]);
  assert.equal(nodes.get('homePage').classList.contains('active'), true);
  assert.equal(nodes.get('homeSpeedCancel').hidden, false);
  assert.equal(nodes.get('speedCancel').hidden, false);
  assert.equal(nodes.get('homeSpeedMode').disabled, true);
  await nodes.get('speedStart').click();
  assert.equal(requests.length, 1);
  await nodes.get('homeSpeedCancel').click();
  await running;
  assert.match(nodes.get('homeSpeedResult').textContent, /отменена/);
  assert.equal(nodes.get('homeSpeedResult').textContent, nodes.get('speedResult').textContent);
  assert.equal(nodes.get('homeSpeedCancel').hidden, true);
  assert.equal(nodes.get('homeSpeedButton').disabled, false);
  assert.equal(nodes.get('homeSpeedMode').disabled, false);
  assert.equal(calls.length, 0);
});

test('Google region checks reuse the marked servers and show challenge status without selecting a VPN server', async () => {
  const requests = [];
  let progress;
  const { nodes, calls } = await fixture({
    onGoogleRegionProgress: listener => { progress = listener; },
    startGoogleRegion: async ids => {
      requests.push(Array.from(ids));
      progress({ subscriptionId: 'primary', serverId: 'b', index: 1, total: 1, status: 'challenge' });
      return { status: 'complete', results: [{ status: 'challenge' }] };
    }
  });
  const button = nodes.get('homeGoogleRegionButton');
  assert.equal(button.disabled, true);
  const checkbox = nodes.get('homeServerList').children[1].children[0];
  checkbox.checked = true;
  checkbox.listeners.change();
  await button.click();
  assert.deepEqual(requests, [['b']]);
  assert.equal(calls.length, 0);
  assert.match(nodes.get('homeGoogleRegionStatus').textContent, /Страна определена у 0 из 1/);
  const row = nodes.get('homeServerList').children.find(item => item.dataset.serverId === 'b');
  assert.ok(row.children.some(item => item.textContent === 'Google: Запрошена CAPTCHA'));
});

test('Google consent can be rechecked for one server without changing the selection', async () => {
  let progress;
  const requests = [];
  const { nodes, calls } = await fixture({
    onGoogleRegionProgress: listener => { progress = listener; },
    startGoogleRegion: async (ids, interactiveConsent) => {
      requests.push([Array.from(ids), interactiveConsent]);
      const result = interactiveConsent ? { status: 'ok', country: 'Германия', countryCode: 'DE' } : { status: 'consent' };
      progress({ subscriptionId: 'primary', serverId: 'b', index: 1, total: 1, ...result });
      return { status: 'complete', results: [result] };
    }
  });
  const row = () => nodes.get('homeServerList').children.find(item => item.dataset.serverId === 'b');
  row().children[0].checked = true;
  row().children[0].listeners.change();
  await nodes.get('homeGoogleRegionButton').click();
  await row().children.find(item => item.textContent === 'Открыть страницу согласия').click();
  assert.deepEqual(requests, [[['b'], false], [['b'], true]]);
  assert.equal(calls.length, 0);
  assert.ok(row().children.some(item => item.textContent === 'Google: Германия'));
});

test('storage recovery action appears only for an unreadable store with a backup', async () => {
  const { nodes, calls, update } = await fixture();
  const button = nodes.get('restoreBackupButton');
  update({ warning:'Настройки недоступны', storageReadOnly:true, storageBackupAvailable:false });
  assert.equal(button.hidden,true);
  update({ storageBackupAvailable:true });
  assert.equal(button.hidden,false);
  await button.click();
  assert.deepEqual(calls,['restore-backup']);
  assert.equal(button.hidden,true);
});

test('home controls share connection actions, mode validation and state updates', async () => {
  const { nodes, calls, update } = await fixture();
  await nodes.get('homePowerButton').click();
  await nodes.get('homePingButton').click();
  assert.deepEqual(calls, ['power', 'ping']);
  const mode = nodes.get('homeMode'); mode.value = 'selected';
  await mode.listeners.change({ target: mode });
  assert.equal(nodes.get('homePowerButton').disabled, true);
  assert.match(nodes.get('homeConnectionHint').textContent, /выберите приложение/);
  update({ status: 'connecting' });
  assert.equal(nodes.get('homePowerButton').disabled, false);
  assert.equal(nodes.get('homePowerButton').attributes['aria-label'], 'Отменить подключение');
  assert.equal(nodes.get('homePingButton').disabled, true);
  update({ status: 'connected' });
  assert.equal(nodes.get('homePowerButton').attributes['aria-pressed'], 'true');
  assert.equal(nodes.get('homeConnectionStatus').textContent, 'Подключено');
  update({ status: 'error', error: 'Test failure', servers: [] });
  assert.equal(nodes.get('errorBanner').hidden, false);
  assert.match(nodes.get('homeEmptyServers').textContent, /Добавьте подписку/);
});

test('power animates immediately, accepts cancellation and ignores acknowledgements of earlier clicks', async () => {
  const commands = [];
  const deferred = [];
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  const { nodes, update, snapshot } = await fixture({
    setTunnelEnabled(enabled) {
      commands.push(enabled);
      return new Promise(resolve => deferred.push(resolve));
    }
  });
  const button = nodes.get('homePowerButton');
  const status = nodes.get('homeConnectionStatus');
  const first = button.click();
  assert.equal(button.classList.contains('busy'), true);
  assert.equal(status.textContent, 'Подключение…');
  const second = button.click();
  assert.equal(button.classList.contains('busy'), false);
  assert.equal(button.disabled, false);
  const third = button.click();
  assert.equal(button.classList.contains('busy'), true);

  await nextTurn();
  assert.deepEqual(commands, [true]);
  update({ status: 'disconnected', error: 'Superseded connection' });
  assert.equal(status.textContent, 'Подключение…');
  assert.equal(nodes.get('errorBanner').hidden, true);
  deferred.shift()({ ...snapshot(), status: 'connected', error: '' });
  await first;
  assert.deepEqual(commands, [true, false]);
  assert.equal(status.textContent, 'Подключение…');
  deferred.shift()({ ...snapshot(), status: 'disconnected', error: '' });
  await second;
  assert.deepEqual(commands, [true, false, true]);
  deferred.shift()({ ...snapshot(), status: 'connecting', error: '' });
  await third;
  update({ status: 'connected', error: '' });
  assert.equal(status.textContent, 'Подключено');
});

test('process button opens a separate picker window', async () => {
  const { nodes, calls } = await fixture();
  await nodes.get('listProcessesButton').click();
  assert.deepEqual(calls, ['process-picker']);
  assert.equal(nodes.has('runningProcesses'), false);
});

test('management tabs preserve their selection and input across VPN updates and navigation', async () => {
  const { nodes, nav, calls, update } = await fixture();
  const apps = nodes.get('applicationsTab');
  const sites = nodes.get('sitesTab');
  assert.equal(nodes.get('applicationsPanel').hidden, false);
  assert.equal(nodes.get('sitesPanel').hidden, true);
  assert.equal(apps.attributes['aria-selected'], 'true');
  assert.equal(apps.tabIndex, 0);
  assert.equal(sites.tabIndex, -1);
  await nodes.get('homeManageButton').click();
  await sites.click();
  nodes.get('siteExceptionInput').value = 'draft.example';
  update({ status: 'connected', mode: 'selected' });
  assert.equal(nodes.get('applicationsPanel').hidden, true);
  assert.equal(nodes.get('sitesPanel').hidden, false);
  assert.equal(sites.attributes['aria-selected'], 'true');
  await nav.find(node => node.dataset.page === 'home').click();
  await nodes.get('homeManageButton').click();
  assert.equal(nodes.get('sitesPanel').hidden, false);
  assert.equal(nodes.get('siteExceptionInput').value, 'draft.example');
  assert.equal(calls.length, 0);
  await apps.click();
  assert.equal(nodes.get('applicationsPanel').hidden, false);
  assert.equal(nodes.get('sitesPanel').hidden, true);
});

test('management tabs support keyboard selection and focus with wrapping', async () => {
  const { nodes, calls } = await fixture();
  const apps = nodes.get('applicationsTab');
  const sites = nodes.get('sitesTab');
  const key = (node, name) => {
    let prevented = false;
    node.listeners.keydown({ key: name, preventDefault() { prevented = true; } });
    return prevented;
  };
  assert.equal(key(apps, 'ArrowLeft'), true);
  assert.equal(sites.focused, true);
  assert.equal(sites.tabIndex, 0);
  assert.equal(apps.tabIndex, -1);
  key(sites, 'ArrowRight');
  assert.equal(apps.focused, true);
  assert.equal(apps.attributes['aria-selected'], 'true');
  key(apps, 'End');
  assert.equal(sites.attributes['aria-selected'], 'true');
  key(sites, 'Home');
  assert.equal(apps.attributes['aria-selected'], 'true');
  assert.equal(key(apps, 'Tab'), false);
  assert.equal(calls.length, 0);
});

test('site tab adds and removes exceptions in full protection without switching panels', async () => {
  const { nodes, calls } = await fixture();
  await nodes.get('sitesTab').click();
  const input = nodes.get('siteExceptionInput');
  const form = nodes.get('siteExceptionForm');
  input.value = 'example.com';
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(input.value, '');
  const list = nodes.get('siteExceptionList');
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].children[0].textContent, 'example.com');
  assert.equal(nodes.get('siteExceptionStatus').textContent, 'Всего исключений: 1.');
  assert.equal(nodes.get('sitesPanel').hidden, false);
  await list.children[0].children[1].click();
  assert.equal(list.children.length, 0);
  assert.match(nodes.get('siteExceptionStatus').textContent, /Исключений пока нет/);
  assert.deepEqual(calls, [{ addDirectRoute: 'example.com' }, { removeDirectRoute: 'example.com' }]);
});

test('journal highlights VPN downtime on the plot independently of connection failures', async () => {
  const minute = 60_000;
  const start = Date.UTC(2026, 0, 1, 12);
  let now = start;
  const journal = createJournalActivity(() => now);
  now = start + minute;
  journal.recordFailure({ application: 'Browser.exe', route: 'vpn' }, 'reset');
  now = start + 2.5 * minute;
  journal.recordVpn('outage-confirmed');
  journal.recordFailure({ application: 'Mail.exe', route: 'vpn' }, 'reset');
  now = start + 4 * minute;
  journal.recordVpn('recovered');
  journal.recordFailure({ application: 'Browser.exe', route: 'vpn' }, 'reset');
  now = start + 15 * minute;

  const { nodes, nav, intervals } = await fixture({
    getJournalActivity: async (filter, minutes) => journal.snapshot(filter, minutes)
  });
  const filter = nodes.get('journalFailureFilter');
  filter.value = 'all';
  nodes.get('journalPeriod').value = '15';
  nav.find(button => button.dataset.page === 'logs').click();
  await new Promise(resolve => setImmediate(resolve));

  const chart = nodes.get('journalTimeline');
  assert.deepEqual(chart.children.flatMap((bucket, index) => 'outage' in bucket.dataset ? [index] : []), [2, 3]);
  assert.match(chart.children[3].title, /VPN был недоступен/);
  const overlay = nodes.get('journalOutageOverlay').children[0];
  const track = nodes.get('journalOutageTrack').children[0];
  assert.equal(overlay.style['--journal-outage-start'], track.style['--journal-outage-start']);
  assert.equal(overlay.style.right, track.style.right);

  filter.value = 'timeout';
  await intervals.get('refreshJournalActivity')();
  assert.equal(nodes.get('journalActivityTotal').textContent, '0');
  assert.equal(nodes.get('journalOutageDuration').textContent, '1 мин 30 с');
  assert.equal(nodes.get('journalOutageOverlay').children.length, 1);
});

test('service loss displays unknown VPN state and blocks reconnect until a fresh snapshot', async () => {
  const { nodes, update } = await fixture();
  update({ status: 'unavailable', serviceAvailable: false, warning: 'Состояние VPN неизвестно.' });
  assert.equal(nodes.get('homeConnectionStatus').textContent, 'Служба недоступна');
  assert.equal(nodes.get('homePowerButton').disabled, true);
  update({ status: 'connected', serviceAvailable: true, warning: '' });
  assert.equal(nodes.get('homeConnectionStatus').textContent, 'Подключено');
  assert.equal(nodes.get('homePowerButton').disabled, false);
});

test('stopped service offers its own start action without sending a VPN toggle', async () => {
  const { nodes, update, calls } = await fixture();
  update({ status:'unavailable', serviceAvailable:false, serviceState:'stopped' });
  assert.equal(nodes.get('serviceStartButton').hidden, false);
  assert.equal(nodes.get('homeConnectionHint').textContent, 'Запустите службу кнопкой ниже.');
  await nodes.get('serviceStartButton').click();
  assert.deepEqual(calls, ['start-service']);
  assert.equal(nodes.get('serviceStartButton').hidden, true);
});
