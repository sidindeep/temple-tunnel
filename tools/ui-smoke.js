const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.commandLine.appendSwitch('disable-gpu');

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false,
    width: 1160,
    height: 760,
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, 'ui-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  const packageArgument = process.argv.find(value => value.startsWith('--package-dir='));
  const rendererFile = packageArgument
    ? path.join(path.resolve(packageArgument.slice('--package-dir='.length)), 'resources', 'app.asar', 'src', 'renderer', 'index.html')
    : path.join(__dirname, '..', 'src', 'renderer', 'index.html');
  await window.loadFile(rendererFile);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const favoritesWork = await window.webContents.executeJavaScript(`(async () => {
    if (document.getElementById('serverSearch')) return false;
    const list = document.getElementById('homeServerList');
    const star = () => list.querySelector('.server-favorite[data-server-id="two"]');
    star().focus();
    star().click();
    await new Promise(resolve => setTimeout(resolve, 50));
    if (list.firstElementChild.dataset.serverId !== 'two' || star().getAttribute('aria-pressed') !== 'true') return false;
    if (list.querySelector('.server-row.selected').closest('.server-entry').dataset.serverId !== 'one') return false;
    if (document.activeElement !== star()) return false;
    star().click();
    await new Promise(resolve => setTimeout(resolve, 50));
    return list.firstElementChild.dataset.serverId === 'one' && star().getAttribute('aria-pressed') === 'false';
  })()`);
  if (!favoritesWork) throw new Error('Server favorites UI failed');
  const speedUi = await window.webContents.executeJavaScript(`(async () => {
    const start = document.getElementById('homeSpeedButton');
    if (!start.disabled) return false;
    const selectedConnection = document.querySelector('#homeServerList .server-row.selected').getAttribute('aria-label');
    const choices = document.querySelectorAll('#homeServerList .speed-server-checkbox');
    if (choices[0].dataset.serverId !== 'one' || choices[1].dataset.serverId !== 'two') return false;
    choices[0].click(); choices[1].click();
    if (start.disabled || !start.textContent.includes('(2)')) return false;
    if (document.querySelector('#homeServerList .server-row.selected').getAttribute('aria-label') !== selectedConnection) return false;
    if (document.querySelectorAll('#homeServerList .speed-server-checkbox:checked').length !== 2) return false;
    document.getElementById('homeSpeedMode').value = 'full';
    document.getElementById('homeSpeedMode').dispatchEvent(new Event('change'));
    if (document.getElementById('speedMode').value !== 'full') return false;
    start.click();
    if (document.getElementById('homeSpeedCancel').hidden || !start.disabled) return false;
    if (!document.getElementById('homePage').classList.contains('active')) return false;
    if ([...document.querySelectorAll('.speed-server-checkbox')].some(control => !control.disabled)) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
    return document.getElementById('speedResults').textContent.includes('100.0 Мбит/с')
      && document.getElementById('speedResults').textContent.includes('50.0 Мбит/с')
      && document.getElementById('speedResults').textContent.includes('разброс 298.0 Мбит/с')
      && document.getElementById('speedResults').textContent.includes('52–147 мс')
      && document.getElementById('speedResults').textContent.includes('3 с прогрева исключены')
      && document.getElementById('speedResults').textContent.includes('скорость ещё растёт')
      && document.getElementById('speedResults').textContent.includes('потоков 3')
      && document.getElementById('speedResults').textContent.includes('единичная просадка')
      && document.getElementById('speedResults').textContent.includes('типичный диапазон 90.0 Мбит/с — 120.0 Мбит/с')
      && document.getElementById('speedResults').textContent.includes('около 1 с')
      && document.querySelector('#homeServerList .server-entry[data-server-id="one"]').textContent.includes('Худшая просадка: 2.0 Мбит/с')
      && document.querySelectorAll('#speedServerList .server-speed-summary').length === 2
      && !document.querySelector('#speedServerList .server-entry[data-server-id="three"] .server-speed-summary')
      && document.querySelector('#homeServerList .server-entry[data-server-id="one"]').textContent.includes('Медиана HTTP-отклика: 50 мс')
      && document.getElementById('homeSpeedCancel').hidden && !start.disabled
      && document.getElementById('homeSpeedResult').textContent === 'Проверка завершена · серверов: 2'
      && document.getElementById('homePage').classList.contains('active');
  })()`);
  if (!speedUi) throw new Error('Speed measurement UI failed');
  const compactResults = await window.webContents.executeJavaScript(`(async () => {
    const first = () => document.querySelector('#homeServerList .server-entry[data-server-id="one"] .speed-inline-details');
    if (!first() || first().open) return false;
    const overview = document.querySelector('#homeServerList .speed-overview');
    if (overview.children.length !== 3 || !overview.textContent.includes('100.0 Мбит/с') || !overview.textContent.includes('50 мс')) return false;
    const panel = document.querySelector('.home-servers');
    if (panel.scrollHeight > panel.clientHeight + 1) throw new Error("Panel overflow: " + panel.scrollHeight + "/" + panel.clientHeight);
    if (document.getElementById('homeServerList').clientHeight < 150) throw new Error('List too short: ' + document.getElementById('homeServerList').clientHeight);
    first().open = true;
    await new Promise(resolve => setTimeout(resolve, 20));
    document.querySelector('#homeServerList .server-favorite[data-server-id="two"]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    if (!first().open) throw new Error("Disclosure lost after render");
    document.querySelector('#homeServerList .server-favorite[data-server-id="two"]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    first().open = false;
    await new Promise(resolve => setTimeout(resolve, 20));
    return true;
  })()`);
  if (!compactResults) throw new Error('Compact speed results or scroll layout failed');
  fs.mkdirSync(path.join(__dirname, '..', 'diagnostics', 'ui'), { recursive: true });
  window.webContents.invalidate();
  await new Promise(resolve => setTimeout(resolve, 300));
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'home-speed-preview.png'), (await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript(`document.querySelector('[data-page="speed"]').click(); document.querySelector('#speedResults details').open = true`);
  window.webContents.invalidate();
  await new Promise(resolve => setTimeout(resolve, 300));
  fs.mkdirSync(path.join(__dirname, '..', 'diagnostics', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'speed-preview.png'), (await window.webContents.capturePage()).toPNG());
  const checks = await window.webContents.executeJavaScript(`(async () => {
    const clickPage = (name) => {
      document.querySelector('[data-page="' + name + '"]').click();
      return document.getElementById(name + 'Page').classList.contains('active');
    };
    const subscription = clickPage('subscription');
    const subscriptionList = document.querySelectorAll('.subscription-row').length === 2;
    document.querySelector('.subscription-row:not(.active) .subscription-select').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const subscriptionSwitch = document.querySelector('.subscription-row.active .subscription-copy strong').textContent === 'Резервная';
    const subscriptionActions = document.querySelectorAll('.subscription-edit').length === 2
      && document.querySelectorAll('.subscription-delete').length === 2;
    document.querySelector('.subscription-edit').click();
    const subscriptionEdit = document.getElementById('subscriptionFormTitle').textContent === 'Редактировать подписку'
      && document.getElementById('subscriptionSubmitButton').textContent === 'Сохранить изменения'
      && document.getElementById('subscriptionUrl').value === ''
      && !document.getElementById('cancelSubscriptionEditButton').hidden;
    document.getElementById('cancelSubscriptionEditButton').click();
    const logs = clickPage('logs');
    const home = clickPage('home');
    const warningVisible = !document.getElementById('warningBanner').hidden
      && document.getElementById('warningText').textContent === 'Сервер недоступен. Пробуем резервный сервер.';
    const cancelRecoveryVisible = !document.getElementById('cancelReconnectButton').hidden;
    document.querySelector('[data-mode="full"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const fullExplainsProtection = document.getElementById('applicationsTitle').textContent === 'Полная защита'
      && document.getElementById('emptyAppsTitle').textContent === 'Защита для всех приложений';
    document.querySelector('[data-mode="selected"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const selectedShowsChecklist = !document.getElementById('applicationsPanel').hidden
      && document.querySelectorAll('.app-check').length > 0;
    document.querySelector('[data-mode="bypass"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const bypassShowsOnlyExclusions = !document.getElementById('applicationsPanel').hidden
      && document.getElementById('applicationsTitle').textContent === 'Исключения из VPN'
      && document.querySelectorAll('.app-check').length === 0
      && document.querySelectorAll('.app-row').length === 1
      && document.querySelectorAll('.remove-button').length === 1;
    const xhttpSupported = [...document.querySelectorAll('.server-row')].some((row) =>
      row.textContent.includes('XHTTP Preview') && !row.classList.contains('unsupported')
    );
    const serverLatency = [...document.querySelectorAll('.server-latency')].some((node) => node.textContent.includes('мс'));
    const serversSortedByLatency = document.querySelector('.server-row .server-copy strong').textContent.includes('Нидерланды');
    const keyboardAccessibleServers = [...document.querySelectorAll('.server-row')].every((row) => row.tagName === 'BUTTON');
    const strategy = document.getElementById('connectionStrategy');
    const autoDefault = strategy.value === 'auto';
    document.querySelector('.server-row').click();
    await new Promise(resolve=>setTimeout(resolve,20));
    const manualAfterSelection = strategy.value === 'manual';
    strategy.value = 'auto'; strategy.dispatchEvent(new Event('change'));
    await new Promise(resolve=>setTimeout(resolve,20));
    if (!autoDefault || !manualAfterSelection || strategy.value !== 'auto') throw Error('Connection strategy control failed');
    const power = document.getElementById('homePowerButton');
    const powerStartsEnabled = !power.disabled;
    power.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const powerConnected = power.classList.contains('on') && power.getAttribute('aria-pressed') === 'true';
    power.click();
    const powerStopsImmediately = !power.classList.contains('on');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const powerDisconnected = !power.classList.contains('on') && power.getAttribute('aria-pressed') === 'false';
    const speedSelectionClearedOnSubscriptionSwitch = !document.querySelector('.speed-server-checkbox:checked')
      && !document.querySelector('.server-speed-summary');
    return { subscription, subscriptionList, subscriptionSwitch, subscriptionActions, subscriptionEdit, logs, home, warningVisible, cancelRecoveryVisible, fullExplainsProtection, selectedShowsChecklist, bypassShowsOnlyExclusions, xhttpSupported, serverLatency, serversSortedByLatency, keyboardAccessibleServers, powerStartsEnabled, powerConnected, powerStopsImmediately, powerDisconnected, speedSelectionClearedOnSubscriptionSwitch };
  })()`);
  if (Object.values(checks).some((value) => !value)) {
    throw new Error(`UI smoke check failed: ${JSON.stringify(checks)}`);
  }
  const retryUi = await window.webContents.executeJavaScript(`(async () => {
    const previous = currentState;
    render({...previous,status:'reconnecting',warning:'Рабочее соединение пока не найдено.',retryAt:Date.now()+2000});
    const power = document.getElementById('homePowerButton');
    const waiting = power.classList.contains('busy') && !power.classList.contains('on')
      && power.getAttribute('aria-pressed') === 'false';
    const first = document.getElementById('warningBanner').textContent;
    await new Promise(resolve=>setTimeout(resolve,1400));
    const countdown = first.includes('2 с.') && document.getElementById('warningBanner').textContent.includes('1 с.');
    render(previous);
    return waiting && countdown;
  })()`);
  if (!retryUi) throw new Error('Retry countdown or waiting power indicator failed');
  const organizationUi = await window.webContents.executeJavaScript(`(async () => {
    const pause = () => new Promise(r=>setTimeout(r,30));
    document.querySelector('[data-page="subscription"]').click();
    const list = document.getElementById('subscriptionList');
    const before = [...list.children].map(r=>r.dataset.subscriptionId);
    const row = list.querySelector('.subscription-row:not(.active)');
    const hiddenId = row.dataset.subscriptionId;
    row.querySelector('.subscription-hide').click(); await pause();
    const hidden = document.getElementById('hiddenSubscriptionList');
    if (hidden.children.length !== 1 || hidden.firstChild.dataset.subscriptionId !== hiddenId) return false;
    hidden.querySelector('.subscription-hide').click(); await pause();
    if (list.children.length !== 2 || !document.getElementById('hiddenSubscriptions').hidden) return false;
    const transfer = new DataTransfer();
    list.lastChild.querySelector('.subscription-drag').dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));
    list.firstChild.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer,clientY:0})); await pause();
    if (list.firstChild.dataset.subscriptionId !== before[1]) return false;
    const active = currentState.subscriptions.find(s=>s.id===currentState.activeSubscriptionId);
    return list.querySelector('.subscription-row.active .subscription-copy strong').textContent === active.name;
  })()`);
  if (!organizationUi) throw new Error('Subscription hiding, order or heading failed');
  window.setSize(980, 640);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const compactLayoutFits = await window.webContents.executeJavaScript(`(() => {
    document.querySelector('[data-page="home"]').click();
    const main = document.querySelector('main').getBoundingClientRect();
    const card = document.querySelector('.connection-card').getBoundingClientRect();
    return document.documentElement.scrollWidth <= window.innerWidth
      && main.right <= window.innerWidth
      && card.right <= main.right
      && card.bottom <= window.innerHeight;
  })()`);
  if (!compactLayoutFits) throw new Error('UI does not fit the minimum 980x640 window.');
  window.setSize(1160, 760);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const subscriptionPageActive = await window.webContents.executeJavaScript(`(() => {
    document.querySelector('[data-page="subscription"]').click();
    return document.getElementById('subscriptionPage').classList.contains('active');
  })()`);
  if (!subscriptionPageActive) throw new Error('Subscription preview page did not activate.');
  window.webContents.invalidate();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const subscriptionImage = await window.webContents.capturePage();
  fs.mkdirSync(path.join(__dirname, '..', 'diagnostics', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'subscription-preview-0.8.0.png'), subscriptionImage.toPNG());
  await window.webContents.executeJavaScript(`document.querySelector('[data-page="home"]').click()`);
  await window.webContents.executeJavaScript(`document.querySelector('[data-mode="full"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const russianControlWorks = await window.webContents.executeJavaScript(`(async () => {
    const control = document.getElementById('russianSitesViaVpn');
    if (document.getElementById('russianSitesControl').hidden || !control.checked) return false;
    control.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    return !control.checked && document.getElementById('modeDescription').textContent.includes('напрямую');
  })()`);
  if (!russianControlWorks) throw new Error('Russian routing control failed');
  const image = await window.webContents.capturePage();
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'ui-preview.png'), image.toPNG());
  const routingWorks = await window.webContents.executeJavaScript(`(async () => {
    document.querySelector('[data-page="routing"]').click();
    if (!document.getElementById('routingPage').classList.contains('active')) return false;
    const proxy = document.getElementById('routeProxy');
    proxy.value = 'example.com'; proxy.dispatchEvent(new Event('input', {bubbles:true}));
    document.getElementById('dnsPreset').value = 'cloudflare';
    document.getElementById('saveRoutingButton').click();
    await new Promise(resolve=>setTimeout(resolve,50));
    return document.getElementById('routingStatus').textContent.includes('сохранены') && proxy.value === 'example.com'
      && document.getElementById('dnsPreset').value === 'cloudflare';
  })()`);
  if (!routingWorks) throw new Error('Routing settings UI failed');
  const protectionUi = await window.webContents.executeJavaScript(`(async () => {
    for (const [id,value] of [['ipv6Policy','tunnel'],['dnsPolicy','vpn'],['killSwitch','session']]) {
      const control=document.getElementById(id);control.value=value;control.dispatchEvent(new Event('input',{bubbles:true}));
    }
    document.getElementById('saveRoutingButton').click();await new Promise(resolve=>setTimeout(resolve,30));
    if(document.getElementById('ipv6Policy').value!=='tunnel'||document.getElementById('killSwitch').value!=='session')return false;
    document.getElementById('diagnoseNetworkButton').click();await new Promise(resolve=>setTimeout(resolve,20));
    if(!document.getElementById('networkDiagnostics').textContent.includes('DNS'))return false;
    document.getElementById('leakTestButton').click();await new Promise(resolve=>setTimeout(resolve,20));
    const leakTest=document.getElementById('leakTestResult').textContent;
    if(!['IPv4','IPv6','DNS'].every(label=>leakTest.includes(label)))return false;
    document.querySelector('[data-page="subscription"]').click();document.getElementById('importQrButton').click();
    await new Promise(resolve=>setTimeout(resolve,20));
    if(document.getElementById('subscriptionUrl').value!=='https://example.com/qr')return false;
    document.getElementById('importTextButton').click();await new Promise(resolve=>setTimeout(resolve,20));
    if(!document.getElementById('subscriptionUrl').value.includes('\\n'))return false;
    document.querySelector('[data-page="logs"]').click();document.getElementById('installUpdateButton').click();
    await new Promise(resolve=>setTimeout(resolve,20));
    return document.getElementById('updateStatus').textContent.includes('Подпись');
  })()`);
  if (!protectionUi) throw new Error('Protection/import/update UI failed');
  await window.webContents.executeJavaScript(`document.querySelector('[data-page="routing"]').click()`);
  window.webContents.invalidate();
  await new Promise(resolve => setTimeout(resolve, 250));
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'routing-preview.png'), (await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript(`document.getElementById('saveRoutingButton').scrollIntoView({block:'end'})`);
  await new Promise(resolve=>setTimeout(resolve,100));
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'protection-preview.png'), (await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript("document.querySelector('[data-page=logs]').click()");
  for (const [width, height] of [[1160, 760], [980, 640]]) {
    window.setContentSize(width, height);
    const journalUi = await window.webContents.executeJavaScript(`(async () => {
      await new Promise(resolve => setTimeout(resolve, 70));
      const page = document.getElementById('logsPage');
      const chart = document.getElementById('journalTimeline');
      const peak = chart.querySelectorAll('.journal-minute')[11];
      const events = document.getElementById('journalEvents');
      events.open = true;
      const table = document.getElementById('journalApplications');
      const active = document.getElementById('activeConnectionsList');
      const blocks = document.getElementById('journalBlocks');
      blocks.open = true;
      if (active.hidden || !active.textContent.includes('[2001:db8::1]:443')
        || active.querySelector('[data-route="vpn"]')?.textContent !== 'Через VPN'
        || active.querySelector('[data-route="direct"]')?.textContent !== 'Напрямую'
        || blocks.hidden || !blocks.textContent.includes('Browser.exe · TCP')) return false;
      const preview = document.getElementById('routePreviewResult');
      const address = document.getElementById('routePreviewAddress');
      const form = document.getElementById('routePreviewForm');
      document.getElementById('routePreviewDestination').value = 'direct.example';
      address.value = '';
      form.requestSubmit();
      await new Promise(resolve => setTimeout(resolve, 20));
      if (!preview.textContent.includes('Предварительно') || !preview.textContent.includes('Укажите IP')) return false;
      address.value = '192.0.2.1';
      form.requestSubmit();
      await new Promise(resolve => setTimeout(resolve, 20));
      if (preview.textContent !== 'Напрямую · Правило сайта №8.') return false;
      const outage = document.querySelector('.journal-outage-segment');
      const initial = chart.children.length === 15 && peak?.querySelector('[data-events]')
        && peak.querySelector('.journal-minute-fill').getBoundingClientRect().height > 0
        && document.getElementById('journalActivityTotal').textContent === '3'
        && document.getElementById('journalVpnTotal').textContent === '1'
        && document.getElementById('journalOutageDuration').textContent === '30 с'
        && outage?.getBoundingClientRect().width > 0
        && events.querySelector('time') && events.textContent.includes('Проверка HTTPS не прошла')
        && !table.hidden && table.rows.length === 3 && table.textContent.includes('Приложение неизвестно')
        && page.scrollWidth <= page.clientWidth + 1 && table.getBoundingClientRect().width <= page.clientWidth;
      if (!initial) return false;
      const filter = document.getElementById('journalFailureFilter');
      filter.value = 'refused';
      filter.dispatchEvent(new Event('change'));
      await new Promise(resolve => setTimeout(resolve, 70));
      if (!table.hidden || document.getElementById('journalActivityTotal').textContent !== '0'
        || document.getElementById('journalOutageDuration').textContent !== '30 с') return false;
      const period = document.getElementById('journalPeriod');
      period.value = '1440';
      period.dispatchEvent(new Event('change'));
      await new Promise(resolve => setTimeout(resolve, 70));
      if (chart.children.length !== 24 || !table.hidden || page.scrollWidth > page.clientWidth + 1) return false;
      document.getElementById('exportJournalActivityButton').click();
      await new Promise(resolve => setTimeout(resolve, 20));
      if (document.getElementById('journalActivityExportStatus').textContent !== 'Сводка сохранена.') return false;
      filter.value = 'all';
      filter.dispatchEvent(new Event('change'));
      period.value = '15';
      period.dispatchEvent(new Event('change'));
      await new Promise(resolve => setTimeout(resolve, 70));
      return !table.hidden && chart.children.length === 15;
    })()`);
    if (!journalUi) throw new Error('Journal activity UI failed at ' + width + ' × ' + height);
  }
  window.webContents.invalidate();
  await new Promise(resolve => setTimeout(resolve, 150));
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'journal-preview.png'), (await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript("document.querySelector('.route-preview').scrollIntoView({block:'start'})");
  await new Promise(resolve => setTimeout(resolve, 70));
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'route-preview.png'), (await window.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'ui-smoke-result.json'), JSON.stringify({checks,favoritesWork,routingWorks,retryUi,organizationUi,protectionUi,journalUi:true}));
  app.quit();
}).catch(error => {
  fs.mkdirSync(path.join(__dirname, '..', 'diagnostics', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'diagnostics', 'ui', 'ui-smoke-error.txt'), error.stack || String(error));
  app.exit(1);
});
