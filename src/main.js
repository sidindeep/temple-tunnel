const { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell, Notification, powerMonitor, nativeImage, Tray, Menu, net: electronNet } = require('electron');
// This UI does not need GPU rendering. Avoid exercising unstable display drivers.
// Must run before Electron becomes ready or creates any windows.
app.disableHardwareAcceleration();
const { createTunnelController } = require('./tunnel-controller');
const { createServiceClient } = require('./windows-service/client');
const { createDesktopServiceSession } = require('./windows-service/desktop-session');
const { isServiceServerSupported } = require('./windows-service/protocol');
const { measureSpeed } = require('./librespeed');
const { checkGoogleRegion, SEARCH_TIMEOUT_MS, CONSENT_TIMEOUT_MS } = require('./google-region');
const { setTimeout: delay } = require('node:timers/promises');
const { selectSpeedCandidates } = require('./speed-selection');
let speedTestController;
let speedRetryAt = 0;
let googleRegionController;
let googleRegionRetryAt = 0;
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { downloadSubscription, isSupportedTransport, isVlessPlaceholder } = require('./subscription');
const { probeServer } = require('./server-probe');
const { detectWindowsDirectDns } = require('./windows-dns');
const { createConnectionNotices } = require('./connection-notices');
const {
  createFileLog, sanitizeLog, RECENT_LOG_LIMIT
} = require('./file-log');
const { createJournalActivity, formatJournalActivity } = require('./journal-activity');
const journalActivity = createJournalActivity();
const { normalizeRouting, normalizeDns } = require('./routing-settings');
const { organizeSubscriptions } = require('./subscription-organization');
const { defaultDnsPolicy, normalizeKillSwitch, normalizeIpv6, normalizeDnsPolicy } = require('./security-settings');
const { readImport, validateSource } = require('./import-source');
const { createUpdates, validateReleaseExpiry } = require('./signed-updates');
const releaseChannel = require('./release-channel.json');
const { createSettingsStore } = require('./settings-store');
const { resolveRunningProcessPath, upgradeRunningApplicationPaths } = require('./process-path');
const { promisify } = require('node:util');
const executeFile = promisify(execFile);
let signedUpdates, updatedCores, updateBusy = false;
async function checkCoreUpdate(generation) {
  for (const file of generation.manifest.files) {
    const binary = path.join(generation.directory,file.name);
    const { stdout } = await executeFile(binary,['version'],{windowsHide:true,timeout:10000,maxBuffer:65536});
    const actual = stdout.match(file.name === 'sing-box.exe' ? /sing-box version (\d+\.\d+\.\d+)/ : /Xray (\d+\.\d+\.\d+)/)?.[1];
    if (actual !== file.version) throw new Error('Версия ядра не совпадает с подписанным манифестом.');
  }
  const server = servers().find(item => item.id === state.selectedServerId);
  if (!server) throw new Error('Для проверки совместимости ядер сначала добавьте и выберите сервер.');
  await fsp.mkdir(runtimeDir(),{recursive:true});
  const file = path.join(runtimeDir(),`update-check-${crypto.randomUUID()}.json`);
  try {
    const config = buildConfig({server,applications:[],mode:'full',bridgePort:server.transport === 'xhttp' ? 12345 : 0,
      ipv6Policy:state.ipv6Policy,dnsPolicy:state.dnsPolicy,dnsPreset:state.dnsPreset,customRouting:state.customRouting,ruleSetPaths:rulesPath()});
    await fsp.writeFile(file,JSON.stringify(config),{mode:0o600});
    await executeFile(path.join(generation.directory,'sing-box.exe'),['check','-c',file],{windowsHide:true,timeout:15000,maxBuffer:65536});
    if (server.protocol !== 'hysteria2' && ['tcp','xhttp'].includes(server.transport)) {
      await fsp.writeFile(file,JSON.stringify(buildXrayConfig({server,socksPort:12346})),{mode:0o600});
      await executeFile(path.join(generation.directory,'xray.exe'),['run','-test','-config',file],{windowsHide:true,timeout:15000,maxBuffer:65536});
    }
  } catch { throw new Error('Новые ядра не прошли проверку текущей конфигурации. Сохранена прежняя версия.'); }
  finally { await tunnel.removeRuntimeConfig(file); }
}
async function confirmApplicationUpdate(version, detail, action = 'Установить') {
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'info', message: `Установить ${installedService?.productName || 'Temple Tunnel'} ${version}?`, detail,
    buttons: [action,'Отмена'], defaultId: 1, cancelId: 1
  });
  return confirmation.response === 0;
}

async function launchSignedInstaller(generation, confirmedOnlineVersion) {
  const fresh = await signedUpdates.readGeneration(generation.id);
  if (confirmedOnlineVersion && fresh.manifest.version !== confirmedOnlineVersion)
    throw new Error('Версия обновления изменилась. Проверьте обновления снова.');
  if (fresh.manifest.version === require('../package.json').version) {
    await signedUpdates.activate(fresh);
    return 'Установщик текущей версии сохранён для будущего отката.';
  }
  if (confirmedOnlineVersion) validateReleaseExpiry(fresh.manifest.expiresAt);
  else if (!await confirmApplicationUpdate(fresh.manifest.version,
    'Подпись и файлы проверены. Приложение закроется, откроется установщик.')) return 'Отменено.';
  if (installedService || integratedService) {
    return serviceSession.withIdleServiceForUpdate(async () => {
      const verified = await signedUpdates.readGeneration(fresh.id);
      if (confirmedOnlineVersion) validateReleaseExpiry(verified.manifest.expiresAt);
      await signedUpdates.recordPreviewInstall(verified);
      try {
        const error = await shell.openPath(path.join(verified.directory, 'setup.exe'));
        if (error) throw new Error('Windows не открыла установщик Temple Tunnel.');
      } catch (error) {
        await signedUpdates.clearPreviewInstall(verified);
        throw error;
      }
      app.quit();
      return 'Установщик Temple Tunnel запущен.';
    });
  }
  await tunnel.manualDisconnect();
  // NSIS is an interactive installer; it waits for the old app to exit.
  const verified = await signedUpdates.readGeneration(generation.id);
  if (confirmedOnlineVersion) validateReleaseExpiry(verified.manifest.expiresAt);
  const child = spawn(path.join(fresh.directory,'setup.exe'),[],{detached:true,stdio:'ignore',windowsHide:false});
  await new Promise((resolve,reject) => {child.once('spawn',resolve);child.once('error',reject);});
  child.unref(); await signedUpdates.activate(fresh); app.quit();
  return 'Установщик запущен.';
}

let fileLog;
let connectionNotification;
function showConnectionNotice(title, body) {
  try {
    if (!Notification.isSupported()) return;
    connectionNotification?.close();
    connectionNotification = new Notification({ title, body });
    connectionNotification.on('failed', () => log('Windows не смогла показать уведомление VPN.'));
    connectionNotification.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });
    connectionNotification.show();
  } catch { log('Уведомления Windows недоступны.'); }
}
const connectionNotices = createConnectionNotices(showConnectionNotice);
const { validateRule, loadCachedRules, updateRules } = require('./rule-updater');
let cachedRulePaths;

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

let mainWindow;
let processPickerWindow;

let subscriptionTimer;
let subscriptionUpdateInFlight = false;

let subscriptionCache;

let logPushTimer;
let saveQueue = Promise.resolve();

const SUGGESTED_APPLICATIONS = [
  { name: 'Telegram', processName: 'Telegram.exe', glyph: 'T' },
  { name: 'WhatsApp', processName: 'WhatsApp.exe', glyph: 'W' },
  { name: 'Discord', processName: 'Discord.exe', glyph: 'D' },
  { name: 'Claude', processName: 'Claude.exe', glyph: 'C' },
  { name: 'ChatGPT', processName: 'ChatGPT.exe', glyph: 'G' },
  { name: 'Codex', processName: 'Codex.exe', glyph: '⌘' },
  { name: 'Cursor', processName: 'Cursor.exe', glyph: 'C' },
  { name: 'Slack', processName: 'slack.exe', glyph: 'S' },
  { name: 'Figma', processName: 'Figma.exe', glyph: 'F' },
  { name: 'Google Chrome', processName: 'chrome.exe', glyph: '●' },
  { name: 'Microsoft Edge', processName: 'msedge.exe', glyph: 'E' },
  { name: 'Firefox', processName: 'firefox.exe', glyph: 'F' }
];
const DEFAULT_TUNNEL_MODE = 'bypass';
let state = {
  subscriptionEncrypted: '',
  serversEncrypted: '',
  subscriptionsEncrypted: '',
  activeSubscriptionId: '',
  selectedServerId: '',
  selectedApplications: [],
  bypassApplications: [],
  mode: DEFAULT_TUNNEL_MODE,
  russianSitesViaVpn: true,
  connectionStrategy: 'auto',
  customRouting: { proxy: [], direct: [], block: [] },
  dnsPreset: 'legacy',
  killSwitch: 'off',
  ipv6Policy: 'block',
  dnsPolicy: defaultDnsPolicy,
  status: 'disconnected',
  error: '',
  warning: '',
  logs: []
};

