let currentState;
let editingSubscriptionId = '';
let subscriptionRequestInFlight = false;
let subscriptionRefreshInFlight = false;
let pingRequestInFlight = false;
let pendingPower;
let powerQueue = Promise.resolve();
let lastLogText = '';
let journalActivityPending = false;
let activeConnectionsPending = false;
let routingDirty = false;
const renderSignatures = { applications: '', servers: '', subscriptions: '' };
const speedSelection = new Set();
const speedMeasurements = new Map();
const speedQueueStates = new Map();
const expandedSpeedResults = new Set();
const googleRegions = new Map();
let googleRegionBusy = false;
let speedRunSubscriptionId = '';
function speedKey(subscriptionId, serverId) { return JSON.stringify([subscriptionId, serverId]); }
function stabilityLabel(state) {
  return { stable: 'скорость выровнялась в этом тесте', growing: 'скорость ещё растёт; средняя предварительная',
    'isolated-dip': 'единичная просадка', 'frequent-variation': 'частые колебания',
    'sustained-dip': 'длительная просадка',
    variable: 'скорость колеблется; стабилизация не подтверждена', 'not-confirmed': 'стабилизация не подтверждена',
    insufficient: 'мало подтверждённых данных; средняя предварительная',
    'not-assessed': 'быстрый тест: стабилизация не оценивалась' }[state] || '';
}
function speedDipText(phase) {
  const analysis = phase?.speedAnalysis;
  if (!analysis || analysis.worstSampleMbps == null) return '';
  const dip = analysis.worstDip;
  return dip ? `Худшая просадка: ${speedFormat(dip.minMbps)} · около ${dip.durationMs / 1000} с · −${Math.round(dip.dropPercent)}% от обычной${dip.atEnd ? ' · в конце замера' : ''}`
    : `Худший интервал: ${speedFormat(analysis.worstSampleMbps)}. Просадок глубже 20% не зафиксировано.`;
}
function sortedServers(servers) {
  const rank = server => server.latencyStatus === 'ok' && Number.isFinite(server.latencyMs) ? server.latencyMs : Infinity;
  return [...servers].sort((a,b) => rank(a) - rank(b));
}
function isPingBusy() {
  return pingRequestInFlight || currentState?.servers?.some(server => server.latencyStatus === 'measuring');
}

function updateSpeedControls() {
  const count = speedSelection.size;
  const pingBusy = isPingBusy();
  document.getElementById('speedStart').disabled = speedBusy || googleRegionBusy || !count || pingBusy;
  document.getElementById('speedStart').textContent = `Проверить выбранные${count ? ` (${count})` : ''}`;
  document.getElementById('speedSelectionCount').textContent = count ? `Выбрано серверов: ${count}` : 'Отметьте серверы чекбоксами';
  document.getElementById('homeSpeedButton').textContent = count ? `Проверить скорость (${count})` : 'Проверить скорость';
  document.getElementById('homeSpeedButton').disabled = speedBusy || googleRegionBusy || !count || pingBusy;
  const googleButton = document.getElementById('homeGoogleRegionButton');
  googleButton.disabled = googleRegionBusy || speedBusy || !count || pingBusy;
  googleButton.textContent = count ? `Страна по Google (${count})` : 'Страна по Google';
  document.getElementById('homeGoogleRegionCancel').hidden = !googleRegionBusy;
  for (const id of ['speedMode', 'homeSpeedMode']) document.getElementById(id).disabled = speedBusy;
  for (const id of ['speedCancel', 'homeSpeedCancel']) document.getElementById(id).hidden = !speedBusy;
  for (const id of ['speedTest', 'homeSpeedTest']) document.getElementById(id).setAttribute('aria-busy', String(speedBusy));
  document.getElementById('speedPingButton').disabled = speedBusy || elements.refreshButton.disabled;
}

const elements = {
  nav: [...document.querySelectorAll('.nav')],
  connectionTabs: [...document.querySelectorAll('[data-connection-tab]')],
  pages: {
    speed: document.getElementById('speedPage'),
    home: document.getElementById('homePage'),
    connection: document.getElementById('connectionPage'),
    subscription: document.getElementById('subscriptionPage'),
    routing: document.getElementById('routingPage'),
    logs: document.getElementById('logsPage')
  },
  statusBadge: document.getElementById('statusBadge'),
  contentGrid: document.getElementById('contentGrid'),
  applicationsPanel: document.getElementById('applicationsPanel'),
  applicationsTitle: document.getElementById('applicationsTitle'),
  applicationsHelper: document.getElementById('applicationsHelper'),
  appList: document.getElementById('applicationList'),
  emptyApps: document.getElementById('emptyApps'),
  emptyAppsTitle: document.getElementById('emptyAppsTitle'),
  emptyAppsText: document.getElementById('emptyAppsText'),
  serverList: document.getElementById('homeServerList'),
  refreshButton: document.getElementById('homePingButton'),
  serverFlag: document.getElementById('serverFlag'),
  selectedServerName: document.getElementById('selectedServerName'),
  selectedServerDetails: document.getElementById('selectedServerDetails'),
  powerButton: document.getElementById('homePowerButton'),
  warningBanner: document.getElementById('warningBanner'),
  warningText: document.getElementById('warningText'),
  cancelReconnectButton: document.getElementById('cancelReconnectButton'),
  restoreBackupButton: document.getElementById('restoreBackupButton'),
  errorBanner: document.getElementById('errorBanner'),
  subscriptionList: document.getElementById('subscriptionList'),
  emptySubscriptions: document.getElementById('emptySubscriptions'),
  subscriptionStatus: document.getElementById('subscriptionStatus'),
  refreshSubscriptionButton: document.getElementById('refreshSubscriptionButton'),
  subscriptionForm: document.getElementById('subscriptionForm'),
  subscriptionName: document.getElementById('subscriptionName'),
  subscriptionUrl: document.getElementById('subscriptionUrl'),
  subscriptionSubmitButton: document.getElementById('subscriptionSubmitButton'),
  cancelSubscriptionEditButton: document.getElementById('cancelSubscriptionEditButton'),
  modeDescription: document.getElementById('modeDescription'),
  logOutput: document.getElementById('logOutput')
};

function resetSubscriptionForm() {
  editingSubscriptionId = '';
  document.getElementById('subscriptionFormTitle').textContent = 'Добавить подписку';
  document.getElementById('subscriptionSourceLabel').textContent = 'Ссылка подписки или ключ VLESS / Hysteria 2';
  document.getElementById('subscriptionName').value = '';
  const sourceInput = document.getElementById('subscriptionUrl');
  sourceInput.value = '';
  sourceInput.classList.add('masked-secret');
  sourceInput.placeholder = 'https://…/sub/… или vless://…';
  document.getElementById('subscriptionSubmitButton').textContent = 'Добавить и загрузить серверы';
  document.getElementById('cancelSubscriptionEditButton').hidden = true;
}

function updateSubscriptionControls() {
  for (const control of elements.subscriptionForm.querySelectorAll('input, textarea, button')) {
    control.disabled = subscriptionRequestInFlight;
  }
  elements.cancelSubscriptionEditButton.hidden = !editingSubscriptionId;
  elements.refreshSubscriptionButton.disabled = subscriptionRequestInFlight
    || subscriptionRefreshInFlight
    || !(currentState?.subscriptions?.length);
  for (const button of document.querySelectorAll('.subscription-select, .subscription-tool')) {
    if (button.classList.contains('subscription-select') && button.closest('.subscription-row')?.classList.contains('active')) continue;
    button.disabled = subscriptionRequestInFlight;
  }
}

function beginSubscriptionEdit(subscription) {
  editingSubscriptionId = subscription.id;
  document.getElementById('subscriptionFormTitle').textContent = 'Редактировать подписку';
  document.getElementById('subscriptionSourceLabel').textContent = 'Новая ссылка или ключ VLESS / Hysteria 2';
  const nameInput = document.getElementById('subscriptionName');
  nameInput.value = subscription.name;
  const sourceInput = document.getElementById('subscriptionUrl');
  sourceInput.value = '';
  sourceInput.classList.add('masked-secret');
  sourceInput.placeholder = 'Оставьте пустым, чтобы сохранить текущий ключ';
  document.getElementById('subscriptionSubmitButton').textContent = 'Сохранить изменения';
  document.getElementById('cancelSubscriptionEditButton').hidden = false;
  showPage('subscription');
  nameInput.focus();
}

function textNode(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = value;
  return node;
}

function showPage(name) {
  const navigation = elements.nav.find(button => button.dataset.page === name);
  document.getElementById('pageTitle').textContent = navigation?.textContent.replace(navigation.querySelector('span').textContent, '').trim() || 'Главная';
  elements.nav.forEach((button) => button.classList.toggle('active', button.dataset.page === name));
  Object.entries(elements.pages).forEach(([key, page]) => page.classList.toggle('active', key === name));
  if (name === 'logs') {
    if (currentState) renderLogs(currentState.logs, true);
    void refreshRecentLogs();
    void refreshJournalActivity();
    void refreshActiveConnections();
  }
}

function showConnectionTab(name) {
  for (const button of elements.connectionTabs) {
    const selected = button.dataset.connectionTab === name;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  }
}

elements.connectionTabs.forEach((button, index) => {
  button.addEventListener('click', () => showConnectionTab(button.dataset.connectionTab));
  button.addEventListener('keydown', event => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const count = elements.connectionTabs.length;
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + count) % count;
    const next = elements.connectionTabs[nextIndex];
    showConnectionTab(next.dataset.connectionTab);
    next.focus();
  });
});
showConnectionTab('applications');

