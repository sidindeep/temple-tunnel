const { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell, Notification, powerMonitor, nativeImage, net: electronNet } = require('electron');
// This UI does not need GPU rendering. Avoid exercising unstable display drivers.
// Must run before Electron becomes ready or creates any windows.
app.disableHardwareAcceleration();
const fs = require('node:fs');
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
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { downloadSubscription, isSupportedTransport, isVlessPlaceholder } = require('./subscription');
const { buildConfig } = require('./singbox');
const { detectWindowsIPv6 } = require('./windows-ipv6');
const { detectWindowsDirectDns } = require('./windows-dns');
const { reserveLoopbackPort } = require('./loopback-port');
const { buildXrayConfig, buildXrayGroup } = require('./xray');
const { measureEndpointLatency, measureTunnelLatency, checkTunnelConnectivity, checkTunnelReadiness, probeStaggerMs } = require('./latency');
const { resolveServer, probeServer } = require('./server-probe');
const { recordResult, rankCandidates, selectWorkingServer, hedgeDelay, HISTORY_TTL } = require('./connection-selection');
const { connectionError, classifyConnectionError, connectionErrorMessages } = require('./connection-errors');
const { createConnectionNotices } = require('./connection-notices');
const {
  createFileLog, sanitizeLog, coreDiagnostic, isLocalCoreFailure, attachCoreLogReader,
  readSingBoxConnection, CONNECTION_RESET_DIAGNOSTIC, CONNECTION_FAILURES, CONNECTION_ROUTE_LABELS
} = require('./file-log');
const { createJournalActivity, formatJournalActivity } = require('./journal-activity');
const journalActivity = createJournalActivity();
const { poolKey, preparePool, selectOutbound, closeOldOutboundConnections } = require('./tunnel-pool');
const { configureClashApi, createSessionTelemetry, readActiveConnections } = require('./session-telemetry');
const { previewRoute, RoutePreviewInputError } = require('./route-preview');
const { runLeakTest } = require('./leak-test');
const { normalizeRouting, normalizeDns } = require('./routing-settings');
const { nextReserve, preferPrepared, INTERVAL_MS } = require('./reserve-monitor');
const { retryDelay } = require('./retry-policy');
const { organizeSubscriptions } = require('./subscription-organization');
const { defaultDnsPolicy, normalizeKillSwitch, normalizeIpv6, normalizeDnsPolicy } = require('./security-settings');
const { createGuard, guardArguments } = require('./network-guard');
const { readImport, validateSource } = require('./import-source');
const { createUpdates, validateReleaseExpiry } = require('./signed-updates');
const releaseChannel = require('./release-channel.json');
const { createSettingsStore } = require('./settings-store');
const { resolveRunningProcessPath, upgradeRunningApplicationPaths } = require('./process-path');
const { execFile } = require('node:child_process');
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
  finally { await removeRuntimeConfig(file); }
}
async function confirmApplicationUpdate(version, detail, action = 'Установить') {
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'info', message: `Установить Temple Tunnel ${version}?`, detail,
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
  await manualDisconnect();
  // NSIS is an interactive installer; it waits for the old app to exit.
  const verified = await signedUpdates.readGeneration(generation.id);
  if (confirmedOnlineVersion) validateReleaseExpiry(verified.manifest.expiresAt);
  const child = spawn(path.join(fresh.directory,'setup.exe'),[],{detached:true,stdio:'ignore',windowsHide:false});
  await new Promise((resolve,reject) => {child.once('spawn',resolve);child.once('error',reject);});
  child.unref(); await signedUpdates.activate(fresh); app.quit();
  return 'Установщик запущен.';
}
let networkGuard;
let activeTunName = '-';
let manualDisconnectId = 0;
function manualStopSince(disconnectId) { return manualDisconnectId !== disconnectId; }
function guardCores() { return [process.execPath, corePath(), xrayPath()]; }
async function armGuard(tun = '-', reuseExisting = false) {
  if (state.killSwitch === 'off') return;
  if (!networkGuard) throw new Error('Системная защита недоступна.');
  return networkGuard.apply(state, guardCores(), tun, { reuseExisting });
}
async function manualDisconnect() {
  manualDisconnectId += 1;
  journalActivity.finishOutage('disconnected');
  await stopTunnel({ immediate: true });
  activeTunName = '-';
  if (state.killSwitch === 'session') await networkGuard?.clear();
  else if (state.killSwitch === 'always') await armGuard();
  pushState();
}
let fileLog;
let connectionNotification;
const connectionNotices = createConnectionNotices((title, body) => {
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
});
const { validateRule, loadCachedRules, updateRules } = require('./rule-updater');
let cachedRulePaths;

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

let mainWindow;
let processPickerWindow;
let coreProcess;
let coreConfigPath;
let xrayProcess;
let xrayConfigPath;
let latencyRefreshInFlight;
let healthTimer;
let subscriptionTimer;
let subscriptionUpdateInFlight = false;
let healthCheckInFlight = false;
let confirmingConnection = false;
let awaitingServerRecovery = false;
let serverLatencies = new Map();
let subscriptionCache;
let activeHealthPort = 0;
let autoReconnectTimer;
let warningClearTimer;
let logPushTimer;
let saveQueue = Promise.resolve();
let tunnelOperationId = 0;
let connectionController;
let serverSwitchProbe;
let selectionInFlight;
let latencyController;
let connectionMemory = {};
let automaticRecoveryActive = false;
let activePool;
let reserveController;
let reserveTimer;
let reserveCheckInFlight;
let networkTimer;
let networkSuspended = false;
let networkReconnect = false;
let networkTransition;
let networkSignature;
let networkRecheckNeeded = false;
let networkCheckInFlight;
let networkStableAt = 0;
let networkRetryAt = 0;
let networkRetryAttempt = 0;
let networkRetryTimer;
const failedServerIds = new Set();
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

function dataFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function runtimeDir() {
  return path.join(app.getPath('userData'), 'runtime');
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
    state.customRouting = normalizeRouting(decrypt(stored.routingEncrypted, {}));
    state.dnsPreset = normalizeDns(stored.dnsPreset || 'legacy');
    state.killSwitch = normalizeKillSwitch(stored.killSwitch || 'off');
    state.ipv6Policy = normalizeIpv6(stored.ipv6Policy || 'block');
    state.dnsPolicy = normalizeDnsPolicy(stored.dnsPolicy);
    if (!['auto', 'manual'].includes(state.connectionStrategy)) state.connectionStrategy = 'auto';
    connectionMemory = decrypt(stored.connectionMemoryEncrypted, {}) || {};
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
    connectionMemoryEncrypted: encrypt(connectionMemory),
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
  const preferred = availableServers.find((item) => item.id === preferredId && isSupportedTransport(item.transport));
  const compatible = availableServers.find((item) => isSupportedTransport(item.transport));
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
  const disconnectId = manualDisconnectId;
  await checkCoreUpdate(generation);
  const running = isTunnelActive();
  await stopTunnel({ immediate: true });
  updatedCores = await signedUpdates.activate(generation);
  if (manualDisconnectId !== disconnectId) {
    return 'Подписанные ядра установлены. Подключение остановлено пользователем.';
  }
  if (!running) {
    if (state.killSwitch === 'always' || networkGuard?.active) await armGuard();
    return 'Подписанные ядра установлены. Предыдущая версия сохранена для отката.';
  }

  const reconnectOperationId = tunnelOperationId + 1;
  try { await startTunnel(); }
  catch { /* Connection status is checked below before retaining the update. */ }
  if (manualDisconnectId !== disconnectId || tunnelOperationId !== reconnectOperationId) {
    return 'Подписанные ядра установлены. Подключение остановлено пользователем.';
  }
  if (state.status === 'connected') {
    return 'Подписанные ядра установлены. Предыдущая версия сохранена для отката.';
  }

  await stopTunnel({ immediate: true });
  updatedCores = await signedUpdates.rollbackCores();
  const rollbackOperationId = tunnelOperationId + 1;
  try { await startTunnel(); }
  catch { /* The restored core result is reported through the connection state. */ }
  if (tunnelOperationId !== rollbackOperationId) {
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
    servers: servers().map(({ id, name, host, port, transport, security }) => {
      const latency = serverLatencies.get(id) || { status: 'pending', ms: null, kind: 'endpoint' };
      return {
        id, name, host, port, transport, security,
        favorite: favorites.has(id),
        supported: isSupportedTransport(transport),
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
    killSwitch: state.killSwitch, guardActive: Boolean(networkGuard?.active), guardKnown: Boolean(networkGuard?.known),
    ipv6Policy: state.ipv6Policy, dnsPolicy: state.dnsPolicy,
    mode: state.mode,
    russianSitesViaVpn: state.russianSitesViaVpn !== false,
    status: state.status,
    error: state.error,
    warning: state.warning,
    storageReadOnly: settingsReadOnly,
    storageBackupAvailable: settingsBackupAvailable,
    recovering: automaticRecoveryActive || confirmingConnection || networkReconnect,
    retryAt: networkReconnect && state.status === 'reconnecting' ? networkRetryAt : 0,
    logs: state.logs.slice(-120)
  };
}

async function refreshServerLatencies() {
  if (latencyRefreshInFlight) return latencyRefreshInFlight;

  latencyRefreshInFlight = (async () => {
    const controller = new AbortController();
    latencyController = controller;
    const currentServers = servers();
    const measuredSubscriptionId = state.activeSubscriptionId;
    const measuredOperationId = tunnelOperationId;
    if (!currentServers.length) {
      serverLatencies = new Map();
      pushState();
      return publicState();
    }

    if (state.status === 'connecting' || state.status === 'disconnecting' || state.status === 'reconnecting') return publicState();

    const tunnelPort = state.status === 'connected' ? activeHealthPort : 0;
    const tunnelServerId = tunnelPort
      ? state.selectedServerId
      : '';
    const targets = tunnelServerId
      ? currentServers.filter((server) => server.id === tunnelServerId)
      : currentServers;

    for (const server of targets) {
      const previous = serverLatencies.get(server.id);
      serverLatencies.set(server.id, {
        status: 'measuring',
        ms: previous?.ms ?? null,
        kind: 'tunnel',
        checkedAt: previous?.checkedAt || null
      });
    }
    pushState();

    const measurements = [];
    for (const server of targets) {
      if (measuredSubscriptionId !== state.activeSubscriptionId) break;
      if (!tunnelServerId && state.status !== 'disconnected' && state.status !== 'error') break;
      const result = !tunnelServerId && server.protocol === 'hysteria2'
        ? {status:'unmeasured',ms:null,kind:'tunnel'}
        : tunnelServerId ? await checkTunnelConnectivity(tunnelPort, 7000, undefined, undefined, { staggerMs: probeStaggerMs(server) })
        : await probeServer(server, corePath(), xrayPath(), { signal: controller.signal });
      result.checkedAt = Date.now();
      if (measuredSubscriptionId !== state.activeSubscriptionId || measuredOperationId !== tunnelOperationId) return publicState();
      measurements.push({ id: server.id, result });
      serverLatencies.set(server.id, result);
      pushState();
    }
    if (measuredSubscriptionId !== state.activeSubscriptionId) return publicState();
    const results = new Map(measurements.map(({ id, result }) => [id, result]));
    serverLatencies = new Map(currentServers.map((server) => [
      server.id,
      results.get(server.id) || serverLatencies.get(server.id) || { status: 'pending', ms: null, kind: 'endpoint' }
    ]));
    pushState();
    const activeResult = tunnelServerId ? results.get(tunnelServerId) : undefined;
    if (
      activeResult
      && activeResult.status !== 'ok'
      && state.status === 'connected'
      && activeHealthPort === tunnelPort
      && state.selectedServerId === tunnelServerId
    ) {
      void checkActiveTunnelHealth();
    }
    return publicState();
  })().finally(() => {
    latencyController = undefined;
    latencyRefreshInFlight = undefined;
    for (const [id, result] of serverLatencies) {
      if (result.status === 'measuring') serverLatencies.set(id, {status:'unmeasured',ms:null,kind:'tunnel'});
    }
    pushState();
  });

  return latencyRefreshInFlight;
}

function scheduleReserveCheck(delayMs = 3000) {
  clearTimeout(reserveTimer);
  if (!activePool || state.status !== 'connected' || state.connectionStrategy !== 'auto') return;
  reserveTimer = setTimeout(() => void checkPreparedReserve(), delayMs);
  reserveTimer.unref?.();
}

async function checkPreparedReserve() {
  const pool = activePool;
  if (!pool || reserveCheckInFlight || state.status !== 'connected' || state.connectionStrategy !== 'auto') return;
  if (networkSuspended || networkReconnect || confirmingConnection || electronNet?.isOnline() === false) {
    scheduleReserveCheck(INTERVAL_MS); return;
  }
  const id = nextReserve(pool);
  if (!id) { scheduleReserveCheck(INTERVAL_MS); return; }
  const controller = new AbortController(); reserveController = controller;
  const operationId = tunnelOperationId;
  const reserveServer = servers().find(item => item.id === id);
  const pending = (async () => {
    const result = await checkTunnelConnectivity(pool.probePorts.get(id), 3000, undefined, controller.signal, {
      staggerMs: probeStaggerMs(reserveServer)
    });
    if (controller.signal.aborted || operationId !== tunnelOperationId || activePool !== pool
      || state.status !== 'connected' || networkSuspended || electronNet?.isOnline() === false || confirmingConnection) return;
    const checkedAt = Date.now();
    pool.checks.set(id, {...result,checkedAt});
    // Only retain an in-memory observation; no disk write or new core process per probe.
    serverLatencies.set(id,{...result,checkedAt});
    log(`Проверка резерва: ${result.status}; ${result.ms ?? '—'} мс. Работающий сервер сохранён.`);
    pushState();
  })();
  reserveCheckInFlight = pending;
  try { await pending; } catch { /* A monitor error must not disconnect a healthy tunnel. */ }
  finally {
    if (reserveCheckInFlight === pending) reserveCheckInFlight = undefined;
    if (reserveController === controller) reserveController = undefined;
    if (activePool === pool) scheduleReserveCheck(INTERVAL_MS);
  }
}

function journalProfileLabel(id, transport) {
  const label = crypto.createHash('sha256').update(id).digest('hex').slice(0, 12);
  return transport ? `${label}, транспорт ${transport}` : label;
}

function readinessFailureLabel(result) {
  return `${result.kind === 'dns' ? 'DNS' : 'HTTPS'}, ${result.status === 'timeout' ? 'тайм-аут' : 'ошибка'}`;
}

async function checkActiveTunnelHealth() {
  if (networkSuspended || networkReconnect || electronNet?.isOnline() === false) return;
  if (healthCheckInFlight || (state.status !== 'connected' && !awaitingServerRecovery) || !activeHealthPort) return;
  const checkedPort = activeHealthPort;
  const checkedServerId = state.selectedServerId;
  const checkedServer = servers().find(item => item.id === checkedServerId);
  const connectivityOptions = { staggerMs: probeStaggerMs(checkedServer) };
  const profile = checkedServerId ? ` Профиль ${journalProfileLabel(checkedServerId, checkedServer?.transport)}.` : '';
  const checkedOperation = tunnelOperationId;
  const stillCurrent = () => (state.status === 'connected' || awaitingServerRecovery) && activeHealthPort === checkedPort
    && state.selectedServerId === checkedServerId && tunnelOperationId === checkedOperation;
  const checkingMessage = 'Проверяем соединение… Текущий сервер сохраняется до подтверждения сбоя.';
  healthCheckInFlight = true;
  try {
    let result = await checkTunnelReadiness(checkedPort, undefined, undefined, connectivityOptions);
    if (!stillCurrent()) return;
    if (awaitingServerRecovery) {
      // Probe the existing outbound: restarting the TUN would also kill direct sessions.
      if (result.status === 'ok') {
        awaitingServerRecovery = false;
        state.status = 'connected';
        state.error = '';
        state.warning = '';
        if (activePool) activePool.activeConfirmedAt = Date.now();
        log(`Соединение с выбранным сервером восстановлено без перезапуска туннеля.${profile}`, 'recovered');
        connectionNotices.connected(servers().find(item => item.id === checkedServerId)?.name || 'VPN');
      }
      return;
    }
    if (result.status === 'ok') { if (activePool) activePool.activeConfirmedAt = Date.now(); return; }
    log(`Контрольная проверка VPN не прошла (${readinessFailureLabel(result)}); подтверждаем сбой.${profile}`,
      result.kind === 'dns' ? 'dns-failed' : 'https-failed');
    const confirmationDeadline = Date.now() + 10000;
    confirmingConnection = true;
    state.warning = checkingMessage;
    pushState();
    while (stillCurrent()) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (!stillCurrent()) return;
      result = await checkTunnelReadiness(checkedPort, undefined, undefined, connectivityOptions);
      if (!stillCurrent()) return;
      if (result.status === 'ok') {
        if (activePool) activePool.activeConfirmedAt = Date.now();
        state.warning = '';
        log('Кратковременный сбой прошёл: текущий сервер сохранён.', 'probe-recovered');
        return;
      }
      if (Date.now() >= confirmationDeadline) {
        log(`Недоступность VPN подтверждена повторными проверками (${readinessFailureLabel(result)}).${profile}`, 'outage-confirmed');
        scheduleFailover(`контрольная проверка ${result.kind === 'dns' ? 'DNS' : 'HTTPS'}: ${result.status === 'timeout' ? 'тайм-аут' : 'ошибка'} в течение 10 секунд`);
        return;
      }
    }
  } finally {
    healthCheckInFlight = false;
    confirmingConnection = false;
    if (state.warning === checkingMessage) state.warning = '';
    pushState();
  }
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

function log(message, vpnEvent) {
  const clean = sanitizeLog(message);
  if (!clean) return;
  if (vpnEvent) journalActivity.recordVpn(vpnEvent);
  fileLog?.write(clean);
  state.logs.push(`${new Date().toLocaleTimeString('ru-RU')}  ${clean}`);
  if (state.logs.length > 300) state.logs.splice(0, state.logs.length - 300);
  scheduleLogPush();
}

let serverSwitchSequence = 0;
function beginServerSwitch(trigger) {
  const startedAt = performance.now();
  const id = ++serverSwitchSequence;
  return (stage, detail = '') => {
    const elapsed = Math.round(performance.now() - startedAt);
    log(`[Смена сервера ${id}, ${trigger}, +${elapsed} мс] ${stage}${detail ? ` | ${detail}` : ''}`);
  };
}

function switchNetworkState() {
  const wfp = networkGuard?.known ? (networkGuard.active ? 'активен' : 'выключен') : 'неизвестен';
  return `TUN=${coreProcess ? activeTunName : '-'}, Kill Switch=${state.killSwitch}, WFP=${wfp}`;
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

function readDiagnosticCoreLog(child, coreName, chunk, streamName) {
  const message = chunk.toString();
  if (streamName === 'stdout' || streamName === 'stderr') {
    child.startupLineCounts ||= { stdout: 0, stderr: 0 };
    child.startupLineCounts[streamName] = Math.min(9999, child.startupLineCounts[streamName] + 1);
  }
  const connection = child.singBoxConnections && readSingBoxConnection(child.singBoxConnections, message);
  if (connection === null) return;
  if (connection?.block) {
    journalActivity.recordBlock(connection.block);
    const application = connection.block.application || 'не определено';
    log(`[sing-box] Соединение заблокировано правилом маршрутизации. Приложение: ${application}.`);
    return;
  }
  if (/authentication failed|invalid user|invalid password/i.test(message)) child.authErrorCount = (child.authErrorCount || 0) + 1;
  // Inspect each line independently: a chunk can contain unrelated startup and network messages.
  if (message.split(/\r?\n/).some(isLocalCoreFailure)) {
    child.localFailure = true;
    child.localFailureMessage = coreDiagnostic(message);
  }
  const diagnostic = coreDiagnostic(message);
  const failureType = connection?.traffic && CONNECTION_FAILURES.get(diagnostic);
  if (failureType) journalActivity.recordFailure(connection.traffic, failureType);
  if (diagnostic.startsWith('Ошибка конфигурации DNS:')) child.configFailureMessage = diagnostic;
  if (!diagnostic) return;
  child.startupLastDiagnostic = diagnostic;
  const isReset = child.singBoxConnections && diagnostic === CONNECTION_RESET_DIAGNOSTIC;
  const entry = isReset
    ? `${diagnostic} Приложение: ${connection?.application || 'не определено'}. Маршрут: ${CONNECTION_ROUTE_LABELS[connection?.route] || 'не определён'}.`
    : diagnostic;
  const repeatKey = isReset && connection?.id ? `${connection.id} ${entry}` : entry;
  if (child.lastDiagnostic === repeatKey && Date.now() - child.lastDiagnosticAt < 1000) return;
  child.lastDiagnostic = repeatKey;
  child.lastDiagnosticAt = Date.now();
  const severity = connection?.severity ?? (/\bfatal\b/i.test(message) ? 'FATAL' : /\berror\b/i.test(message) ? 'ERROR'
    : /\bwarn(?:ing)?\b/i.test(message) ? 'WARN' : 'INFO');
  log(`[${coreName}, ${['stdout', 'stderr'].includes(streamName) ? streamName : 'output'}, ${severity}] ${entry}`);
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

function chooseTunAddress() {
  const usedAddresses = new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .filter((item) => item?.family === 'IPv4')
      .map((item) => item.address)
  );
  const candidates = [
    '172.31.254.1/30',
    '172.31.253.1/30',
    '10.254.254.1/30',
    '10.253.253.1/30',
    '198.19.255.1/30'
  ];
  const selected = candidates.find((candidate) => !usedAddresses.has(candidate.split('/')[0]));
  if (!selected) throw new Error('Не удалось подобрать свободный адрес для VPN-интерфейса. Отключите другой VPN и повторите попытку.');
  return selected;
}

async function refreshRussianRules() {
  const root = path.join(app.getPath('userData'), 'rule-cache');
  const validate = file => validateRule(corePath(), file);
  cachedRulePaths = await loadCachedRules(root, validate);
  try {
    cachedRulePaths = await updateRules(root, validate);
    log('Российские списки доменов и IP проверены и обновлены.' + (isTunnelActive() ? ' Применятся при следующем подключении.' : ''));
  } catch {
    log('Российские списки не обновлены: используются последние сохранённые или встроенные файлы.');
  }
}

async function removeRuntimeConfig(configPath) {
  if (!configPath) return;
  if (coreConfigPath === configPath) coreConfigPath = undefined;
  if (xrayConfigPath === configPath) xrayConfigPath = undefined;
  try {
    await fsp.rm(configPath, { force: true });
  } catch (error) {
    log(`Не удалось удалить временную конфигурацию: ${error.message}`);
  }
}

function allocateLoopbackPort(udp = false) {
  return reserveLoopbackPort({ udp });
}

function probeHttpConnect(port, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let response = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    socket.setTimeout(timeoutMs, () => finish(new Error('тайм-аут проверки')));
    socket.once('error', finish);
    socket.once('connect', () => {
      socket.write('CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\nConnection: close\r\n\r\n');
    });
    socket.on('data', (chunk) => {
      response += chunk.toString('latin1');
      if (!response.includes('\r\n\r\n')) return;
      if (/^HTTP\/1\.[01] 200\b/.test(response)) finish();
      else finish(new Error(`локальный прокси ответил ${response.split('\r\n', 1)[0] || 'ошибкой'}`));
    });
  });
}

async function waitForVerifiedTunnel(child, port, timeoutMs = 8000, signal, stage = () => {}, connectivityOptions) {
  await waitForLocalPort(child, port, 20000, 'sing-box', signal,
    () => stage('Windows ещё подготавливает VPN-интерфейс; ожидаем готовности локального ядра.'));
  stage('Системный туннель и локальный порт готовы.');
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw connectionError('ABORT_ERR', 'Подключение отменено.');
    if (child.startError) throw child.startError;
    if (child.configFailureMessage) throw connectionError('LOCAL_CONFIG', child.configFailureMessage);
    if (child.localFailure) throw connectionError('TUN_FAILED', child.localFailureMessage || connectionErrorMessages.local);
    if (child.exitCode !== null) throw connectionError('ENGINE_FAILED', 'VPN-ядро завершилось до установки соединения.');
    const authBefore = (child.authErrorCount || 0) + (xrayProcess?.authErrorCount || 0);
    let failureLabel = 'ошибка проверки';
    let retryDelayMs = 250;
    try {
      const result = await checkTunnelReadiness(port, Math.min(3000, deadline - Date.now()), signal, connectivityOptions);
      if (result.status !== 'ok') {
        if ((child.authErrorCount || 0) + (xrayProcess?.authErrorCount || 0) > authBefore)
          throw connectionError('AUTH_FAILED', connectionErrorMessages.auth);
        failureLabel = readinessFailureLabel(result);
        if (result.status === 'timeout') retryDelayMs = 500;
        throw new Error(result.kind === 'dns' ? 'DNS через туннель не отвечает' : 'нет защищённого ответа от проверочных адресов');
      }
      stage('Защищённое соединение и DNS через туннель проверены.');
      return {...result, checkedAt: Date.now()};
    } catch (error) {
      if (error.code === 'AUTH_FAILED') throw error;
      lastError = error;
      if (signal?.aborted) throw connectionError('ABORT_ERR', 'Подключение отменено.');
      stage(`Защищённая проверка неуспешна (${failureLabel}). Повтор через ${retryDelayMs} мс.`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  throw new Error(`VPN-сервер не подтвердил соединение: ${lastError?.message || 'тайм-аут'}.`);
}

function waitForProcessExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function stopProcess(child, { force = false } = {}) {
  if (!child) return;
  if (child.gracefulHost && child.exitCode === null) {
    try { child.stdin.end('stop\n'); } catch {}
    await waitForProcessExit(child, 3500);
    if (child.exitCode !== null) return;
  }
  if (force) {
    try { child.kill('SIGKILL'); } catch {}
    await waitForProcessExit(child, 750);
    return;
  }
  try { child.kill('SIGTERM'); } catch {}
  await waitForProcessExit(child, 2500);
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await waitForProcessExit(child, 1000);
  }
}

async function waitForLocalPort(child, port, timeoutMs = 8000, processName = 'Xray', signal, onSlow = () => {}) {
  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  let slowReported = false;
  let lastError;
  while (Date.now() < deadline) {
    if (!slowReported && Date.now() - startedAt >= 5000) { slowReported = true; onSlow(); }
    if (signal?.aborted) throw connectionError('ABORT_ERR', 'Подключение отменено.');
    if (child.startError) throw child.startError;
    if (child.configFailureMessage) throw connectionError('LOCAL_CONFIG', child.configFailureMessage);
    if (child.localFailure) throw connectionError('TUN_FAILED', child.localFailureMessage || connectionErrorMessages.local);
    if (child.exitCode !== null) throw connectionError('ENGINE_FAILED', `${processName} завершился до запуска локального прокси.`);
    try {
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        socket.setTimeout(800, () => socket.destroy(Object.assign(new Error('тайм-аут'), { code: 'ETIMEDOUT' })));
        socket.once('connect', () => { socket.destroy(); resolve(); });
        socket.once('error', reject);
      });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const socketResult = {
    ECONNREFUSED: 'порт отклоняет соединение',
    ETIMEDOUT: 'проверка порта не получила ответа',
    EADDRNOTAVAIL: 'локальный адрес недоступен',
    EHOSTUNREACH: 'локальный адрес недостижим'
  }[lastError?.code] || 'состояние порта не определено';
  const counts = child.startupLineCounts || { stdout: 0, stderr: 0 };
  const diagnostic = child.startupLastDiagnostic || 'распознанных сообщений от ядра нет';
  const error = connectionError('CORE_READY_TIMEOUT', `${processName}: Windows не завершила запуск локального VPN-ядра за отведённое время.`);
  error.diagnostic = `${processName}: локальный порт не открылся за ${timeoutMs} мс; `
    + `процесс ${child.exitCode === null ? 'работает' : 'завершился'}; ${socketResult}; `
    + `вывод: stdout ${counts.stdout}, stderr ${counts.stderr}; последний признак: ${diagnostic}`;
  throw error;
}

function validateCoreConfig(executable, args, fallbackMessage, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(connectionError('ABORT_ERR', 'Подключение отменено.'));
    const check = spawn(executable, args, { windowsHide: true });
    let stderr = '';
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (error) { try { check.kill('SIGKILL'); } catch {} reject(error); } else resolve();
    };
    const cancel = () => finish(connectionError('ABORT_ERR', 'Подключение отменено.'));
    const timer = setTimeout(() => finish(connectionError('LOCAL_CONFIG', 'Проверка конфигурации не завершилась за 5 секунд.')), 5000);
    signal?.addEventListener('abort', cancel, { once: true });
    check.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    check.on('error', finish);
    check.on('exit', (code) => finish(code === 0 ? undefined : connectionError('LOCAL_CONFIG', `${fallbackMessage} ${coreDiagnostic(stderr)}`)));
  });
}

