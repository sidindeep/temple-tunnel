const { app, ipcMain, safeStorage, powerMonitor, events } = require('./service-platform');
const { createTunnelController } = require('./tunnel-controller');
const { createJournalActivity } = require('./journal-activity');
const { createServiceDiagnostics } = require('./service-diagnostics');
const journalActivity = createJournalActivity();
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { downloadSubscription, isSupportedTransport, isVlessPlaceholder } = require('./subscription');
const { buildConfig } = require('./singbox');
const { buildXrayConfig, buildXrayGroup } = require('./xray');
const { probeServer } = require('./server-probe');
const { connectionError, classifyConnectionError, connectionErrorMessages } = require('./connection-errors');
const { createConnectionNotices } = require('./connection-notices');
const { createFileLog, sanitizeLog } = require('./file-log');
const { normalizeRouting, normalizeDns } = require('./routing-settings');
const { organizeSubscriptions } = require('./subscription-organization');
const { normalizeKillSwitch, normalizeIpv6, normalizeDnsPolicy } = require('./security-settings');
const { createUpdateTransfer } = require('./service-update-transfer');
const { createLogExport } = require('./service-log-export');
const { createUpdates } = require('./signed-updates');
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
  finally { await tunnel.removeRuntimeConfig(file); }
}

let fileLog;
const connectionNotices = createConnectionNotices((title, body) => events.emit('notification', { title, body }));
const { validateRule, loadCachedRules, updateRules } = require('./rule-updater');
let cachedRulePaths;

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
  dnsPolicy: 'routing',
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
  recoverLocalCore: true,
  appVersion: () => app.getVersion?.() || 'development',
  isPackaged: () => app.isPackaged,
  isOnline: () => app.isOnline(),
  abortDiagnostics: () => { void diagnostics.stop(); },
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
const diagnostics = createServiceDiagnostics({ probe: probeForService });
let powerAttempt;

function probeForService(server, options) {
  return probeServer(server, corePath(), xrayPath(), options);
}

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
let settingsImportInFlight = false;
let settingsReadOnly = false;
let settingsBackupAvailable = false;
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
    state.dnsPolicy = normalizeDnsPolicy(stored.dnsPolicy || 'routing');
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
  if (app.isStopping?.()) throw new Error('Служба останавливается.');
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
    version: app.getVersion(), serviceAvailable: true, serviceMode: true,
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
      const latency = tunnel.latencyFor(id) || { status: 'pending', ms: null, kind: 'endpoint' };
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
    killSwitch: state.killSwitch, guardActive: tunnel.guardActive(), guardKnown: tunnel.guardKnown(),
    ipv6Policy: state.ipv6Policy, dnsPolicy: state.dnsPolicy,
    mode: state.mode,
    russianSitesViaVpn: state.russianSitesViaVpn !== false,
    status: state.status,
    error: state.error,
    warning: state.warning,
    storageReadOnly: settingsReadOnly,
    storageBackupAvailable: settingsBackupAvailable,
    recovering: tunnel.recovering(),
    retryAt: tunnel.retryAt(),
    logs: state.logs.slice(-120).map(formatLogEntry)
  };
}

