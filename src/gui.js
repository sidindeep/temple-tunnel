const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, nativeImage, Notification, Tray, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { ServiceClient } = require('./service-rpc');
const { requestServiceStart, requestServiceStop, serviceMessage } = require('./service-control');
const { METHODS, unavailableState } = require('./service-contract');
const { readImport } = require('./import-source');
const { createUpdates } = require('./signed-updates');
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
    serviceState, status: 'unavailable', error: message,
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
function fromGui(event) {
  if (![mainWindow, processPickerWindow].some(window => window && !window.isDestroyed()
      && window.webContents === event.sender && event.senderFrame === window.webContents.mainFrame))
    throw new Error('Недопустимый источник команды.');
}
function handle(method, callback) { ipcMain.handle(method, (event, input) => { fromGui(event); return callback(input, event); }); }
async function confirm(options) { return (await dialog.showMessageBox(mainWindow, { defaultId: 1, cancelId: 1, noLink: true, ...options })).response === 0; }

function createWindow() {
  mainWindow = new BrowserWindow({ width: 1160, height: 760, minWidth: 980, minHeight: 640,
    backgroundColor: '#0f1115', title: 'Temple Tunnel', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.on('minimize', () => { if (tray) mainWindow.hide(); });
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
async function installGeneration(generation) {
  const fresh = await updates.readGeneration(generation.id);
  if (fresh.manifest.version === app.getVersion()) {
    await updates.activate(fresh); return 'Установщик текущей версии сохранён для будущего отката.';
  }
  if (!await confirm({ type: 'info', message: `Установить Temple Tunnel ${fresh.manifest.version}?`,
    detail: 'Подпись и файлы проверены. VPN будет отключён, GUI закроется и откроется установщик.', buttons: ['Установить', 'Отмена'] })) return 'Отменено.';
  await client.request('recovery:cancel');
  await updates.readGeneration(fresh.id);
  const error = await shell.openPath(path.join(fresh.directory, 'setup.exe'));
  if (error) throw new Error('Не удалось запустить установщик.');
  await updates.activate(fresh); app.quit(); return 'Установщик запущен.';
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
  const local = new Set(['state:get','storage:restore-backup','subscription:delete','apps:add','apps:add-process','logs:export']);
  for (const method of METHODS) {
    if (local.has(method) || method.startsWith('update:') || method === 'storage:import' || method === 'logs:read') continue;
    handle(method, input => client.request(method, input));
  }
  handle('state:get', () => refreshState());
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
  tray?.destroy();
  tray = undefined;
  client.close();
});
app.on('window-all-closed', () => app.quit());