function renderApplications(applications, suggestedApplications, mode) {
  elements.appList.replaceChildren();
  if (mode === 'full') return;

  const selectedProcesses = new Set(applications.map((item) => String(item.processName || '').toLowerCase()));
  const suggestions = mode === 'selected'
    ? suggestedApplications.map((item) => ({ ...item, custom: false }))
    : [];
  const knownKeys = new Set(suggestions.map((item) => item.processName.toLowerCase()));
  const custom = applications.filter((item) => !knownKeys.has(String(item.processName || '').toLowerCase()));
  const visible = mode === 'bypass' ? applications : [...suggestions, ...custom];
  elements.emptyApps.hidden = visible.length > 0;
  for (const application of visible) {
    const key = application.path || application.processName;
    const selected = selectedProcesses.has(String(application.processName || '').toLowerCase());
    const row = textNode('div', 'app-row', '');
    if (mode === 'selected') {
      const checkbox = textNode('button', `app-check${selected ? ' checked' : ''}`, selected ? '✓' : '');
      checkbox.type = 'button';
      checkbox.title = selected ? 'Не направлять приложение через VPN' : 'Направлять приложение через VPN';
      checkbox.setAttribute('aria-label', `${checkbox.title}: ${application.name}`);
      checkbox.setAttribute('aria-pressed', String(selected));
      checkbox.addEventListener('click', () => run(() => window.temple.toggleApplication(application)));
      row.append(checkbox);
    }
    row.append(textNode('div', 'app-icon', application.glyph || application.name.slice(0, 1).toUpperCase()));
    const copy = textNode('div', 'app-copy', '');
    copy.append(textNode('strong', '', application.name));
    copy.append(textNode('span', '', application.path || application.processName));
    row.append(copy);
    if (mode === 'bypass' || application.custom) {
      const remove = textNode('button', 'remove-button', '×');
      remove.type = 'button';
      remove.title = 'Удалить из списка';
      remove.setAttribute('aria-label', `Удалить ${application.name} из списка`);
      remove.addEventListener('click', () => run(() => window.temple.removeApplication(key)));
      row.append(remove);
    }
    elements.appList.append(row);
  }
}

function latencyView(server) {
  if (server.latencyStatus === 'auth-error') return {label: 'Отказ доступа', className: 'server-latency unavailable'};
  if (server.latencyStatus === 'unmeasured') return {label: '—', className: 'server-latency'};
  if (server.latencyStatus === 'ok' && Number.isFinite(server.latencyMs)) {
    const quality = server.latencyMs <= 80 ? 'fast' : server.latencyMs <= 160 ? 'medium' : 'slow';
    return { label: `${server.latencyMs} мс`, className: `server-latency ${quality}` };
  }
  if (server.latencyStatus === 'measuring' && Number.isFinite(server.latencyMs)) {
    return { label: `${server.latencyMs} мс`, className: 'server-latency measuring' };
  }
  if (server.latencyStatus === 'measuring' || server.latencyStatus === 'pending') {
    return { label: '…', className: 'server-latency measuring' };
  }
  return { label: 'Не удалось измерить', className: 'server-latency unavailable' };
}

const countryAliases = { UK: 'gb', USA: 'us' };
const countryNames = new Map();
for (const locale of ['en', 'ru']) {
  const names = new Intl.DisplayNames(locale, { type: 'region', fallback: 'none' });
  for (const first of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const second of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const code = first + second;
      const name = names.of(code);
      if (name) countryNames.set(name.toLowerCase(), countryAliases[code] || code.toLowerCase());
    }
  }
}

function countryFlagCode(name) {
  const emoji = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u)?.[0];
  if (emoji) {
    const code = Array.from(emoji, letter => String.fromCharCode(letter.codePointAt(0) - 0x1F1E6 + 65)).join('');
    return countryAliases[code] || code.toLowerCase();
  }

  const prefix = name.trimStart();
  const code = prefix.match(/^\[?([A-Z]{2,3})(?![\p{L}\p{N}])/u)?.[1];
  if (code) {
    const country = countryAliases[code] || (code.length === 2 ? code.toLowerCase() : '');
    if (country) return country;
  }

  const words = prefix.match(/^[\p{L}-]+(?: +[\p{L}-]+)*/u)?.[0].toLowerCase().split(/ +/) || [];
  while (words.length) {
    const country = countryNames.get(words.join(' '));
    if (country) return country;
    words.pop();
  }
  return '';
}

function renderServerIcon(icon, server) {
  const fallback = server ? (server.security === 'reality' ? 'R' : 'V') : '◌';
  const code = server ? countryFlagCode(server.name) : '';
  const key = `${code}:${fallback}`;
  if (icon.dataset.iconKey === key) return;
  icon.dataset.iconKey = key;
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = fallback;
  if (!code) return;

  const flag = document.createElement('img');
  flag.className = 'country-flag';
  flag.alt = '';
  flag.addEventListener('error', () => {
    if (flag.parentNode === icon) icon.textContent = fallback;
  });
  flag.src = `flags/${code}.svg`;
  icon.replaceChildren(flag);
}

function renderServers(servers, selectedId, list) {
  const showFavorites = list === elements.serverList;
  const focused = document.activeElement;
  const focusedFavoriteId = showFavorites && focused?.classList.contains('server-favorite') ? focused.dataset.serverId : null;
  let favoriteToFocus;
  list.replaceChildren();
  for (const server of servers) {
    const entry = textNode('div', 'server-entry', '');
    entry.dataset.serverId = server.id;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox'; checkbox.className = 'speed-server-checkbox';
    checkbox.dataset.serverId = server.id;
    checkbox.checked = speedSelection.has(server.id);
    checkbox.disabled = speedBusy || googleRegionBusy || !server.supported;
    checkbox.setAttribute('aria-label', `Отметить сервер ${server.name} для проверки`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) speedSelection.add(server.id); else speedSelection.delete(server.id);
      document.querySelectorAll('.speed-server-checkbox').forEach(control => {
        if (control.dataset.serverId === server.id) control.checked = checkbox.checked;
      });
      updateSpeedControls();
    });
    entry.append(checkbox);
    const row = textNode('button', `server-row${server.id === selectedId ? ' selected' : ''}${server.supported ? '' : ' unsupported'}`, '');
    row.type = 'button';
    const serverIcon = textNode('div', 'server-dot', '');
    renderServerIcon(serverIcon, server);
    row.append(serverIcon);
    const copy = textNode('div', 'server-copy', '');
    copy.append(textNode('strong', '', server.name));
    const details = `${server.transport.toUpperCase()} · ${server.security.toUpperCase()} · ${server.host}:${server.port}`;
    copy.append(textNode('span', '', server.supported ? details : `${details} · пока недоступен`));
    row.append(copy);
    const latency = latencyView(server);
    const latencyNode = textNode('span', latency.className, latency.label);
    const checkedTime = server.latencyCheckedAt ? new Date(server.latencyCheckedAt).toLocaleTimeString('ru-RU') : '';
    latencyNode.title = 'Проверка защищённого соединения через VPN-профиль; достаточно ответа одного из трёх адресов.'
      + (checkedTime ? ` Последняя проверка: ${checkedTime}.` : '');
    if (checkedTime) latencyNode.append(textNode('small', 'latency-time', checkedTime));
    row.append(latencyNode);
    if (server.supported) {
      row.setAttribute('aria-label', `Выбрать сервер ${server.name}, ${latency.label}`);
      row.setAttribute('aria-pressed', String(server.id === selectedId));
      row.addEventListener('click', () => run(() => window.temple.updateSettings({ selectedServerId: server.id })));
    } else {
      row.title = 'Этот транспорт пока не поддерживается приложением.';
      row.setAttribute('aria-disabled', 'true');
      row.disabled = true;
    }
    entry.append(row);
    if (showFavorites) {
      const favorite = textNode('button', 'server-favorite', '');
      favorite.type = 'button';
      favorite.dataset.serverId = server.id;
      favorite.disabled = currentState.storageReadOnly || !currentState.activeSubscriptionId;
      favorite.setAttribute('aria-label', `${server.name} — избранное`);
      favorite.setAttribute('aria-pressed', String(Boolean(server.favorite)));
      favorite.title = server.favorite ? 'Убрать из избранного' : 'Добавить в избранное';
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      const star = document.createElementNS(icon.namespaceURI, 'path');
      star.setAttribute('d', 'm12 3 2.8 5.7 6.3.9-4.55 4.45 1.08 6.28L12 17.36l-5.63 2.97 1.08-6.28L2.9 9.6l6.3-.9L12 3Z');
      icon.append(star);
      favorite.append(icon);
      const subscriptionId = currentState.activeSubscriptionId;
      favorite.addEventListener('click', () => run(() => window.temple.setServerFavorite(subscriptionId, server.id, !server.favorite)));
      if (server.id === focusedFavoriteId) favoriteToFocus = favorite;
      entry.append(favorite);
    }
    const key = speedKey(currentState.activeSubscriptionId, server.id);
    const googleRegion = googleRegions.get(key);
    if (googleRegion) {
      const label = googleRegion.status === 'ok' ? googleRegion.country : {
        checking: 'Проверяем…', challenge: 'Запрошена CAPTCHA', consent: 'Нужно согласие',
        'waiting-for-consent': 'Ожидаем выбор в окне Google', 'rate-limited': 'Слишком много запросов (HTTP 429)',
        unknown: 'Страна по IP не указана', timeout: 'Google не ответил вовремя',
        'page-error': 'Страница Google не загрузилась', 'unexpected-page': 'Google перенаправил на другую страницу',
        'http-error': `Ошибка страницы (HTTP ${googleRegion.httpStatus})`,
        'tunnel-timeout': 'Истекло время проверки VPN', 'tunnel-error': 'Не удалось проверить VPN-соединение'
      }[googleRegion.status];
      if (label) entry.append(textNode('p', 'server-google-region', `Google: ${label}`));
      if (showFavorites && googleRegion.status === 'consent') {
        const consent = textNode('button', 'secondary server-google-consent', 'Открыть страницу согласия');
        consent.type = 'button';
        consent.disabled = googleRegionBusy || speedBusy || isPingBusy();
        consent.addEventListener('click', () => startGoogleRegion([server.id], true));
        entry.append(consent);
      }
    }
    const result = speedMeasurements.get(key);
    const queueState = speedQueueStates.get(key);
    if (queueState) entry.append(textNode('p', 'server-speed-summary', queueState));
    if (result) {
      const metrics = textNode('div', 'server-speed-summary', '');
      const overview = textNode('div', 'speed-overview', '');
      for (const [label, value, unit] of [
        ['↓ Скачивание', result.downloadMbps, 'Мбит/с'],
        ['↑ Отдача', result.uploadMbps, 'Мбит/с'],
        ['Отклик', result.idle?.medianMs, 'мс']
      ]) {
        const metric = textNode('div', 'speed-metric', '');
        metric.append(textNode('span', '', label));
        metric.append(textNode('strong', '', Number.isFinite(value) ? `${unit === 'мс' ? Math.round(value) : value.toFixed(1)} ${unit}` : '—'));
        metric.title = unit === 'мс' ? 'Медиана HTTP-отклика в покое' : 'Средняя скорость за время замера';
        const phase = label === '↓ Скачивание' ? result.phases?.download : label === '↑ Отдача' ? result.phases?.upload : null;
        if (phase?.stability === 'insufficient') metric.append(textNode('small', '', 'мало данных'));
        else if (phase?.stability === 'growing') metric.append(textNode('small', '', 'ещё растёт'));
        overview.append(metric);
      }
      metrics.append(overview);
      const details = textNode('details', 'speed-inline-details', '');
      const expandedKey = JSON.stringify([list.id, key]);
      details.open = expandedSpeedResults.has(expandedKey);
      details.addEventListener('toggle', () => {
        if (details.open) expandedSpeedResults.add(expandedKey); else expandedSpeedResults.delete(expandedKey);
      });
      details.append(textNode('summary', '', 'Диапазоны и стабильность'));
      for (const [direction, label] of [['download', 'Скачивание'], ['upload', 'Отдача']]) {
        const phase = result.phases?.[direction];
        const typical = phase?.speedAnalysis?.typical;
        if (typical?.count >= 5) {
          details.append(textNode('p', '', `${label}: обычно ${speedFormat(typical.median)} · типичный диапазон ${speedFormat(typical.min)} — ${speedFormat(typical.max)}`));
          details.append(textNode('p', '', speedDipText(phase)));
        } else if (phase?.speedRange?.count >= 2) details.append(textNode('p', '', `${label}: ${speedFormat(phase.speedRange.min)} — ${speedFormat(phase.speedRange.max)}`));
        if (phase?.stability) details.append(textNode('p', 'speed-stability', `${label}: ${stabilityLabel(phase.stability)}`));
      }
      const median = result.idle?.medianMs;
      if (Number.isFinite(median)) details.append(textNode('p', '', `Медиана HTTP-отклика: ${Math.round(median)} мс (в покое)`));
      const loaded = [['download', 'скачивание'], ['upload', 'отдача']].flatMap(([key, label]) => {
        const value = result.phases?.[key]?.response?.medianMs;
        return Number.isFinite(value) ? [`${label} ${Math.round(value)} мс`] : [];
      });
      if (loaded.length) details.append(textNode('p', '', `Под нагрузкой: ${loaded.join(' · ')}`));
      if (result.status !== 'complete') metrics.append(textNode('p', '', result.status === 'cancelled' ? 'Тест отменён' : result.error || 'Ошибка проверки'));
      if (result.checkedAt) details.append(textNode('p', '', `Проверка скорости: ${new Date(result.checkedAt).toLocaleTimeString('ru-RU')}`));
      metrics.append(details);
      entry.append(metrics);
    }
    list.append(entry);
  }
  favoriteToFocus?.focus();
}