function pushState() {
  events.emit('state:changed', publicState());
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
    if (requestedServerId !== state.selectedServerId && tunnel.isTunnelActive()) {
      switchTrace = tunnel.beginServerSwitch('вручную');
      switchTrace('Сервер выбран', `${tunnel.journalProfileLabel(selected.id, selected.transport)} | ${tunnel.switchNetworkState()}`);
    }
    if (tunnel.manualStopSince(disconnectId)) return publicState();
  }
  const killSwitch = requestedKillSwitch ?? state.killSwitch;
  if (killSwitch !== 'off') tunnel.validateGuardSettings({ ...state, ...update, customRouting: customRouting || state.customRouting });
  const tunnelRunning = tunnel.isTunnelActive();
  let routingChanged = false;
  let preferenceChanged = false;
  if (killSwitch !== state.killSwitch || (killSwitch === 'off' && tunnel.guardActive())) {
    await tunnel.applyGuardSettings({ ...state, ...update, killSwitch, customRouting: customRouting || state.customRouting }, tunnelRunning);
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

async function setTunnelEnabled(enabled) {
  if (typeof enabled !== 'boolean') return publicState();
  if (!enabled) {
    const attempt = powerAttempt;
    powerAttempt = undefined;
    if (attempt || tunnel.isTunnelActive()) {
      log('Отключение VPN запрошено кнопкой приложения.', 'disconnect');
      await tunnel.manualDisconnect();
      await attempt?.done;
    }
    return publicState();
  }
  if (powerAttempt || tunnel.isTunnelActive()) return publicState();
  const attempt = {};
  powerAttempt = attempt;
  state.status = 'connecting';
  state.error = '';
  const connect = state.connectionStrategy === 'manual' ? tunnel.startManualConnection : tunnel.startTunnel;
  attempt.done = connect().catch(error => {
    if (powerAttempt === attempt && state.status !== 'error') {
      state.status = 'error';
      state.error = error.message;
    }
  }).finally(() => {
    if (powerAttempt !== attempt) return;
    powerAttempt = undefined;
    pushState();
  });
  pushState();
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
  const tunnelRunning = tunnel.isTunnelActive();

  saved.push({ id, name: cleanName, source: cleanSource, servers: downloaded, selectedServerId,
    metadata: downloaded.metadata || {}, importReport: downloaded.importReport || {}, updatedAt: Date.now() });
  storeSubscriptions(saved);
  state.activeSubscriptionId = id;
  state.selectedServerId = selectedServerId;
  state.subscriptionEncrypted = '';
  state.serversEncrypted = '';
  tunnel.resetLatencies();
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
  const tunnelRunning = tunnel.isTunnelActive();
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
    tunnel.resetLatencies();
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
  const disconnectId = tunnel.manualDisconnectId();

  const wasActive = removed.id === state.activeSubscriptionId;
  const tunnelRunning = tunnel.isTunnelActive();
  saved.splice(index, 1);
  storeSubscriptions(saved);
  if (wasActive) {
    const next = saved.find(item => !item.hidden) || saved[0];
    state.activeSubscriptionId = next?.id || '';
    state.selectedServerId = next ? chooseServerId(next.servers, next.selectedServerId) : '';
    if (next) { next.selectedServerId = state.selectedServerId; next.hidden = false; }
    tunnel.resetLatencies();
    storeSubscriptions(saved);
  }
  await saveState();
  if (wasActive && !tunnel.manualStopSince(disconnectId)) {
    if (!saved.length) await tunnel.manualDisconnect();
    else if (tunnelRunning) await tunnel.startTunnel();
  } else pushState();
  return publicState();
}

async function selectSubscription(id) {
  const disconnectId = tunnel.manualDisconnectId();
  const saved = subscriptions();
  const selectedSubscription = saved.find((item) => item.id === id);
  if (!selectedSubscription) throw new Error('Подписка не найдена.');
  if (selectedSubscription.id === state.activeSubscriptionId) return publicState();

  const tunnelRunning = tunnel.isTunnelActive();
  selectedSubscription.selectedServerId = chooseServerId(
    selectedSubscription.servers,
    selectedSubscription.selectedServerId
  );
  selectedSubscription.hidden = false;
  storeSubscriptions(saved);
  state.activeSubscriptionId = selectedSubscription.id;
  state.selectedServerId = selectedSubscription.selectedServerId;
  tunnel.resetLatencies();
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
  const tunnelRunning = tunnel.isTunnelActive();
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
  tunnel.resetLatencies();
  await saveState();
  if (tunnelRunning && !automatic && !tunnel.manualStopSince(disconnectId)) await tunnel.startTunnel();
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

app.whenReady().then(async () => {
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
  ipcMain.handle('storage:restore-backup', async () => {
    if (!settingsReadOnly || !settingsBackupAvailable) throw new Error('Доступной резервной копии настроек нет.');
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
  ipcMain.handle('update:rollback', async () => {
    if (updateBusy) throw new Error('Дождитесь завершения текущего обновления.');
    updateBusy = true;
    try {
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
  ipcMain.handle('network:diagnose', () => tunnel.diagnoseNetwork());
  ipcMain.handle('network:leak-test', () => tunnel.leakTest());
  ipcMain.handle('session:telemetry', () => tunnel.readSessionTelemetry());
  ipcMain.handle('logs:activity', (_event, input) => journalActivity.snapshot(input?.filter, input?.minutes));
  ipcMain.handle('logs:recent', async () => (await fileLog?.recentEntries() || []).slice(-120).map(formatLogEntry));
  ipcMain.handle('logs:connections', () => tunnel.activeConnections());
  ipcMain.handle('logs:preview-route', (_event, input) => tunnel.routePreview(input));
  ipcMain.handle('diagnostic:start', (_event, input) => {
    const server = servers().find(item => item.id === input?.serverId && isSupportedTransport(item.transport));
    if (!server || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 90000) {
      throw new Error('Недопустимый сервер или таймаут проверки.');
    }
    const ticket = diagnostics.startProbe(server, input.timeoutMs);
    if (!ticket) throw new Error('Проверка уже выполняется.');
    return ticket;
  });
  ipcMain.handle('diagnostic:poll', (_event, id) => diagnostics.poll(id));
  ipcMain.handle('diagnostic:stop', async (_event, id) => { if (typeof id === 'string') await diagnostics.stop(id); });
  ipcMain.handle('subscription:organize', async (_event, change) => {
    storeSubscriptions(organizeSubscriptions(subscriptions(), state.activeSubscriptionId, change));
    await saveState(); pushState(); return publicState();
  });
  ipcMain.handle('servers:set-favorite', (_event, input) => setServerFavorite(input?.subscriptionId, input?.serverId, input?.favorite));
  ipcMain.handle('servers:ping', () => tunnel.refreshServerLatencies());
  ipcMain.handle('recovery:cancel', async () => {
    tunnel.cancelAutomaticRecovery({ clearWarning: false });
    await tunnel.manualDisconnect();
    state.status = 'disconnected';
    state.error = '';
    state.warning = 'Автоматическое переподключение остановлено пользователем.';
    pushState();
    return publicState();
  });
  ipcMain.handle('apps:add', async (_event, filePaths) => {
    const disconnectId = tunnel.manualDisconnectId();
    if (!Array.isArray(filePaths) || filePaths.length > 256 || filePaths.some(file =>
      typeof file !== 'string' || !path.win32.isAbsolute(file) || !/\.exe$/i.test(file) || file.length > 32767))
      throw new Error('Укажите корректные EXE-файлы приложений.');
    const shouldRestart = tunnel.isTunnelActive();
    const target = state.mode === 'bypass' ? state.bypassApplications : state.selectedApplications;
    const knownApplications = new Set(target.map(applicationIdentity).filter(Boolean));
    let changed = false;
    for (const filePath of filePaths) {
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
    else { if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('apps:list-running', async () => listRunningProcesses());
  ipcMain.handle('apps:add-process', async (_event, input) => {
    const disconnectId = tunnel.manualDisconnectId();
    const processName = String(input?.processName || '').trim();
    if (!/^[^\\/:*?"<>|]+\.exe$/i.test(processName)) throw new Error('Укажите имя процесса из списка диспетчера задач.');
    const pid = Number(input?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Процесс больше не запущен. Обновите список процессов.');
    const filePath = await resolveRunningProcessPath(pid, processName, executeFile);
    if (state.killSwitch !== 'off' && !filePath)
      throw new Error('Не удалось определить EXE-файл этого процесса для Kill switch. Добавьте его кнопкой «EXE-файл».');
    const shouldRestart = tunnel.isTunnelActive();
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
      else { if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard(); pushState(); }
    }
    return publicState();
  });
  ipcMain.handle('routing:add-direct', async (_event, value) => {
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
    if (tunnel.isTunnelActive()) await tunnel.startTunnel();
    else { if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('routing:remove-direct', async (_event, value) => {
    const disconnectId = tunnel.manualDisconnectId();
    const entry = String(value || '').trim().toLowerCase();
    if (!entry) return publicState();
    const customRouting = normalizeRouting({ ...state.customRouting, direct: state.customRouting.direct.filter((item) => item !== entry) });
    if (JSON.stringify(customRouting) === JSON.stringify(state.customRouting)) return publicState();
    state.customRouting = customRouting;
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (tunnel.isTunnelActive()) await tunnel.startTunnel();
    else { if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('apps:remove', async (_event, appPath) => {
    const disconnectId = tunnel.manualDisconnectId();
    const shouldRestart = tunnel.isTunnelActive();
    const listKey = state.mode === 'bypass' ? 'bypassApplications' : 'selectedApplications';
    const previousLength = state[listKey].length;
    const next = state[listKey].filter((item) => (item.path || item.processName) !== appPath);
    if (state.killSwitch !== 'off' && state.mode === 'selected' && !next.length) throw new Error('Сначала отключите Kill switch или добавьте другое приложение.');
    state[listKey] = next;
    if (state[listKey].length === previousLength) return publicState();
    await saveState();
    if (tunnel.manualStopSince(disconnectId)) { pushState(); return publicState(); }
    if (shouldRestart) await tunnel.startTunnel();
    else { if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('apps:toggle', async (_event, application) => {
    const disconnectId = tunnel.manualDisconnectId();
    if (state.mode !== 'selected') return publicState();
    const shouldRestart = tunnel.isTunnelActive();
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
    else { if (state.killSwitch === 'always' || tunnel.guardActive()) await tunnel.armGuard(); pushState(); }
    return publicState();
  });
  ipcMain.handle('settings:update', (_event, update) => updateTunnelSettings(update || {}));
  ipcMain.handle('tunnel:set-enabled', (_event, enabled) => setTunnelEnabled(enabled));
  ipcMain.handle('tunnel:toggle', () => setTunnelEnabled(!powerAttempt && !tunnel.isTunnelActive()));
  const logExport = createLogExport(async () => {
    if (!fileLog) throw new Error('Зашифрованный журнал недоступен.');
    return fileLog.exportText();
  });
  ipcMain.handle('logs:export', () => logExport.begin());
  ipcMain.handle('logs:read', (_event, input) => logExport.read(input));
  ipcMain.handle('storage:import', async (_event, input) => {
    if (settingsImportInFlight || settingsReadOnly || state.subscriptionEncrypted || state.subscriptionsEncrypted || fs.existsSync(dataFile()))
      throw new Error('Импорт разрешён только в пустое хранилище службы.');
    settingsImportInFlight = true;
    try {
      if (!input || typeof input !== 'object' || !Array.isArray(input.subscriptions) || !Array.isArray(input.servers))
        throw new Error('Некорректный формат переноса настроек.');
      const imported = { ...input.settings,
        subscriptionsEncrypted: encrypt(input.subscriptions), serversEncrypted: encrypt(input.servers),
        subscriptionEncrypted: input.subscription ? encrypt(String(input.subscription)) : '',
        routingEncrypted: encrypt(normalizeRouting(input.routing)), connectionMemoryEncrypted: encrypt(input.connectionMemory || {})
      };
      const contents = JSON.stringify(imported);
      validateStoredSettings(contents);
      settingsStore ||= createSettingsStore(dataFile());
      await settingsStore.save(contents); await loadState();
      if (settingsReadOnly) throw new Error('Перенесённые настройки не прошли проверку. Исходный файл GUI сохранён.');
      if (state.killSwitch === 'always') await tunnel.armGuard();
      pushState(); return publicState();
    } finally { settingsImportInFlight = false; }
  });

  signedUpdates = createUpdates(path.join(app.getPath('userData'),'updates'),await fsp.readFile(path.join(__dirname,'release-public.pem')),
    require('../package.json').version);
  const transfers = createUpdateTransfer(path.join(app.getPath('userData'), 'incoming'), signedUpdates,
    await fsp.readFile(path.join(__dirname, 'release-public.pem')), app.getVersion(), activateCoreUpdate);
  ipcMain.handle('update:begin', (_event, input) => transfers.begin(input));
  ipcMain.handle('update:chunk', (_event, input) => transfers.chunk(input));
  ipcMain.handle('update:finish', (_event, input) => transfers.finish(input));
  ipcMain.handle('update:abort', (_event, input) => transfers.abort(input));
  try { updatedCores = await signedUpdates.current('cores'); }
  catch { state.warning = 'Сохранённое обновление не прошло проверку. Используются ядра из установщика.'; }
  const guardExecutable = app.isPackaged ? path.join(process.resourcesPath, 'bin', 'network-guard.exe')
    : path.join(__dirname, '..', 'vendor', 'network-guard', 'network-guard.exe');
  await tunnel.initializeGuard(guardExecutable);
  if (settingsReadOnly && !state.warning.includes('Не удалось открыть сохранённые настройки'))
    state.warning = `Не удалось открыть сохранённые настройки. Изменения заблокированы. ${state.warning}`;

  void refreshRussianRules();
  void autoRefreshSubscription();
  subscriptionTimer = setInterval(() => void autoRefreshSubscription(), 60 * 60 * 1000);
  subscriptionTimer.unref?.();
  tunnel.startMonitoring();
  powerMonitor.on('suspend', tunnel.suspend);
  powerMonitor.on('resume', tunnel.resume);
});

let logFlushedOnQuit = false;
let logFlushInProgress = false;
app.on('before-quit', event => {
  if (logFlushedOnQuit) { tunnel.finishShutdown(); return; }
  event.preventDefault();
  if (logFlushInProgress) return;
  logFlushInProgress = true;
  clearInterval(subscriptionTimer);
  clearTimeout(logPushTimer);
  log('Завершение службы.');
  Promise.allSettled([diagnostics.stop(), tunnel.beginShutdown()]).then(async () => {
    await tunnel.shutdown();
    await saveQueue.catch(() => {});
    await fileLog?.flush().catch(() => {});
  }).finally(() => { logFlushedOnQuit = true; app.quit(); });
});