const tunnel = createTunnelController(state, {
  runtimeDir: () => runtimeDir(),
  corePath: () => corePath(),
  xrayPath: () => xrayPath(),
  rulesPath: () => rulesPath(),
  coreHostPath: () => app.isPackaged ? path.join(process.resourcesPath, 'bin', 'core-host.exe')
    : path.join(__dirname, '..', 'vendor', 'core-host', 'core-host.exe'),
  coreWasUpdated: () => Boolean(updatedCores),
  appVersion: () => app.getVersion?.() || 'development',
  isPackaged: () => app.isPackaged,
  isOnline: () => electronNet?.isOnline(),
  abortDiagnostics: () => {
    speedTestController?.abort();
    googleRegionController?.abort();
  },
  saveState: () => saveState(),
  subscriptions: () => subscriptions(),
  servers: () => servers(),
  storeSubscriptions: value => storeSubscriptions(value),
  publicState: () => publicState(),
  pushState: () => pushState(),
  log: (...args) => log(...args),
  journalActivity,
  connectionNotices
});

const installedService = process.platform === 'win32' && app.isPackaged
  && require('node:fs').existsSync(path.join(process.resourcesPath, 'bin', 'service-install.json'))
  ? require(path.join(process.resourcesPath, 'bin', 'service-install.json')) : undefined;
const integratedService = !installedService && process.platform === 'win32' && app.isPackaged
  ? readIntegratedService() : undefined;
const serviceMode = process.platform === 'win32' && (installedService || integratedService || process.argv.includes('--windows-service'));
const serviceSession = serviceMode ? createDesktopServiceSession(createServiceClient(
  app.isPackaged ? path.join(process.resourcesPath, 'bin', 'TempleTunnelService.exe')
    : path.join(__dirname, '..', 'artifacts', 'windows-service', 'TempleTunnelService.exe'),
  installedService?.name || integratedService?.name || process.argv.find(argument => argument.startsWith('--windows-service-name='))?.split('=')[1]
), { getState: () => state, getServers: () => servers(), pushState: () => pushState(), notify: showConnectionNotice }) : undefined;
let serviceStatusTimer;
let tray;
let localPowerAttempt;

function scheduleServiceRefresh() {
  clearTimeout(serviceStatusTimer);
  const interval = ['connecting', 'reconnecting', 'disconnecting'].includes(state.status) ? 250 : 2500;
  const timer = setTimeout(async () => {
    await serviceSession.refresh();
    if (serviceStatusTimer === timer) scheduleServiceRefresh();
  }, interval);
  serviceStatusTimer = timer;
  timer.unref?.();
}

async function setLocalTunnelEnabled(enabled) {
  if (!enabled) {
    const attempt = localPowerAttempt;
    localPowerAttempt = undefined;
    if (attempt || tunnel.isTunnelActive()) {
      log('Отключение VPN запрошено кнопкой приложения.', 'disconnect');
      await tunnel.manualDisconnect();
      await attempt?.done;
    }
    return;
  }
  if (localPowerAttempt || tunnel.isTunnelActive()) return;
  const attempt = {};
  localPowerAttempt = attempt;
  state.status = 'connecting';
  state.error = '';
  const connect = state.connectionStrategy === 'manual' ? tunnel.startManualConnection : tunnel.startTunnel;
  attempt.done = connect().catch(error => {
    if (localPowerAttempt === attempt && state.status !== 'error') {
      state.status = 'error';
      state.error = error.message;
    }
  }).finally(() => {
    if (localPowerAttempt !== attempt) return;
    localPowerAttempt = undefined;
    pushState();
  });
  pushState();
}

