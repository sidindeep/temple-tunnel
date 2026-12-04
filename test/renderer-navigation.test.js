const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Small DOM adapter exercises renderer events without Electron or a real VPN.
class Element {
  constructor() {
    this.children = []; this.listeners = {}; this.attributes = {};
    this.dataset = {}; this.value = ''; this.textContent = ''; this.className = '';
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
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.text = value; }
  append(...children) {
    for (const child of children) child.parentNode = this;
    this.children.push(...children);
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.text = '';
    this.append(...children);
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  focus() { this.focused = true; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  querySelector() { return this.children[0]; }
  querySelectorAll() { return []; }
  click() { if (!this.disabled) return this.listeners.click?.({ target: this }); }
}

async function fixture() {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], new Element()]));
  const nav = [...html.matchAll(/class="nav[^"]*" data-page="([^"]+)"><span>(.*?)<\/span>(.*?)<\/button>/g)].map(match => {
    const node = new Element(); node.dataset.page = match[1];
    const icon = new Element(); icon.textContent = match[2];
    const label = new Element(); label.textContent = match[3];
    node.append(icon, label); return node;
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
    status: 'disconnected', mode: 'full', applications: [], logs: [], subscriptions: [],
    servers: [
      { id: 'a', name: 'Finland', transport: 'tcp', security: 'reality', supported: true, latencyStatus: 'unmeasured' },
      { id: 'b', name: 'Germany', transport: 'tcp', security: 'reality', supported: true, latencyStatus: 'unmeasured' }
    ], selectedServerId: 'a'
  };
  const temple = {
    getState: async () => state,
    startService: async () => { calls.push('start-service'); state = { ...state, serviceAvailable:true, status:'disconnected' }; return state; },
    onStateChanged: fn => { changed = fn; },
    updateSettings: async patch => { calls.push(patch); state = { ...state, ...patch }; return state; },
    toggleTunnel: async () => { calls.push('power'); return state; },
    pingServers: async () => { calls.push('ping'); return state; },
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
  const document = {
    getElementById: id => { assert.ok(nodes.has(id), `Unknown HTML id ${id}`); return nodes.get(id); },
    querySelectorAll: selector => selector === '.nav' ? nav : selector === '[data-mode]' ? modes
      : selector === '[data-connection-tab]' ? connectionTabs : [],
    createElement: () => new Element(), addEventListener() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8'), {
    document, window: { temple }, setInterval() {}, console
  });
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, nav, calls, update: patch => { state = { ...state, ...patch }; changed(state); } };
}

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

test('navigation moves management to its own page and home search preserves selection', async () => {
  const { nodes, nav, calls } = await fixture();
  assert.equal(nodes.get('appVersion').textContent, 'Версия 9.8.7');
  await nodes.get('homeManageButton').click();
  assert.equal(nodes.get('connectionPage').classList.contains('active'), true);
  assert.equal(nodes.get('pageTitle').textContent, 'Управление подключением');
  await nav.find(node => node.dataset.page === 'home').click();
  assert.equal(nodes.get('homePage').classList.contains('active'), true);
  const search = nodes.get('serverSearch'); search.value = 'GERM'; search.listeners.input();
  assert.equal(nodes.get('homeServerList').children.length, 1);
  assert.equal(nodes.has('serverList'), false);
  assert.equal(nodes.has('powerButton'), false);
  assert.equal(calls.length, 0);
  await nodes.get('homeServerList').children[0].click();
  assert.equal(calls[0].selectedServerId, 'b');
  assert.equal(nodes.get('homeServerName').textContent, 'Germany');
  assert.equal(nodes.get('selectedServerName').textContent, 'Germany');
  search.value = 'absent'; search.listeners.input();
  assert.equal(nodes.get('homeEmptyServers').hidden, false);
  assert.match(nodes.get('homeEmptyServers').textContent, /не найдены/);
});

test('country flags use bundled assets in the list and both selected server summaries', async () => {
  const { nodes, update } = await fixture();
  const servers = ['GB Осн. · VLESS', 'NL Осн. 2 · HY2', '🇫🇮 Backup', 'Великобритания · VLESS', 'Custom node', 'ZZ Test']
    .map((name, index) => ({ id: String(index), name, transport: 'tcp', security: 'reality', supported: true }));
  update({ servers, selectedServerId: '0' });
  const icons = nodes.get('homeServerList').children.map(row => row.children[0]);
  const paths = ['gb', 'nl', 'fi', 'gb'].map(code => `flags/${code}.svg`);
  assert.deepEqual(icons.slice(0, 4).map(icon => icon.children[0].src), paths);
  for (const asset of paths) assert.ok(fs.existsSync(path.join(__dirname, '../src/renderer', asset)));
  assert.equal(icons[4].textContent, 'R');
  const missingFlag = icons[5].children[0];
  missingFlag.listeners.error();
  assert.equal(icons[5].textContent, 'R');
  assert.equal(icons[5].children.length, 0);

  for (const id of ['homeServerFlag', 'serverFlag']) {
    assert.equal(nodes.get(id).children[0].src, 'flags/gb.svg');
  }
  const staleFlag = nodes.get('homeServerFlag').children[0];
  await nodes.get('homeServerList').children[1].click();
  staleFlag.listeners.error();
  for (const id of ['homeServerFlag', 'serverFlag']) {
    assert.equal(nodes.get(id).children[0].src, 'flags/nl.svg');
  }
  update({ servers: [], selectedServerId: '' });
  assert.equal(nodes.get('homeServerFlag').textContent, '◌');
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
