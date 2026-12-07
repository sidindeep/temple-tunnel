const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, clipboard, nativeImage, Notification, Tray, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { ServiceClient } = require('./service-rpc');
const { requestServiceStart, requestServiceStop, serviceMessage } = require('./service-control');
const { METHODS, unavailableState } = require('./service-contract');
const { readImport, validateSource } = require('./import-source');
const { createUpdates, validateReleaseExpiry } = require('./signed-updates');
const { measureSpeed } = require('./librespeed');
const { checkGoogleRegion, SEARCH_TIMEOUT_MS, CONSENT_TIMEOUT_MS } = require('./google-region');
const { setTimeout: delay } = require('node:timers/promises');
const { selectSpeedCandidates } = require('./speed-selection');
let speedTestController;
let speedRetryAt = 0;
let googleRegionController;
let googleRegionRetryAt = 0;
const { formatJournalActivity } = require('./journal-activity');
const releaseChannel = require('./release-channel.json');
app.disableHardwareAcceleration();
let mainWindow, processPickerWindow, notification, lastState, pollTimer, updates, busy = false;
let migrationOffered = false;
let serviceState = 'unknown', serviceStart, serviceStop, tray;
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
const nativeHost = () => app.isPackaged ? path.join(process.resourcesPath, 'bin', 'temple-service.exe')
  : path.join(__dirname, '..', 'artifacts', 'service', 'temple-service.exe');