function cancelAutomaticRecovery({ clearWarning = true, clearFailures = true } = {}) {
  connectionNotices.cancel();
  if (autoReconnectTimer) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = undefined;
  }
  if (warningClearTimer) {
    clearTimeout(warningClearTimer);
    warningClearTimer = undefined;
  }
  if (clearFailures) failedServerIds.clear();
  if (clearWarning) state.warning = '';
  automaticRecoveryActive = false;
}

function isRecoverableTunnelError(error) {
  if (['cancelled', 'local', 'profile'].includes(classifyConnectionError(error))) return false;
  if (['NO_WORKING_SERVER', 'NO_CANDIDATES', 'AUTH_FAILED', 'DNS_FAILED'].includes(error?.code)) return false;
  const message = String(error?.message || error);
  return !/добавьте хотя бы одно приложение|Сначала выберите сервер|не найден|Переустановите приложение|не удалось подобрать свободный адрес|права администратора/i.test(message);
}

function assertRecoveryActive(automatic) {
  if (automatic && !automaticRecoveryActive) {
    const error = new Error('Автоматическое переподключение отменено пользователем.');
    error.code = 'RECOVERY_CANCELLED';
    throw error;
  }
}

function assertTunnelOperation(operationId, automatic) {
  if (operationId !== tunnelOperationId) {
    const error = new Error('Операция подключения отменена новой командой.');
    error.code = 'TUNNEL_SUPERSEDED';
    throw error;
  }
  assertRecoveryActive(automatic);
}

function isTunnelActive() {
  return Boolean(coreProcess || xrayProcess)
    || ['connecting', 'connected', 'reconnecting', 'disconnecting'].includes(state.status);
}

function nextFailoverServer(failedId) {
  const unavailableIds = new Set(failedServerIds);
  for (const [id, latency] of serverLatencies) {
    if (latency.status === 'auth-error' && Date.now() - latency.checkedAt < 60000) unavailableIds.add(id);
  }
  unavailableIds.add(failedId);
  const memory = selectionHistory();
  return preferPrepared(rankCandidates(servers().filter(candidate => isSupportedTransport(candidate.transport)), {
    history: memory.history, lastSuccessfulId: memory.lastSuccessfulId, failedIds: unavailableIds
  }), activePool)[0];
}

function scheduleFailover(reason) {
  if (networkSuspended || electronNet?.isOnline() === false) {
    void pauseForNetwork(networkSuspended ? 'suspend' : 'offline');
    return;
  }
  if (autoReconnectTimer) return;
  if (state.connectionStrategy === 'manual') {
    if (coreProcess && activeHealthPort) {
      connectionNotices.lost('Выбранный сервер недоступен. Трафик через VPN не проходит. Ожидаем восстановления этого сервера.');
      awaitingServerRecovery = true;
      state.status = 'reconnecting';
      state.error = '';
      state.warning = 'Выбранный сервер недоступен. Ожидаем его восстановления. Исключения продолжают работать напрямую.';
      log(`Сервер недоступен: ${reason}. Локальный туннель сохранён; проверяем тот же сервер каждые 10 секунд.`, 'server-unavailable');
      pushState();
      return;
    }
    awaitingServerRecovery = false;
    connectionNotices.stopped();
    const operationId = tunnelOperationId;
    void stopTunnel().then(() => {
      if (tunnelOperationId !== operationId + 1) return;
      state.status = 'error';
      state.error = `Выбранный сервер недоступен. ${reason}`;
      connectionNotices.failed();
      pushState();
    });
    return;
  }
  const switchTrace = beginServerSwitch('авто');
  switchTrace('Сбой обнаружен', switchNetworkState());
  connectionNotices.lost();
  const failedId = state.selectedServerId;
  automaticRecoveryActive = true;
  const failed = servers().find((item) => item.id === failedId);
  recordResult(selectionHistory().history, failedId, { status: 'error', reason: 'network' });
  if (failedId) failedServerIds.add(failedId);
  const next = nextFailoverServer(failedId);
  if (next) switchTrace('Резерв выбран', journalProfileLabel(next.id, next.transport));
  const disconnectId = manualDisconnectId;

  state.error = '';
  if (!next) {
    switchTrace('Автопереключение завершено', 'нет доступного резерва');
    connectionNotices.failed();
    automaticRecoveryActive = false;
    const warning = failedServerIds.size > 1
      ? 'Все совместимые серверы этой подписки недоступны. Автопереключение остановлено.'
      : 'Сервер недоступен, а другого совместимого сервера в этой подписке нет.';
    state.status = 'error';
    state.warning = warning;
    pushState();
    void stopTunnel({ keepRecovery: true }).then(() => {
      if (manualStopSince(disconnectId)) return;
      state.status = 'error';
      state.warning = warning;
      log(`Автопереключение остановлено: ${reason}`, 'server-unavailable');
      pushState();
    });
    return;
  }

  const failedName = failed?.name || 'Текущий сервер';
  state.status = 'reconnecting';
  state.warning = `Сервер «${failedName}» недоступен. Через 2 секунды переключимся на «${next.name}».`;
  log(`Сервер недоступен: ${reason}. Запланировано переключение на ${next.name}.`, 'reconnecting');
  pushState();

  const subscriptionId = state.activeSubscriptionId;
  autoReconnectTimer = setTimeout(async () => {
    autoReconnectTimer = undefined;
    if (subscriptionId !== state.activeSubscriptionId) return;
    try {
      const available = servers();
      const candidate = available.find((item) => item.id === next.id);
      if (!candidate) throw new Error('Резервный сервер больше не доступен в подписке.');
      state.selectedServerId = candidate.id;
      const saved = subscriptions();
      const active = saved.find((item) => item.id === state.activeSubscriptionId);
      if (active) {
        active.selectedServerId = candidate.id;
        storeSubscriptions(saved);
      }
      await saveState();
      if (manualStopSince(disconnectId) || !automaticRecoveryActive) return;
      pushState();
      await startTunnel({ automatic: true, switchTrace });
    } catch (error) {
      if (manualStopSince(disconnectId)) return;
      switchTrace('Автопереключение завершилось ошибкой');
      automaticRecoveryActive = false;
      state.status = 'error';
      state.warning = `Не удалось автоматически переключить сервер: ${error.message}`;
      connectionNotices.failed();
      pushState();
    }
  }, 2000);
  autoReconnectTimer.unref?.();
}

async function stopTunnel({ keepRecovery = false, immediate = false, operationId, keepNetwork = false } = {}) {
  speedTestController?.abort();
  googleRegionController?.abort();
  serverSwitchProbe?.abort();
  awaitingServerRecovery = false;
  clearTimeout(networkRetryTimer);
  if (operationId === undefined && !keepNetwork) { networkRetryAttempt = 0; networkRetryAt = 0; }
  reserveController?.abort();
  clearTimeout(reserveTimer);
  if (!keepNetwork) networkReconnect = false;
  activePool = undefined;
  const activeOperationId = operationId ?? ++tunnelOperationId;
  connectionController?.abort();
  latencyController?.abort();
  const pendingSelection = selectionInFlight;
  if (!keepRecovery) cancelAutomaticRecovery();
  confirmingConnection = false;
  if (!keepRecovery) state.error = '';
  const coreConfigToRemove = coreConfigPath;
  const xrayConfigToRemove = xrayConfigPath;
  if (!coreProcess && !xrayProcess) {
    activeHealthPort = 0;
    await removeRuntimeConfig(coreConfigToRemove);
    await removeRuntimeConfig(xrayConfigToRemove);
    if (pendingSelection) await pendingSelection.catch(() => {});
    if (activeOperationId === tunnelOperationId) {
      state.status = 'disconnected';
      pushState();
    }
    return;
  }
  const coreToStop = coreProcess;
  const xrayToStop = xrayProcess;
  coreToStop?.sessionTelemetry?.resetExit();
  coreProcess = null;
  xrayProcess = null;
  activeHealthPort = 0;
  state.status = immediate ? 'disconnected' : 'disconnecting';
  pushState();
  await Promise.all([
    stopProcess(coreToStop, { force: immediate }),
    stopProcess(xrayToStop, { force: immediate })
  ]);
  await removeRuntimeConfig(coreConfigToRemove);
  await removeRuntimeConfig(xrayConfigToRemove);
  if (activeOperationId === tunnelOperationId) {
    state.status = 'disconnected';
    pushState();
  }
}

function selectionHistory() {
  // Store a hash only; interface addresses never enter diagnostics or preferences.
  const interfaces = Object.entries(os.networkInterfaces())
    .filter(([name]) => !/temple|browsec|tun|tap|loopback/i.test(name))
    .flatMap(([name, entries]) => entries.filter(item => !item.internal && item.family === 'IPv4')
      .map(item => `${name}:${item.mac}:${item.address}`)).sort();
  const key = crypto.createHash('sha256').update(JSON.stringify([state.activeSubscriptionId, interfaces])).digest('hex');
  for (const [id, entry] of Object.entries(connectionMemory)) {
    if (Date.now() - (entry.updatedAt || 0) > HISTORY_TTL) delete connectionMemory[id];
  }
  const memory = connectionMemory[key] ||= { history: {}, lastSuccessfulId: '', updatedAt: Date.now() };
  memory.updatedAt = Date.now();
  return memory;
}