function renderHomeServers() {
  if (!currentState) return;
  const servers = sortedServers(currentState.servers);
  const homeServers = [...servers.filter(server => server.favorite), ...servers.filter(server => !server.favorite)];
  renderServers(homeServers, currentState.selectedServerId, elements.serverList);
  renderServers(servers, currentState.selectedServerId, document.getElementById('speedServerList'));
  updateSpeedControls();
  document.getElementById('homeServerCount').textContent = String(servers.length);
  const empty = document.getElementById('homeEmptyServers');
  empty.hidden = servers.length > 0;
  empty.textContent = currentState.serviceAvailable === false
    ? 'Список серверов будет доступен после восстановления связи со службой.'
    : 'Добавьте подписку — здесь появятся серверы.';
}

function renderSubscriptions(subscriptions, activeId) {
  elements.subscriptionList.replaceChildren();
  const hiddenList = document.getElementById('hiddenSubscriptionList');
  hiddenList.replaceChildren();
  const hiddenCount = subscriptions.filter(s => s.hidden).length;
  document.getElementById('hiddenSubscriptions').hidden = !hiddenCount;
  document.getElementById('hiddenSubscriptionsTitle').textContent = `Скрытые подписки (${hiddenCount})`;
  const move = (id, target, after = false) => {
    if (id === target || !subscriptions.some(s => s.id === id)) return;
    const ids = subscriptions.map(s => s.id).filter(value => value !== id);
    ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, id);
    return runSubscriptionAction(() => window.temple.organizeSubscriptions({ids}), 'Сохраняем порядок…');
  };
  elements.emptySubscriptions.hidden = subscriptions.length > 0;
  for (const subscription of subscriptions) {
    const active = subscription.id === activeId || subscription.active;
    const row = textNode('div', `subscription-row${active ? ' active' : ''}`, '');
    row.dataset.subscriptionId = subscription.id;
    const handle = textNode('button', 'subscription-tool subscription-drag', '⠿');
    handle.type = 'button'; handle.draggable = true;
    handle.title = `Перетащить «${subscription.name}». Стрелки вверх и вниз меняют порядок.`;
    handle.setAttribute('aria-label', handle.title);
    handle.addEventListener('dragstart', event => {
      event.dataTransfer.setData('text/plain', subscription.id); event.dataTransfer.effectAllowed = 'move';
    });
    handle.addEventListener('keydown', event => {
      if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const group = subscriptions.filter(s => Boolean(s.hidden) === Boolean(subscription.hidden));
      const target = group[group.findIndex(s => s.id === subscription.id) + (event.key === 'ArrowUp' ? -1 : 1)];
      if (target) move(subscription.id, target.id, event.key === 'ArrowDown');
    });
    row.addEventListener('dragover', event => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; });
    row.addEventListener('drop', event => {
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      move(event.dataTransfer.getData('text/plain'), subscription.id, event.clientY > rect.top + rect.height / 2);
    });
    row.append(handle);
    const select = textNode('button', 'subscription-select', '');
    select.type = 'button';
    select.disabled = active;
    select.append(textNode('span', 'subscription-mark', active ? '✓' : 'S'));
    const copy = textNode('span', 'subscription-copy', '');
    copy.append(textNode('strong', '', subscription.name));
    copy.append(textNode('span', '', `Серверов: ${subscription.serverCount}`));
    const metadata = subscription.metadata || {};
    const bytes = value => `${(value / 1073741824).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ГиБ`;
    if (Number.isFinite(metadata.upload) && Number.isFinite(metadata.download)) {
      const used = metadata.upload + metadata.download;
      copy.append(textNode('span', '', `Использовано: ${bytes(used)}${metadata.total > 0 ? ` из ${bytes(metadata.total)}` : ''}`));
      if (metadata.total > 0) copy.append(textNode('span', '',
        `Осталось: ${bytes(Math.max(0, metadata.total - used))}${used >= metadata.total ? ' · Лимит исчерпан' : ''}`));
    } else if (metadata.total > 0) copy.append(textNode('span', '', `Лимит: ${bytes(metadata.total)}`));
    if (metadata.expire > 0) copy.append(textNode('span', '', `${metadata.expire * 1000 <= Date.now() ? 'Истекла' : 'Действует до'}: ${new Date(metadata.expire * 1000).toLocaleDateString('ru-RU')}`));
    if (!Object.keys(metadata).length) copy.append(textNode('span', '', 'Лимит и срок провайдером не переданы'));
    if (subscription.updatedAt) copy.append(textNode('span', '', `Обновлена: ${new Date(subscription.updatedAt).toLocaleString('ru-RU')}`));
    select.append(copy);
    select.append(textNode('span', `subscription-action${active ? ' active' : ''}`, active ? 'Активна' : 'Выбрать'));
    if (!active) select.addEventListener('click', () => runSubscriptionAction(
      () => window.temple.selectSubscription(subscription.id),
      `Переключение на «${subscription.name}»…`
    ));
    row.append(select);
    const tools = textNode('span', 'subscription-tools', '');
    const edit = textNode('button', 'subscription-tool subscription-edit', '✎');
    edit.type = 'button';
    edit.title = `Редактировать «${subscription.name}»`;
    edit.setAttribute('aria-label', edit.title);
    edit.addEventListener('click', () => beginSubscriptionEdit(subscription));
    const remove = textNode('button', 'subscription-tool subscription-delete', '×');
    remove.type = 'button';
    remove.title = `Удалить «${subscription.name}»`;
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', () => runSubscriptionAction(
      () => window.temple.deleteSubscription(subscription.id),
      `Удаление «${subscription.name}»…`,
      () => {
        if (editingSubscriptionId === subscription.id) resetSubscriptionForm();
      }
    ));
    const hide = textNode('button', 'subscription-tool subscription-hide', subscription.hidden ? '↩' : '−');
    hide.type = 'button'; hide.disabled = active && !subscription.hidden;
    hide.title = active && !subscription.hidden ? 'Сначала выберите другую подписку' : subscription.hidden ? 'Вернуть в основной список' : 'Скрыть подписку';
    hide.setAttribute('aria-label', hide.title);
    hide.addEventListener('click', () => runSubscriptionAction(
      () => window.temple.organizeSubscriptions({id:subscription.id,hidden:!subscription.hidden}), 'Сохраняем список…'));
    tools.append(hide, edit, remove);
    row.append(tools);
    (subscription.hidden ? hiddenList : elements.subscriptionList).append(row);
  }
}