function readIntegratedService() {
  const fs = require('node:fs');
  try {
    const manifest = require(path.join(process.resourcesPath, 'bin', 'integrated-service-install.json'));
    const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles;
    if (!programFiles || manifest.runtimeDirectory !== 'Temple Tunnel Service Runtime'
      || manifest.name !== 'TempleTunnelService-64d1a2e8b917') return undefined;
    const marker = path.join(programFiles, manifest.runtimeDirectory, 'service-enabled');
    const selection = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (selection.service !== manifest.name || !/^S-1-5-21-(?:\d+-){3}\d+$/.test(selection.owner)) return undefined;
    const helper = path.join(process.resourcesPath, 'bin', 'TempleTunnelService.exe');
    const sid = execFileSync(helper, ['current-user-sid'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    return sid === selection.owner ? manifest : undefined;
  } catch { return undefined; }
}

function requirePackagedUpdateMode() {
  if (serviceSession && !installedService && !integratedService) throw new Error('Для обновления службы запустите установленный Temple Tunnel.');
}

function editTunnelConfiguration(handler, allowProcessPicker = false) {
  return async (event, ...args) => {
    if (!serviceSession) return handler(event, ...args);
    if (event.sender !== mainWindow?.webContents
      && !(allowProcessPicker && event.sender === processPickerWindow?.webContents)) return publicState();
    return applyServiceConfiguration(() => handler(event, ...args));
  };
}

async function applyServiceConfiguration(action, background = false) {
  let original;
  try {
    await serviceSession.editConfiguration(() => {
      original = structuredClone(state);
      return action();
    }, background);
  } catch (error) {
    if (original && !settingsReadOnly) {
      const { status, error: stateError, warning, logs } = state;
      state = { ...original, status, error: stateError, warning, logs };
      subscriptionCache = undefined;
      tunnel.useState(state);
      await saveState().catch(() => { state.warning = 'Не удалось сохранить прежние настройки на диске.'; });
      pushState();
    }
    throw error;
  }
  return publicState();
}

function isLocalTunnelActive() {
  return !serviceSession && tunnel.isTunnelActive();
}

function isSelectableServer(server) {
  return serviceSession ? isServiceServerSupported(server) : isSupportedTransport(server.transport);
}

async function readJournalActivity(filter, minutes) {
  return serviceSession ? serviceSession.journal(filter, minutes) : journalActivity.snapshot(filter, minutes);
}

function dataFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function runtimeDir() {
  return path.join(app.getPath('userData'), 'runtime');
}

function probeForDesktop(server, options) {
  return serviceSession ? serviceSession.probe(server, options) : probeServer(server, corePath(), xrayPath(), options);
}

function encrypt(value) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows не предоставила защищённое хранилище ключей.');
  return safeStorage.encryptString(JSON.stringify(value)).toString('base64');
}

function decrypt(payload, fallback) {
  if (!payload) return fallback;
  try {
    return JSON.parse(safeStorage.decryptString(Buffer.from(payload, 'base64')));
  } catch {
    throw new Error('Не удалось расшифровать сохранённые настройки. Исходный файл не изменён.');
  }
}

let settingsStore;
let settingsReadOnly = false;
let settingsBackupAvailable = false;
let favoriteSaveQueue = Promise.resolve();
function validateStoredSettings(contents) {
  const stored = JSON.parse(contents);
  if (!stored || Array.isArray(stored) || typeof stored !== 'object') throw new Error('Некорректный формат настроек.');
  if (stored.routingEncrypted) normalizeRouting(decrypt(stored.routingEncrypted, {}));
  if (stored.connectionMemoryEncrypted) decrypt(stored.connectionMemoryEncrypted, {});
  if (stored.subscriptionsEncrypted && !Array.isArray(decrypt(stored.subscriptionsEncrypted, [])))
    throw new Error('Список подписок повреждён.');
  if (stored.subscriptionEncrypted) decrypt(stored.subscriptionEncrypted, '');
  if (stored.serversEncrypted && !Array.isArray(decrypt(stored.serversEncrypted, [])))
    throw new Error('Список серверов повреждён.');
  return stored;
}

async function loadState() {
  const defaults = state;
  settingsStore ||= createSettingsStore(dataFile());
  try {
    const contents = await settingsStore.read();
    if (contents === null) return;
    const stored = validateStoredSettings(contents);
    state = { ...state, ...stored, status: 'disconnected', error: '', warning: '', logs: [] };
    tunnel.useState(state);
    state.customRouting = normalizeRouting(decrypt(stored.routingEncrypted, {}));
    state.dnsPreset = normalizeDns(stored.dnsPreset || 'legacy');
    state.killSwitch = normalizeKillSwitch(stored.killSwitch || 'off');
    state.ipv6Policy = normalizeIpv6(stored.ipv6Policy || 'block');
    state.dnsPolicy = normalizeDnsPolicy(stored.dnsPolicy);
    if (!['auto', 'manual'].includes(state.connectionStrategy)) state.connectionStrategy = 'auto';
    tunnel.loadHistory(decrypt(stored.connectionMemoryEncrypted, {}) || {});
    subscriptionCache = undefined;
    let migrated = false;
    if (!Array.isArray(stored.selectedApplications) && Array.isArray(stored.applications)) {
      state.selectedApplications = stored.applications;
      migrated = true;
    }
    if (!Array.isArray(state.selectedApplications)) state.selectedApplications = [];
    if (!Array.isArray(state.bypassApplications)) state.bypassApplications = [];
    const selectedApplications = normalizeApplicationList(state.selectedApplications);
    const bypassApplications = normalizeApplicationList(state.bypassApplications);
    if (selectedApplications.length !== state.selectedApplications.length) migrated = true;
    if (bypassApplications.length !== state.bypassApplications.length) migrated = true;
    state.selectedApplications = selectedApplications;
    state.bypassApplications = bypassApplications;
    if (!['full', 'selected', 'bypass'].includes(state.mode)) {
      state.mode = DEFAULT_TUNNEL_MODE;
      migrated = true;
    }

    if (!state.subscriptionsEncrypted && state.subscriptionEncrypted) {
      const source = decrypt(state.subscriptionEncrypted, '');
      const legacyServers = decrypt(state.serversEncrypted, []);
      if (source && Array.isArray(legacyServers) && legacyServers.length) {
        const id = crypto.randomUUID();
        state.subscriptionsEncrypted = encrypt([{
          id,
          name: 'Основная подписка',
          source,
          servers: legacyServers,
          selectedServerId: state.selectedServerId
        }]);
        state.activeSubscriptionId = id;
        state.subscriptionEncrypted = '';
        state.serversEncrypted = '';
        migrated = true;
      }
    }

    const savedSubscriptions = subscriptions();
    const active = savedSubscriptions.find((item) => item.id === state.activeSubscriptionId) || savedSubscriptions[0];
    if (active && active.id !== state.activeSubscriptionId) {
      state.activeSubscriptionId = active.id;
      state.selectedServerId = active.selectedServerId || chooseServerId(active.servers, '');
      migrated = true;
    }
    settingsStore.accept(contents);
    if (state.killSwitch !== 'off' && [state.selectedApplications, state.bypassApplications]
      .some(list => list.some(item => !item.path))) {
      try {
        const running = await listRunningProcesses();
        for (const list of [state.selectedApplications, state.bypassApplications]) {
          migrated = await upgradeRunningApplicationPaths(list, running,
            (pid, name) => resolveRunningProcessPath(pid, name, executeFile)) || migrated;
        }
      } catch { /* An unavailable process list must not make saved settings unreadable. */ }
    }
    if (migrated) await saveState();
  } catch (error) {
    state = { ...defaults, status: 'disconnected', error: '',
      warning: 'Не удалось открыть сохранённые настройки. Исходный файл сохранён; изменение настроек заблокировано. Восстановите резервную копию, если она доступна.',
      logs: [] };
    tunnel.useState(state);
    subscriptionCache = undefined;
    settingsReadOnly = true;
    settingsBackupAvailable = await settingsStore.hasValidBackup(validateStoredSettings);
    console.error('Failed to load settings:', error.message);
  }
}

function saveState() {
  if (settingsReadOnly) throw new Error('Сохранение заблокировано: настройки не удалось прочитать. Восстановите резервную копию.');
  const persisted = {
    killSwitch: state.killSwitch, ipv6Policy: state.ipv6Policy, dnsPolicy: state.dnsPolicy,
    routingEncrypted: encrypt(state.customRouting),
    dnsPreset: state.dnsPreset,
    connectionStrategy: state.connectionStrategy,
    connectionMemoryEncrypted: encrypt(tunnel.history()),
    subscriptionEncrypted: state.subscriptionEncrypted,
    serversEncrypted: state.serversEncrypted,
    subscriptionsEncrypted: state.subscriptionsEncrypted,
    activeSubscriptionId: state.activeSubscriptionId,
    selectedServerId: state.selectedServerId,
    selectedApplications: state.selectedApplications,
    bypassApplications: state.bypassApplications,
    mode: state.mode,
    russianSitesViaVpn: state.russianSitesViaVpn !== false
  };
  const contents = JSON.stringify(persisted, null, 2);
  settingsStore ||= createSettingsStore(dataFile());
  const pending = saveQueue.catch(() => {}).then(() => settingsStore.save(contents));
  saveQueue = pending;
  return pending;
}

function subscriptions() {
  if (subscriptionCache) return subscriptionCache;
  const stored = decrypt(state.subscriptionsEncrypted, []);
  if (!Array.isArray(stored)) throw new Error('Список подписок повреждён.');
  for (const subscription of stored) {
    if (Array.isArray(subscription?.servers)) {
      subscription.servers = subscription.servers.filter(server => !isVlessPlaceholder(server?.uuid));
    }
  }
  subscriptionCache = stored;
  return subscriptionCache;
}

function activeSubscription() {
  const saved = subscriptions();
  return saved.find((item) => item.id === state.activeSubscriptionId) || saved[0];
}

function servers() {
  const active = activeSubscription();
  if (active) return Array.isArray(active.servers) ? active.servers : [];
  return decrypt(state.serversEncrypted, []).filter(server => !isVlessPlaceholder(server?.uuid));
}

function subscriptionUrl() {
  return activeSubscription()?.source || decrypt(state.subscriptionEncrypted, '');
}

function chooseServerId(availableServers, preferredId) {
  if (!Array.isArray(availableServers) || !availableServers.length) return '';
  const preferred = availableServers.find((item) => item.id === preferredId && isSelectableServer(item));
  const compatible = availableServers.find(isSelectableServer);
  return (preferred || compatible || availableServers[0]).id;
}

function applicationProcessName(application) {
  return String(application?.processName || path.basename(application?.path || '')).trim();
}

function applicationIdentity(application) {
  return String(application?.path || applicationProcessName(application)).trim().toLowerCase();
}

function normalizeApplicationList(applications) {
  const normalized = [];
  const known = new Set();
  for (const application of applications) {
    const processName = applicationProcessName(application);
    const identity = applicationIdentity(application);
    if (!identity || known.has(identity)) continue;
    known.add(identity);
    normalized.push({
      name: String(application.name || path.basename(processName, '.exe')).slice(0, 100),
      processName,
      path: application.path ? String(application.path) : '',
      custom: Boolean(application.custom)
    });
  }
  return normalized;
}

async function activateCoreUpdate(generation) {
  const disconnectId = tunnel.manualDisconnectId();
  await checkCoreUpdate(generation);
  const running = tunnel.isTunnelActive();
  await tunnel.stopTunnel({ immediate: true });
  updatedCores = await signedUpdates.activate(generation);
  if (tunnel.manualDisconnectId() !== disconnectId) {
    return 'Подписанные ядра установлены. Подключение остановлено пользователем.';
  }
  if (!running) {
    if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard();
    return 'Подписанные ядра установлены. Предыдущая версия сохранена для отката.';
  }

  const reconnectOperationId = tunnel.tunnelOperationId() + 1;
  try { await tunnel.startTunnel(); }
  catch { /* Connection status is checked below before retaining the update. */ }
  if (tunnel.manualDisconnectId() !== disconnectId || tunnel.tunnelOperationId() !== reconnectOperationId) {
    return 'Подписанные ядра установлены. Подключение остановлено пользователем.';
  }
  if (state.status === 'connected') {
    return 'Подписанные ядра установлены. Предыдущая версия сохранена для отката.';
  }

  await tunnel.stopTunnel({ immediate: true });
  updatedCores = await signedUpdates.rollbackCores();
  const rollbackOperationId = tunnel.tunnelOperationId() + 1;
  try { await tunnel.startTunnel(); }
  catch { /* The restored core result is reported through the connection state. */ }
  if (tunnel.tunnelOperationId() !== rollbackOperationId) {
    return 'Новые ядра не прошли проверку. Предыдущая версия восстановлена; VPN остановлен пользователем.';
  }
  return 'Соединение на новых ядрах не подтверждено. Восстановлена предыдущая версия.';
}

async function listRunningProcesses() {
  if (process.platform !== 'win32') return [];
  const { stdout } = await executeFile('tasklist.exe', ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 });
  const rows = [];
  const seen = new Set();
  for (const line of String(stdout).split(/\r?\n/)) {
    const match = line.match(/^"([^"]+)"\s*,\s*"(\d+)"/);
    if (!match) continue;
    const processName = match[1].trim();
    const identity = processName.toLowerCase();
    if (!identity || seen.has(identity) || !/^[^\\/:*?"<>|]+\.exe$/i.test(processName)) continue;
    seen.add(identity);
    rows.push({ name: path.basename(processName, '.exe'), processName, pid: Number(match[2]) });
  }
  return rows.sort((a, b) => a.processName.localeCompare(b.processName));
}

function storeSubscriptions(saved) {
  subscriptionCache = saved;
  state.subscriptionsEncrypted = encrypt(saved);
}

async function setServerFavorite(subscriptionId, serverId, favorite) {
  const active = activeSubscription();
  if (!active || active.id !== subscriptionId || !servers().some(server => server.id === serverId)) {
    throw new Error('Сервер не найден в активной подписке.');
  }
  if (typeof favorite !== 'boolean') throw new Error('Некорректное значение избранного.');
  if (settingsReadOnly) throw new Error('Восстановите настройки, чтобы изменить избранное.');
  const previous = active.favoriteServerIds;
  const favorites = new Set(Array.isArray(previous) ? previous : []);
  if (favorites.has(serverId) === favorite) return publicState();
  if (favorite) favorites.add(serverId); else favorites.delete(serverId);
  active.favoriteServerIds = [...favorites];
  try {
    storeSubscriptions(subscriptions());
    await saveState();
  } catch (error) {
    if (subscriptions().includes(active)) {
      active.favoriteServerIds = previous;
      storeSubscriptions(subscriptions());
      pushState();
    }
    throw error;
  }
  pushState();
  return publicState();
}

function publicState() {
  const activeApplications = state.mode === 'bypass' ? state.bypassApplications : state.selectedApplications;
  const savedSubscriptions = subscriptions();
  const active = savedSubscriptions.find((item) => item.id === state.activeSubscriptionId) || savedSubscriptions[0];
  const favorites = new Set(Array.isArray(active?.favoriteServerIds) ? active.favoriteServerIds : []);
  return {
    version: app.getVersion(),
    subscriptionConfigured: savedSubscriptions.length > 0 || Boolean(state.subscriptionEncrypted),
    subscriptions: savedSubscriptions.map((item) => ({
      id: item.id,
      name: item.name,
      hidden: Boolean(item.hidden),
      metadata: item.metadata || {},
      importReport: item.importReport || {},
      updatedAt: item.updatedAt || null,
      serverCount: Array.isArray(item.servers) ? item.servers.length : 0,
      active: item.id === active?.id
    })),
    activeSubscriptionId: active?.id || '',
    servers: servers().map(server => {
      const { id, name, host, port, transport, security } = server;
      const latency = (serviceSession || tunnel).latencyFor(id) || { status: 'pending', ms: null, kind: 'endpoint' };
      return {
        id, name, host, port, transport, security,
        favorite: favorites.has(id),
        supported: isSelectableServer(server),
        latencyStatus: latency.status,
        latencyMs: latency.ms,
        latencyKind: latency.kind,
        latencyCheckedAt: latency.checkedAt || null
      };
    }),
    selectedServerId: state.selectedServerId,
    applications: activeApplications,
    connectionStrategy: state.connectionStrategy,
    customRouting: state.customRouting,
    dnsPreset: state.dnsPreset,
    suggestedApplications: SUGGESTED_APPLICATIONS,
    killSwitch: state.killSwitch, guardActive: (serviceSession || tunnel).guardActive(), guardKnown: (serviceSession || tunnel).guardKnown(),
    ipv6Policy: state.ipv6Policy, dnsPolicy: state.dnsPolicy,
    mode: state.mode,
    russianSitesViaVpn: state.russianSitesViaVpn !== false,
    status: localPowerAttempt && state.status === 'disconnected' ? 'connecting' : state.status,
    error: state.error,
    warning: serviceSession?.warning() || state.warning,
    canReleaseServiceGuard: serviceSession?.canReleaseGuard() || false,
    storageReadOnly: settingsReadOnly,
    storageBackupAvailable: settingsBackupAvailable,
    recovering: (serviceSession || tunnel).recovering(),
    retryAt: (serviceSession || tunnel).retryAt(),
    serviceMode: Boolean(serviceSession),
    canStartService: serviceSession?.canStartService() || false,
    logs: state.logs.slice(-RECENT_LOG_LIMIT).map(formatLogEntry)
  };
}

function pushState() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state:changed', publicState());
}