async function pauseForNetwork(cause = 'offline') {
  if (networkTransition) return networkTransition;
  if (networkReconnect && !coreProcess && !connectionController) return;
  if (!isTunnelActive()) return;
  const causeLabel = {
    suspend: 'сон компьютера',
    interfaces: 'смена сетевых интерфейсов',
    offline: 'Windows сообщает об отсутствии сети'
  }[cause] || 'изменение доступности сети';
  if (cause === 'suspend') journalActivity.finishOutage('suspended');
  log(`VPN приостановлен: ${causeLabel}.`, cause === 'offline' && state.status === 'connected' ? 'network-offline' : 'paused');
  networkRecheckNeeded = false;
  networkReconnect = true;
  networkRetryAt = 0;
  const pending = (async () => {
    await stopTunnel({ keepNetwork: true });
    if (!networkReconnect) return;
    state.status = 'reconnecting';
    state.warning = networkSuspended ? 'Компьютер спит. VPN восстановится после пробуждения.'
      : 'Ожидаем восстановления сети…';
    log('Туннель остановлен; ожидаем восстановления сети.');
    pushState();
  })();
  networkTransition = pending;
  try { await pending; } finally { if (networkTransition === pending) networkTransition = undefined; }
}

async function checkChangedNetwork() {
  if (networkCheckInFlight || healthCheckInFlight || connectionController || !coreProcess || !activeHealthPort
    || !['connected', 'reconnecting'].includes(state.status)) return;
  const checkedCore = coreProcess;
  const checkedPort = activeHealthPort;
  const checkedServerId = state.selectedServerId;
  const checkedOperation = tunnelOperationId;
  const checkedSignature = networkSignature;
  const connectivityOptions = { staggerMs: probeStaggerMs(servers().find(item => item.id === checkedServerId)) };
  const stillCurrent = () => coreProcess === checkedCore && checkedCore.exitCode === null
    && activeHealthPort === checkedPort && state.selectedServerId === checkedServerId
    && tunnelOperationId === checkedOperation && networkSignature === checkedSignature
    && !networkSuspended && !networkReconnect && !networkTransition && electronNet?.isOnline() !== false
    && ['connected', 'reconnecting'].includes(state.status);
  const check = async () => {
    try { return await checkTunnelReadiness(checkedPort, undefined, undefined, connectivityOptions); }
    catch { return { status: 'error' }; }
  };
  networkRecheckNeeded = false;
  const pending = (async () => {
    // Share the health-check lock: a second monitor must not race this decision.
    healthCheckInFlight = true;
    try {
      log('Сеть изменилась; проверяем VPN без остановки туннеля.');
      let result = await check();
      if (!stillCurrent()) return;
      const confirmationDeadline = Date.now() + 10000;
      while (result.status !== 'ok') {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!stillCurrent()) return;
        result = await check();
        if (!stillCurrent()) return;
        if (result.status !== 'ok' && Date.now() >= confirmationDeadline) {
          log('После смены сети VPN недоступен в течение 10 секунд; восстанавливаем подключение.', 'network-failed');
          await pauseForNetwork('interfaces');
          return;
        }
      }
      if (activePool) activePool.activeConfirmedAt = Date.now();
      log('VPN доступен после смены сети; действующий туннель сохранён.', 'network-verified');
    } finally { healthCheckInFlight = false; }
  })();
  networkCheckInFlight = pending;
  try { await pending; }
  finally { if (networkCheckInFlight === pending) networkCheckInFlight = undefined; }
}

async function pollNetwork() {
  const signature = JSON.stringify(Object.entries(os.networkInterfaces())
    .filter(([name]) => !/temple|browsec|tun|tap|loopback/i.test(name))
    .flatMap(([name, entries]) => entries.filter(item => !item.internal)
      .map(item => `${name}:${item.address}`)).sort());
  const changed = networkSignature !== undefined && signature !== networkSignature;
  if (signature !== networkSignature) networkStableAt = Date.now();
  networkSignature = signature;
  if (!coreProcess || !activeHealthPort) networkRecheckNeeded = false;
  else if (changed) networkRecheckNeeded = true;
  if (networkSuspended || networkTransition) return;
  if (electronNet?.isOnline() === false) {
    await pauseForNetwork('offline');
    return;
  }
  // Other VPNs add/remove adapters while connecting. Keep the current tunnel
  // unless a protected check confirms that the settled network broke it.
  if (networkRecheckNeeded && !networkReconnect) {
    if (Date.now() - networkStableAt >= 2000) await checkChangedNetwork();
    return;
  }
  if (!networkReconnect || Date.now() - networkStableAt < 2000 || Date.now() < networkRetryAt) return;
  networkReconnect = false;
  log('Сеть доступна; повторная проверка подключения.');
  const operationId = tunnelOperationId;
  const disconnectId = manualDisconnectId;
  try { await startTunnel({ retry: true }); }
  catch {
    if (manualStopSince(disconnectId) || tunnelOperationId !== operationId + 1) return;
    state.status = 'error'; state.error = 'Не удалось восстановить VPN после смены сети.'; pushState();
  }
}

async function verifyServerBeforeSwitch(server) {
  if (state.status !== 'connected' || !coreProcess || !activeHealthPort || server.protocol === 'hysteria2') return true;
  const controller = new AbortController();
  serverSwitchProbe = controller;
  const operationId = tunnelOperationId;
  const child = coreProcess;
  const { signal } = controller;
  const profile = journalProfileLabel(server.id, server.transport);
  const stillCurrent = () => !signal.aborted && operationId === tunnelOperationId && child === coreProcess;
  try {
    const pool = activePool;
    const port = pool?.upstreamInterface && pool.key === poolKey(state, servers()) && pool.probePorts.get(server.id);
    let result;
    if (port) {
      result = await checkTunnelConnectivity(port, 5000, undefined, signal, { staggerMs: probeStaggerMs(server) });
    } else {
      const { interfaceName } = await detectWindowsDirectDns();
      if (!stillCurrent()) return false;
      if (interfaceName) {
        result = await probeServer(server, corePath(), xrayPath(), { signal, upstreamInterface: interfaceName });
      }
    }
    if (!stillCurrent()) return false;
    if (result?.status === 'ok') return true;
    if (result) serverLatencies.set(server.id, { status: result.status, ms: result.ms, kind: 'tunnel', checkedAt: Date.now() });
    state.warning = result ? 'Выбранный сервер не прошёл проверку. Текущий VPN сохранён.'
      : 'Не удалось определить физический интерфейс для проверки. Текущий VPN сохранён.';
    const reason = result?.status === 'timeout' ? 'тайм-аут' : result ? 'ошибка проверки' : 'физический интерфейс недоступен';
    log(`Профиль ${profile} не подтверждён (${reason}). Текущий VPN сохранён.`);
    pushState();
    return false;
  } catch (error) {
    if (!stillCurrent()) return false;
    throw error;
  } finally {
    if (serverSwitchProbe === controller) serverSwitchProbe = undefined;
  }
}

function hotSwitchUnavailable(pool) {
  if (!pool) return 'пул не подготовлен';
  if (!coreProcess || coreProcess.exitCode !== null || !activeHealthPort) return 'ядро или порт проверки недоступны';
  if (!['connected', 'reconnecting'].includes(state.status)) return 'состояние туннеля изменилось';
  if (pool.key !== poolKey(state, servers())) return 'конфигурация пула изменилась';
  if (!pool.members.has(state.selectedServerId)) return 'сервер вне пула';
  return undefined;
}

async function tryHotSwitch(automatic, operationId, switchTrace) {
  const pool = activePool;
  const unavailable = hotSwitchUnavailable(pool);
  if (unavailable) {
    switchTrace?.('Горячий путь недоступен', unavailable);
    return false;
  }
  connectionController?.abort();
  latencyController?.abort();
  reserveController?.abort();
  clearTimeout(reserveTimer);
  if (!automatic) cancelAutomaticRecovery();
  const controller = new AbortController();
  connectionController = controller;
  const child = coreProcess;
  const id = state.selectedServerId;
  const previousId = pool.activeId;
  const wasConnected = state.status === 'connected';
  const target = servers().find(item => item.id === id);
  const profile = journalProfileLabel(id, target?.transport);
  const closePreviousConnections = async (selectedId) => {
    try {
      const { closed, missed } = await closeOldOutboundConnections(pool, selectedId, controller.signal);
      if (closed || missed) switchTrace?.('Старые соединения селектора', `закрыто: ${closed}, без подтверждения: ${missed}`);
    } catch {
      if (!controller.signal.aborted) switchTrace?.('Не удалось проверить старые соединения селектора');
    }
  };
  let phase = 'выбор выхода в ядре';
  let outboundChanged = false;
  child.sessionTelemetry?.resetExit();
  state.status = 'connecting'; state.error = ''; pushState();
  try {
    switchTrace?.('Запрос к селектору', profile);
    await selectOutbound(pool, id, controller.signal);
    outboundChanged = true;
    switchTrace?.('Селектор подтвердил смену');
    await closePreviousConnections(id);
    phase = 'проверка защищённого соединения';
    const result = await waitForVerifiedTunnel(child, activeHealthPort, 8000, controller.signal,
      message => log(`Переключение на профиль ${profile}. ${message}`), { staggerMs: probeStaggerMs(target) });
    assertTunnelOperation(operationId, automatic);
    if (child !== coreProcess || child.exitCode !== null) throw new Error('Core stopped');
    switchTrace?.('Новый выход ответил на защищённую проверку');
    pool.activeId = id;
    pool.activeConfirmedAt = Date.now();
    const memory = selectionHistory();
    recordResult(memory.history, id, result); memory.lastSuccessfulId = id;
    serverLatencies.set(id, result);
    phase = 'сохранение состояния';
    await saveState();
    assertTunnelOperation(operationId, automatic);
    if (child !== coreProcess || child.exitCode !== null) throw new Error('Core stopped');
    state.status = 'connected'; state.warning = ''; automaticRecoveryActive = false;
    networkRetryAttempt = 0; networkRetryAt = 0;
    failedServerIds.clear();
    switchTrace?.('Горячее переключение завершено', switchNetworkState());
    connectionNotices.connected(servers().find(item => item.id === id)?.name || 'VPN');
    log(`Сервер переключён без перезапуска TUN. Защищённое соединение проверено. Профиль ${profile}.`, 'switched');
    scheduleReserveCheck();
    pushState();
    return true;
  } catch (error) {
    if (controller.signal.aborted || operationId !== tunnelOperationId) {
      switchTrace?.('Горячее переключение отменено', phase);
      return true;
    }
    const reason = error?.code === 'AUTH_FAILED' ? 'сервер отклонил авторизацию'
      : child.exitCode !== null ? 'ядро завершилось' : phase;
    switchTrace?.('Горячая проверка не пройдена', reason);
    if (!automatic && wasConnected && outboundChanged && previousId !== id && pool.activeId === previousId
      && coreProcess === child && child.exitCode === null) {
      let restored;
      try {
        switchTrace?.('Попытка вернуть прежний выход');
        await selectOutbound(pool, previousId, controller.signal);
        await closePreviousConnections(previousId);
        const previousServer = servers().find(item => item.id === previousId);
        restored = await checkTunnelReadiness(activeHealthPort, 3000, controller.signal, {
          staggerMs: probeStaggerMs(previousServer)
        });
      } catch { /* Continue to full verification if the previous route cannot be confirmed. */ }
      if (controller.signal.aborted || operationId !== tunnelOperationId) return true;
      if (restored?.status === 'ok' && coreProcess === child && child.exitCode === null) {
        state.selectedServerId = previousId;
        switchTrace?.('Прежний выход подтверждён', switchNetworkState());
        const saved = subscriptions();
        const active = saved.find(item => item.id === state.activeSubscriptionId);
        if (active) { active.selectedServerId = previousId; storeSubscriptions(saved); }
        pool.activeConfirmedAt = Date.now();
        let persisted = true;
        try { await saveState(); }
        catch { persisted = false; }
        if (controller.signal.aborted || operationId !== tunnelOperationId) return true;
        if (coreProcess !== child || child.exitCode !== null) return false;
        state.status = 'connected';
        state.warning = persisted ? 'Выбранный сервер не прошёл проверку. Предыдущий VPN восстановлен.'
          : 'Предыдущий VPN восстановлен. Не удалось сохранить выбор сервера.';
        log(`Быстрое переключение на профиль ${profile} не подтверждено (${reason}). Предыдущий VPN восстановлен без перезапуска TUN.`);
        scheduleReserveCheck();
        pushState();
        return true;
      }
    }
    log(`Быстрое переключение не подтверждено (${reason}). Выполняется полная проверка подключения. Профиль ${profile}.`);
    return false;
  } finally {
    if (connectionController === controller) connectionController = undefined;
  }
}