function renderLogs(logs, force = false) {
  const text = logs.length ? logs.join('\n') : 'Записей пока нет.';
  if (!force && text === lastLogText) return;
  lastLogText = text;
  elements.logOutput.textContent = text;
  elements.logOutput.scrollTop = elements.logOutput.scrollHeight;
}

let recentLogsPending = false;
async function refreshRecentLogs() {
  if (!currentState?.serviceMode || recentLogsPending || !elements.pages.logs.classList.contains('active')) return;
  recentLogsPending = true;
  try {
    const logs = await window.temple.getRecentLogs();
    if (elements.pages.logs.classList.contains('active')) renderLogs(logs);
  } catch {
    if (elements.pages.logs.classList.contains('active')) {
      renderLogs([...currentState.logs, 'Не удалось обновить журнал подключения.']);
    }
  } finally { recentLogsPending = false; }
}

const journalMinuteTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const journalEventTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const journalDatedTime = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const journalNumber = new Intl.NumberFormat('ru-RU');
const connectionRoutes = new Map([
  ['vpn', 'Через VPN'], ['direct', 'Напрямую'], ['block', 'Блокировка'], ['dns', 'Перехват DNS']
]);
const connectionRules = new Map([
  ['default', 'По умолчанию'], ['application', 'Правило приложения'],
  ['site', 'Правило сайта'], ['local', 'Локальный адрес'], ['address', 'Правило IP'],
  ['rule-set', 'Набор правил'], ['inbound', 'Правило входа'],
  ['ipv6', 'Блокировка IPv6'], ['dns', 'Правило DNS']
]);
const routePreviewMissing = new Map([
  ['address', 'Укажите IP назначения: он может совпасть с более ранним правилом.'],
  ['application', 'Укажите полный путь к EXE, чтобы проверить более раннее правило приложения.'],
  ['rule-set', 'Ядро не смогло подтвердить совпадение с набором правил.'],
  ['unsupported', 'Для проверки более раннего правила нужны данные реального соединения.']
]);

function showRoutePreview(text) {
  const result = document.getElementById('routePreviewResult');
  result.textContent = text;
  result.hidden = !text;
}

function refreshRoutePreviewApplications() {
  const list = document.getElementById('routePreviewApplications');
  list.replaceChildren(...(currentState?.applications || []).map(application => {
    const option = document.createElement('option');
    option.value = application.path || application.processName;
    option.label = application.name || application.processName;
    return option;
  }));
}

async function submitRoutePreview(event) {
  event.preventDefault();
  const byId = id => document.getElementById(id);
  const inputs = ['Destination', 'Address', 'Application', 'Protocol', 'Port'];
  const values = () => inputs.map(name => byId(`routePreview${name}`).value);
  const submitted = values();
  const [destination, address, application, protocol, port] = submitted;
  const button = byId('routePreviewButton');
  button.disabled = true;
  showRoutePreview('Проверяем действующие правила…');
  try {
    const result = await window.temple.previewRoute({ destination, address, application, protocol, port });
    if (JSON.stringify(submitted) !== JSON.stringify(values())) return;
    if (result.status === 'inactive') return showRoutePreview('Подключите VPN и повторите проверку.');
    if (result.status === 'invalid') return showRoutePreview(result.message);
    if (result.status === 'unavailable') return showRoutePreview('Не удалось проверить действующие правила.');
    if (result.status === 'outside-tun') return showRoutePreview('Рабочий TUN не принимает IPv6.');
    const route = connectionRoutes.get(result.route) || 'Маршрут не определён';
    const rule = connectionRules.get(result.rule) || 'Правило не определено';
    const number = result.ruleNumber ? ` №${result.ruleNumber}` : '';
    const conditional = result.status === 'conditional' ? 'Предварительно: ' : '';
    const notes = result.missing.map(item => routePreviewMissing.get(item)).filter(Boolean);
    showRoutePreview([`${conditional}${route} · ${rule}${number}.`, ...notes].join(' '));
  } catch {
    showRoutePreview('Не удалось проверить действующие правила.');
  } finally { button.disabled = false; }
}

function renderActiveConnections({ status, rows = [], total = 0 }) {
  const message = document.getElementById('activeConnectionsStatus');
  const count = document.getElementById('activeConnectionsCount');
  const list = document.getElementById('activeConnectionsList');
  const hasRows = status === 'ready' && rows.length > 0;
  const summary = status === 'inactive' ? 'Подключите VPN, чтобы увидеть соединения через TUN.'
    : status === 'ready' ? 'Сейчас через TUN нет активных соединений.'
      : 'Не удалось получить соединения от VPN-ядра.';
  if (!hasRows && message.textContent !== summary) message.textContent = summary;
  message.hidden = hasRows;
  list.hidden = !hasRows;
  count.hidden = !hasRows;
  count.textContent = hasRows ? (total > rows.length
    ? `${journalNumber.format(rows.length)} из ${journalNumber.format(total)} через TUN`
    : `${journalNumber.format(total)} через TUN`) : '';
  document.getElementById('activeConnectionsRows').replaceChildren(...(hasRows ? rows.map(item => {
    const row = document.createElement('tr');
    let destination = item.destination || 'Не определён';
    if (item.destination && item.port) {
      destination = `${item.destination.includes(':') ? `[${item.destination}]` : item.destination}:${item.port}`;
    }
    const route = textNode('td', '', connectionRoutes.get(item.route) || 'Не определён');
    route.dataset.route = item.route;
    row.append(textNode('td', '', item.application || 'Не определено'), textNode('td', '', destination),
      textNode('td', '', item.protocol?.toUpperCase() || '—'), route,
      textNode('td', '', connectionRules.get(item.rule) || 'Не определено'));
    return row;
  }) : []));
}

async function refreshActiveConnections() {
  if (activeConnectionsPending || !elements.pages.logs.classList.contains('active')) return;
  activeConnectionsPending = true;
  try {
    const snapshot = await window.temple.getActiveConnections();
    if (elements.pages.logs.classList.contains('active')) renderActiveConnections(snapshot);
  } catch {
    if (elements.pages.logs.classList.contains('active')) renderActiveConnections({ status: 'unavailable' });
  } finally { activeConnectionsPending = false; }
}