function scheduleLogPush() {
  if (logPushTimer) return;
  logPushTimer = setTimeout(() => {
    logPushTimer = undefined;
    pushState();
  }, 100);
  logPushTimer.unref?.();
}

function formatLogEntry({ time, message }) {
  return `${new Date(time).toLocaleTimeString('ru-RU')}  ${message}`;
}

function log(message, vpnEvent) {
  const clean = sanitizeLog(message);
  if (!clean) return;
  if (vpnEvent) journalActivity.recordVpn(vpnEvent);
  fileLog?.write(clean);
  state.logs.push({ time: new Date().toISOString(), message: clean });
  if (state.logs.length > 300) state.logs.splice(0, state.logs.length - 300);
  scheduleLogPush();
}

async function saveJournalText({ title, defaultPath, readText }) {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title, defaultPath, filters: [{ name: 'Текстовый журнал', extensions: ['txt'] }]
  });
  if (canceled || !filePath) return false;
  await fsp.writeFile(filePath, await readText(), { encoding: 'utf8', mode: 0o600 });
  shell.showItemInFolder(filePath);
  return true;
}

function corePath() {
  if (updatedCores) return path.join(updatedCores.directory,'sing-box.exe');
  const base = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'vendor', 'sing-box');
  return path.join(base, app.isPackaged ? 'bin' : '', 'sing-box.exe');
}

function xrayPath() {
  if (updatedCores) return path.join(updatedCores.directory,'xray.exe');
  const base = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'vendor');
  return path.join(base, app.isPackaged ? 'bin' : '', 'xray', 'xray.exe');
}

function rulesPath() {
  if (cachedRulePaths) return cachedRulePaths;
  const base = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, '..', 'vendor', 'sing-box');
  return {
    geoipRu: path.join(base, 'rules', 'geoip-ru.srs'),
    geositeRu: path.join(base, 'rules', 'geosite-category-ru.srs')
  };
}

async function refreshRussianRules() {
  const root = path.join(app.getPath('userData'), 'rule-cache');
  const validate = file => validateRule(corePath(), file);
  cachedRulePaths = await loadCachedRules(root, validate);
  try {
    cachedRulePaths = await updateRules(root, validate);
    log('Российские списки доменов и IP проверены и обновлены.' + (tunnel.isTunnelActive() ? ' Применятся при следующем подключении.' : ''));
  } catch {
    log('Российские списки не обновлены: используются последние сохранённые или встроенные файлы.');
  }
}

async function updateTunnelSettings(update) {
  const disconnectId = tunnel.manualDisconnectId();
  // Validate all new fields before mutating any preferences.
  const customRouting = update.customRouting === undefined ? undefined : normalizeRouting(update.customRouting);
  const dnsPreset = update.dnsPreset === undefined ? undefined : normalizeDns(update.dnsPreset);
  const requestedKillSwitch = update.killSwitch === undefined ? undefined : normalizeKillSwitch(update.killSwitch);
  const ipv6Policy = update.ipv6Policy === undefined ? state.ipv6Policy : normalizeIpv6(update.ipv6Policy);
  const dnsPolicy = update.dnsPolicy === undefined ? state.dnsPolicy : normalizeDnsPolicy(update.dnsPolicy);
  const requestedServerId = update.selectedServerId;
  let switchTrace;
  if (typeof requestedServerId === 'string') {
    const selected = servers().find(item => item.id === requestedServerId);
    if (!selected) throw new Error('Выбранный сервер не найден. Обновите подписку.');
    if (!isSupportedTransport(selected.transport)) {
      throw new Error(`${String(selected.transport).toUpperCase()} пока не поддерживается встроенным VPN-движком. Выберите сервер TCP/REALITY из списка.`);
    }
    if (requestedServerId !== state.selectedServerId && isLocalTunnelActive()) {
      switchTrace = tunnel.beginServerSwitch('вручную');
      switchTrace('Сервер выбран', `${tunnel.journalProfileLabel(selected.id, selected.transport)} | ${tunnel.switchNetworkState()}`);
    }
    if (tunnel.manualStopSince(disconnectId)) return publicState();
  }
  const killSwitch = requestedKillSwitch ?? state.killSwitch;
  if (killSwitch !== 'off') tunnel.validateGuardSettings({ ...state, ...update, customRouting: customRouting || state.customRouting });
  const tunnelRunning = isLocalTunnelActive();
  let routingChanged = false;
  let preferenceChanged = false;
  if (killSwitch !== state.killSwitch || (killSwitch === 'off' && tunnel.guardActive())) {
    if (!serviceSession) await tunnel.applyGuardSettings({ ...state, ...update, killSwitch, customRouting: customRouting || state.customRouting }, tunnelRunning);
    state.killSwitch = killSwitch; routingChanged = true;
  }
  if (ipv6Policy !== state.ipv6Policy) { state.ipv6Policy = ipv6Policy; routingChanged = true; }
  if (dnsPolicy !== state.dnsPolicy) { state.dnsPolicy = dnsPolicy; routingChanged = true; }
  if (customRouting && JSON.stringify(customRouting) !== JSON.stringify(state.customRouting)) {
    state.customRouting = customRouting; routingChanged = true;
  }
  if (dnsPreset !== undefined && dnsPreset !== state.dnsPreset) {
    state.dnsPreset = dnsPreset; routingChanged = true;
  }
  if (['auto', 'manual'].includes(update.connectionStrategy) && update.connectionStrategy !== state.connectionStrategy) {
    state.connectionStrategy = update.connectionStrategy;
    preferenceChanged = true;
    // A healthy tunnel stays in place when only the selection policy changes.
    routingChanged ||= ['connecting', 'reconnecting'].includes(state.status);
  }
  if (typeof update.russianSitesViaVpn === 'boolean' && update.russianSitesViaVpn !== state.russianSitesViaVpn) {
    state.russianSitesViaVpn = update.russianSitesViaVpn;
    routingChanged ||= state.mode === 'full';
  }
  if (['full', 'selected', 'bypass'].includes(update.mode) && update.mode !== state.mode) {
    state.mode = update.mode;
    routingChanged = true;
  }
  if (typeof requestedServerId === 'string') {
    if (state.connectionStrategy !== 'manual') {
      state.connectionStrategy = 'manual';
      preferenceChanged = true;
      routingChanged ||= ['connecting', 'reconnecting'].includes(state.status);
    }
    if (state.selectedServerId !== requestedServerId) {
      state.selectedServerId = requestedServerId;
      const saved = subscriptions();
      const active = saved.find((item) => item.id === state.activeSubscriptionId);
      if (active) {
        active.selectedServerId = requestedServerId;
        storeSubscriptions(saved);
      }
      routingChanged = true;
    }
  }
  if (!routingChanged && !preferenceChanged) return publicState();
  await saveState();
  if (serviceSession) { pushState(); return publicState(); }
  if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
  if (tunnelRunning && routingChanged) {
    if (switchTrace) await tunnel.startManualConnection({ switchTrace });
    else await tunnel.startTunnel();
  }
  else {
    if (!tunnelRunning && state.killSwitch === 'always') await tunnel.armGuard();
    else if (!tunnelRunning && routingChanged && state.killSwitch === 'session' && tunnel.guardActive()) await tunnel.armGuard();
    tunnel.scheduleReserveCheck(); pushState();
  }
  return publicState();
}