async function startTunnel({ automatic = false, retry = false, switchTrace } = {}) {
  serverSwitchProbe?.abort();
  if (!retry && !automatic) { networkRetryAttempt = 0; networkRetryAt = 0; }
  const operationId = ++tunnelOperationId;
  if (state.killSwitch !== 'off' && !isTunnelActive()) { state.status = 'connecting'; pushState(); }
  const reuseProtection = state.killSwitch !== 'off' && activePool?.activeId !== state.selectedServerId
    && !networkSuspended && electronNet?.isOnline() !== false && !hotSwitchUnavailable(activePool);
  switchTrace?.('Начало шага WFP', switchNetworkState());
  let reusedProtection;
  try { reusedProtection = await armGuard(coreProcess ? activeTunName : '-', reuseProtection); }
  catch (error) {
    switchTrace?.('Ошибка применения WFP');
    if (operationId === tunnelOperationId) { state.status = 'error'; state.error = error.message; pushState(); }
    throw error;
  }
  switchTrace?.(reusedProtection ? 'Фильтры WFP сохранены' : 'Шаг WFP завершён', switchNetworkState());
  if (operationId !== tunnelOperationId) {
    switchTrace?.('Переключение отменено');
    return;
  }
  if (networkSuspended || electronNet?.isOnline() === false) {
    switchTrace?.('Переключение приостановлено', 'сеть недоступна или система приостановлена');
    if (!isTunnelActive()) state.status = 'connecting';
    await pauseForNetwork(networkSuspended ? 'suspend' : 'offline');
    return;
  }
  networkReconnect = false;
  if (await tryHotSwitch(automatic, operationId, switchTrace)) return;
  if (operationId !== tunnelOperationId) return;
  switchTrace?.('Начато полное переподключение', switchNetworkState());
  const startedAt = Date.now();
  const stage = (message) => log(`[Подключение ${operationId}, +${Date.now() - startedAt} мс] ${message}`);
  stage(automatic ? 'Автоматическое переключение сервера.' : retry ? 'Повторное подключение после смены сети.' : 'Подключение запрошено.');
  stage(`Среда: Temple Tunnel ${app.getVersion?.() || 'development'}; Windows/ОС ${os.release()}; архитектура ${process.arch}; упакованная сборка: ${app.isPackaged ? 'да' : 'нет'}.`);
  let startedCore;
  let startedXray;
  let coreConfigFile;
  let xrayConfigFile;
  await stopTunnel({ keepRecovery: automatic, operationId });
  stage('Предыдущий туннель остановлен.');
  if (operationId !== tunnelOperationId || (automatic && !automaticRecoveryActive)) return;
  let server = servers().find((item) => item.id === state.selectedServerId);
  if (!server) throw new Error('Сначала выберите сервер.');
  if (!isSupportedTransport(server.transport)) {
    throw new Error(`Сервер использует ${String(server.transport).toUpperCase()}, который пока не поддерживается. Выберите TCP, gRPC, WebSocket или HTTP.`);
  }
  const executable = corePath();
  if (!fs.existsSync(executable)) throw new Error('VPN-ядро sing-box не найдено. Переустановите приложение.');
  let useXray = server.transport === 'xhttp';
  const xrayExecutable = xrayPath();
  if (useXray && !fs.existsSync(xrayExecutable)) throw new Error('VPN-ядро Xray не найдено. Обновите приложение.');

  const ruleSetPaths = rulesPath();
  for (const rulePath of Object.values(ruleSetPaths)) {
    if (!fs.existsSync(rulePath)) throw new Error('Российские списки маршрутизации не найдены. Переустановите приложение.');
  }

  await fsp.mkdir(runtimeDir(), { recursive: true });
  if (operationId !== tunnelOperationId || (automatic && !automaticRecoveryActive)) return;
  const controller = new AbortController();
  connectionController = controller;
  const signal = controller.signal;
  const memory = selectionHistory();
  state.status = 'connecting';
  state.error = '';
  pushState();

  try {
    assertTunnelOperation(operationId, automatic);
    if (state.mode === 'selected' && !state.selectedApplications.length) {
      throw connectionError('LOCAL_CONFIG', 'Добавьте хотя бы одно приложение для VPN.');
    }
    const requestedServerId = server.id;
    const directDns = await detectWindowsDirectDns();
    assertTunnelOperation(operationId, automatic);
    const candidates = state.connectionStrategy === 'manual' ? [server]
      : rankCandidates(servers().filter(item => isSupportedTransport(item.transport)), {
        selectedId: server.id, lastSuccessfulId: memory.lastSuccessfulId,
        history: memory.history, failedIds: failedServerIds
      });
    const recentSuccess = candidates[0] && memory.history[candidates[0].id];
    const probeResults = [];
    // A disposable Hysteria session can occupy a server-side session slot after
    // Windows terminates its process. Authenticate only in the working core.
    const hysteriaCandidate = candidates.find(candidate => candidate.protocol === 'hysteria2');
    const directCandidate = async () => ({server:hysteriaCandidate,result:{
      resolvedServer:await resolveServer(hysteriaCandidate, undefined, 5000, signal)
    }});
    const pending = candidates[0]?.protocol === 'hysteria2' ? directCandidate()
      : selectWorkingServer(candidates.filter(candidate => candidate.protocol !== 'hysteria2'), (candidate, probeSignal) => {
      const label = crypto.createHash('sha256').update(candidate.id).digest('hex').slice(0, 12);
      stage(`Проверка кандидата ${label}; транспорт: ${candidate.transport}.`);
      return probeServer(candidate, executable, xrayExecutable, {
        signal: probeSignal,
        upstreamInterface: directDns.interfaceName,
        onStage: (name, ms) => stage(`Кандидат ${label}: ${name}, ${ms} мс.`)
      });
    }, {
      signal, concurrency: state.connectionStrategy === 'manual' ? 1 : 3,
      hedgeMs: hedgeDelay(recentSuccess, automatic),
      onResult: (candidate, result) => {
        probeResults.push({ candidate, result });
        // Network failures are committed only after another candidate proves the network works.
        if (['auth', 'profile'].includes(result.reason)) recordResult(memory.history, candidate.id, result);
        serverLatencies.set(candidate.id, { status: result.status, ms: result.ms, kind: 'tunnel', checkedAt: Date.now() });
        const label = crypto.createHash('sha256').update(candidate.id).digest('hex').slice(0, 12);
        stage(`Кандидат ${label}: ${result.status}; причина: ${result.reason || 'нет'}; ${result.ms ?? '—'} мс.`);
      }
    }).catch(error => {
      if (hysteriaCandidate && ['NO_WORKING_SERVER','AUTH_FAILED','PROFILE_INVALID','DNS_FAILED'].includes(error.code))
        return directCandidate();
      throw error;
    });
    selectionInFlight = pending;
    let selected;
    try { selected = await pending; }
    finally { if (selectionInFlight === pending) selectionInFlight = undefined; }
    assertTunnelOperation(operationId, automatic);
    server = selected.server;
    for (const { candidate, result } of probeResults) {
      if (!['auth', 'profile'].includes(result.reason)) recordResult(memory.history, candidate.id, result);
      if (result.status !== 'ok' && result.status !== 'cancelled') failedServerIds.add(candidate.id);
    }
    useXray = server.transport === 'xhttp' || selected.result.resolvedServer?.connectionEngine === 'xray';
    const resolvedServer = selected.result.resolvedServer;
    state.selectedServerId = server.id;
    state.warning = server.id !== requestedServerId ? `Проверяем сервер «${server.name}».` : '';
    pushState();
    stage('Сервер выбран; готовим проверку основного туннеля.');
    stage(`DNS готов; сервер: ${crypto.createHash('sha256').update(server.id).digest('hex').slice(0, 12)}; транспорт: ${server.transport}; режим: ${state.mode}.`);
    assertTunnelOperation(operationId, automatic);
    stage(`Прямой DNS: UDP IPv4; источник ${directDns.source === 'windows-interface' ? 'сетевой интерфейс Windows' : 'резервный публичный резолвер'}; маршрут direct; физический выход ${directDns.interfaceName ? 'зафиксирован' : 'не определён, используется auto-detect'}.`);
    const poolCandidates = [resolvedServer, ...rankCandidates(servers().filter(item => isSupportedTransport(item.transport)
      && (useXray || item.transport !== 'xhttp')), { history: memory.history })]
      .filter((item, index, all) => all.findIndex(candidate => candidate.id === item.id) === index).slice(0, 5);
    const bridgePorts = new Map();
    let bridgePort = 0;
    if (useXray) {
      bridgePort = await allocateLoopbackPort(true);
      bridgePorts.set(server.id, bridgePort);
      assertTunnelOperation(operationId, automatic);
      const bridgeMembers = [{ server: resolvedServer, port: bridgePort }];
      const resolvedBackups = await Promise.all(poolCandidates.filter(item =>
        (item.transport === 'xhttp' || (item.transport === 'tcp' && item.security === 'reality')) && item.id !== server.id)
        .map(async item => { try { return await resolveServer(item, undefined, 300, signal); } catch { return null; } }));
      assertTunnelOperation(operationId, automatic);
      for (const backup of resolvedBackups.filter(Boolean)) {
        const port = await allocateLoopbackPort(true);
        bridgePorts.set(backup.id, port); bridgeMembers.push({server:backup, port});
      }
      const xrayConfig = buildXrayGroup(bridgeMembers, directDns.interfaceName);
      assertTunnelOperation(operationId, automatic);
      xrayConfigFile = path.join(runtimeDir(), `xray-${crypto.randomUUID()}.json`);
      xrayConfigPath = xrayConfigFile;
      await fsp.writeFile(xrayConfigFile, JSON.stringify(xrayConfig, null, 2), { mode: 0o600 });
      try {
        await validateCoreConfig(xrayExecutable, ['run', '-test', '-c', xrayConfigFile], 'Проверка XHTTP-конфигурации завершилась ошибкой.', signal);
      } catch(error) {
        if (signal.aborted || bridgeMembers.length < 2) throw error;
        bridgePorts.clear(); bridgePorts.set(server.id, bridgePort);
        await fsp.writeFile(xrayConfigFile, JSON.stringify(buildXrayConfig({server:resolvedServer,socksPort:bridgePort,upstreamInterface:directDns.interfaceName})), {mode:0o600});
        await validateCoreConfig(xrayExecutable, ['run', '-test', '-c', xrayConfigFile], 'Проверка XHTTP-конфигурации завершилась ошибкой.', signal);
        stage('Некорректный резерв XHTTP исключён; основной профиль сохранён.');
      }
      stage('Конфигурация Xray проверена.');
      assertTunnelOperation(operationId, automatic);

      const xrayChild = spawn(xrayExecutable, ['run', '-c', xrayConfigFile], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      startedXray = xrayChild;
      stage(`Запуск Xray: PID ${Number.isInteger(xrayChild.pid) ? xrayChild.pid : 'не получен'}.`);
      xrayProcess = xrayChild;
      attachCoreLogReader(xrayChild.stdout, line => readDiagnosticCoreLog(xrayChild, 'Xray', line, 'stdout'));
      attachCoreLogReader(xrayChild.stderr, line => readDiagnosticCoreLog(xrayChild, 'Xray', line, 'stderr'));
      xrayChild.on('error', (error) => {
        if (xrayProcess !== xrayChild) return;
        xrayChild.startError = error;
        if (state.status === 'connecting') return;
        state.status = 'error';
        state.error = `Ошибка Xray: ${error.message}`;
        pushState();
      });
      xrayChild.on('exit', (code) => {
        if (xrayProcess !== xrayChild) return;
        stage(`Xray завершился; код: ${Number.isInteger(code) ? code : 'не указан'}; последний признак: ${xrayChild.startupLastDiagnostic || 'распознанных сообщений нет'}.`);
        xrayProcess = null;
        removeRuntimeConfig(xrayConfigFile);
        if (state.status === 'connected' && activePool && !activePool.bridgeIds.has(activePool.activeId)) {
          for (const id of activePool.bridgeIds) {
            activePool.members.delete(id); activePool.probePorts.delete(id); activePool.checks.delete(id);
          }
          log('Резервный Xray остановился; работающий нативный туннель сохранён.');
          return;
        }
        activeHealthPort = 0;
        if (coreProcess) {
          const runningCore = coreProcess;
          coreProcess = null;
          try { runningCore.kill('SIGTERM'); } catch {}
        }
        if (!['connecting', 'disconnecting'].includes(state.status)) {
          log(`Xray завершился неожиданно: код ${Number.isInteger(code) ? code : 'не указан'}.`, 'core-exit');
          scheduleFailover(`XHTTP-движок остановился${code ? ` с кодом ${code}` : ''}`);
        }
      });
      await waitForLocalPort(xrayChild, bridgePort, 5000, 'Xray', signal);
      stage('Локальный порт Xray готов.');
      assertTunnelOperation(operationId, automatic);
    }

    const healthPort = await allocateLoopbackPort(true);
    assertTunnelOperation(operationId, automatic);
    const tunAddress = chooseTunAddress();
    // Wintun may still be deleting the previous adapter after process exit.
    // Reusing its name can race Windows PnP and fail with already-exists/not-found.
    const tunName = `temple-tun-${crypto.randomBytes(6).toString('hex')}`;
    const systemIPv6 = await detectWindowsIPv6();
    assertTunnelOperation(operationId, automatic);
    stage(systemIPv6.status === 'read'
      ? `Windows DisabledComponents: 0x${systemIPv6.components.toString(16)}; IPv6 TUN: ${systemIPv6.disabled ? 'отключён системной настройкой, используется IPv4' : 'включён'}.`
      : 'Системная настройка IPv6 не определена; сохраняем перехват IPv4 и IPv6.');
    const config = buildConfig({
      server: resolvedServer,
      customRouting: state.customRouting,
      dnsPreset: state.dnsPreset,
      ipv6Policy: state.ipv6Policy, dnsPolicy: state.dnsPolicy,
      directDns: directDns.server,
      upstreamInterface: directDns.interfaceName,
      applications: state.mode === 'bypass' ? state.bypassApplications : state.selectedApplications,
      mode: state.mode,
      russianSitesViaVpn: state.russianSitesViaVpn !== false,
      healthPort,
      bridgePort,
      tunAddress,
      tunName,
      systemIPv6Disabled: systemIPv6.disabled,
      systemIPv6Components: systemIPv6.components,
      ruleSetPaths,
      logBlockEvents: true
    });
    const tun = config.inbounds.find(item => item.type === 'tun');
    stage(`TUN: IPv4 ${tun.address.some(address => !address.includes(':')) ? 'включён' : 'выключен'}; IPv6 ${tun.address.some(address => address.includes(':')) ? 'включён' : 'выключен'}; стек ${tun.stack}; auto_route ${tun.auto_route}; strict_route ${tun.strict_route}; политика IPv6 ${state.ipv6Policy}; DNS ${state.dnsPolicy}; Kill switch ${state.killSwitch}.`);
    const configWithoutClash = JSON.stringify(config);
    const routeWithoutPool = { ...config.route, rules: config.route.rules.slice() };
    let clashApi = configureClashApi(config, await allocateLoopbackPort());
    const singleConfig = JSON.stringify(config);
    const probePorts = new Map();
    for (const candidate of poolCandidates) {
      if (candidate.protocol === 'hysteria2') continue;
      if (candidate.transport !== 'xhttp' || bridgePorts.has(candidate.id)) probePorts.set(candidate.id, await allocateLoopbackPort(true));
    }
    let pool = preparePool(config, resolvedServer, poolCandidates, clashApi, bridgePorts, probePorts);
    if (pool) {
      pool.key = poolKey(state, servers());
      pool.upstreamInterface = directDns.interfaceName;
    }
    assertTunnelOperation(operationId, automatic);
    coreConfigFile = path.join(runtimeDir(), `config-${crypto.randomUUID()}.json`);
    coreConfigPath = coreConfigFile;
    await fsp.writeFile(coreConfigFile, JSON.stringify(config, null, 2), { mode: 0o600 });
    try {
      await validateCoreConfig(executable, ['check', '-c', coreConfigFile], 'Проверка конфигурации завершилась ошибкой.', signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (pool) {
        pool = null;
        await fsp.writeFile(coreConfigFile, singleConfig, { mode: 0o600 });
        try {
          await validateCoreConfig(executable, ['check', '-c', coreConfigFile], 'Проверка конфигурации завершилась ошибкой.', signal);
          stage('Резервная группа отклонена ядром; используется проверенный основной профиль.');
        } catch (singleError) {
          if (signal.aborted) throw singleError;
          clashApi = undefined;
        }
      } else {
        clashApi = undefined;
      }
      if (!clashApi) {
        await fsp.writeFile(coreConfigFile, configWithoutClash, { mode: 0o600 });
        await validateCoreConfig(executable, ['check', '-c', coreConfigFile], 'Проверка конфигурации завершилась ошибкой.', signal);
        stage('Clash API отклонён ядром; счётчики трафика недоступны.');
      }
    }
    stage('Конфигурация sing-box проверена; запуск ядра.');
    assertTunnelOperation(operationId, automatic);

    const gracefulHost = process.platform === 'win32' && server.protocol === 'hysteria2';
    const hostExecutable = app.isPackaged ? path.join(process.resourcesPath, 'bin', 'core-host.exe')
      : path.join(__dirname, '..', 'vendor', 'core-host', 'core-host.exe');
    const child = spawn(gracefulHost ? hostExecutable : executable,
      gracefulHost ? [executable, coreConfigFile] : ['run', '-c', coreConfigFile], {
      windowsHide: true,
      stdio: [gracefulHost ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    child.gracefulHost = gracefulHost;
    stage(`Запуск sing-box: PID ${Number.isInteger(child.pid) ? child.pid : 'не получен'}; через core-host: ${gracefulHost ? 'да' : 'нет'}; обновлённое ядро: ${updatedCores ? 'да' : 'нет'}.`);
    child.stdin?.on('error', () => {});
    startedCore = child;
    coreProcess = child;
    child.singBoxConnections = new Map();
    attachCoreLogReader(child.stdout, line => readDiagnosticCoreLog(child, 'sing-box', line, 'stdout'));
    attachCoreLogReader(child.stderr, line => readDiagnosticCoreLog(child, 'sing-box', line, 'stderr'));
    child.on('error', (error) => {
      if (coreProcess !== child) return;
      stage(`ОС отклонила запуск sing-box; код: ${['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'UNKNOWN'].includes(error.code) ? error.code : 'не распознан'}.`);
      child.startError = error;
      if (state.status === 'connecting') return;
      state.status = 'error';
      state.error = error.message;
      pushState();
    });
    child.on('exit', (code) => {
      if (coreProcess !== child) return;
      const counts = child.startupLineCounts || { stdout: 0, stderr: 0 };
      stage(`sing-box завершился; код: ${Number.isInteger(code) ? code : 'не указан'}; stdout ${counts.stdout}, stderr ${counts.stderr}; последний признак: ${child.startupLastDiagnostic || 'распознанных сообщений нет'}.`);
      child.sessionTelemetry?.resetExit();
      coreProcess = null;
      activeHealthPort = 0;
      removeRuntimeConfig(coreConfigFile);
      if (xrayProcess) {
        const runningXray = xrayProcess;
        xrayProcess = null;
        try { runningXray.kill('SIGTERM'); } catch {}
      }
      if (!['connecting', 'disconnecting'].includes(state.status)) {
        log(`VPN-ядро завершилось неожиданно: код ${Number.isInteger(code) ? code : 'не указан'}.`, 'core-exit');
        scheduleFailover(`VPN-туннель остановился${code ? ` с кодом ${code}` : ''}`);
      } else {
        if (state.status === 'disconnecting') {
          state.status = 'disconnected';
          pushState();
        }
      }
    });

    if (state.killSwitch !== 'off') {
      await waitForLocalPort(child, healthPort, 8000, 'sing-box', signal);
      switchTrace?.('Начало шага WFP для нового TUN', `TUN=${tunName}`);
      await armGuard(tunName);
      switchTrace?.('Шаг WFP для нового TUN завершён', `TUN=${tunName}`);
      assertTunnelOperation(operationId, automatic);
    }
    activeTunName = tunName;
    const verifiedLatency = await waitForVerifiedTunnel(child, healthPort, 8000, signal, stage, {
      staggerMs: probeStaggerMs(server)
    });
    stage(`Защищённое соединение подтверждено; проверка: ${verifiedLatency.ms} мс.`);
    assertTunnelOperation(operationId, automatic);
    if (coreProcess !== child || child.exitCode !== null) throw connectionError('ENGINE_FAILED', 'VPN-ядро остановилось после проверки соединения.');
    switchTrace?.('Новый выход ответил на защищённую проверку');
    await removeRuntimeConfig(coreConfigFile);
    await removeRuntimeConfig(xrayConfigFile);
    assertTunnelOperation(operationId, automatic);
    activeHealthPort = healthPort;
    activePool = pool;
    if (pool) pool.activeConfirmedAt = Date.now();
    serverLatencies.set(server.id, verifiedLatency);
    recordResult(memory.history, server.id, verifiedLatency);
    memory.lastSuccessfulId = server.id;
    const saved = subscriptions();
    const active = saved.find(item => item.id === state.activeSubscriptionId);
    if (active) { active.selectedServerId = server.id; storeSubscriptions(saved); }
    await saveState();
    assertTunnelOperation(operationId, automatic);
    if (coreProcess !== child || child.exitCode !== null) throw connectionError('ENGINE_FAILED', 'VPN-ядро остановилось до завершения подключения.');
    child.sessionTelemetry = createSessionTelemetry(clashApi, healthPort);
    child.clashApi = clashApi;
    child.routePreview = { route: pool ? config.route : routeWithoutPool, executable,
      hasIpv6: tun.address.some(address => address.includes(':')) };
    child.leakTestDns = config.dns;
    state.status = 'connected';
    networkRetryAttempt = 0; networkRetryAt = 0;
    connectionNotices.connected(server.name);
    state.error = '';
    failedServerIds.clear();
    if (!automatic) state.warning = '';
    if (automatic) {
      automaticRecoveryActive = false;
      state.warning = `Подключение восстановлено через сервер «${server.name}».`;
      const successMessage = state.warning;
      warningClearTimer = setTimeout(() => {
        warningClearTimer = undefined;
        if (state.warning === successMessage) {
          state.warning = '';
          pushState();
        }
      }, 8000);
      warningClearTimer.unref?.();
    }
    log(useXray ? 'Соединение через Xray проверено и туннель запущен.' : 'VPN-соединение проверено и туннель запущен.',
      automatic ? 'recovered' : 'connected');
    switchTrace?.('Полное переподключение завершено', switchNetworkState());
    scheduleReserveCheck();
    pushState();
  } catch (error) {
    const staleOperation = operationId !== tunnelOperationId || error.code === 'TUNNEL_SUPERSEDED' || signal.aborted;
    switchTrace?.(staleOperation ? 'Полное переподключение отменено' : 'Полное переподключение завершилось ошибкой');
    if (!staleOperation && error.code === 'CORE_READY_TIMEOUT' && error.diagnostic)
      stage(`Диагностика запуска: ${error.diagnostic}`);
    if (coreProcess === startedCore) coreProcess = null;
    if (xrayProcess === startedXray) xrayProcess = null;
    if (!staleOperation) activeHealthPort = 0;
    await Promise.all([stopProcess(startedCore), stopProcess(startedXray)]);
    await removeRuntimeConfig(coreConfigFile);
    await removeRuntimeConfig(xrayConfigFile);
    if (staleOperation) return;
    state.status = 'error';
    state.warning = '';
    const reason = classifyConnectionError(error);
    state.error = ['NO_CANDIDATES', 'NO_WORKING_SERVER'].includes(error.code) ? error.message
      : reason === 'local' ? error.message : connectionErrorMessages[reason];
    stage(`Ошибка подключения: ${reason}; код: ${error.code || 'NETWORK_FAILED'}.`);
    if (startedCore && (['auth', 'profile'].includes(reason) || (reason === 'network' && state.connectionStrategy === 'auto'))) {
      recordResult(memory.history, server.id, {status:'error',reason});
      if (reason === 'network') failedServerIds.add(server.id);
    }
    await saveState();
    if (operationId !== tunnelOperationId) return;
    if (error.code === 'RECOVERY_CANCELLED' || (automatic && !automaticRecoveryActive)) {
      state.status = 'disconnected';
      state.error = '';
      pushState();
    } else if (['NO_WORKING_SERVER', 'DNS_FAILED'].includes(error.code)) {
      automaticRecoveryActive = false;
      networkReconnect = true;
      const delayMs = retryDelay(networkRetryAttempt++);
      networkRetryAt = Date.now() + delayMs;
      state.status = 'reconnecting'; state.error = '';
      state.warning = 'Рабочее соединение пока не найдено.';
      clearTimeout(networkRetryTimer);
      networkRetryTimer = setTimeout(() => void pollNetwork().catch(() => {}), delayMs);
      networkRetryTimer.unref?.();
      pushState();
    } else if (state.connectionStrategy === 'auto' && (isRecoverableTunnelError(error)
      || (startedCore && server.protocol === 'hysteria2' && error.code === 'AUTH_FAILED'))) {
      scheduleFailover(error.message);
    } else {
      automaticRecoveryActive = false;
      connectionNotices.failed();
      pushState();
    }
  } finally {
    if (connectionController === controller) connectionController = undefined;
  }
}

async function addSubscription({ name, source }) {
  const cleanSource = String(source || '').trim();
  if (!cleanSource) throw new Error('Введите ссылку подписки или VLESS-ключ.');
  const downloaded = await downloadSubscription(cleanSource);
  const disconnectId = manualDisconnectId;
  const saved = subscriptions();
  const id = crypto.randomUUID();
  const cleanName = String(name || '').trim().slice(0, 80) || `Подписка ${saved.length + 1}`;
  const selectedServerId = chooseServerId(downloaded, '');
  const tunnelRunning = isTunnelActive();

  saved.push({ id, name: cleanName, source: cleanSource, servers: downloaded, selectedServerId,
    metadata: downloaded.metadata || {}, importReport: downloaded.importReport || {}, updatedAt: Date.now() });
  storeSubscriptions(saved);
  state.activeSubscriptionId = id;
  state.selectedServerId = selectedServerId;
  state.subscriptionEncrypted = '';
  state.serversEncrypted = '';
  serverLatencies = new Map();
  await saveState();
  if (tunnelRunning && !manualStopSince(disconnectId)) await startTunnel();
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
  const disconnectId = manualDisconnectId;

  const active = stored.id === state.activeSubscriptionId;
  const tunnelRunning = isTunnelActive();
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
    serverLatencies = new Map();
  }
  await saveState();
  if (active && sourceChanged && tunnelRunning && !manualStopSince(disconnectId)) await startTunnel();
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
  const disconnectId = manualDisconnectId;

  const wasActive = removed.id === state.activeSubscriptionId;
  const tunnelRunning = isTunnelActive();
  saved.splice(index, 1);
  storeSubscriptions(saved);
  if (wasActive) {
    const next = saved.find(item => !item.hidden) || saved[0];
    state.activeSubscriptionId = next?.id || '';
    state.selectedServerId = next ? chooseServerId(next.servers, next.selectedServerId) : '';
    if (next) { next.selectedServerId = state.selectedServerId; next.hidden = false; }
    serverLatencies = new Map();
    storeSubscriptions(saved);
  }
  await saveState();
  if (wasActive && !manualStopSince(disconnectId)) {
    if (!saved.length) await manualDisconnect();
    else if (tunnelRunning) await startTunnel();
  } else pushState();
  return publicState();
}

async function selectSubscription(id) {
  const disconnectId = manualDisconnectId;
  const saved = subscriptions();
  const selectedSubscription = saved.find((item) => item.id === id);
  if (!selectedSubscription) throw new Error('Подписка не найдена.');
  if (selectedSubscription.id === state.activeSubscriptionId) return publicState();

  const tunnelRunning = isTunnelActive();
  selectedSubscription.selectedServerId = chooseServerId(
    selectedSubscription.servers,
    selectedSubscription.selectedServerId
  );
  selectedSubscription.hidden = false;
  storeSubscriptions(saved);
  state.activeSubscriptionId = selectedSubscription.id;
  state.selectedServerId = selectedSubscription.selectedServerId;
  serverLatencies = new Map();
  await saveState();
  if (tunnelRunning && !manualStopSince(disconnectId)) await startTunnel();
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
  const operationId = tunnelOperationId;
  const disconnectId = manualDisconnectId;
  const downloaded = await downloadSubscription(url);
  const saved = subscriptions();
  const storedActive = saved.find((item) => item.id === active.id);
  if (!storedActive || storedActive.source !== url || state.activeSubscriptionId !== active.id
      || operationId !== tunnelOperationId) return publicState();
  const tunnelRunning = isTunnelActive();
  if (automatic && tunnelRunning) {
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
  serverLatencies = new Map();
  await saveState();
  if (tunnelRunning && !automatic && !manualStopSince(disconnectId)) await startTunnel();
  else pushState();
  if (automatic) log(`Список серверов автоматически обновлён: ${downloaded.length}.`);
  return publicState();
  } finally { subscriptionUpdateInFlight = false; }
}

async function autoRefreshSubscription() {
  if (!activeSubscription() || ['connecting', 'disconnecting', 'reconnecting'].includes(state.status)) return;
  try { await refreshSubscription({ automatic: true }); }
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
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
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

app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  await loadState();
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption unavailable');
    fileLog = await createFileLog(path.join(app.getPath('userData'), 'logs'), {
    protect: value => safeStorage.encryptString(value),
    unprotect: value => safeStorage.decryptString(value),
    onError: () => {
      state.logs.push('Не удалось сохранить журнал на диск.');
      scheduleLogPush();
    }
  });
  } catch {
    log('Зашифрованный журнал недоступен. Запись на диск отключена.');
  }
  log(`Запуск Temple Tunnel ${app.getVersion()}; PID ${process.pid}.`);
  if (process.platform === 'win32') app.setAppUserModelId('local.templetunnel.app');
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
    if (event.sender !== mainWindow?.webContents || state.status !== 'connected' || !activeHealthPort) return null;
    const child = coreProcess;
    const operationId = tunnelOperationId;
    const telemetry = await child?.sessionTelemetry?.sample();
    return state.status === 'connected' && child === coreProcess && operationId === tunnelOperationId
      ? telemetry : null;
  });
  ipcMain.handle('google-region:cancel', () => { googleRegionController?.abort(); });
  ipcMain.handle('google-region:start', async (event, serverIds, interactiveConsent = false) => {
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
      const upstream = await detectWindowsDirectDns();
      for (const [index, server] of candidates.entries()) {
        if (index) await delay(1500, undefined, { signal: controller.signal }).catch(() => {});
        if (controller.signal.aborted) break;
        const context = { subscriptionId, serverId: server.id, index: index + 1, total: candidates.length };
        send({ ...context, status: 'checking' });
        const probe = await probeServer(server, corePath(), xrayPath(), {
          signal: controller.signal, upstreamInterface: upstream.interfaceName,
          timeoutMs: 16000 + (interactiveConsent ? CONSENT_TIMEOUT_MS : SEARCH_TIMEOUT_MS),
          withProxy: (port, signal) => checkGoogleRegion(port, signal, {
            interactiveConsent, onConsent: () => send({ ...context, status: 'waiting-for-consent' })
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
      const upstream = await detectWindowsDirectDns();
      const send = value => { if (!event.sender.isDestroyed()) event.sender.send('speed:progress', value); };
      for (const [index, server] of candidates.entries()) {
        if (controller.signal.aborted) break;
        const context = { subscriptionId, serverId: server.id, serverName: server.name, index: index + 1, total: candidates.length };
        send({ ...context, phase: 'warming' });
        const probe = await probeServer(server, corePath(), xrayPath(), {
          signal: controller.signal, upstreamInterface: upstream.interfaceName, timeoutMs: mode === 'full' ? 85000 : 30000,
          withProxy: async (proxyPort, signal) => {
            try {
              return await measureSpeed({ proxyPort, signal, mode,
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
  ipcMain.handle('storage:restore-backup', async () => {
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
  });
  ipcMain.handle('subscription:set', async (_event, input) => addSubscription(
    typeof input === 'string' ? { source: input } : (input || {})
  ));
  ipcMain.handle('subscription:update', async (_event, input) => updateSubscription(input || {}));
  ipcMain.handle('subscription:delete', async (_event, id) => deleteSubscription(String(id || '')));
  ipcMain.handle('subscription:select', async (_event, id) => selectSubscription(String(id || '')));
  ipcMain.handle('subscription:refresh', () => refreshSubscription());
  ipcMain.handle('servers:set-favorite', (_event, subscriptionId, serverId, favorite) => {
    const pending = favoriteSaveQueue.catch(() => {}).then(() => setServerFavorite(subscriptionId, serverId, favorite));
    favoriteSaveQueue = pending;
    return pending;
  });
  ipcMain.handle('update:check', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
      const offer = await signedUpdates.checkOnline(releaseChannel);
      if (offer.status === 'unpublished') return 'В канале обновлений пока нет подписанного релиза.';
      if (offer.status === 'current') return 'Новых версий нет.';
      const size = (offer.size / 1048576).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
      if (!await confirmApplicationUpdate(offer.version,
        `Подпись релиза проверена. Клиент скачает ${size} МиБ, проверит файл и откроет установщик.`,
        'Скачать и установить')) return 'Отменено.';
      event.sender.send('update:status', 'Скачиваем и проверяем установщик…');
      const generation = await signedUpdates.stageOnline(offer, releaseChannel);
      return await launchSignedInstaller(generation, offer.version);
    } finally { updateBusy = false; }
  });
  ipcMain.handle('update:install', async () => {
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
      const selected = await dialog.showOpenDialog(mainWindow,{title:'Подписанный пакет обновления',properties:['openFile'],filters:[{name:'Манифест обновления',extensions:['json']}]});
      if (selected.canceled) return 'Отменено.';
      const generation = await signedUpdates.stage(selected.filePaths[0]);
      if (generation.manifest.kind === 'app') return await launchSignedInstaller(generation);
      return await activateCoreUpdate(generation);
    } finally { updateBusy = false; }
  });
  ipcMain.handle('update:rollback', async () => {
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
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
      const running = isTunnelActive(); await stopTunnel({immediate:true});
      updatedCores = await signedUpdates.rollbackCores();
      if (running) await startTunnel();
      else if (state.killSwitch === 'always' || networkGuard?.active) await armGuard();
      return updatedCores ? 'Восстановлена предыдущая версия ядер.' : 'Восстановлены ядра из установщика приложения.';
    } finally { updateBusy = false; }
  });
  ipcMain.handle('network:diagnose', async () => {
    const port = activeHealthPort;
    if (!port || state.status !== 'connected') return 'Сначала подключите VPN. Проверка использует локальный выход VPN и не подтверждает отсутствие утечек всех приложений.';
    const server = servers().find(item => item.id === state.selectedServerId);
    const [tls, dns, guard] = await Promise.all([
      checkTunnelConnectivity(port, 5000, undefined, undefined, { staggerMs: probeStaggerMs(server) }),
      require('./dns-health').checkDns(port, 5000),
      networkGuard?.inspect().catch(() => null)
    ]);
    if (activeHealthPort !== port) return 'Подключение изменилось во время проверки. Повторите проверку.';
    const tun = Object.entries(os.networkInterfaces()).find(([name]) => name === activeTunName)?.[1] || [];
    return `Выход VPN: ${tls.status === 'ok' ? 'доступен' : 'ошибка'}. DNS через VPN: ${dns.status === 'ok' ? 'работает' : 'ошибка'}. IPv6-интерфейс: ${tun.some(a => a.family === 'IPv6') ? 'есть' : 'не обнаружен'}. Kill switch: ${guard === null ? 'не удалось проверить' : guard ? 'активен' : 'выключен'}. Это проверка VPN-выхода; для проверки утечек конкретного приложения нужен отдельный сетевой тест.`;
  });
  let leakTestBusy = false;
  ipcMain.handle('network:leak-test', async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    const child = coreProcess;
    const port = activeHealthPort;
    if (!port || state.status !== 'connected' || !child?.routePreview) return 'Сначала подключите VPN.';
    if (leakTestBusy) return 'Проверка уже выполняется.';
    const operationId = tunnelOperationId;
    const serverId = state.selectedServerId;
    const stillCurrent = () => child === coreProcess && port === activeHealthPort && operationId === tunnelOperationId
      && serverId === state.selectedServerId && !connectionController && state.status === 'connected';
    const changed = 'Подключение изменилось. Повторите проверку.';
    if (!stillCurrent()) return changed;
    const controller = new AbortController();
    leakTestBusy = true;
    const watch = setInterval(() => { if (!stillCurrent()) controller.abort(); }, 100);
    try {
      const report = await runLeakTest({ port, active: child.routePreview,
        dns: child.leakTestDns, signal: controller.signal });
      return !controller.signal.aborted && stillCurrent() ? report : changed;
    } finally {
      clearInterval(watch);
      leakTestBusy = false;
    }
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
  ipcMain.handle('subscription:organize', async (_event, change) => {
    storeSubscriptions(organizeSubscriptions(subscriptions(), state.activeSubscriptionId, change));
    await saveState(); pushState(); return publicState();
  });
  ipcMain.handle('servers:ping', () => {
    if (googleRegionController) throw new Error('Дождитесь окончания проверки страны по Google.');
    return refreshServerLatencies();
  });
  ipcMain.handle('recovery:cancel', async () => {
    cancelAutomaticRecovery({ clearWarning: false });
    await manualDisconnect();
    state.status = 'disconnected';
    state.error = '';
    state.warning = 'Автоматическое переподключение остановлено пользователем.';
    pushState();
    return publicState();
  });
  ipcMain.handle('apps:add', async () => {
    const disconnectId = manualDisconnectId;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите приложения',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Приложения Windows', extensions: ['exe'] }]
    });
    if (result.canceled) return publicState();
    const shouldRestart = isTunnelActive();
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
    if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await startTunnel();
    else { if (state.killSwitch === 'always' || networkGuard?.active) await armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('apps:open-process-picker', () => openProcessPicker());
  ipcMain.handle('apps:close-process-picker', (event) => {
    if (processPickerWindow?.webContents === event.sender) processPickerWindow.close();
  });
  ipcMain.handle('apps:list-running', async () => listRunningProcesses());
  ipcMain.handle('apps:add-process', async (_event, input) => {
    const disconnectId = manualDisconnectId;
    const processName = String(input?.processName || '').trim();
    if (!/^[^\\/:*?"<>|]+\.exe$/i.test(processName)) throw new Error('Укажите имя процесса из списка диспетчера задач.');
    const pid = Number(input?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Процесс больше не запущен. Обновите список процессов.');
    const filePath = await resolveRunningProcessPath(pid, processName, executeFile);
    if (state.killSwitch !== 'off' && !filePath)
      throw new Error('Не удалось определить EXE-файл этого процесса для Kill switch. Добавьте его кнопкой «EXE-файл».');
    const shouldRestart = isTunnelActive();
    const target = state.mode === 'bypass' ? state.bypassApplications : state.selectedApplications;
    const identity = (filePath || processName).toLowerCase();
    if (!target.some((item) => applicationIdentity(item) === identity
      || (!filePath && applicationProcessName(item).toLowerCase() === processName.toLowerCase()))) {
      const nameOnly = filePath ? target.findIndex(item => !item.path && applicationProcessName(item).toLowerCase() === processName.toLowerCase()) : -1;
      if (nameOnly !== -1) target.splice(nameOnly, 1);
      target.push({ name: path.basename(processName, '.exe'), processName, path: filePath, custom: true });
      await saveState();
      if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
      if (shouldRestart) await startTunnel();
      else { if (state.killSwitch === 'always' || networkGuard?.active) await armGuard(); pushState(); }
    }
    return publicState();
  });
  ipcMain.handle('routing:add-direct', async (_event, value) => {
    const disconnectId = manualDisconnectId;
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
    if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (isTunnelActive()) await startTunnel();
    else { if (state.killSwitch === 'always' || networkGuard?.active) await armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('routing:remove-direct', async (_event, value) => {
    const disconnectId = manualDisconnectId;
    const entry = String(value || '').trim().toLowerCase();
    if (!entry) return publicState();
    const customRouting = normalizeRouting({ ...state.customRouting, direct: state.customRouting.direct.filter((item) => item !== entry) });
    if (JSON.stringify(customRouting) === JSON.stringify(state.customRouting)) return publicState();
    state.customRouting = customRouting;
    await saveState();
    if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (isTunnelActive()) await startTunnel();
    else { if (state.killSwitch === 'always' || networkGuard?.active) await armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('apps:remove', async (_event, appPath) => {
    const disconnectId = manualDisconnectId;
    const shouldRestart = isTunnelActive();
    const listKey = state.mode === 'bypass' ? 'bypassApplications' : 'selectedApplications';
    const previousLength = state[listKey].length;
    const next = state[listKey].filter((item) => (item.path || item.processName) !== appPath);
    if (state.killSwitch !== 'off' && state.mode === 'selected' && !next.length) throw new Error('Сначала отключите Kill switch или добавьте другое приложение.');
    state[listKey] = next;
    if (state[listKey].length === previousLength) return publicState();
    await saveState();
    if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await startTunnel();
    else { if (state.killSwitch === 'always' || networkGuard?.active) await armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('apps:toggle', async (_event, application) => {
    const disconnectId = manualDisconnectId;
    if (state.mode !== 'selected') return publicState();
    const shouldRestart = isTunnelActive();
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
    if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await startTunnel();
    else { if (state.killSwitch === 'always' || networkGuard?.active) await armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('settings:update', async (_event, update) => {
    const disconnectId = manualDisconnectId;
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
      serverSwitchProbe?.abort();
      if (requestedServerId !== state.selectedServerId) {
        if (isTunnelActive()) {
          switchTrace = beginServerSwitch('вручную');
          switchTrace('Сервер выбран', `${journalProfileLabel(selected.id, selected.transport)} | ${switchNetworkState()}`);
          switchTrace('Начало предварительной проверки');
        }
        let accepted;
        try { accepted = await verifyServerBeforeSwitch(selected); }
        catch (error) {
          switchTrace?.('Ошибка предварительной проверки');
          throw error;
        }
        switchTrace?.(accepted ? 'Этап предварительной проверки завершён' : 'Смена отклонена на предварительной проверке');
        if (!accepted) return publicState();
      }
      if (manualStopSince(disconnectId)) return publicState();
    }
    const killSwitch = requestedKillSwitch ?? state.killSwitch;
    if (killSwitch !== 'off') guardArguments({ ...state, ...update, customRouting: customRouting || state.customRouting }, guardCores());
    const tunnelRunning = isTunnelActive();
    let routingChanged = false;
    let preferenceChanged = false;
    if (killSwitch !== state.killSwitch || (killSwitch === 'off' && networkGuard?.active)) {
      if (killSwitch === 'off') await networkGuard?.clear();
      else if (killSwitch === 'session' && !tunnelRunning) await networkGuard?.clear();
      else if (killSwitch === 'always' || tunnelRunning) {
        if (!networkGuard) throw new Error('Системная защита недоступна.');
        await networkGuard.apply({ ...state, ...update, killSwitch, customRouting: customRouting || state.customRouting }, guardCores(), tunnelRunning ? activeTunName : '-');
      }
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
    if (manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (tunnelRunning && routingChanged) await startTunnel({ switchTrace });
    else {
      if (!tunnelRunning && state.killSwitch === 'always') await armGuard();
      else if (!tunnelRunning && routingChanged && state.killSwitch === 'session' && networkGuard?.active) await armGuard();
      scheduleReserveCheck(); pushState();
    }
    return publicState();
  });
  ipcMain.handle('tunnel:toggle', async () => {
    if (isTunnelActive()) {
      log('Отключение VPN запрошено кнопкой приложения.', 'disconnect');
      await manualDisconnect();
    } else {
      await startTunnel();
    }
    return publicState();
  });
  ipcMain.handle('logs:activity', (_event, filter) => journalActivity.snapshot(filter));
  ipcMain.handle('logs:connections', async (event) => {
    if (event.sender !== mainWindow?.webContents || !coreProcess) return { status: 'inactive' };
    const child = coreProcess;
    if (state.status !== 'connected' || !child.clashApi) {
      return { status: state.status === 'connected' ? 'unavailable' : 'inactive' };
    }
    if (!child.activeConnectionsRequest) {
      child.activeConnectionsRequest = readActiveConnections(child.clashApi)
        .then(snapshot => ({ status: 'ready', ...snapshot }), () => ({ status: 'unavailable' }))
        .finally(() => { child.activeConnectionsRequest = undefined; });
    }
    const snapshot = await child.activeConnectionsRequest;
    return coreProcess === child && state.status === 'connected' ? snapshot : { status: 'inactive' };
  });
  ipcMain.handle('logs:preview-route', async (event, request) => {
    if (event.sender !== mainWindow?.webContents || state.status !== 'connected' || !coreProcess?.routePreview) {
      return { status: 'inactive' };
    }
    const child = coreProcess;
    const operationId = tunnelOperationId;
    try {
      const result = await previewRoute(child.routePreview, request);
      return coreProcess === child && operationId === tunnelOperationId && state.status === 'connected'
        ? result : { status: 'inactive' };
    } catch (error) {
      return error instanceof RoutePreviewInputError
        ? { status: 'invalid', message: error.message } : { status: 'unavailable' };
    }
  });
  ipcMain.handle('logs:export-activity', (_event, filter) => {
    const activity = journalActivity.snapshot(filter);
    const filenameTime = new Date(activity.end).toISOString().slice(0, 19).replace(/:/g, '-');
    return saveJournalText({
      title: 'Экспорт сводки за последние 15 минут',
      defaultPath: `Temple-Tunnel-15min-${filenameTime}Z.txt`,
      readText: () => formatJournalActivity(activity)
    });
  });
  ipcMain.handle('logs:open', async () => {
    const directory = path.join(app.getPath('userData'), 'logs');
    await fsp.mkdir(directory, { recursive: true });
    return shell.openPath(directory);
  });
  ipcMain.handle('logs:export', async () => {
    if (!fileLog) throw new Error('Зашифрованный журнал недоступен.');
    await saveJournalText({
      title: 'Экспорт очищенного журнала',
      defaultPath: `Temple-Tunnel-log-${new Date().toISOString().slice(0, 10)}.txt`,
      readText: fileLog.exportText
    });
  });

  signedUpdates = createUpdates(path.join(app.getPath('userData'),'updates'),await fsp.readFile(path.join(__dirname,'release-public.pem')),
    require('../package.json').version);
  try { updatedCores = await signedUpdates.current('cores'); }
  catch { state.warning = 'Сохранённое обновление не прошло проверку. Используются ядра из установщика.'; }
  const guardExecutable = app.isPackaged ? path.join(process.resourcesPath, 'bin', 'network-guard.exe')
    : path.join(__dirname, '..', 'vendor', 'network-guard', 'network-guard.exe');
  networkGuard = createGuard(guardExecutable);
  try {
    await networkGuard.inspect();
    if (state.killSwitch === 'always') await armGuard();
    else if (networkGuard.active) state.warning = 'После предыдущего завершения осталась блокировка Kill switch. Подключите VPN или отключите Kill switch в настройках.';
  } catch (error) { state.warning = error.message; }
  if (settingsReadOnly && !state.warning.includes('Не удалось открыть сохранённые настройки'))
    state.warning = `Не удалось открыть сохранённые настройки. Изменения заблокированы. ${state.warning}`;
  createWindow();
  void refreshRussianRules();
  void autoRefreshSubscription();
  subscriptionTimer = setInterval(() => void autoRefreshSubscription(), 60 * 60 * 1000);
  subscriptionTimer.unref?.();
  healthTimer = setInterval(() => void checkActiveTunnelHealth(), 10000);
  healthTimer.unref?.();
  powerMonitor?.on('suspend', () => { networkSuspended = true; void pauseForNetwork('suspend'); });
  powerMonitor?.on('resume', () => { networkSuspended = false; networkStableAt = Date.now(); });
  networkTimer = setInterval(() => void pollNetwork().catch(() => {}), 2000);
  networkTimer.unref?.();
  void pollNetwork();
});

let logFlushedOnQuit = false;
let logFlushInProgress = false;
app.on('before-quit', (event) => {
  if (!logFlushedOnQuit) {
    event.preventDefault();
    if (!logFlushInProgress) {
      logFlushInProgress = true;
      tunnelOperationId += 1;
      connectionController?.abort();
      latencyController?.abort();
      log('Завершение приложения.');
      Promise.allSettled([selectionInFlight, latencyRefreshInFlight]).then(async () => {
        await stopTunnel({ immediate: true }).catch(() => {});
        if (state.killSwitch === 'session') await networkGuard?.clear().catch(() => {});
        else if (state.killSwitch === 'always') await armGuard().catch(() => {});
        await fileLog?.flush().catch(() => {});
      }).finally(() => { logFlushedOnQuit = true; app.quit(); });
    }
    return;
  }
  clearInterval(subscriptionTimer);
  clearTimeout(networkRetryTimer);
  clearTimeout(reserveTimer);
  reserveController?.abort();
  clearInterval(networkTimer);
  networkReconnect = false;
  tunnelOperationId += 1;
  connectionController?.abort();
  latencyController?.abort();
  cancelAutomaticRecovery();
  if (logPushTimer) {
    clearTimeout(logPushTimer);
    logPushTimer = undefined;
  }
  activeHealthPort = 0;
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = undefined;
  }
  if (coreProcess) {
    try {
      if (coreProcess.gracefulHost) coreProcess.stdin.end('stop\n');
      else coreProcess.kill('SIGTERM');
    } catch {}
    coreProcess = null;
  }
  if (xrayProcess) {
    try { xrayProcess.kill('SIGTERM'); } catch {}
    xrayProcess = null;
  }
  if (coreConfigPath) {
    try { fs.rmSync(coreConfigPath, { force: true }); } catch {}
    coreConfigPath = undefined;
  }
  if (xrayConfigPath) {
    try { fs.rmSync(xrayConfigPath, { force: true }); } catch {}
    xrayConfigPath = undefined;
  }
});

app.on('window-all-closed', () => app.quit());