function renderJournalActivity(activity, requestedMinutes) {
  const byId = id => document.getElementById(id);
  const start = journalMinuteTime.format(activity.start);
  const end = journalMinuteTime.format(activity.end);
  const crossesMidnight = new Date(activity.start).toDateString() !== new Date(activity.end).toDateString();
  const detailTime = crossesMidnight ? journalDatedTime : journalEventTime;
  const rangeTime = crossesMidnight ? journalDatedTime : journalMinuteTime;
  byId('journalActivityRange').textContent = `${rangeTime.format(activity.start)}–${rangeTime.format(activity.end)}`;
  byId('journalActivityTotal').textContent = journalNumber.format(activity.total);
  byId('journalVpnTotal').textContent = journalNumber.format(activity.events.length);
  const filter = byId('journalFailureFilter');
  if (filter.options.length < activity.types.length) {
    filter.replaceChildren(...activity.types.map(type => {
      const option = textNode('option', '', type.label);
      option.value = type.id;
      return option;
    }));
    filter.value = activity.filter;
  }

  const peak = Math.max(1, ...activity.buckets.map(bucket => bucket.failures));
  const timeline = byId('journalTimeline');
  timeline.style.setProperty('--journal-buckets', activity.buckets.length);
  timeline.replaceChildren(...activity.buckets.map((bucket, index) => {
    const bucketEnd = activity.buckets[index + 1]?.from ?? activity.end;
    const hasOutage = activity.outages.some(outage =>
      Math.max(bucket.from, outage.visibleFrom) < Math.min(bucketEnd, outage.visibleTo));
    const time = `${detailTime.format(bucket.from)}–${detailTime.format(bucketEnd)}`;
    const label = `${time} · Соединения со сбоями: ${bucket.failures}. События VPN: ${bucket.vpnEvents}.`
      + (hasOutage ? ' В этом интервале VPN был недоступен.' : '');
    const minute = textNode('li', 'journal-minute', '');
    if (hasOutage) minute.dataset.outage = '';
    minute.title = label;
    minute.setAttribute('aria-label', label);
    const bar = textNode('span', 'journal-minute-bar', '');
    const fill = textNode('span', 'journal-minute-fill', '');
    if (bucket.failures) fill.style.height = `${Math.max(4, bucket.failures / peak * 100)}%`;
    bar.append(fill);
    const marker = textNode('span', 'journal-minute-vpn', '');
    if (bucket.vpnEvents) marker.dataset.events = String(bucket.vpnEvents);
    minute.append(bar, marker);
    return minute;
  }));
  const third = (activity.end - activity.start) / 3;
  byId('journalAxis').replaceChildren(...[start, journalMinuteTime.format(activity.start + third),
    journalMinuteTime.format(activity.start + 2 * third), end].map(label => textNode('span', '', label)));
  byId('journalOutageDuration').textContent = activity.outageInWindow;
  const position = time => 100 * (time - activity.start) / (activity.end - activity.start);
  const segments = activity.outages.map(outage => {
    const segment = textNode('span', 'journal-outage-segment', '');
    segment.style.setProperty('--journal-outage-start', `${position(outage.visibleFrom)}%`);
    segment.style.right = `${100 - position(outage.visibleTo)}%`;
    segment.title = `${outage.duration} · ${outage.label}`;
    return segment;
  });
  byId('journalOutageTrack').replaceChildren(...segments);
  byId('journalOutageOverlay').replaceChildren(...segments.map(segment => segment.cloneNode()));
  byId('journalOutageList').replaceChildren(...activity.outages.slice().reverse().map(outage => {
    const begin = (outage.start < activity.start ? journalDatedTime : detailTime).format(outage.start);
    const interval = outage.end === null ? `С ${begin}` : `${begin}–${detailTime.format(outage.end)}`;
    const item = document.createElement('li');
    item.className = 'journal-outage-details';
    item.append(textNode('span', '', interval), textNode('span', '', `${outage.duration} · ${outage.label}`));
    return item;
  }));
  byId('journalOutages').hidden = !activity.outages.length;
  byId('journalEventList').replaceChildren(...activity.events.slice().reverse().map(event => {
    const item = document.createElement('li');
    const time = textNode('time', '', detailTime.format(event.at));
    time.dateTime = new Date(event.at).toISOString();
    item.append(time, textNode('span', '', event.label));
    return item;
  }));
  byId('journalEvents').hidden = !activity.events.length;
  const blocks = activity.blocks || [];
  byId('journalBlocks').hidden = blocks.length === 0;
  byId('journalBlockCount').textContent = journalNumber.format(blocks.length);
  byId('journalBlockList').replaceChildren(...blocks.slice().reverse().map(block => {
    const item = document.createElement('li');
    const time = textNode('time', '', detailTime.format(block.at));
    time.dateTime = new Date(block.at).toISOString();
    const protocol = block.protocol ? ` · ${block.protocol.toUpperCase()}` : '';
    const number = block.ruleNumber ? ` №${block.ruleNumber}` : '';
    const label = `${block.application || 'Приложение неизвестно'}${protocol} · ${connectionRules.get(block.rule) || block.label}${number}`;
    item.append(time, textNode('span', '', label));
    return item;
  }));
  byId('journalApplicationRows').replaceChildren(...activity.rows.map(row => {
    const entry = document.createElement('tr');
    const name = textNode('th', '', row.application || 'Приложение неизвестно');
    name.scope = 'row';
    entry.append(name, ...[row.direct, row.vpn, row.unknown, row.total]
      .map(count => textNode('td', '', journalNumber.format(count))));
    return entry;
  }));
  byId('journalApplications').hidden = !activity.rows.length;
  byId('journalActivityEmpty').textContent = activity.filter === 'all'
    ? 'Сбоев отдельных соединений за этот период нет.'
    : 'Сбоев выбранного типа за этот период нет.';
  byId('journalActivityEmpty').hidden = Boolean(activity.rows.length);
  const status = byId('journalActivityStatus');
  const notices = [];
  if ((activity.minutes ?? 15) !== requestedMinutes) notices.push('Текущая версия службы показывает только 15 минут.');
  if (activity.observedSince > activity.start) notices.push(`Наблюдение с ${detailTime.format(activity.observedSince)}.`);
  if (activity.partial) notices.push('Часть записей за этот период недоступна из-за лимита хранения.');
  const message = notices.join(' ');
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
  byId('journalActivityData').hidden = false;
}

async function refreshJournalActivity() {
  if (journalActivityPending || !elements.pages.logs.classList.contains('active')) return;
  const selector = document.getElementById('journalFailureFilter');
  const period = document.getElementById('journalPeriod');
  const filter = selector.value;
  const minutes = Number(period.value);
  const selectionChanged = () => filter !== selector.value || minutes !== Number(period.value);
  journalActivityPending = true;
  try {
    const activity = await window.temple.getJournalActivity(filter, minutes);
    if (!selectionChanged() && elements.pages.logs.classList.contains('active')) renderJournalActivity(activity, minutes);
  } catch {
    const status = document.getElementById('journalActivityStatus');
    status.textContent = 'Не удалось обновить сводку. Повторим автоматически.';
    status.hidden = false;
  } finally {
    journalActivityPending = false;
    if (selectionChanged()) void refreshJournalActivity();
  }
}

const sessionFields = ['sessionDownload', 'sessionUpload', 'sessionTraffic', 'sessionDuration', 'sessionExit']
  .map(id => document.getElementById(id));
const sessionPanel = document.getElementById('homeSession');
const regionNames = new Intl.DisplayNames(['ru'], { type: 'region' });
let sessionViewKey, sessionViewVersion = 0, sessionReading = false;