async function addSubscription({ name, source }) {
  const cleanSource = String(source || '').trim();
  if (!cleanSource) throw new Error('Введите ссылку подписки или VLESS-ключ.');
  const downloaded = await downloadSubscription(cleanSource);
  const disconnectId = tunnel.manualDisconnectId();
  const saved = subscriptions();
  const id = crypto.randomUUID();
  const cleanName = String(name || '').trim().slice(0, 80) || `Подписка ${saved.length + 1}`;
  const selectedServerId = chooseServerId(downloaded, '');
  const tunnelRunning = isLocalTunnelActive();

  saved.push({ id, name: cleanName, source: cleanSource, servers: downloaded, selectedServerId,
    metadata: downloaded.metadata || {}, importReport: downloaded.importReport || {}, updatedAt: Date.now() });
  storeSubscriptions(saved);
  state.activeSubscriptionId = id;
  state.selectedServerId = selectedServerId;
  state.subscriptionEncrypted = '';
  state.serversEncrypted = '';
  (serviceSession || tunnel).resetLatencies();
  await saveState();
  if (tunnelRunning && !tunnel.manualStopSince(disconnectId)) await tunnel.startTunnel();
  else pushState();
  return publicState();
}

async function updateSubscription({ id, name, source }) {
  const saved = subscriptions();
  const stored = saved.find((item) => item.id === String(id || ''));
  if (!stored) throw new Error('Подписка не найдена.');

  const cleanName = String(name || '').trim().slice(0, 80) || stored.name;
  const cleanSource = String(source || '').trim();
  const sourceChanged = Boolean(cleanSource && cleanSource !== stored.source);
  const nameChanged = cleanName !== stored.name;
  if (!nameChanged && !sourceChanged) return publicState();
  let downloaded;
  if (sourceChanged) downloaded = await downloadSubscription(cleanSource);
  const disconnectId = tunnel.manualDisconnectId();

  const active = stored.id === state.activeSubscriptionId;
  const tunnelRunning = isLocalTunnelActive();
  stored.name = cleanName;
  if (sourceChanged) {
    stored.source = cleanSource;
    stored.servers = downloaded;
    stored.metadata = downloaded.metadata || {};
    stored.importReport = downloaded.importReport || {};
    stored.updatedAt = Date.now();
    stored.selectedServerId = chooseServerId(downloaded, stored.selectedServerId);
  }
  storeSubscriptions(saved);
  if (active && sourceChanged) {
    state.selectedServerId = stored.selectedServerId;
    (serviceSession || tunnel).resetLatencies();
  }
  await saveState();
  if (active && sourceChanged && tunnelRunning && !tunnel.manualStopSince(disconnectId)) await tunnel.startTunnel();
  else pushState();
  return publicState();
}

async function deleteSubscription(id) {
  const saved = subscriptions();
  const index = saved.findIndex((item) => item.id === String(id || ''));
  if (index < 0) throw new Error('Подписка не найдена.');
  const removed = saved[index];
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Удалить подписку?',
    message: `Удалить «${removed.name}»?`,
    detail: 'Ссылка, ключ и сохранённый список серверов этой подписки будут удалены.',
    buttons: ['Удалить', 'Отмена'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  });
  if (confirmation.response !== 0) return publicState();
  const disconnectId = tunnel.manualDisconnectId();

  const wasActive = removed.id === state.activeSubscriptionId;
  const tunnelRunning = isLocalTunnelActive();
  saved.splice(index, 1);
  storeSubscriptions(saved);
  if (wasActive) {
    const next = saved.find(item => !item.hidden) || saved[0];
    state.activeSubscriptionId = next?.id || '';
    state.selectedServerId = next ? chooseServerId(next.servers, next.selectedServerId) : '';
    if (next) { next.selectedServerId = state.selectedServerId; next.hidden = false; }
    (serviceSession || tunnel).resetLatencies();
    storeSubscriptions(saved);
  }
  await saveState();
  if (wasActive && !tunnel.manualStopSince(disconnectId)) {
    if (!saved.length && !serviceSession) await tunnel.manualDisconnect();
    else if (tunnelRunning) await tunnel.startTunnel();
    else if (serviceSession) pushState();
  } else pushState();
  return publicState();
}

async function selectSubscription(id) {
  const disconnectId = tunnel.manualDisconnectId();
  const saved = subscriptions();
  const selectedSubscription = saved.find((item) => item.id === id);
  if (!selectedSubscription) throw new Error('Подписка не найдена.');
  if (selectedSubscription.id === state.activeSubscriptionId) return publicState();

  const tunnelRunning = isLocalTunnelActive();
  selectedSubscription.selectedServerId = chooseServerId(
    selectedSubscription.servers,
    selectedSubscription.selectedServerId
  );
  selectedSubscription.hidden = false;
  storeSubscriptions(saved);
  state.activeSubscriptionId = selectedSubscription.id;
  state.selectedServerId = selectedSubscription.selectedServerId;
  (serviceSession || tunnel).resetLatencies();
  await saveState();
  if (tunnelRunning && !tunnel.manualStopSince(disconnectId)) await tunnel.startTunnel();
  else pushState();
  return publicState();
}

async function refreshSubscription({ automatic = false } = {}) {
  if (subscriptionUpdateInFlight) return publicState();
  subscriptionUpdateInFlight = true;
  try {
  const active = activeSubscription();
  const url = active?.source || subscriptionUrl();
  if (!active || !url) throw new Error('Сначала добавьте подписку.');
  const operationId = tunnel.tunnelOperationId();
  const disconnectId = tunnel.manualDisconnectId();
  const downloaded = await downloadSubscription(url);
  const saved = subscriptions();
  const storedActive = saved.find((item) => item.id === active.id);
  if (!storedActive || storedActive.source !== url || state.activeSubscriptionId !== active.id
      || operationId !== tunnel.tunnelOperationId()) return publicState();
  const tunnelRunning = isLocalTunnelActive();
  if (automatic && (tunnelRunning || (serviceSession && state.status === 'connected'))) {
    const previous = storedActive.servers.find(item => item.id === state.selectedServerId);
    const replacement = downloaded.find(item => item.id === state.selectedServerId);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(replacement)) {
      storedActive.metadata = downloaded.metadata || {};
      storedActive.updatedAt = Date.now();
      storeSubscriptions(saved); await saveState(); pushState();
      log('Обновление подписки отложено: параметры работающего сервера изменились.');
      return publicState();
    }
  }
  storedActive.metadata = downloaded.metadata || {};
  storedActive.updatedAt = Date.now();
  if (JSON.stringify(storedActive.servers) === JSON.stringify(downloaded)) {
    storeSubscriptions(saved); await saveState(); pushState();
    return publicState();
  }

  storedActive.servers = downloaded;
  storedActive.selectedServerId = chooseServerId(downloaded, storedActive.selectedServerId);
  storeSubscriptions(saved);
  state.selectedServerId = storedActive.selectedServerId;
  (serviceSession || tunnel).resetLatencies();
  await saveState();
  if (tunnelRunning && !automatic && !tunnel.manualStopSince(disconnectId)) await tunnel.startTunnel();
  else pushState();
  if (automatic) log(`Список серверов автоматически обновлён: ${downloaded.length}.`);
  return publicState();
  } finally { subscriptionUpdateInFlight = false; }
}

async function autoRefreshSubscription() {
  if (!activeSubscription() || ['connecting', 'disconnecting', 'reconnecting'].includes(state.status)) return;
  try {
    const refresh = () => refreshSubscription({ automatic: true });
    if (serviceSession) await applyServiceConfiguration(refresh, true);
    else await refresh();
  }
  catch { log('Не удалось автоматически обновить подписку. Сохранён прежний список серверов.'); }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1160,
    height: 760,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0f1115',
    title: 'Temple Tunnel',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.on('minimize', () => { if (tray) mainWindow.hide(); });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function createServiceTray() {
  const icon = app.isPackaged ? path.join(process.resourcesPath, 'tray.ico')
    : path.join(__dirname, '..', 'build', 'icon.ico');
  tray = new Tray(icon);
  tray.setToolTip('Temple Tunnel');
  tray.on('click', showMainWindow);
  tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть Temple Tunnel', click: showMainWindow },
    { label: 'Остановить службу', enabled: serviceSession.canStopService(), click: async () => {
      try { await serviceSession.stopService(); }
      catch (error) { dialog.showErrorBox('Остановка службы Temple Tunnel', error.message); }
    } },
    { type: 'separator' },
    { label: 'Выйти из приложения', click: () => app.quit() }
  ])));
}