const client = new ServiceClient({ connect: async () => {
  const child = spawn(nativeHost(), ['--client'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.stderr.resume();
  return { input: child.stdin, output: child.stdout, close() { child.stdin.end(); child.kill(); } };
} });
function emitState(value) {
  lastState = value;
  updateTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state:changed', value);
}
function unavailable() {
  const message = serviceMessage(serviceState);
  // Preserve the last known display while making its freshness explicit.
  emitState({ ...unavailableState(message), ...(lastState || {}), serviceAvailable: false,
    serviceState, canStartService: serviceState === 'stopped', status: 'unavailable', error: message,
    warning: serviceState === 'stopped' ? '' : 'Состояние VPN неизвестно: связь со службой потеряна.' });
}
client.on('state:changed', state => { serviceState = 'running'; emitState(state); });
client.on('service:status', status => { serviceState = status.state; unavailable(); });
client.on('disconnected', unavailable);
client.on('notification', ({ title, body }) => {
  if (!Notification.isSupported()) return;
  notification?.close(); notification = new Notification({ title, body });
  notification.on('click', showMainWindow); notification.show();
});
async function refreshState() {
  try {
    const state = await client.request('state:get'); serviceState = 'running'; emitState(state);
    if (!migrationOffered) {
      migrationOffered = true;
      try { await offerLegacyImport(state); }
      catch { await dialog.showMessageBox(mainWindow, { type: 'error', message: 'Не удалось перенести прежние настройки.',
        detail: 'Исходный файл сохранён без изменений. Служба доступна; подписку можно добавить вручную.' }); }
    }
    return state;
  } catch { unavailable(); return lastState; }
}
async function probeForDesktop(server, { timeoutMs, signal, withProxy }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const operation = AbortSignal.any([signal, deadline]);
  let ticket;
  try {
    operation.throwIfAborted();
    ticket = await client.request('diagnostic:start', { serverId: server.id, timeoutMs });
    while (!operation.aborted) {
      const job = await client.request('diagnostic:poll', ticket.id);
      if (!job) return { status: 'error' };
      if (job.phase === 'done') return job.result;
      if (job.phase === 'ready') return { status: 'ok', measurement: await withProxy(job.port, operation, job.credentials) };
      await delay(350, undefined, { signal: operation });
    }
  } catch (error) {
    if (!operation.aborted) throw error;
  } finally {
    if (ticket) await client.request('diagnostic:stop', ticket.id).catch(() => {});
  }
  return { status: signal.aborted ? 'cancelled' : 'timeout' };
}

function fromGui(event) {
  if (![mainWindow, processPickerWindow].some(window => window && !window.isDestroyed()
      && window.webContents === event.sender && event.senderFrame === window.webContents.mainFrame))
    throw new Error('Недопустимый источник команды.');
}
function handle(method, callback) { ipcMain.handle(method, (event, input, ...rest) => { fromGui(event); return callback(input, event, ...rest); }); }
async function confirm(options) { return (await dialog.showMessageBox(mainWindow, { defaultId: 1, cancelId: 1, noLink: true, ...options })).response === 0; }

function createWindow() {
  mainWindow = new BrowserWindow({ width: 1160, height: 760, minWidth: 980, minHeight: 640,
    backgroundColor: '#0f1115', title: 'Temple Tunnel', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.on('minimize', () => { if (tray) mainWindow.hide(); });
  mainWindow.on('close', event => {
    // before-quit clears the tray before Electron closes the window.
    if (!tray) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
function canStopService() {
  return !serviceStop && !serviceStart && !busy && !['stopped', 'not-installed', 'pending'].includes(serviceState);
}
function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть Temple Tunnel', click: showMainWindow },
    { label: serviceStop ? 'Остановка службы…' : 'Остановить службу',
      enabled: canStopService(), click: stopServiceFromTray },
    { type: 'separator' },
    { label: 'Выйти из приложения', click: () => app.quit() }
  ]));
}
function stopServiceFromTray() {
  if (!canStopService()) return;
  serviceStop = requestServiceStop(nativeHost()).then(() => {
    serviceState = 'stopped';
    client.close();
    unavailable();
  }).catch(error => {
    dialog.showErrorBox('Остановка службы Temple Tunnel', error.message);
  }).finally(() => {
    serviceStop = undefined;
    updateTrayMenu();
  });
  updateTrayMenu();
  return serviceStop;
}
function createTray() {
  const icon = app.isPackaged ? path.join(process.resourcesPath, 'tray.ico') : path.join(__dirname, '..', 'build', 'icon.ico');
  tray = new Tray(icon);
  tray.setToolTip('Temple Tunnel');
  tray.on('click', showMainWindow);
  updateTrayMenu();
}
async function openProcessPicker() {
  if (processPickerWindow && !processPickerWindow.isDestroyed()) { processPickerWindow.focus(); return; }
  const picker = new BrowserWindow({ parent: mainWindow, modal: true, show: false,
    width: 650, height: 570, minWidth: 480, minHeight: 360, backgroundColor: '#171a20',
    title: 'Выбор запущенного процесса', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'process-picker-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  processPickerWindow = picker;
  picker.on('closed', () => { if (processPickerWindow === picker) processPickerWindow = undefined; });
  picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  picker.webContents.on('will-navigate', event => event.preventDefault());
  try { await picker.loadFile(path.join(__dirname, 'renderer', 'process-picker.html')); if (!picker.isDestroyed()) picker.show(); }
  catch (error) { if (!picker.isDestroyed()) picker.close(); throw error; }
}
app.on('second-instance', showMainWindow);

async function offerLegacyImport(state) {
  if (state.subscriptionConfigured || state.storageReadOnly) return;
  const file = path.join(app.getPath('userData'), 'settings.json');
  let stored;
  try {
    if ((await fs.stat(file)).size > 2 * 1024 * 1024) throw Error();
    stored = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return; throw new Error('Старые настройки не удалось прочитать. Исходный файл сохранён.'); }
  if (!await confirm({ type: 'question', message: 'Перенести прежние настройки в службу Temple Tunnel?',
    detail: 'Подписки и параметры будут скопированы в защищённое хранилище службы. Исходный файл останется без изменений.', buttons: ['Перенести', 'Позже'] })) return;
  const decrypt = (key, fallback) => stored[key] ? JSON.parse(safeStorage.decryptString(Buffer.from(stored[key], 'base64'))) : fallback;
  const input = { settings: stored, subscriptions: decrypt('subscriptionsEncrypted', []),
    servers: decrypt('serversEncrypted', []), subscription: decrypt('subscriptionEncrypted', ''),
    routing: decrypt('routingEncrypted', {}), connectionMemory: decrypt('connectionMemoryEncrypted', {}) };
  emitState(await client.request('storage:import', input));
}
async function installGeneration(generation, confirmedVersion) {
  const fresh = await updates.readGeneration(generation.id);
  if (confirmedVersion && fresh.manifest.version !== confirmedVersion) {
    throw new Error('Версия обновления изменилась. Проверьте обновления снова.');
  }
  if (fresh.manifest.version === app.getVersion()) {
    await updates.activate(fresh);
    return 'Установщик текущей версии сохранён для будущего отката.';
  }
  if (confirmedVersion) validateReleaseExpiry(fresh.manifest.expiresAt);
  else if (!await confirm({ type: 'info', message: 'Установить Temple Tunnel ' + fresh.manifest.version + '?',
    detail: 'Подпись и файлы проверены. VPN будет отключён, GUI закроется и откроется установщик.', buttons: ['Установить', 'Отмена'] })) return 'Отменено.';
  const state = confirmedVersion ? await client.request('state:get') : await client.request('recovery:cancel');
  if (!state.guardKnown || state.guardActive || state.killSwitch !== 'off' || !['disconnected', 'error'].includes(state.status)) {
    throw new Error('Перед установкой отключите VPN и Kill Switch и убедитесь, что служба доступна.');
  }
  const verified = await updates.readGeneration(fresh.id);
  if (confirmedVersion) validateReleaseExpiry(verified.manifest.expiresAt);
  await updates.recordPreviewInstall(verified);
  try {
    const error = await shell.openPath(path.join(verified.directory, 'setup.exe'));
    if (error) throw new Error('Windows не открыла установщик Temple Tunnel.');
  } catch (error) {
    await updates.clearPreviewInstall(verified);
    throw error;
  }
  app.quit();
  return 'Установщик запущен.';
}
async function sendCoreUpdate(generation) {
  const fresh = await updates.readGeneration(generation.id);
  const envelope = (await fs.readFile(path.join(fresh.directory, 'update.json'))).toString('base64');
  const { id } = await client.request('update:begin', { envelope });
  try {
    for (const file of fresh.manifest.files) {
      const handle = await fs.open(path.join(fresh.directory, file.name), 'r');
      try {
        const buffer = Buffer.alloc(256 * 1024); let offset = 0;
        while (offset < file.size) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, file.size - offset), offset);
          if (!bytesRead) throw new Error('Файл обновления изменился во время передачи.');
          await client.request('update:chunk', { id, name: file.name, offset, data: buffer.subarray(0, bytesRead).toString('base64') });
          offset += bytesRead;
        }
      } finally { await handle.close(); }
    }
    return await client.request('update:finish', { id });
  } catch (error) { await client.request('update:abort', { id }).catch(() => {}); throw error; }
}
async function updateAction(action) {
  if (busy) throw new Error('Дождитесь завершения текущего обновления.');
  if (serviceStop) throw new Error('Дождитесь завершения остановки службы.');
  busy = true;
  updateTrayMenu();
  try { return await action(); } finally { busy = false; updateTrayMenu(); }
}
app.whenReady().then(async () => {
  if (!locked) return;
  if (process.platform === 'win32') app.setAppUserModelId('local.templetunnel.app');
  updates = createUpdates(path.join(app.getPath('userData'), 'updates'), await fs.readFile(path.join(__dirname, 'release-public.pem')), app.getVersion());
  await updates.reconcilePreviewInstall().catch(() => {});
  const local = new Set(['state:get','storage:restore-backup','subscription:delete','apps:add','apps:add-process','logs:export','logs:activity','servers:set-favorite']);
  for (const method of METHODS) {
    if (local.has(method) || method.startsWith('diagnostic:') || method.startsWith('update:') || method === 'storage:import' || method === 'logs:read') continue;
    handle(method, input => client.request(method, input));
  }
  handle('state:get', () => refreshState());
  handle('google-region:cancel', () => { googleRegionController?.abort(); });
  handle('google-region:start', async (serverIds, event, interactiveConsent = false) => {
    if (event.sender !== mainWindow?.webContents) return null;
    if (googleRegionController || speedTestController) throw new Error('Проверка уже выполняется.');
    if (Date.now() < googleRegionRetryAt) {
      return { status: 'rate-limited', retryAt: googleRegionRetryAt, results: [] };
    }
    const subscriptionId = lastState?.activeSubscriptionId;
    const candidates = selectSpeedCandidates(lastState?.servers || [], serverIds, 'Отметьте серверы для проверки страны по Google.');
    interactiveConsent = interactiveConsent === true && candidates.length === 1;
    const controller = new AbortController();
    googleRegionController = controller;
    const abortIfStale = setInterval(() => {
      if (event.sender.isDestroyed() || lastState?.activeSubscriptionId !== subscriptionId) controller.abort();
    }, 100);
    const send = value => { if (!event.sender.isDestroyed()) event.sender.send('google-region:progress', value); };
    const results = [];
    let consecutiveChallenges = 0;
    try {
        for (const [index, server] of candidates.entries()) {
        if (index) await delay(1500, undefined, { signal: controller.signal }).catch(() => {});
        if (controller.signal.aborted) break;
        const context = { subscriptionId, serverId: server.id, index: index + 1, total: candidates.length };
        send({ ...context, status: 'checking' });
        const probe = await probeForDesktop(server, {
          signal: controller.signal,
          timeoutMs: 16000 + (interactiveConsent ? CONSENT_TIMEOUT_MS : SEARCH_TIMEOUT_MS),
          withProxy: (port, signal, proxyCredentials) => checkGoogleRegion(port, signal, {
            interactiveConsent, proxyCredentials, onConsent: () => send({ ...context, status: 'waiting-for-consent' })
          })
        });
        if (controller.signal.aborted) break;
        const measurement = probe.measurement?.status === 'cancelled' ? undefined : probe.measurement;
        const result = { ...context, ...(measurement || {
          status: probe.status === 'timeout' || probe.measurement ? 'tunnel-timeout' : 'tunnel-error'
        }) };
        results.push(result);
        send(result);
        consecutiveChallenges = result.status === 'challenge' ? consecutiveChallenges + 1 : 0;
        if (result.status === 'rate-limited' || consecutiveChallenges >= 3) {
          googleRegionRetryAt = Date.now() + 60000;
          return { status: 'rate-limited', reason: result.status, retryAt: googleRegionRetryAt, results };
        }
      }
      return { status: controller.signal.aborted ? 'cancelled' : 'complete', results };
    } finally {
      clearInterval(abortIfStale);
      googleRegionController = undefined;
    }
  });
  handle('speed:cancel', () => { speedTestController?.abort(); });
  handle('speed:start', async (mode, event, serverIds) => {
    if (event.sender !== mainWindow?.webContents) return null;
    if (Date.now() < speedRetryAt) throw new Error(`Тестовый сервер ограничил проверки. Повторите через ${Math.ceil((speedRetryAt - Date.now()) / 1000)} с.`);
    if (speedTestController || googleRegionController) throw new Error('Проверка уже выполняется.');
    const subscriptionId = lastState?.activeSubscriptionId;
    const candidates = selectSpeedCandidates(lastState?.servers || [], serverIds);
    if (!candidates.length) throw new Error('В активной подписке нет серверов для проверки.');
    const controller = new AbortController();
    speedTestController = controller;
    const monitor = setInterval(() => {
      if (event.sender.isDestroyed() || lastState?.activeSubscriptionId !== subscriptionId) controller.abort();
    }, 100);
    try {
      const results = [];
        const send = value => { if (!event.sender.isDestroyed()) event.sender.send('speed:progress', value); };
      for (const [index, server] of candidates.entries()) {
        if (controller.signal.aborted) break;
        const context = { subscriptionId, serverId: server.id, serverName: server.name, index: index + 1, total: candidates.length };
        send({ ...context, phase: 'warming' });
        const probe = await probeForDesktop(server, {
          signal: controller.signal, timeoutMs: mode === 'full' ? 85000 : 30000,
          withProxy: async (proxyPort, signal, proxyCredentials) => {
            try {
              return await measureSpeed({ proxyPort, signal, mode, proxyCredentials,
                onProgress: value => send({ ...context, ...value }) });
            } catch (error) { return { status: 'error', error: error.message, code: error.code,
              retryAt: error.retryAt, downloadMbps: error.downloadMbps, phases: error.phases, idle: error.idle }; }
          }
        });
        const result = { ...context, ...(probe.measurement || { status: probe.status === 'cancelled' ? 'cancelled' : 'error',
          error: 'Не удалось установить проверочное соединение.' }) };
        results.push(result);
        send({ ...result, phase: 'result' });
        if (result.code === 'RATE_LIMITED') {
          speedRetryAt = result.retryAt || Date.now() + 60000;
          return { status: 'rate-limited', retryAt: speedRetryAt, results };
        }
      }
      return { status: controller.signal.aborted ? 'cancelled' : 'complete', results };
    } finally {
      clearInterval(monitor);
      if (speedTestController === controller) speedTestController = undefined;
    }
  });
  handle('subscription:paste', () => {
    const text = clipboard.readText();
    if (!text.trim()) throw new Error('В буфере обмена нет текста. Скопируйте ссылку или ключ.');
    return validateSource(text);
  });
  handle('servers:set-favorite', (subscriptionId, _event, serverId, favorite) =>
    client.request('servers:set-favorite', { subscriptionId, serverId, favorite }));
  handle('logs:activity', (filter, _event, minutes) => client.request('logs:activity', { filter, minutes }));
  handle('logs:export-activity', async (filter, _event, minutes) => {
    const activity = await client.request('logs:activity', { filter, minutes });
    const result = await dialog.showSaveDialog(mainWindow, { title: 'Экспорт сводки сбоев',
      defaultPath: 'Temple-Tunnel-' + (activity.minutes ?? 15) + 'min-' + new Date(activity.end).toISOString().slice(0,10) + '.txt',
      filters: [{ name: 'Текстовый журнал', extensions: ['txt'] }] });
    if (result.canceled || !result.filePath) return false;
    await fs.writeFile(result.filePath, formatJournalActivity(activity), { encoding: 'utf8', mode: 0o600 });
    shell.showItemInFolder(result.filePath);
    return true;
  });

  handle('service:start', () => {
    if (serviceStop) throw new Error('Дождитесь завершения остановки службы.');
    if (!serviceStart) {
      serviceStart = requestServiceStart(nativeHost()).then(() => {
        client.close(); return refreshState();
      }).finally(() => { serviceStart = undefined; updateTrayMenu(); });
      updateTrayMenu();
    }
    return serviceStart;
  });
  handle('storage:restore-backup', async () => await confirm({ type: 'warning', message: 'Восстановить резервную копию настроек службы?',
    detail: 'Повреждённый файл будет сохранён отдельно.', buttons: ['Восстановить', 'Отмена'] }) ? client.request('storage:restore-backup') : refreshState());
  handle('subscription:delete', async id => {
    const current = await client.request('state:get'), subscription = current.subscriptions.find(item => item.id === id);
    if (!subscription) throw new Error('Подписка не найдена.');
    return await confirm({ type: 'warning', message: `Удалить «${subscription.name}»?`,
      detail: 'Ссылка, ключ и сохранённый список серверов будут удалены.', buttons: ['Удалить', 'Отмена'] })
      ? client.request('subscription:delete', id) : current;
  });
  handle('subscription:import-file', async image => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'],
      filters: image ? [{ name: 'Изображения', extensions: ['png','jpg','jpeg'] }] : [{ name: 'Подписка или ключи', extensions: ['txt','conf','list'] }] });
    return result.canceled ? null : readImport(result.filePaths[0], Boolean(image), nativeImage);
  });
  handle('apps:add', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: 'Выберите приложения', properties: ['openFile','multiSelections'], filters: [{ name: 'Приложения Windows', extensions: ['exe'] }] });
    return result.canceled ? refreshState() : client.request('apps:add', result.filePaths);
  });
  handle('apps:add-process', async input => { const state = await client.request('apps:add-process', input); processPickerWindow?.close(); return state; });
  handle('apps:open-process-picker', () => openProcessPicker());
  handle('apps:close-process-picker', (_input, event) => { if (processPickerWindow?.webContents === event.sender) processPickerWindow.close(); });
  handle('logs:open', async () => {
    const directory = path.join(app.getPath('userData'), 'exports'); await fs.mkdir(directory, { recursive: true });
    return shell.openPath(directory);
  });
  handle('logs:export', async () => {
    const result = await dialog.showSaveDialog(mainWindow, { title: 'Экспорт очищенного журнала', defaultPath: `Temple-Tunnel-log-${new Date().toISOString().slice(0,10)}.txt`, filters: [{ name: 'Текстовый журнал', extensions: ['txt'] }] });
    if (!result.canceled && result.filePath) {
      const snapshot = await client.request('logs:export');
      const file = await fs.open(result.filePath, 'w', 0o600);
      try {
        let offset = 0;
        do {
          const part = await client.request('logs:read', { id: snapshot.id, offset });
          const bytes = Buffer.from(part.data, 'base64');
          await file.writeFile(bytes); offset = part.next;
        } while (offset < snapshot.size);
      } finally { await file.close(); }
      shell.showItemInFolder(result.filePath);
    }
  });
  handle('update:check', (_input, event) => updateAction(async () => {
    if (!app.isPackaged) throw new Error('Проверка обновлений доступна в установленном приложении.');
    const offer = await updates.checkOnline(releaseChannel);
    if (offer.status === 'unpublished') return 'В канале обновлений пока нет подписанного релиза.';
    if (offer.status === 'current') return 'Новых версий нет.';
    if (!await confirm({ type: 'info', message: 'Скачать и установить Temple Tunnel ' + offer.version + '?',
      detail: 'Перед установкой отключите VPN и Kill Switch в Temple Tunnel.', buttons: ['Установить','Отмена'] })) return 'Отменено.';
    if (!event.sender.isDestroyed()) event.sender.send('update:status', 'Скачиваем и проверяем установщик…');
    const generation = await updates.stageOnline(offer, releaseChannel);
    return installGeneration(generation, offer.version);
  }));
  handle('update:install', () => updateAction(async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: 'Подписанный пакет обновления', properties: ['openFile'], filters: [{ name: 'Манифест обновления', extensions: ['json'] }] });
    if (result.canceled) return 'Отменено.';
    const generation = await updates.stage(result.filePaths[0]);
    return generation.manifest.kind === 'app' ? installGeneration(generation) : sendCoreUpdate(generation);
  }));
  handle('update:rollback', () => updateAction(async () => {
    const { response } = await dialog.showMessageBox(mainWindow, { type: 'question', message: 'Какое обновление откатить?', buttons: ['Ядра VPN','Приложение','Отмена'], defaultId: 2, cancelId: 2 });
    if (response === 2) return 'Отменено.';
    if (response === 0) return client.request('update:rollback');
    const generation = await updates.previous('app');
    if (!generation) throw new Error('Предыдущий подписанный установщик ещё не сохранён.');
    return installGeneration(generation);
  }));
  createWindow();
  if (process.platform === 'win32') createTray();
  pollTimer = setInterval(() => { if (!client.pending.size) void refreshState(); }, 3000);
  pollTimer.unref();
}).catch(() => { dialog.showErrorBox('Temple Tunnel', 'Не удалось запустить интерфейс. Восстановите установку приложения.'); app.quit(); });
// The GUI has no tunnel shutdown hook. Only the SCM service owns that lifetime.
app.on('before-quit', () => {
  clearInterval(pollTimer);
  speedTestController?.abort();
  googleRegionController?.abort();
  tray?.destroy();
  tray = undefined;
  client.close();
});
app.on('window-all-closed', () => app.quit());