function sessionBytes(bytes) {
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${bytes.toLocaleString('ru-RU', { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}

function renderSession(telemetry) {
  const seconds = telemetry?.elapsedSeconds ?? 0;
  const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  const rate = value => Number.isFinite(value) ? `${sessionBytes(value)}/с` : '—';
  const exit = telemetry?.exit;
  const values = [
    rate(telemetry?.downloadRate),
    rate(telemetry?.uploadRate),
    Number.isFinite(telemetry?.uploadTotal) ? sessionBytes(telemetry.uploadTotal + telemetry.downloadTotal) : '—',
    telemetry ? duration : '—',
    exit ? [exit.ip, exit.country && regionNames.of(exit.country)].filter(Boolean).join(' · ') : '—'
  ];
  sessionFields.forEach((field, index) => {
    if (field.textContent !== values[index]) field.textContent = values[index];
  });
}

async function updateSessionTelemetry() {
  if (sessionReading || !sessionViewKey || document.hidden || !elements.pages.home.classList.contains('active')) return;
  sessionReading = true;
  const version = sessionViewVersion;
  try {
    const telemetry = await window.temple.getSessionTelemetry();
    if (version === sessionViewVersion && telemetry) renderSession(telemetry);
  } catch {
    if (version === sessionViewVersion) renderSession();
  } finally {
    sessionReading = false;
  }
}

function renderStatus(state) {
  if (pendingPower) state = { ...state, status: pendingPower.enabled ? 'connecting' : 'disconnecting', canReleaseServiceGuard: false };
  const labels = {
    disconnected: 'Не подключено',
    connecting: 'Подключение…',
    connected: 'Подключено',
    reconnecting: 'Ожидаем подключения…',
    disconnecting: 'Отключение…',
    error: 'Ошибка',
    unavailable: 'Служба недоступна'
  };
  const connectionActive = state.canReleaseServiceGuard || ['connecting', 'connected', 'reconnecting', 'disconnecting'].includes(state.status);
  const selectedServer = state.servers.find((server) => server.id === state.selectedServerId && server.supported);
  const missingSelectedApps = state.mode === 'selected' && state.applications.length === 0;
  const cannotConnect = !connectionActive && (!selectedServer || missingSelectedApps);
  const powerLabels = {
    connecting: 'Отменить подключение',
    connected: 'Отключить VPN',
    reconnecting: 'Остановить переподключение',
    disconnecting: 'Подключить VPN'
  };
  const serviceStopped = state.serviceAvailable === false && state.serviceState === 'stopped';
  const powerLabel = state.serviceAvailable === false ? (serviceStopped
    ? 'Запустите службу кнопкой ниже.' : 'Состояние VPN станет доступно после восстановления связи со службой.')
    : (state.canReleaseServiceGuard ? 'Отключить VPN' : powerLabels[state.status])
    || (missingSelectedApps ? 'Сначала выберите приложение' : !selectedServer ? 'Сначала выберите сервер' : 'Подключить VPN');
  elements.statusBadge.className = `status-badge ${state.status === 'connected' ? 'online' : state.status}`;
  elements.statusBadge.querySelector('span').textContent = labels[state.status] || state.status;
  for (const button of [elements.powerButton]) {
    button.classList.toggle('on', state.status === 'connected');
    button.classList.toggle('busy', ['connecting', 'reconnecting'].includes(state.status));
    button.disabled = state.serviceAvailable === false || cannotConnect;
    button.title = powerLabel;
    button.setAttribute('aria-label', powerLabel);
    button.setAttribute('aria-pressed', String(state.status === 'connected'));
  }
  document.getElementById('homeConnectionStatus').textContent = labels[state.status] || state.status;
  const serviceButton = document.getElementById('serviceStartButton');
  serviceButton.hidden = !state.canStartService && !serviceStopped;
  const hint = document.getElementById('homeConnectionHint');
  hint.hidden = !cannotConnect && state.serviceAvailable !== false;
  hint.textContent = hint.hidden ? '' : powerLabel;
  document.getElementById('homeManageButton').hidden = !(cannotConnect && missingSelectedApps);
  document.getElementById('homeSubscriptionsButton').hidden = Boolean(state.subscriptionConfigured);
  const nextSessionView = state.status === 'connected' ? state.selectedServerId : '';
  sessionPanel.hidden = !nextSessionView;
  if (sessionViewKey !== nextSessionView) {
    sessionViewKey = nextSessionView;
    sessionViewVersion += 1;
    renderSession();
    void updateSessionTelemetry();
  }
}

function render(state) {
  if (currentState?.status === 'connected' && state.status !== 'connected') showRoutePreview('');
  if (currentState && currentState.activeSubscriptionId !== state.activeSubscriptionId) {
    speedSelection.clear();
    expandedSpeedResults.clear();
    if (speedBusy) window.temple.cancelSpeedTest();
    if (googleRegionBusy) window.temple.cancelGoogleRegion();
    setGoogleRegionStatus('');
    document.getElementById('speedResults').replaceChildren();
    speedHasResult = false;
  }
  const supportedIds = new Set(state.servers.filter(server => server.supported).map(server => server.id));
  for (const id of speedSelection) if (!supportedIds.has(id)) speedSelection.delete(id);
  if (!speedBusy && !speedHasResult) setSpeedStatus(state.servers?.length
    ? 'Отметьте серверы для последовательной проверки.' : 'Добавьте подписку для проверки.');
  document.getElementById('appVersion').textContent = state.version ? `Версия ${state.version}` : '';
  if (!routingDirty) {
    for (const key of ['proxy', 'direct', 'block']) document.getElementById(`route${key[0].toUpperCase()}${key.slice(1)}`).value = (state.customRouting?.[key] || []).join('\n');
    document.getElementById('dnsPreset').value = state.dnsPreset || 'legacy';
    document.getElementById('dnsPolicy').value = state.dnsPolicy;
    document.getElementById('ipv6Policy').value = state.ipv6Policy || 'block';
    document.getElementById('killSwitch').value = state.killSwitch || 'off';
  }
  const subscriptionWithReport = state.subscriptions?.find(item => item.active);
  const previousSubscription = currentState?.subscriptions?.find(item => item.active);
  currentState = state;
  document.getElementById('guardStatus').textContent = !state.guardKnown ? 'Состояние системной блокировки не подтверждено.' : state.guardActive ? 'Системная блокировка активна.' : 'Системная блокировка выключена.';
  const importInfo = subscriptionWithReport?.importReport;
  if ((subscriptionWithReport?.id !== previousSubscription?.id || subscriptionWithReport?.updatedAt !== previousSubscription?.updatedAt)
    && (importInfo?.skipped || importInfo?.duplicates)) {
    document.getElementById('importReport').textContent = `При импорте пропущено: ${importInfo.skipped || 0}; повторов: ${importInfo.duplicates || 0}. Поддерживаются VLESS и Hysteria 2.`;
  }
  document.getElementById('connectionStrategy').value = state.connectionStrategy || 'auto';
  document.getElementById('connectionStrategy').disabled = ['connecting', 'reconnecting', 'disconnecting'].includes(state.status);
  const fullMode = state.mode === 'full';
  document.getElementById('addAppButton').hidden = fullMode;
  document.getElementById('listProcessesButton').hidden = fullMode;
  elements.appList.hidden = fullMode;
  elements.applicationsTitle.textContent = fullMode ? 'Полная защита' : state.mode === 'bypass' ? 'Исключения из VPN' : 'Раздельное туннелирование';
  elements.applicationsHelper.textContent = fullMode ? 'В этом режиме список приложений не используется.' : state.mode === 'bypass'
    ? 'Добавьте программы, которые должны работать напрямую, без VPN.'
    : 'Выберите программы, которые будут работать через VPN.';
  elements.emptyAppsTitle.textContent = fullMode ? 'Защита для всех приложений' : state.mode === 'bypass' ? 'Исключений нет' : 'Приложения не добавлены';
  elements.emptyAppsText.textContent = fullMode ? 'Для настройки списка выберите один из раздельных режимов ниже.' : state.mode === 'bypass'
    ? 'Нажмите «Добавить», чтобы исключить приложение из VPN.'
    : 'Нажмите «Добавить» и выберите EXE-файл.';
  const applicationSignature = JSON.stringify([state.applications, state.suggestedApplications || [], state.mode]);
  if (applicationSignature !== renderSignatures.applications) {
    renderSignatures.applications = applicationSignature;
    renderApplications(state.applications, state.suggestedApplications || [], state.mode);
    if (fullMode) elements.emptyApps.hidden = false;
  }
  const serverSignature = JSON.stringify([state.activeSubscriptionId, state.servers, state.selectedServerId, state.storageReadOnly]);
  if (serverSignature !== renderSignatures.servers) {
    renderSignatures.servers = serverSignature;
    renderHomeServers();
  }
  const subscriptionSignature = JSON.stringify([state.subscriptions || [], state.activeSubscriptionId]);
  if (subscriptionSignature !== renderSignatures.subscriptions) {
    renderSignatures.subscriptions = subscriptionSignature;
    renderSubscriptions(state.subscriptions || [], state.activeSubscriptionId);
  }
  renderStatus(state);
  document.querySelectorAll('[data-mode]').forEach((button) => button.classList.toggle('active', button.dataset.mode === state.mode));
  document.getElementById('homeMode').value = state.mode;
  const modeDescriptions = {
    full: state.russianSitesViaVpn !== false ? 'Весь публичный трафик и DNS идут через VPN.' : 'Российские домены и IP из встроенных списков — напрямую. Остальной публичный трафик — через VPN.',
    selected: 'Через VPN идут выбранные приложения; российские сайты и остальные программы — напрямую.',
    bypass: 'Через VPN идёт всё, кроме выбранных приложений и российских сайтов.'
  };
  elements.modeDescription.textContent = modeDescriptions[state.mode] || '';
  const routeCount = Object.values(state.customRouting || {}).reduce((sum, list) => sum + list.length, 0);
  if (routeCount) elements.modeDescription.textContent += ` Пользовательские маршруты имеют приоритет (${routeCount}).`;
  document.getElementById('russianSitesControl').hidden = state.mode !== 'full';
  document.getElementById('russianSitesViaVpn').checked = state.russianSitesViaVpn !== false;
  document.getElementById('russianSitesViaVpn').disabled = ['connecting', 'disconnecting', 'reconnecting'].includes(state.status);
  const directRoutes = state.customRouting?.direct || [];
  document.getElementById('siteExceptionStatus').textContent = directRoutes.length
    ? `Всего исключений: ${directRoutes.length}.` : 'Исключений пока нет. Добавьте домен выше.';
  const siteList = document.getElementById('siteExceptionList');
  siteList.replaceChildren();
  for (const domain of directRoutes) {
    const row = textNode('div', 'site-exception-row', '');
    row.append(textNode('span', '', domain));
    const remove = textNode('button', 'remove-button', '×');
    remove.type = 'button';
    remove.title = `Удалить ${domain}`;
    remove.setAttribute('aria-label', `Удалить ${domain}`);
    remove.addEventListener('click', () => run(() => window.temple.removeDirectRoute(domain)));
    row.append(remove);
    siteList.append(row);
  }

  const selected = state.servers.find((server) => server.id === state.selectedServerId);
  elements.serverFlag.textContent = selected ? (selected.security === 'reality' ? 'R' : 'V') : '◌';
  elements.selectedServerName.textContent = selected?.name || 'Сервер не выбран';
  elements.selectedServerDetails.textContent = selected
    ? `${selected.transport.toUpperCase()} · ${selected.security.toUpperCase()}`
    : 'Добавьте VLESS-подписку';
  const activeSubscription = (state.subscriptions || []).find((item) => item.id === state.activeSubscriptionId);
  document.getElementById('homeSubscriptionName').textContent = activeSubscription?.name || (state.serviceAvailable === false ? 'Нет связи со службой' : 'Подписка не выбрана');
  const homeServerName = document.getElementById('homeServerName');
  homeServerName.textContent = elements.selectedServerName.textContent;
  homeServerName.title = selected?.name || '';
  document.getElementById('homeServerDetails').textContent = elements.selectedServerDetails.textContent;
  elements.subscriptionStatus.textContent = state.subscriptionConfigured
    ? `Активна «${activeSubscription?.name || 'Подписка'}». Загружено серверов: ${state.servers.length}.`
    : 'Подписки ещё не добавлены.';
  elements.warningBanner.hidden = !state.warning;
  renderRetryCountdown();
  elements.cancelReconnectButton.hidden = !state.recovering;
  elements.restoreBackupButton.hidden = !(state.storageReadOnly && state.storageBackupAvailable);
  elements.errorBanner.hidden = Boolean(pendingPower) || !state.error;
  elements.errorBanner.textContent = pendingPower ? '' : (state.error || '');
  const pingRefreshing = pingRequestInFlight || state.servers.some((server) => server.latencyStatus === 'measuring');
  elements.refreshButton.disabled = !state.servers.length
    || pingRefreshing || speedBusy || googleRegionBusy
    || ['connecting', 'disconnecting', 'reconnecting'].includes(state.status);
  document.getElementById('homePingButton').textContent = pingRefreshing ? 'Проверяем пинг…' : 'Тест пинга';
  document.getElementById('speedPingButton').textContent = pingRefreshing ? 'Проверяем пинг…' : 'Тест пинга';
  document.getElementById('speedPingButton').disabled = elements.refreshButton.disabled || speedBusy;
  updateSpeedControls();
  if (!state.serviceMode && elements.pages.logs.classList.contains('active')) renderLogs(state.logs);
  updateSubscriptionControls();
}

async function run(action) {
  try {
    const next = await action();
    if (next) render(next);
  } catch (error) {
    elements.errorBanner.hidden = false;
    elements.errorBanner.textContent = error.message || String(error);
    showPage('home');
  }
}

async function runSubscriptionAction(action, progressText, afterSuccess) {
  if (subscriptionRequestInFlight) return;
  subscriptionRequestInFlight = true;
  elements.subscriptionStatus.textContent = progressText;
  updateSubscriptionControls();
  try {
    const next = await action();
    afterSuccess?.();
    if (next) render(next);
  } catch (error) {
    elements.subscriptionStatus.textContent = `Ошибка: ${error.message || String(error)}`;
  } finally {
    subscriptionRequestInFlight = false;
    updateSubscriptionControls();
  }
}

elements.nav.forEach((button) => button.addEventListener('click', () => showPage(button.dataset.page)));
document.getElementById('homeManageButton').addEventListener('click', () => showPage('connection'));
document.getElementById('homeSubscriptionsButton').addEventListener('click', () => showPage('subscription'));
document.getElementById('homeMode').addEventListener('change', event => run(() => window.temple.updateSettings({ mode: event.target.value })));
document.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    showPage('subscription');
    document.getElementById('subscriptionUrl').focus();
  }
});
document.getElementById('addAppButton').addEventListener('click', () => run(() => window.temple.addApplications()));
document.getElementById('listProcessesButton').addEventListener('click', () => run(() => window.temple.openProcessPicker()));
document.getElementById('siteExceptionForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('siteExceptionInput');
  if (!input.value.trim()) return;
  await run(() => window.temple.addDirectRoute(input.value));
  input.value = '';
});
elements.refreshButton.addEventListener('click', async () => {
  if (pingRequestInFlight) return;
  pingRequestInFlight = true;
  render(currentState);
  try {
    const result = await window.temple.pingServers();
    if (result) render(result);
  } catch (error) {
    elements.errorBanner.hidden = false;
    elements.errorBanner.textContent = error.message || String(error);
  } finally {
    pingRequestInFlight = false;
    render(currentState);
  }
});
elements.refreshSubscriptionButton.addEventListener('click', async () => {
  if (subscriptionRefreshInFlight || subscriptionRequestInFlight) return;
  subscriptionRefreshInFlight = true;
  elements.subscriptionStatus.textContent = 'Обновление активной подписки…';
  updateSubscriptionControls();
  try {
    const result = await window.temple.refreshSubscription();
    render(result);
  } catch (error) {
    elements.subscriptionStatus.textContent = `Ошибка: ${error.message || String(error)}`;
  } finally {
    subscriptionRefreshInFlight = false;
    updateSubscriptionControls();
  }
});
document.getElementById('serviceStartButton').addEventListener('click', () => run(() => window.temple.startService()));
elements.powerButton.addEventListener('click', () => {
  if (!currentState) return;
  const active = pendingPower?.enabled ?? (currentState.canReleaseServiceGuard
    || ['connecting', 'connected', 'reconnecting'].includes(currentState.status));
  const request = { enabled: !active };
  pendingPower = request;
  renderStatus(currentState);
  elements.errorBanner.hidden = true;
  powerQueue = powerQueue.then(async () => {
    try {
      const result = await window.temple.setTunnelEnabled(request.enabled);
      if (pendingPower !== request) return;
      pendingPower = undefined;
      render(result);
    } catch (error) {
      if (pendingPower !== request) return;
      pendingPower = undefined;
      renderStatus(currentState);
      elements.errorBanner.hidden = false;
      elements.errorBanner.textContent = error.message || String(error);
    }
  });
  return powerQueue;
});
document.getElementById('cancelReconnectButton').addEventListener('click', () => run(() => window.temple.cancelRecovery()));
elements.restoreBackupButton.addEventListener('click', () => run(() => window.temple.restoreSettingsBackup()));
document.getElementById('openLogsButton').addEventListener('click', () => window.temple.openLogs());
document.getElementById('journalFailureFilter').addEventListener('change', () => void refreshJournalActivity());
document.getElementById('journalPeriod').addEventListener('change', () => void refreshJournalActivity());
document.getElementById('routePreviewForm').addEventListener('submit', event => void submitRoutePreview(event));
document.getElementById('routePreviewForm').addEventListener('input', () => showRoutePreview(''));
document.getElementById('routePreviewApplication').addEventListener('focus', refreshRoutePreviewApplications);
document.getElementById('routePreviewProtocol').addEventListener('change', (event) => {
  document.getElementById('routePreviewPort').placeholder = event.target.value === 'dns' ? '53' : '443';
});
document.getElementById('exportJournalActivityButton').addEventListener('click', async ({ currentTarget: button }) => {
  const status = document.getElementById('journalActivityExportStatus');
  status.hidden = true;
  button.disabled = true;
  try {
    const filter = document.getElementById('journalFailureFilter').value;
    const minutes = Number(document.getElementById('journalPeriod').value);
    if (!await window.temple.exportJournalActivity(filter, minutes)) return;
    status.textContent = 'Сводка сохранена.';
    status.hidden = false;
  } catch {
    status.textContent = 'Не удалось сохранить сводку. Попробуйте ещё раз.';
    status.hidden = false;
  } finally {
    button.disabled = false;
  }
});
document.getElementById('exportLogsButton').addEventListener('click', async ({ currentTarget: button }) => {
  button.disabled = true;
  try { await window.temple.exportLogs(); }
  catch { elements.errorBanner.hidden = false; elements.errorBanner.textContent = 'Не удалось экспортировать журнал.'; }
  finally { button.disabled = false; }
});
document.getElementById('revealButton').addEventListener('click', () => {
  const input = document.getElementById('subscriptionUrl');
  input.classList.toggle('masked-secret');
});
document.getElementById('cancelSubscriptionEditButton').addEventListener('click', resetSubscriptionForm);
document.querySelectorAll('[data-mode]').forEach((button) => {
  button.addEventListener('click', () => run(() => window.temple.updateSettings({ mode: button.dataset.mode })));
});
document.getElementById('russianSitesViaVpn').addEventListener('change', (event) => {
  void run(() => window.temple.updateSettings({ russianSitesViaVpn: event.target.checked }));
});