async function openProcessPicker() {
  if (processPickerWindow && !processPickerWindow.isDestroyed()) {
    processPickerWindow.focus();
    return;
  }
  const picker = new BrowserWindow({
    parent: mainWindow,
    modal: true,
    show: false,
    width: 650,
    height: 570,
    minWidth: 480,
    minHeight: 360,
    backgroundColor: '#171a20',
    title: 'Выбор запущенного процесса',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'process-picker-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  processPickerWindow = picker;
  picker.on('closed', () => { if (processPickerWindow === picker) processPickerWindow = undefined; });
  picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  picker.webContents.on('will-navigate', (event) => event.preventDefault());
  try {
    await picker.loadFile(path.join(__dirname, 'renderer', 'process-picker.html'));
    if (!picker.isDestroyed()) picker.show();
  } catch (error) {
    if (!picker.isDestroyed()) picker.close();
    throw error;
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
app.on('second-instance', showMainWindow);

function needsStandardModeElevation() {
  if (process.platform !== 'win32' || !app.isPackaged || serviceMode) return false;
  return require('node:fs').existsSync(path.join(process.resourcesPath, 'bin', 'integrated-service-install.json'));
}

async function elevateStandardModeIfNeeded() {
  if (!needsStandardModeElevation()) return false;
  const helper = path.join(process.resourcesPath, 'bin', 'TempleTunnelService.exe');
  const options = { encoding: 'utf8', windowsHide: true, timeout: 5000 };
  try {
    if (execFileSync(helper, ['is-elevated'], options).trim() === 'yes') return false;
    app.releaseSingleInstanceLock();
    await new Promise((resolve, reject) => {
      execFile(helper, ['launch-elevated-desktop'], { windowsHide: true, timeout: 120000 },
        error => error ? reject(error) : resolve());
    });
  } catch (error) {
    if (error.code !== 2) dialog.showErrorBox('Temple Tunnel', 'Не удалось запустить обычный режим с правами администратора.');
  }
  app.exit(0);
  return true;
}

app.whenReady().then(async () => {
  if (hasSingleInstanceLock && await elevateStandardModeIfNeeded()) return;
  if (!hasSingleInstanceLock) return;
  await loadState();
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption unavailable');
    fileLog = await createFileLog(path.join(app.getPath('userData'), 'logs'), {
    protect: value => safeStorage.encryptString(value),
    unprotect: value => safeStorage.decryptString(value),
    onError: () => {
      state.logs.push({ time: new Date().toISOString(), message: 'Не удалось сохранить журнал на диск.' });
      scheduleLogPush();
    }
  });
  } catch {
    log('Зашифрованный журнал недоступен. Запись на диск отключена.');
  }
  log(`Запуск Temple Tunnel ${app.getVersion()}; PID ${process.pid}.`);
  if (process.platform === 'win32') app.setAppUserModelId(installedService?.appId || 'local.templetunnel.app');
  const availableServers = servers();
  const normalizedServerId = chooseServerId(availableServers, state.selectedServerId);
  if (normalizedServerId !== state.selectedServerId) {
    state.selectedServerId = normalizedServerId;
    const saved = subscriptions();
    const active = saved.find((item) => item.id === state.activeSubscriptionId);
    if (active) {
      active.selectedServerId = normalizedServerId;
      storeSubscriptions(saved);
    }
    await saveState();
  }

  ipcMain.handle('state:get', () => publicState());
  ipcMain.handle('session:telemetry', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    return serviceSession ? serviceSession.telemetry() : tunnel.readSessionTelemetry();
  });
  ipcMain.handle('google-region:cancel', () => { googleRegionController?.abort(); });
  ipcMain.handle('google-region:start', async (event, serverIds, interactiveConsent = false) => {
    if (serviceSession && event.sender !== mainWindow?.webContents) return null;
    if (googleRegionController || speedTestController) throw new Error('Проверка уже выполняется.');
    if (Date.now() < googleRegionRetryAt) {
      return { status: 'rate-limited', retryAt: googleRegionRetryAt, results: [] };
    }
    const subscriptionId = state.activeSubscriptionId;
    const candidates = selectSpeedCandidates(servers(), serverIds, 'Отметьте серверы для проверки страны по Google.');
    interactiveConsent = interactiveConsent === true && candidates.length === 1;
    const controller = new AbortController();
    googleRegionController = controller;
    const abortIfStale = setInterval(() => {
      if (event.sender.isDestroyed() || state.activeSubscriptionId !== subscriptionId) controller.abort();
    }, 100);
    const send = value => { if (!event.sender.isDestroyed()) event.sender.send('google-region:progress', value); };
    const results = [];
    let consecutiveChallenges = 0;
    try {
      const upstream = serviceSession ? {} : await detectWindowsDirectDns();
      for (const [index, server] of candidates.entries()) {
        if (index) await delay(1500, undefined, { signal: controller.signal }).catch(() => {});
        if (controller.signal.aborted) break;
        const context = { subscriptionId, serverId: server.id, index: index + 1, total: candidates.length };
        send({ ...context, status: 'checking' });
        const probe = await probeForDesktop(server, {
          signal: controller.signal, upstreamInterface: upstream.interfaceName,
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
  ipcMain.handle('speed:cancel', () => { speedTestController?.abort(); });
  ipcMain.handle('speed:start', async (event, mode, serverIds) => {
    if (serviceSession && event.sender !== mainWindow?.webContents) return null;
    if (Date.now() < speedRetryAt) throw new Error(`Тестовый сервер ограничил проверки. Повторите через ${Math.ceil((speedRetryAt - Date.now()) / 1000)} с.`);
    if (speedTestController || googleRegionController) throw new Error('Проверка уже выполняется.');
    const subscriptionId = state.activeSubscriptionId;
    const candidates = selectSpeedCandidates(servers(), serverIds);
    if (!candidates.length) throw new Error('В активной подписке нет серверов для проверки.');
    const controller = new AbortController();
    speedTestController = controller;
    const monitor = setInterval(() => {
      if (event.sender.isDestroyed() || state.activeSubscriptionId !== subscriptionId) controller.abort();
    }, 100);
    try {
      const results = [];
      const upstream = serviceSession ? {} : await detectWindowsDirectDns();
      const send = value => { if (!event.sender.isDestroyed()) event.sender.send('speed:progress', value); };
      for (const [index, server] of candidates.entries()) {
        if (controller.signal.aborted) break;
        const context = { subscriptionId, serverId: server.id, serverName: server.name, index: index + 1, total: candidates.length };
        send({ ...context, phase: 'warming' });
        const probe = await probeForDesktop(server, {
          signal: controller.signal, upstreamInterface: upstream.interfaceName, timeoutMs: mode === 'full' ? 85000 : 30000,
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
  ipcMain.handle('storage:restore-backup', editTunnelConfiguration(async () => {
    if (!settingsReadOnly || !settingsBackupAvailable) throw new Error('Доступной резервной копии настроек нет.');
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: 'Восстановить настройки?',
      message: 'Восстановить последнюю резервную копию настроек?',
      detail: 'Текущий нечитаемый файл будет сохранён отдельно. Более новые изменения после резервной копии могут отсутствовать.',
      buttons: ['Восстановить', 'Отмена'], defaultId: 1, cancelId: 1, noLink: true
    });
    if (confirmation.response !== 0) return publicState();
    await settingsStore.restore(validateStoredSettings);
    settingsReadOnly = false;
    settingsBackupAvailable = false;
    await loadState();
    if (settingsReadOnly) throw new Error('Восстановленная копия не прошла повторную проверку.');
    state.warning = 'Настройки восстановлены из резервной копии. Проверьте подписки и выбранный сервер.';
    pushState();
    return publicState();
  }));
  ipcMain.handle('subscription:set', editTunnelConfiguration((_event, input) => (
    addSubscription(typeof input === 'string' ? { source: input } : (input || {}))
  )));
  ipcMain.handle('subscription:update', editTunnelConfiguration((_event, input) => updateSubscription(input || {})));
  ipcMain.handle('subscription:delete', editTunnelConfiguration((_event, id) => deleteSubscription(String(id || ''))));
  ipcMain.handle('subscription:select', editTunnelConfiguration((_event, id) => selectSubscription(String(id || ''))));
  ipcMain.handle('subscription:refresh', editTunnelConfiguration(() => refreshSubscription()));
  ipcMain.handle('servers:set-favorite', (_event, subscriptionId, serverId, favorite) => {
    const pending = favoriteSaveQueue.catch(() => {}).then(() => setServerFavorite(subscriptionId, serverId, favorite));
    favoriteSaveQueue = pending;
    return pending;
  });
  ipcMain.handle('update:check', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    requirePackagedUpdateMode();
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
      const offer = await signedUpdates.checkOnline(releaseChannel);
      if (offer.status === 'unpublished') return 'В канале обновлений пока нет подписанного релиза.';
      if (offer.status === 'current') return 'Новых версий нет.';
      const size = (offer.size / 1048576).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
      const detail = `Подпись релиза проверена. Клиент скачает ${size} МиБ, проверит файл и откроет установщик.`;
      if (!await confirmApplicationUpdate(offer.version, serviceSession
        ? `${detail} Перед установкой отключите VPN и Kill Switch в Temple Tunnel.` : detail,
        'Скачать и установить')) return 'Отменено.';
      event.sender.send('update:status', 'Скачиваем и проверяем установщик…');
      const generation = await signedUpdates.stageOnline(offer, releaseChannel);
      return await launchSignedInstaller(generation, offer.version);
    } finally { updateBusy = false; }
  });
  ipcMain.handle('update:install', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    requirePackagedUpdateMode();
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
      const selected = await dialog.showOpenDialog(mainWindow,{title:'Подписанный пакет обновления',properties:['openFile'],filters:[{name:'Манифест обновления',extensions:['json']}]});
      if (selected.canceled) return 'Отменено.';
      const generation = await signedUpdates.stage(selected.filePaths[0]);
      if (generation.manifest.kind === 'app') return await launchSignedInstaller(generation);
      if (serviceSession) throw new Error('В режиме службы ядра обновляются вместе с приложением.');
      return await activateCoreUpdate(generation);
    } finally { updateBusy = false; }
  });
  ipcMain.handle('update:rollback', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    requirePackagedUpdateMode();
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
      if (serviceSession) {
        const previous = await signedUpdates.previous('app');
        if (!previous) throw new Error('Предыдущий подписанный установщик приложения ещё не сохранён.');
        return await launchSignedInstaller(previous);
      }
      const selected = await dialog.showMessageBox(mainWindow,{type:'question',message:'Какое обновление откатить?',buttons:['Ядра VPN','Приложение','Отмена'],defaultId:2,cancelId:2});
      if (selected.response === 2) return 'Отменено.';
      if (selected.response === 1) {
        const previous = await signedUpdates.previous('app');
        if (!previous) throw new Error('Предыдущий подписанный установщик ещё не сохранён.');
        return await launchSignedInstaller(previous);
      }
      if (!await signedUpdates.current('cores')) throw new Error('Обновлённые ядра не установлены.');
      const previous = await signedUpdates.previous('cores');
      if (previous) await checkCoreUpdate(previous);
      const running = tunnel.isTunnelActive(); await tunnel.stopTunnel({immediate:true});
      updatedCores = await signedUpdates.rollbackCores();
      if (running) await tunnel.startTunnel();
      else if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard();
      return updatedCores ? 'Восстановлена предыдущая версия ядер.' : 'Восстановлены ядра из установщика приложения.';
    } finally { updateBusy = false; }
  });
  ipcMain.handle('network:diagnose', (event) => {
    if (!serviceSession) return tunnel.diagnoseNetwork();
    return event.sender === mainWindow?.webContents ? serviceSession.diagnose() : null;
  });
  ipcMain.handle('network:leak-test', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    return serviceSession ? serviceSession.leakTest() : tunnel.leakTest();
  });
  ipcMain.handle('subscription:paste', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    const text = await clipboard.readText();
    if (!text.trim()) throw new Error('В буфере обмена нет текста. Скопируйте ссылку или ключ.');
    return validateSource(text);
  });
  ipcMain.handle('subscription:import-file', async (_event, image) => {
    const result = await dialog.showOpenDialog(mainWindow, { title: image ? 'Загрузить картинку с QR-кодом' : 'Импортировать список ключей',
      properties: ['openFile'], filters: image ? [{ name: 'Изображения', extensions: ['png','jpg','jpeg'] }]
        : [{ name: 'Подписка или ключи', extensions: ['txt','conf','list'] }] });
    if (result.canceled) return null;
    return readImport(result.filePaths[0], Boolean(image), nativeImage);
  });
  ipcMain.handle('subscription:organize', editTunnelConfiguration(async (_event, change) => {
    storeSubscriptions(organizeSubscriptions(subscriptions(), state.activeSubscriptionId, change));
    await saveState(); pushState(); return publicState();
  }));
  ipcMain.handle('servers:ping', () => {
    if (googleRegionController) throw new Error('Дождитесь окончания проверки страны по Google.');
    if (serviceSession) return serviceSession.ping().then(() => publicState());
    return tunnel.refreshServerLatencies();
  });
  ipcMain.handle('recovery:cancel', async (event) => {
    if (serviceSession) {
      if (event.sender === mainWindow?.webContents) await serviceSession.disconnect();
      return publicState();
    }
    tunnel.cancelAutomaticRecovery({ clearWarning: false });
    await tunnel.manualDisconnect();
    state.status = 'disconnected';
    state.error = '';
    state.warning = 'Автоматическое переподключение остановлено пользователем.';
    pushState();
    return publicState();
  });
  ipcMain.handle('apps:add', editTunnelConfiguration(async () => {
    const disconnectId = tunnel.manualDisconnectId();
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите приложения',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Приложения Windows', extensions: ['exe'] }]
    });
    if (result.canceled) return publicState();
    const shouldRestart = isLocalTunnelActive();
    const target = state.mode === 'bypass' ? state.bypassApplications : state.selectedApplications;
    const knownApplications = new Set(target.map(applicationIdentity).filter(Boolean));
    let changed = false;
    for (const filePath of result.filePaths) {
      const processName = path.basename(filePath);
      const identity = filePath.toLowerCase();
      if (!knownApplications.has(identity)) {
        const nameOnly = target.findIndex(item => !item.path && applicationProcessName(item).toLowerCase() === processName.toLowerCase());
        if (nameOnly !== -1) {
          target.splice(nameOnly, 1);
          knownApplications.delete(processName.toLowerCase());
        }
        target.push({
          name: path.basename(filePath, '.exe'),
          processName,
          path: filePath,
          custom: true
        });
        knownApplications.add(identity);
        changed = true;
      }
    }
    if (!changed) return publicState();
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await tunnel.startTunnel();
    else { if (!serviceSession && (state.killSwitch === 'always' || tunnel.guardActive())) await tunnel.armGuard(); pushState(); }
    return publicState();
  }));
  ipcMain.handle('apps:open-process-picker', () => openProcessPicker());
  ipcMain.handle('apps:close-process-picker', (event) => {
    if (processPickerWindow?.webContents === event.sender) processPickerWindow.close();
  });
  ipcMain.handle('apps:list-running', async () => listRunningProcesses());
  ipcMain.handle('apps:add-process', editTunnelConfiguration(async (_event, input) => {
    const disconnectId = tunnel.manualDisconnectId();
    const processName = String(input?.processName || '').trim();
    if (!/^[^\\/:*?"<>|]+\.exe$/i.test(processName)) throw new Error('Укажите имя процесса из списка диспетчера задач.');
    const pid = Number(input?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Процесс больше не запущен. Обновите список процессов.');
    const filePath = await resolveRunningProcessPath(pid, processName, executeFile);
    if (state.killSwitch !== 'off' && !filePath)
      throw new Error('Не удалось определить EXE-файл этого процесса для Kill switch. Добавьте его кнопкой «EXE-файл».');
    const shouldRestart = isLocalTunnelActive();
    const target = state.mode === 'bypass' ? state.bypassApplications : state.selectedApplications;
    const identity = (filePath || processName).toLowerCase();
    if (!target.some((item) => applicationIdentity(item) === identity
      || (!filePath && applicationProcessName(item).toLowerCase() === processName.toLowerCase()))) {
      const nameOnly = filePath ? target.findIndex(item => !item.path && applicationProcessName(item).toLowerCase() === processName.toLowerCase()) : -1;
      if (nameOnly !== -1) target.splice(nameOnly, 1);
      target.push({ name: path.basename(processName, '.exe'), processName, path: filePath, custom: true });
      await saveState();
      if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
      if (shouldRestart) await tunnel.startTunnel();
      else { if (!serviceSession && (state.killSwitch === 'always' || tunnel.guardActive())) await tunnel.armGuard(); pushState(); }
    }
    return publicState();
  }, true));
  ipcMain.handle('routing:add-direct', editTunnelConfiguration(async (_event, value) => {
    const disconnectId = tunnel.manualDisconnectId();
    let entry = String(value || '').trim();
    if (!entry) throw new Error('Введите домен, например vk.ru.');
    // The quick exception field is user-facing and accepts a pasted website URL.
    // The routing engine itself deliberately stores hostnames only.
    if (/^https?:\/\//i.test(entry)) {
      try {
        const parsed = new URL(entry);
        if (!parsed.hostname) throw new Error('empty host');
        entry = parsed.hostname;
      } catch {
        throw new Error('Укажите сайт в формате vk.ru или https://vk.ru/.');
      }
    }
    const customRouting = normalizeRouting({ ...state.customRouting, direct: [...state.customRouting.direct, entry] });
    if (JSON.stringify(customRouting) === JSON.stringify(state.customRouting)) return publicState();
    state.customRouting = customRouting;
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (isLocalTunnelActive()) await tunnel.startTunnel();
    else { if (!serviceSession && (state.killSwitch === 'always' || tunnel.guardActive())) await tunnel.armGuard(); pushState(); }
    return publicState();
  }));
  ipcMain.handle('routing:remove-direct', editTunnelConfiguration(async (_event, value) => {
    const disconnectId = tunnel.manualDisconnectId();
    const entry = String(value || '').trim().toLowerCase();
    if (!entry) return publicState();
    const customRouting = normalizeRouting({ ...state.customRouting, direct: state.customRouting.direct.filter((item) => item !== entry) });
    if (JSON.stringify(customRouting) === JSON.stringify(state.customRouting)) return publicState();
    state.customRouting = customRouting;
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (isLocalTunnelActive()) await tunnel.startTunnel();
    else { if (!serviceSession && (state.killSwitch === 'always' || tunnel.guardActive())) await tunnel.armGuard(); pushState(); }
    return publicState();
  }));
  ipcMain.handle('apps:remove', editTunnelConfiguration(async (_event, appPath) => {
    const disconnectId = tunnel.manualDisconnectId();
    const shouldRestart = isLocalTunnelActive();
    const listKey = state.mode === 'bypass' ? 'bypassApplications' : 'selectedApplications';
    const previousLength = state[listKey].length;
    const next = state[listKey].filter((item) => (item.path || item.processName) !== appPath);
    if (state.killSwitch !== 'off' && state.mode === 'selected' && !next.length) throw new Error('Сначала отключите Kill switch или добавьте другое приложение.');
    state[listKey] = next;
    if (state[listKey].length === previousLength) return publicState();
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await tunnel.startTunnel();
    else { if (!serviceSession && (state.killSwitch === 'always' || tunnel.guardActive())) await tunnel.armGuard(); pushState(); }
    return publicState();
  }));
  ipcMain.handle('apps:toggle', editTunnelConfiguration(async (_event, application) => {
    const disconnectId = tunnel.manualDisconnectId();
    if (state.mode !== 'selected') return publicState();
    const shouldRestart = isLocalTunnelActive();
    const key = applicationIdentity(application);
    if (!key) throw new Error('Не удалось определить имя процесса приложения.');
    const inputHasPath = Boolean(application.path);
    const processIdentity = applicationProcessName(application).toLowerCase();
    const matches = item => inputHasPath
      ? applicationIdentity(item) === key
      : applicationProcessName(item).toLowerCase() === processIdentity;
    const exists = state.selectedApplications.some(matches);
    if (state.killSwitch !== 'off' && !exists) throw new Error('При включённом Kill switch добавляйте приложения через кнопку «Добавить», указав EXE-файл.');
    if (state.killSwitch !== 'off' && exists && state.selectedApplications.length === 1) throw new Error('Сначала отключите Kill switch или добавьте другое приложение.');
    if (exists) {
      state.selectedApplications = state.selectedApplications.filter((item) => !matches(item));
    } else {
      state.selectedApplications.push({
        name: String(application.name),
        processName: applicationProcessName(application),
        path: application.path ? String(application.path) : '',
        custom: Boolean(application.custom)
      });
    }
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await tunnel.startTunnel();
    else { if (!serviceSession && (state.killSwitch === 'always' || tunnel.guardActive())) await tunnel.armGuard(); pushState(); }
    return publicState();
  }));
  ipcMain.handle('settings:update', async (_event, update) => {
    if (serviceSession && Object.keys(update).length === 1 && typeof update.selectedServerId === 'string') {
      if (_event.sender !== mainWindow?.webContents) return publicState();
      const selected = servers().find(server => server.id === update.selectedServerId);
      if (!selected || !isSelectableServer(selected)) throw new Error('Выберите сервер, поддерживаемый службой Temple Tunnel.');
      await serviceSession.switchServer(selected.id, async (serverId) => {
        state.connectionStrategy = 'manual';
        state.selectedServerId = serverId;
        const saved = subscriptions();
        const active = saved.find(item => item.id === state.activeSubscriptionId);
        if (active) { active.selectedServerId = serverId; storeSubscriptions(saved); }
        await saveState();
        pushState();
      });
      return publicState();
    }
    return editTunnelConfiguration(() => updateTunnelSettings(update))(_event);
  });
  ipcMain.handle('service:start', async event => {
    if (event.sender === mainWindow?.webContents) await serviceSession?.startService();
  });
  ipcMain.handle('tunnel:toggle', async (event) => {
    if (serviceSession) {
      if (event.sender !== mainWindow?.webContents) return publicState();
      await serviceSession.toggle();
      return publicState();
    }
    if (tunnel.isTunnelActive()) {
      log('Отключение VPN запрошено кнопкой приложения.', 'disconnect');
      await tunnel.manualDisconnect();
    } else if (state.connectionStrategy === 'manual') {
      await tunnel.startManualConnection();
    } else {
      await tunnel.startTunnel();
    }
    return publicState();
  });
  ipcMain.handle('tunnel:set-enabled', async (event, enabled) => {
    if (event.sender !== mainWindow?.webContents || typeof enabled !== 'boolean') return publicState();
    if (serviceSession) {
      await serviceSession.setEnabled(enabled);
      scheduleServiceRefresh();
    }
    else await setLocalTunnelEnabled(enabled);
    return publicState();
  });
  ipcMain.handle('logs:activity', (_event, filter, minutes) => readJournalActivity(filter, minutes));
  ipcMain.handle('logs:recent', async (event) => {
    if (event.sender !== mainWindow?.webContents || !serviceSession) return [];
    try {
      const entries = await serviceSession.recentLog();
      return [...entries, ...state.logs.slice(-RECENT_LOG_LIMIT)]
        .sort((left, right) => left.time.localeCompare(right.time))
        .slice(-RECENT_LOG_LIMIT)
        .map(formatLogEntry);
    } catch {
      return [...state.logs.slice(-RECENT_LOG_LIMIT).map(formatLogEntry), 'Журнал службы сейчас недоступен.'];
    }
  });
  ipcMain.handle('logs:connections', async (event) => {
    if (event.sender !== mainWindow?.webContents) return { status: 'inactive' };
    return serviceSession ? serviceSession.connections() : tunnel.activeConnections();
  });
  ipcMain.handle('logs:preview-route', async (event, request) => event.sender === mainWindow?.webContents ? (serviceSession ? serviceSession.preview(request) : tunnel.routePreview(request)) : { status: 'inactive' });
  ipcMain.handle('logs:export-activity', async (_event, filter, minutes) => {
    const activity = await readJournalActivity(filter, minutes);
    const filenameTime = new Date(activity.end).toISOString().slice(0, 19).replace(/:/g, '-');
    return saveJournalText({
      title: 'Экспорт сводки сбоев',
      defaultPath: `Temple-Tunnel-${activity.minutes ?? 15}min-${filenameTime}Z.txt`,
      readText: () => formatJournalActivity(activity)
    });
  });
  ipcMain.handle('logs:open', async () => {
    const directory = path.join(app.getPath('userData'), 'logs');
    await fsp.mkdir(directory, { recursive: true });
    return shell.openPath(directory);
  });
  ipcMain.handle('logs:export', async (event) => {
    if (event.sender !== mainWindow?.webContents) return false;
    if (!fileLog && !serviceSession) throw new Error('Зашифрованный журнал недоступен.');
    const readText = serviceSession ? async () => {
      const serviceText = await serviceSession.exportLog();
      const desktopText = await fileLog?.exportText();
      return desktopText ? `Temple Tunnel\n${desktopText}\nСлужба Temple Tunnel\n${serviceText}` : serviceText;
    } : fileLog.exportText;
    return saveJournalText({
      title: 'Экспорт очищенного журнала',
      defaultPath: `Temple-Tunnel-log-${new Date().toISOString().slice(0, 10)}.txt`,
      readText
    });
  });

  signedUpdates = createUpdates(path.join(app.getPath('userData'),'updates'),await fsp.readFile(path.join(__dirname,'release-public.pem')),
    require('../package.json').version, { preview: Boolean(installedService) });
  try {
    await signedUpdates.reconcilePreviewInstall();
    if (!serviceSession) updatedCores = await signedUpdates.current('cores');
  }
  catch { state.warning = 'Сохранённое обновление не прошло проверку. Используются ядра из установщика.'; }
  const guardExecutable = app.isPackaged ? path.join(process.resourcesPath, 'bin', 'network-guard.exe')
    : path.join(__dirname, '..', 'vendor', 'network-guard', 'network-guard.exe');
  if (serviceSession) await serviceSession.refresh();
  else await tunnel.initializeGuard(guardExecutable);
  if (settingsReadOnly && !state.warning.includes('Не удалось открыть сохранённые настройки'))
    state.warning = `Не удалось открыть сохранённые настройки. Изменения заблокированы. ${state.warning}`;
  createWindow();
  void autoRefreshSubscription();
  subscriptionTimer = setInterval(() => void autoRefreshSubscription(), 60 * 60 * 1000);
  subscriptionTimer.unref?.();
  if (serviceSession) {
    createServiceTray();
    scheduleServiceRefresh();
  } else {
    void refreshRussianRules();
    tunnel.startMonitoring();
    powerMonitor?.on('suspend', tunnel.suspend);
    powerMonitor?.on('resume', tunnel.resume);
  }
});

let logFlushedOnQuit = false;
let logFlushInProgress = false;
app.on('before-quit', (event) => {
  if (!logFlushedOnQuit) {
    event.preventDefault();
    if (!logFlushInProgress) {
      logFlushInProgress = true;
      serviceSession?.close();
      if (serviceSession) {
        speedTestController?.abort();
        googleRegionController?.abort();
      }
      clearTimeout(serviceStatusTimer);
      serviceStatusTimer = undefined;
      const pending = serviceSession ? Promise.resolve() : tunnel.beginShutdown();
      log('Завершение приложения.');
      pending.then(async () => {
        if (!serviceSession) await tunnel.shutdown();
        await fileLog?.flush().catch(() => {});
      }).finally(() => { logFlushedOnQuit = true; app.quit(); });
    }
    return;
  }
  clearInterval(subscriptionTimer);
  tray?.destroy();
  tray = undefined;
  if (!serviceSession) tunnel.finishShutdown();
  if (logPushTimer) {
    clearTimeout(logPushTimer);
    logPushTimer = undefined;
  }
});

app.on('window-all-closed', () => app.quit());
