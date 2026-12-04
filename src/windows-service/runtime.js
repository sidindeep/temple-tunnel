const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createTunnelController } = require('../tunnel-controller');
const { createJournalActivity } = require('../journal-activity');
const { createConnectionNotices } = require('../connection-notices');
const { normalizeRequest, VERSION, MAX_SERVERS, MAX_FRAME } = require('./protocol');
const { createServiceSessionStore } = require('./session-store');
const { createServiceDiagnostics } = require('./diagnostics');
const { probeServer } = require('../server-probe');
const { detectWindowsDirectDns } = require('../windows-dns');
const { validateRule, loadCachedRules, updateRules } = require('../rule-updater');
const { createLogExport } = require('./log-export');

function createServiceRuntime(root, createController = createTunnelController, store = createServiceSessionStore(root), fileLog) {
  const bin = path.join(root, 'bin');
  const state = { status: 'disconnected', error: '', warning: '', killSwitch: 'off', selectedServerId: '' };
  const journalActivity = createJournalActivity();
  const logExport = createLogExport(fileLog);
  let servers = [];
  let initialized = false;
  let busy = false;
  let failure;
  let closing = false;
  let sessionRequested = false;
  let guardUnavailable;
  let cachedRulePaths;
  let notice;
  let connection;

  function status() {
    const recovering = tunnel.recovering() || (busy && state.status === 'reconnecting');
    const connecting = connection && !connection.cancelled && (!connection.started || state.status === 'disconnected');
    return {
      status: connecting ? 'connecting' : recovering && state.status === 'disconnected' ? 'reconnecting' : state.status,
      serverId: state.selectedServerId, killSwitch: state.killSwitch,
      guardActive: tunnel.guardActive(), guardKnown: tunnel.guardKnown(),
      recovering, retryAt: tunnel.retryAt(), busy: busy || Boolean(connection),
      notice,
      failure: state.status === 'error' || state.status === 'reconnecting'
        || (state.status === 'disconnected' && state.error) ? failure : undefined
    };
  }

  const tunnel = createController(state, {
    runtimeDir: () => path.join(root, 'runtime'),
    corePath: () => path.join(bin, 'sing-box.exe'),
    xrayPath: () => path.join(bin, 'xray', 'xray.exe'),
    coreHostPath: () => path.join(bin, 'core-host.exe'),
    rulesPath: () => cachedRulePaths || ({
      geoipRu: path.join(bin, 'rules', 'geoip-ru.srs'),
      geositeRu: path.join(bin, 'rules', 'geosite-category-ru.srs')
    }),
    coreWasUpdated: () => false,
    isPackaged: () => true,
    appVersion: () => require('../../package.json').version,
    isOnline: () => undefined,
    recoverLocalCore: true,
    abortDiagnostics() { void diagnostics.stop(); },
    saveState: saveSession,
    subscriptions: () => [],
    servers: () => servers,
    storeSubscriptions() {},
    publicState: status,
    pushState() {},
    log(message, vpnEvent) {
      if (vpnEvent) journalActivity.recordVpn(vpnEvent);
      fileLog?.write(message);
    },
    onConnectionFailure(code) {
      failure = typeof code === 'string' && /^[A-Z_]{1,48}$/.test(code) ? code : 'NETWORK_FAILED';
    },
    journalActivity,
    connectionNotices: createConnectionNotices((title, body) => { notice = { id: randomUUID(), title, body }; })
  });

  const diagnostics = createServiceDiagnostics({
    async probe(server, options) {
      const { interfaceName } = await detectWindowsDirectDns();
      return probeServer(server, path.join(bin, 'sing-box.exe'), path.join(bin, 'xray', 'xray.exe'),
        { ...options, upstreamInterface: interfaceName });
    },
    async ping(targets, signal) {
      await tunnel.refreshServerLatencies(targets, signal);
      return targets.map(({ id }) => {
        const { status, ms, kind, checkedAt } = tunnel.latencyFor(id) || { status: 'unmeasured', ms: null, kind: 'tunnel' };
        return { id, status, ms, kind, checkedAt };
      });
    }
  });

  function saveSession() {
    if (closing) return Promise.resolve();
    return persist({ settings: state, servers, serverId: state.selectedServerId }, sessionRequested);
  }

  function persist(request, active) {
    if (!active && request.settings.killSwitch !== 'always') return store.clear();
    const record = normalizeRequest({ version: VERSION, command: active ? 'connect' : 'configure',
      settings: request.settings, servers: active ? request.servers : [],
      serverId: active ? request.serverId : '' });
    return store.save({ version: VERSION, ...record });
  }

  function loadSession(request) {
    servers = request.servers;
    Object.assign(state, request.settings, { selectedServerId: request.serverId });
  }

  function recoveryError(code) {
    state.status = 'error';
    failure = code;
  }

  async function connect(request, attempt) {
    closing = false;
    try { await persist(request, true); }
    catch {
      if (!attempt?.cancelled) recoveryError('SESSION_PERSIST_FAILED');
      throw new Error('Не удалось сохранить состояние сессии.');
    }
    if (closing || attempt?.cancelled) return;
    failure = undefined;
    sessionRequested = true;
    loadSession(request);
    if (attempt) {
      attempt.started = true;
      state.status = 'connecting';
      state.error = '';
    }
    if (state.connectionStrategy === 'manual') await startManualConnection();
    else await tunnel.startTunnel();
  }

  async function startManualConnection(options) {
    if (await tunnel.startManualConnection(options) !== false || closing) return;
    sessionRequested = false;
    await persist({ settings: state }, false);
  }

  function startConnection(run, failureCode = 'NETWORK_FAILED') {
    const attempt = { cancelled: false, started: false };
    connection = attempt;
    attempt.done = run(attempt).catch(() => {
      if (!attempt.cancelled && state.status !== 'error') recoveryError(failureCode);
    }).finally(() => { if (connection === attempt) connection = undefined; });
  }

  async function disconnect() {
    closing = true;
    const attempt = connection;
    if (attempt) attempt.cancelled = true;
    try { await persist({ settings: state }, false); }
    catch (error) {
      closing = false;
      if (attempt) attempt.cancelled = false;
      throw error;
    }
    await tunnel.manualDisconnect();
    await attempt?.done;
    sessionRequested = false;
    servers = [];
    if (state.killSwitch === 'session') state.killSwitch = 'off';
  }

  async function initialize() {
    const owner = await store.owner();
    const inspectFailure = await tunnel.initializeGuard(path.join(bin, 'network-guard.exe'), owner);
    initialized = true;
    if (!tunnel.guardKnown()) {
      guardUnavailable = inspectFailure === 'GUARD_FOREIGN' ? 'GUARD_FOREIGN' : 'GUARD_UNKNOWN';
      recoveryError(guardUnavailable);
      return;
    }
    let restored;
    try {
      const record = await store.load();
      if (record) {
        restored = normalizeRequest(record);
        if (restored.command !== 'connect' && !(restored.command === 'configure'
          && restored.settings.killSwitch === 'always' && !restored.servers.length)) throw new Error('Unexpected stored command.');
      }
    } catch {
      restored = undefined;
      recoveryError('SESSION_UNREADABLE');
    }
    if (tunnel.guardActive()) {
      state.killSwitch = 'session';
      if (!restored || restored.settings.killSwitch === 'off') {
        recoveryError('SESSION_UNREADABLE');
        restored = undefined;
      }
    }
    tunnel.startMonitoring();
    if (restored) {
      loadSession(restored);
      if (restored.command === 'connect') {
        sessionRequested = true;
        state.status = 'reconnecting';
        setImmediate(() => {
          if (!closing && !busy && state.status === 'reconnecting') startConnection(attempt => {
            attempt.started = true;
            return tunnel.startTunnel();
          }, 'SESSION_RECOVERY_FAILED');
        });
      } else if (!tunnel.guardActive()) {
        try { await tunnel.applyGuardSettings(state, false); }
        catch { recoveryError('SESSION_RECOVERY_FAILED'); }
      }
    }
  }

  const guardFields = settings => [settings.mode, settings.killSwitch,
    settings.selectedApplications, settings.bypassApplications, Boolean(settings.customRouting?.proxy?.length)];
  const routes = ({ connectionStrategy, ...settings }) => settings;
  const profiles = items => items.map(({ name, ...profile }) => profile);

  async function configure(request) {
    const wasActive = sessionRequested && tunnel.isTunnelActive();
    const previous = { settings: { ...state }, servers, serverId: state.selectedServerId };
    const previousSettings = wasActive ? normalizeRequest({ version: VERSION, command: 'configure', ...previous }).settings : undefined;
    const willConnect = wasActive && request.servers.length > 0;
    if (request.background && sessionRequested) {
      const current = previous.servers.find(item => item.id === previous.serverId);
      const replacement = request.servers.find(item => item.id === request.serverId);
      if (state.status !== 'connected' || !current || !replacement
        || JSON.stringify(profiles([current])) !== JSON.stringify(profiles([replacement]))
        || JSON.stringify(previousSettings) !== JSON.stringify(request.settings)) return 'stale-session';
      await persist(request, true);
      servers = request.servers;
      return undefined;
    }
    if (request.settings.killSwitch !== 'off') tunnel.validateGuardSettings(request.settings);
    let switchCheck;
    const manualSwitch = willConnect && request.settings.connectionStrategy === 'manual' && request.serverId !== state.selectedServerId;
    if (willConnect && !manualSwitch && state.status === 'connected' && request.serverId !== state.selectedServerId) {
      const selected = request.servers.find(item => item.id === request.serverId);
      switchCheck = await tunnel.verifyServerBeforeSwitch(selected);
      if (!switchCheck.ok) return 'unreachable-server';
    }

    await persist(request, willConnect);
    try {
      const guardChanged = JSON.stringify(guardFields(previous.settings)) !== JSON.stringify(guardFields(request.settings));
      if ((guardChanged && (tunnel.guardActive() || willConnect || request.settings.killSwitch === 'always'))
        || (request.settings.killSwitch === 'always' && !tunnel.guardActive())) {
        await tunnel.applyGuardSettings(request.settings, wasActive);
      }
    } catch (error) {
      await persist(previous, sessionRequested);
      throw error;
    }
    sessionRequested = willConnect;
    closing = false;
    loadSession(request);
    if (wasActive && !willConnect) {
      await tunnel.manualDisconnect();
    } else if (willConnect && (previous.serverId !== request.serverId
      || JSON.stringify(profiles(previous.servers)) !== JSON.stringify(profiles(request.servers))
      || JSON.stringify(routes(previousSettings)) !== JSON.stringify(routes(request.settings))
      || (state.status !== 'connected' && previousSettings.connectionStrategy !== state.connectionStrategy))) {
      if (manualSwitch) await startManualConnection();
      else await tunnel.startTunnel({ verifiedSwitch: switchCheck?.verifiedSwitch });
    } else if (!willConnect) {
      state.status = 'disconnected';
      failure = undefined;
    }
    return undefined;
  }

  async function dispatch(raw) {
    let request;
    try { request = normalizeRequest(raw); }
    catch { return { version: VERSION, ok: false, error: 'invalid-request' }; }
    if (!initialized) return { version: VERSION, ok: false, error: 'unavailable' };
    const success = result => ({ version: VERSION, ok: true, result });
    if (request.command === 'status') return success(status());
    if (request.command === 'update-ready') {
      if (busy || connection || tunnel.isTunnelActive() || !['disconnected', 'error'].includes(state.status) || state.killSwitch === 'always'
        || tunnel.recovering() || guardUnavailable) return success(false);
      try {
        const guard = await tunnel.inspectGuard();
        const templeAdapters = Object.keys(os.networkInterfaces()).some(name => /^temple-tun-/i.test(name));
        return success(guard === false && !templeAdapters && !busy && !connection && !tunnel.isTunnelActive());
      } catch { return success(false); }
    }
    if (request.command === 'connections') return success(await tunnel.activeConnections());
    if (request.command === 'preview') return success(await tunnel.routePreview(request.input));
    if (request.command === 'blocks') return success(journalActivity.snapshot().blocks);
    if (request.command === 'recent-log') {
      try {
        if (!fileLog) throw new Error('Service log unavailable');
        const entries = await fileLog.recentEntries();
        let remaining = MAX_FRAME - 128;
        // Keep the newest complete entries within one authenticated pipe response.
        for (let index = entries.length - 1; index >= 0; index--) {
          remaining -= Buffer.byteLength(JSON.stringify(entries[index])) + 1;
          if (remaining < 0) return success(entries.slice(index + 1));
        }
        return success(entries);
      } catch { return { version: VERSION, ok: false, error: 'log-unavailable' }; }
    }
    if (request.command === 'export-log') {
      try { return success(await logExport.start()); }
      catch { return { version: VERSION, ok: false, error: 'log-unavailable' }; }
    }
    if (request.command === 'read-log') return success(logExport.read(request.id, request.offset));
    if (request.command === 'journal') {
      const activity = journalActivity.snapshot(request.filter, request.minutes);
      const groups = [activity.blocks, activity.events, activity.outages];
      while (Buffer.byteLength(JSON.stringify(activity)) > MAX_FRAME - 128) {
        const group = groups.reduce((largest, entries) => entries.length > largest.length ? entries : largest, activity.rows);
        const remove = Math.ceil(group.length / 2);
        if (group === activity.rows) group.splice(group.length - remove);
        else group.splice(0, remove);
        activity.partial = true;
      }
      return success(activity);
    }
    if (request.command === 'telemetry') return success(await tunnel.readSessionTelemetry());
    if (request.command === 'diagnose') return success(await tunnel.diagnoseNetwork());
    if (request.command === 'leak-test') return success(await tunnel.leakTest());
    if (request.command === 'diagnostic-poll') return success(diagnostics.poll(request.id));
    if (request.command === 'diagnostic-stop') { void diagnostics.stop(request.id); return success(true); }
    if (guardUnavailable) return { version: VERSION, ok: false, error: 'operation-failed', result: status() };
    const switchingDuringRecovery = request.command === 'switch' && state.status === 'reconnecting';
    if (busy || (connection && request.command !== 'disconnect' && !switchingDuringRecovery)) {
      return { version: VERSION, ok: false, error: 'busy' };
    }
    if (request.command === 'probe-start' || request.command === 'ping-start') {
      const ticket = request.command === 'probe-start'
        ? diagnostics.startProbe(request.server, request.timeoutMs) : diagnostics.startPing(request.servers);
      return ticket ? success(ticket) : { version: VERSION, ok: false, error: 'diagnostic-busy' };
    }
    busy = true;
    try {
      if (request.command === 'connect') {
        if (tunnel.isTunnelActive() || (tunnel.guardActive() && (state.killSwitch !== 'always' || request.settings.killSwitch !== 'always'))) {
          return { version: VERSION, ok: false, error: 'disconnect-first' };
        }
        if (request.defer) startConnection(attempt => connect(request, attempt));
        else await connect(request);
      } else if (request.command === 'configure') {
        const reason = await configure(request);
        if (reason) return { version: VERSION, ok: false, error: reason, result: status() };
      } else if (request.command === 'switch') {
        const selected = servers.find(server => server.id === request.serverId) || request.server;
        if (!selected || !['connected', 'reconnecting'].includes(state.status)) {
          return { version: VERSION, ok: false, error: 'inactive-or-unknown-server' };
        }
        if (selected.id !== state.selectedServerId || switchingDuringRecovery) {
          if (connection) connection.cancelled = true;
          const trace = tunnel.beginServerSwitch('вручную');
          trace('Сервер выбран', tunnel.journalProfileLabel(selected.id, selected.transport));
          if (!servers.some(item => item.id === selected.id)) servers = [...servers.slice(0, MAX_SERVERS - 1), selected];
          state.selectedServerId = selected.id;
          state.connectionStrategy = 'manual';
          await startManualConnection({ switchTrace: trace });
        }
      } else {
        await disconnect();
      }
      return success({ ...status(), busy: false });
    } catch {
      return { version: VERSION, ok: false, error: 'operation-failed', result: { ...status(), busy: false } };
    } finally { busy = false; }
  }

  async function shutdown() {
    if (!initialized) return;
    initialized = false;
    closing = true;
    if (guardUnavailable) return fileLog?.flush();
    await persist({ settings: state }, false);
    await tunnel.beginShutdown();
    await connection?.done;
    await tunnel.shutdown();
    await diagnostics.stop();
    tunnel.finishShutdown();
    await fileLog?.flush();
  }

  async function refreshRules() {
    const cache = path.join(root, 'rule-cache');
    const validate = file => validateRule(path.join(bin, 'sing-box.exe'), file);
    cachedRulePaths = await loadCachedRules(cache, validate);
    try { cachedRulePaths = await updateRules(cache, validate); }
    catch { /* Continue with validated cached or bundled rules. */ }
  }

  return { initialize, dispatch, shutdown, refreshRules, suspend: tunnel.suspend, resume: tunnel.resume };
}

module.exports = { createServiceRuntime };