document.getElementById('connectionStrategy').addEventListener('change', event => {
  void run(() => window.temple.updateSettings({ connectionStrategy: event.target.value }));
});
document.getElementById('subscriptionForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const nameInput = document.getElementById('subscriptionName');
  const sourceInput = document.getElementById('subscriptionUrl');
  const source = sourceInput.value.trim();
  if (!editingSubscriptionId && !source) return;
  const editingId = editingSubscriptionId;
  runSubscriptionAction(
    () => editingId
      ? window.temple.updateSubscription({ id: editingId, name: nameInput.value.trim(), source })
      : window.temple.setSubscription({ name: nameInput.value.trim(), source }),
    editingId ? 'Сохранение подписки…' : 'Загрузка подписки…',
    resetSubscriptionForm
  );
});

document.getElementById('routingForm').addEventListener('input', () => { routingDirty = true; });
document.getElementById('routingForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = document.getElementById('saveRoutingButton');
  const status = document.getElementById('routingStatus');
  const controls = [...document.getElementById('routingForm').elements];
  controls.forEach(control => { control.disabled = true; });
  button.disabled = true; status.textContent = 'Применяем настройки…';
  try {
    const result = await window.temple.updateSettings({
      customRouting: { proxy: document.getElementById('routeProxy').value,
        direct: document.getElementById('routeDirect').value, block: document.getElementById('routeBlock').value },
      dnsPreset: document.getElementById('dnsPreset').value,
      dnsPolicy: document.getElementById('dnsPolicy').value,
      ipv6Policy: document.getElementById('ipv6Policy').value,
      killSwitch: document.getElementById('killSwitch').value
    });
    routingDirty = false; render(result);
    status.textContent = result.status === 'error' ? `Настройки сохранены. VPN не подключён: ${result.error}`
      : result.status === 'reconnecting' ? 'Настройки сохранены. Ожидаем восстановления подключения.' : 'Настройки сохранены и применены.';
  } catch (error) { status.textContent = error.message; }
  finally { controls.forEach(control => { control.disabled = false; }); }
});
function renderRetryCountdown() {
  if (!currentState) return;
  const waiting = currentState.status === 'reconnecting' && currentState.retryAt > 0;
  const seconds = waiting ? Math.max(0, Math.ceil((currentState.retryAt - Date.now()) / 1000)) : 0;
  elements.warningText.textContent = (currentState.warning || '') + (waiting
    ? seconds > 0 ? ` Повторная проверка через ${seconds} с.` : ' Начинаем повторную проверку…' : '');
}
setInterval(renderRetryCountdown, 250);
setInterval(refreshJournalActivity, 5000);
setInterval(refreshActiveConnections, 2000);
setInterval(refreshRecentLogs, 2000);
let speedBusy = false;
let speedHasResult = false;
function setSpeedStatus(text) {
  for (const id of ['speedResult', 'homeSpeedResult']) document.getElementById(id).textContent = text;
}
const speedFormat = value => `${Number(value || 0).toFixed(1)} Мбит/с`;
window.temple.onSpeedProgress?.(value => {
  if (!speedBusy) return;
  const subscriptionId = value.subscriptionId || speedRunSubscriptionId;
  const key = speedKey(subscriptionId, value.serverId);
  const visible = subscriptionId === currentState?.activeSubscriptionId;
  if (value.phase === 'result') {
    speedMeasurements.set(key, { ...value, checkedAt: Date.now() });
    speedQueueStates.delete(key);
    if (visible) renderHomeServers();
  } else {
    const status = value.phase === 'warming' ? 'Подготовка…' : value.ramping ? 'Разгон передачи…' : value.phase === 'upload' ? 'Проверяется отдача…' : 'Проверяется скачивание…';
    if (speedQueueStates.get(key) !== status) {
      speedQueueStates.set(key, status);
      if (visible) renderHomeServers();
    }
  }
  if (!visible) return;
  const prefix = `${value.index}/${value.total} · ${value.serverName}: `;
  if (value.phase === 'result') {
    const row = document.createElement('li');
    row.textContent = `${value.serverName} — ${value.status === 'complete'
      ? `↓ ${speedFormat(value.downloadMbps)}${value.uploadMbps === undefined ? '' : ` · ↑ ${speedFormat(value.uploadMbps)}`}`
      : value.status === 'cancelled' ? 'Отменено' : `${value.downloadMbps === undefined ? '' : `↓ ${speedFormat(value.downloadMbps)} · `}${value.error || 'Ошибка проверки'}`}`;
    if (value.phases || value.idle) {
      const details = document.createElement('details');
      const title = document.createElement('summary');
      title.textContent = 'Колебания скорости и отклика';
      details.append(title);
      const add = text => { const line = document.createElement('p'); line.textContent = text; details.append(line); };
      const responseText = stats => stats?.count >= 2
        ? `${Math.round(stats.minMs)}–${Math.round(stats.maxMs)} мс; медиана ${Math.round(stats.medianMs)} мс · ${stats.count} образцов`
        : 'недостаточно образцов';
      add(`Отклик в покое: ${responseText(value.idle)}`);
      for (const [key, label] of [['download', 'Скачивание'], ['upload', 'Отдача']]) {
        const phase = value.phases?.[key];
        if (!phase) continue;
        const typical = phase.speedAnalysis?.typical;
        if (typical?.count >= 5) {
          add(`${label}: обычная скорость ${speedFormat(typical.median)}; типичный диапазон ${speedFormat(typical.min)} — ${speedFormat(typical.max)} (P10–P90).`);
          add(speedDipText(phase));
        }
        if (phase.warmupMs) add(`${label}: первые ${Math.round(phase.warmupMs / 100) / 10} с прогрева исключены из расчёта.`);
        if (phase.stability) add(`${label}: ${stabilityLabel(phase.stability)}.`);
        const stats = phase.speedRange;
        add(`${label}: ${stats?.count >= 2 ? `${speedFormat(stats.min)} — ${speedFormat(stats.max)}; разброс ${speedFormat(stats.spread)}` : 'недостаточно образцов скорости'}${key === 'download' ? ' · по секундам' : phase.sampleKind === 'confirmed-two-seconds' ? ' · подтверждённые данные за 2 с' : ' · по завершённым блокам'}`);
        if (phase.streams) add(`${label}: потоков ${phase.streams}; замер ${Math.round(phase.measuredMs / 100) / 10} с.`);
        add(`Отклик при ${key === 'download' ? 'скачивании' : 'отдаче'}: ${responseText(phase.response)}`);
        if (phase.failedHttpSamples) add(`Неудачных проверок HTTP-отклика: ${phase.failedHttpSamples}`);
      }
      add('HTTP-отклик на прогретом соединении. Эти проверки не измеряют потери UDP-пакетов.');
      add('Типичный диапазон отделяет крайние значения. Просадка — интервал ниже 80% медианной скорости; длительность приблизительная, с шагом 1 с. Отдача учитывается по подтверждённым данным.');
      if (!value.phases?.download?.warmupMs) add('Быстрый режим: диапазон скорости включает начальный разгон соединения.');
      row.append(details);
    }
    document.getElementById('speedResults').append(row);
    return;
  }
  setSpeedStatus(prefix + (value.phase === 'warming' ? 'Подготовка соединения…'
    : value.ramping ? `Разгон ${value.phase === 'upload' ? 'отдачи' : 'скачивания'}…`
    : value.phase === 'upload' ? `↓ ${speedFormat(value.downloadMbps)} · ↑ ${speedFormat(value.mbps)}`
      : `Скачивание: ${speedFormat(value.mbps)}`));
});
async function startSelectedSpeedTest() {
  if (speedBusy || !speedSelection.size || document.getElementById('speedStart').disabled) return;
  const runSubscriptionId = currentState.activeSubscriptionId;
  const ids = sortedServers(currentState.servers).filter(server => speedSelection.has(server.id)).map(server => server.id);
  speedRunSubscriptionId = runSubscriptionId;
  speedBusy = true;
  speedHasResult = true;
  document.getElementById('speedResults').replaceChildren();
  setSpeedStatus('Подготовка соединения…');
  for (const id of ids) speedQueueStates.set(speedKey(runSubscriptionId, id), 'В очереди');
  renderHomeServers();
  try {
    const result = await window.temple.startSpeedTest(document.getElementById('speedMode').value, ids);
    if (currentState.activeSubscriptionId === runSubscriptionId) setSpeedStatus(result.status === 'cancelled' ? 'Проверка отменена. Полученные результаты сохранены возле серверов.'
      : result.status === 'rate-limited' ? 'Тестовый сервер ограничил частоту запросов. Очередь остановлена; повторите позже.'
      : `Проверка завершена · серверов: ${result.results.length}`);
  } catch (error) { if (currentState.activeSubscriptionId === runSubscriptionId) setSpeedStatus(error.message); }
  finally {
    speedBusy = false;
    for (const id of ids) speedQueueStates.delete(speedKey(runSubscriptionId, id));
    renderHomeServers();
    render(currentState);
  }
}
for (const id of ['speedStart', 'homeSpeedButton']) document.getElementById(id).addEventListener('click', startSelectedSpeedTest);
for (const id of ['speedCancel', 'homeSpeedCancel']) document.getElementById(id).addEventListener('click', () => window.temple.cancelSpeedTest());
function setGoogleRegionStatus(message) {
  const status = document.getElementById('homeGoogleRegionStatus');
  status.textContent = message;
  status.hidden = !message;
}

window.temple.onGoogleRegionProgress?.(result => {
  if (!googleRegionBusy || result.subscriptionId !== currentState?.activeSubscriptionId) return;
  googleRegions.set(speedKey(result.subscriptionId, result.serverId), result);
  setGoogleRegionStatus(result.status === 'waiting-for-consent'
    ? 'Выберите настройки в окне Google, чтобы продолжить проверку.'
    : `Проверка страны по Google · ${result.index} из ${result.total}`);
  renderHomeServers();
});

async function startGoogleRegion(ids, interactiveConsent = false) {
  if (!currentState || googleRegionBusy || speedBusy || isPingBusy() || !ids.length) return;
  const subscriptionId = currentState.activeSubscriptionId;
  const previous = new Map(ids.map(id => {
    const key = speedKey(subscriptionId, id);
    return [key, googleRegions.get(key)];
  }));
  googleRegionBusy = true;
  setGoogleRegionStatus('Подготовка проверки страны…');
  renderHomeServers();
  render(currentState);
  try {
    const response = await window.temple.startGoogleRegion(ids, interactiveConsent);
    if (currentState.activeSubscriptionId !== subscriptionId) return;
    if (response.status === 'rate-limited') {
      const seconds = Math.max(1, Math.ceil((response.retryAt - Date.now()) / 1000));
      const reason = response.reason === 'challenge' ? 'Google несколько раз запросил CAPTCHA.'
        : response.reason === 'rate-limited' ? 'Google ограничил частоту запросов.' : 'Действует пауза между проверками Google.';
      setGoogleRegionStatus(`${reason} Повторите через ${seconds} с.`);
    } else if (response.status === 'cancelled') {
      setGoogleRegionStatus('Проверка страны отменена.');
    } else {
      const confirmed = response.results.filter(result => result.status === 'ok');
      const germany = confirmed.filter(result => result.countryCode === 'DE').length;
      setGoogleRegionStatus(`Германия по Google — ${germany}. Страна определена у ${confirmed.length} из ${response.results.length}.`);
    }
  } catch (error) {
    if (currentState.activeSubscriptionId === subscriptionId) setGoogleRegionStatus(error.message);
  } finally {
    googleRegionBusy = false;
    for (const [key, value] of previous) {
      if (!['checking', 'waiting-for-consent'].includes(googleRegions.get(key)?.status)) continue;
      if (value) googleRegions.set(key, value);
      else googleRegions.delete(key);
    }
    renderHomeServers();
    render(currentState);
  }
}

document.getElementById('homeGoogleRegionButton').addEventListener('click', () => {
  if (!currentState || document.getElementById('homeGoogleRegionButton').disabled) return;
  const ids = sortedServers(currentState.servers).filter(server => speedSelection.has(server.id)).map(server => server.id);
  return startGoogleRegion(ids);
});
document.getElementById('homeGoogleRegionCancel').addEventListener('click', () => window.temple.cancelGoogleRegion());
for (const [id, other] of [['speedMode', 'homeSpeedMode'], ['homeSpeedMode', 'speedMode']]) {
  document.getElementById(id).addEventListener('change', () => { document.getElementById(other).value = document.getElementById(id).value; });
}
document.getElementById('speedPingButton').addEventListener('click', () => elements.refreshButton.click());
window.temple.onStateChanged(render);
window.temple.getState().then(render);
setInterval(updateSessionTelemetry, 1000);

for (const [id, readSource] of [
  ['pasteSubscriptionButton', () => window.temple.pasteSubscription()],
  ['importTextButton', () => window.temple.importSubscriptionFile(false)],
  ['importQrButton', () => window.temple.importSubscriptionFile(true)]
]) {
  document.getElementById(id).addEventListener('click', async () => {
    if (subscriptionRequestInFlight) return;
    subscriptionRequestInFlight = true;
    updateSubscriptionControls();
    const report = document.getElementById('importReport');
    try {
      const result = await readSource();
      if (!result) return;
      document.getElementById('subscriptionUrl').value = result.source;
      document.getElementById('subscriptionUrl').classList.add('masked-secret');
      report.textContent = result.report + ' Нажмите «Добавить» или «Сохранить изменения».';
    } catch (error) { report.textContent = error.message; }
    finally {
      subscriptionRequestInFlight = false;
      updateSubscriptionControls();
    }
  });
}
const updateControls = ['checkUpdateButton', 'installUpdateButton', 'rollbackUpdateButton']
  .map(id => document.getElementById(id));
window.temple.onUpdateStatus(message => { document.getElementById('updateStatus').textContent = message; });
for (const [id, output, action] of [
  ['diagnoseNetworkButton','networkDiagnostics', () => window.temple.diagnoseNetwork()],
  ['leakTestButton','leakTestResult', () => window.temple.runLeakTest()],
  ['checkUpdateButton','updateStatus', () => window.temple.checkUpdate()],
  ['installUpdateButton','updateStatus', () => window.temple.installUpdate()],
  ['rollbackUpdateButton','updateStatus', () => window.temple.rollbackUpdate()]
]) document.getElementById(id).addEventListener('click', async () => {
  const controls = output === 'updateStatus' ? updateControls : [document.getElementById(id)];
  controls.forEach(control => { control.disabled = true; });
  const result = document.getElementById(output); result.textContent = 'Проверяем…';
  try { result.textContent = await action() || 'Отменено.'; }
  catch (error) { result.textContent = error.message; }
  finally { controls.forEach(control => { control.disabled = false; }); }
});
