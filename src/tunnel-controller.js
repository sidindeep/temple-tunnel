const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { buildConfig } = require('./singbox');
const { detectWindowsIPv6 } = require('./windows-ipv6');
const { detectWindowsDirectDns } = require('./windows-dns');
const { reserveLoopbackPort } = require('./loopback-port');
const { buildXrayConfig, buildXrayGroup } = require('./xray');
const { checkTunnelConnectivity, checkTunnelReadiness, probeStaggerMs } = require('./latency');
const { resolveServer, probeServer } = require('./server-probe');
const { recordResult, rankCandidates, selectWorkingServer, hedgeDelay, HISTORY_TTL } = require('./connection-selection');
const { connectionError, classifyConnectionError, connectionErrorMessages } = require('./connection-errors');
const { poolKey, preparePool, selectOutbound, closeOldOutboundConnections } = require('./tunnel-pool');
const { configureClashApi, createSessionTelemetry, readActiveConnections } = require('./session-telemetry');
const { previewRoute, RoutePreviewInputError } = require('./route-preview');
const { runLeakTest } = require('./leak-test');
const { nextReserve, preferPrepared, INTERVAL_MS } = require('./reserve-monitor');
const { retryDelay } = require('./retry-policy');
const { createGuard, guardArguments } = require('./network-guard');
const { spawn } = require('node:child_process');
const { isSupportedTransport } = require('./subscription');
const {
  coreDiagnostic, isLocalCoreFailure, attachCoreLogReader, readSingBoxConnection,
  CONNECTION_RESET_DIAGNOSTIC, CONNECTION_FAILURES, CONNECTION_ROUTE_LABELS
} = require('./file-log');

const FAST_FAILURE_MS = 1000;
const FAST_FAILURE_LIMIT = 3;
const FAST_RETRY_PAUSE_MS = 1000;

function createTunnelController(state, host) {
  let networkGuard;

  let activeTunName = '-';

  let manualDisconnectId = 0;

  function manualStopSince(disconnectId) { return manualDisconnectId !== disconnectId; }

  function guardCores() { return [process.execPath, host.corePath(), host.xrayPath()]; }

  async function armGuard(tun = '-', reuseExisting = false) {
    if (state.killSwitch === 'off') return;
    if (!networkGuard) throw new Error('Системная защита недоступна.');
    return networkGuard.apply(state, guardCores(), tun, { reuseExisting });
  }

  async function manualDisconnect() {
    manualDisconnectId += 1;
    host.journalActivity.finishOutage('disconnected');
    await stopTunnel({ immediate: true });
    activeTunName = '-';
    if (state.killSwitch === 'session') await networkGuard?.clear();
    else if (state.killSwitch === 'always') await armGuard();
    host.pushState();
  }

  let coreProcess;

  let coreConfigPath;

  let xrayProcess;

  let xrayConfigPath;

  let latencyRefreshInFlight;

  let healthTimer;

  let healthCheckInFlight = false;

  let confirmingConnection = false;

  let awaitingServerRecovery = false;
  let manualRecoveryTimer;
  let manualRecoveryProbe;
  let manualFastFailures = 0;

  let serverLatencies = new Map();

  let activeHealthPort = 0;

  let autoReconnectTimer;
  let automaticAttemptStartedAt;
  let automaticFastFailures = 0;

  let warningClearTimer;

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

  async function refreshServerLatencies(currentServers = host.servers(), signal) {
    if (latencyRefreshInFlight) return latencyRefreshInFlight;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();

    latencyRefreshInFlight = (async () => {
      latencyController = controller;
      const measuredSubscriptionId = state.activeSubscriptionId;
      const measuredOperationId = tunnelOperationId;
      if (!currentServers.length) {
        serverLatencies = new Map();
        host.pushState();
        return host.publicState();
      }

      if (state.status === 'connecting' || state.status === 'disconnecting' || state.status === 'reconnecting') return host.publicState();

      const tunnelPort = state.status === 'connected' ? activeHealthPort : 0;
      const tunnelServerId = tunnelPort
        ? state.selectedServerId
        : '';
      const targets = tunnelServerId
        ? currentServers.filter((server) => server.id === tunnelServerId)
        : currentServers;

      for (const server of targets) {
        if (controller.signal.aborted) break;
        const previous = serverLatencies.get(server.id);
        serverLatencies.set(server.id, {
          status: 'measuring',
          ms: previous?.ms ?? null,
          kind: 'tunnel',
          checkedAt: previous?.checkedAt || null
        });
      }
      host.pushState();

      const measurements = [];
      for (const server of targets) {
        if (controller.signal.aborted) break;
        if (measuredSubscriptionId !== state.activeSubscriptionId) break;
        if (!tunnelServerId && state.status !== 'disconnected' && state.status !== 'error') break;
        const result = !tunnelServerId && server.protocol === 'hysteria2'
          ? {status:'unmeasured',ms:null,kind:'tunnel'}
          : tunnelServerId ? await checkTunnelConnectivity(tunnelPort, 7000, undefined, controller.signal, { staggerMs: probeStaggerMs(server) })
          : await probeServer(server, host.corePath(), host.xrayPath(), { signal: controller.signal });
        result.checkedAt = Date.now();
        if (measuredSubscriptionId !== state.activeSubscriptionId || measuredOperationId !== tunnelOperationId) return host.publicState();
        measurements.push({ id: server.id, result });
        serverLatencies.set(server.id, result);
        host.pushState();
      }
      if (measuredSubscriptionId !== state.activeSubscriptionId) return host.publicState();
      const results = new Map(measurements.map(({ id, result }) => [id, result]));
      serverLatencies = new Map(currentServers.map((server) => [
        server.id,
        results.get(server.id) || serverLatencies.get(server.id) || { status: 'pending', ms: null, kind: 'endpoint' }
      ]));
      host.pushState();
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
      return host.publicState();
    })().finally(() => {
      signal?.removeEventListener('abort', cancel);
      latencyController = undefined;
      latencyRefreshInFlight = undefined;
      for (const [id, result] of serverLatencies) {
        if (result.status === 'measuring') serverLatencies.set(id, {status:'unmeasured',ms:null,kind:'tunnel'});
      }
      host.pushState();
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
    if (networkSuspended || networkReconnect || confirmingConnection || host.isOnline() === false) {
      scheduleReserveCheck(INTERVAL_MS); return;
    }
    const id = nextReserve(pool);
    if (!id) { scheduleReserveCheck(INTERVAL_MS); return; }
    const controller = new AbortController(); reserveController = controller;
    const operationId = tunnelOperationId;
    const reserveServer = host.servers().find(item => item.id === id);
    const pending = (async () => {
      const result = await checkTunnelConnectivity(pool.probePorts.get(id), 3000, undefined, controller.signal, {
        staggerMs: probeStaggerMs(reserveServer)
      });
      if (controller.signal.aborted || operationId !== tunnelOperationId || activePool !== pool
        || state.status !== 'connected' || networkSuspended || host.isOnline() === false || confirmingConnection) return;
      const checkedAt = Date.now();
      pool.checks.set(id, {...result,checkedAt});
      // Only retain an in-memory observation; no disk write or new core process per probe.
      serverLatencies.set(id,{...result,checkedAt});
      host.log(`Проверка резерва: ${result.status}; ${result.ms ?? '—'} мс. Работающий сервер сохранён.`);
      host.pushState();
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

  function stopManualRecovery() {
    awaitingServerRecovery = false;
    manualFastFailures = 0;
    clearTimeout(manualRecoveryTimer);
    manualRecoveryTimer = undefined;
    manualRecoveryProbe?.abort();
  }

  function scheduleManualRecoveryCheck() {
    if (!awaitingServerRecovery || manualRecoveryTimer || healthCheckInFlight || !activeHealthPort
      || networkSuspended || networkReconnect || host.isOnline() === false) return;
    const delay = manualFastFailures >= FAST_FAILURE_LIMIT ? FAST_RETRY_PAUSE_MS : 0;
    manualRecoveryTimer = setTimeout(() => {
      manualRecoveryTimer = undefined;
      void checkActiveTunnelHealth();
    }, delay);
    manualRecoveryTimer.unref?.();
  }

  async function checkActiveTunnelHealth() {
    if (networkSuspended || networkReconnect || host.isOnline() === false) return;
    if (healthCheckInFlight || (state.status !== 'connected' && !awaitingServerRecovery) || !activeHealthPort) return;
    const checkedPort = activeHealthPort;
    const checkedServerId = state.selectedServerId;
    const checkedServer = host.servers().find(item => item.id === checkedServerId);
    const connectivityOptions = { staggerMs: probeStaggerMs(checkedServer) };
    const profile = checkedServerId ? ` Профиль ${journalProfileLabel(checkedServerId, checkedServer?.transport)}.` : '';
    const checkedOperation = tunnelOperationId;
    const stillCurrent = () => (state.status === 'connected' || awaitingServerRecovery) && activeHealthPort === checkedPort
      && state.selectedServerId === checkedServerId && tunnelOperationId === checkedOperation;
    const checkingMessage = 'Проверяем соединение… Текущий сервер сохраняется до подтверждения сбоя.';
    const manualProbe = awaitingServerRecovery ? new AbortController() : undefined;
    const started = manualProbe && performance.now();
    if (manualProbe) manualRecoveryProbe = manualProbe;
    healthCheckInFlight = true;
    try {
      let result = await checkTunnelReadiness(checkedPort, undefined, manualProbe?.signal, connectivityOptions).catch(error => {
        if (!manualProbe) throw error;
        return { status: 'error' };
      });
      if (!stillCurrent() || manualProbe?.signal.aborted) return;
      if (manualProbe) {
        // Probe the existing outbound: restarting the TUN would also kill direct sessions.
        if (result.status === 'ok') {
          stopManualRecovery();
          state.status = 'connected';
          state.error = '';
          state.warning = '';
          if (activePool) activePool.activeConfirmedAt = Date.now();
          host.log(`Соединение с выбранным сервером восстановлено без перезапуска туннеля.${profile}`, 'recovered');
          host.connectionNotices.connected(host.servers().find(item => item.id === checkedServerId)?.name || 'VPN');
        } else {
          manualFastFailures = performance.now() - started < FAST_FAILURE_MS ? manualFastFailures + 1 : 0;
        }
        return;
      }
      if (result.status === 'ok') { if (activePool) activePool.activeConfirmedAt = Date.now(); return; }
      host.log(`Контрольная проверка VPN не прошла (${readinessFailureLabel(result)}); подтверждаем сбой.${profile}`,
        result.kind === 'dns' ? 'dns-failed' : 'https-failed');
      const confirmationDeadline = Date.now() + 10000;
      confirmingConnection = true;
      state.warning = checkingMessage;
      host.pushState();
      while (stillCurrent()) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!stillCurrent()) return;
        result = await checkTunnelReadiness(checkedPort, undefined, undefined, connectivityOptions);
        if (!stillCurrent()) return;
        if (result.status === 'ok') {
          if (activePool) activePool.activeConfirmedAt = Date.now();
          state.warning = '';
          host.log('Кратковременный сбой прошёл: текущий сервер сохранён.', 'probe-recovered');
          return;
        }
        if (Date.now() >= confirmationDeadline) {
          host.log(`Недоступность VPN подтверждена повторными проверками (${readinessFailureLabel(result)}).${profile}`, 'outage-confirmed');
          scheduleFailover(`контрольная проверка ${result.kind === 'dns' ? 'DNS' : 'HTTPS'}: ${result.status === 'timeout' ? 'тайм-аут' : 'ошибка'} в течение 10 секунд`);
          return;
        }
      }
    } finally {
      if (manualRecoveryProbe === manualProbe) manualRecoveryProbe = undefined;
      healthCheckInFlight = false;
      confirmingConnection = false;
      if (state.warning === checkingMessage) state.warning = '';
      host.pushState();
      scheduleManualRecoveryCheck();
    }
  }

  let serverSwitchSequence = 0;

  function beginServerSwitch(trigger) {
    const startedAt = performance.now();
    const id = ++serverSwitchSequence;
    return (stage, detail = '') => {
      const elapsed = Math.round(performance.now() - startedAt);
      host.log(`[Смена сервера ${id}, ${trigger}, +${elapsed} мс] ${stage}${detail ? ` | ${detail}` : ''}`);
    };
  }

  function switchNetworkState() {
    const wfp = networkGuard?.known ? (networkGuard.active ? 'активен' : 'выключен') : 'неизвестен';
    return `TUN=${coreProcess ? activeTunName : '-'}, Kill Switch=${state.killSwitch}, WFP=${wfp}`;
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
      host.journalActivity.recordBlock(connection.block);
      const application = connection.block.application || 'не определено';
      host.log(`[sing-box] Соединение заблокировано правилом маршрутизации. Приложение: ${application}.`);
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
    if (failureType) host.journalActivity.recordFailure(connection.traffic, failureType);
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
    host.log(`[${coreName}, ${['stdout', 'stderr'].includes(streamName) ? streamName : 'output'}, ${severity}] ${entry}`);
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

  async function removeRuntimeConfig(configPath) {
    if (!configPath) return;
    if (coreConfigPath === configPath) coreConfigPath = undefined;
    if (xrayConfigPath === configPath) xrayConfigPath = undefined;
    try {
      await fsp.rm(configPath, { force: true });
    } catch (error) {
      host.log(`Не удалось удалить временную конфигурацию: ${error.message}`);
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
    host.connectionNotices.cancel();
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
    automaticAttemptStartedAt = undefined;
    automaticFastFailures = 0;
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
    return preferPrepared(rankCandidates(host.servers().filter(candidate => isSupportedTransport(candidate.transport)), {
      history: memory.history, lastSuccessfulId: memory.lastSuccessfulId, failedIds: unavailableIds
    }), activePool)[0];
  }

  function scheduleFailover(reason) {
    if (networkSuspended || host.isOnline() === false) {
      void pauseForNetwork(networkSuspended ? 'suspend' : 'offline');
      return;
    }
    if (autoReconnectTimer) return;
    if (state.connectionStrategy === 'manual') {
      if (coreProcess && activeHealthPort) {
        if (awaitingServerRecovery) return;
        host.connectionNotices.lost('Выбранный сервер недоступен. Трафик через VPN не проходит. Ожидаем восстановления этого сервера.');
        awaitingServerRecovery = true;
        state.status = 'reconnecting';
        state.error = '';
        state.warning = 'Выбранный сервер недоступен. Ожидаем его восстановления. Исключения продолжают работать напрямую.';
        host.log(`Сервер недоступен: ${reason}. Локальный туннель сохранён; повторная проверка того же сервера запущена.`, 'server-unavailable');
        host.pushState();
        scheduleManualRecoveryCheck();
        return;
      }
      host.connectionNotices.stopped();
      const operationId = tunnelOperationId;
      void stopTunnel().then(() => {
        if (tunnelOperationId !== operationId + 1) return;
        state.status = 'error';
        state.error = `Выбранный сервер недоступен. ${reason}`;
        host.connectionNotices.failed();
        host.pushState();
      });
      return;
    }
    const fastFailure = automaticRecoveryActive && automaticAttemptStartedAt !== undefined
      && performance.now() - automaticAttemptStartedAt < FAST_FAILURE_MS;
    automaticFastFailures = fastFailure ? automaticFastFailures + 1 : 0;
    automaticAttemptStartedAt = undefined;
    const retryPause = automaticFastFailures >= FAST_FAILURE_LIMIT ? FAST_RETRY_PAUSE_MS : 0;
    const switchTrace = beginServerSwitch('авто');
    switchTrace('Сбой обнаружен', switchNetworkState());
    host.connectionNotices.lost();
    const failedId = state.selectedServerId;
    automaticRecoveryActive = true;
    const failed = host.servers().find((item) => item.id === failedId);
    recordResult(selectionHistory().history, failedId, { status: 'error', reason: 'network' });
    if (failedId) failedServerIds.add(failedId);
    const next = nextFailoverServer(failedId);
    if (next) switchTrace('Резерв выбран', journalProfileLabel(next.id, next.transport));
    const disconnectId = manualDisconnectId;

    state.error = '';
    if (!next) {
      switchTrace('Автопереключение завершено', 'нет доступного резерва');
      host.connectionNotices.failed();
      automaticRecoveryActive = false;
      const warning = failedServerIds.size > 1
        ? 'Все совместимые серверы этой подписки недоступны. Автопереключение остановлено.'
        : 'Сервер недоступен, а другого совместимого сервера в этой подписке нет.';
      state.status = 'error';
      state.warning = warning;
      host.pushState();
      void stopTunnel({ keepRecovery: true }).then(() => {
        if (manualStopSince(disconnectId)) return;
        state.status = 'error';
        state.warning = warning;
        host.log(`Автопереключение остановлено: ${reason}`, 'server-unavailable');
        host.pushState();
      });
      return;
    }

    const failedName = failed?.name || 'Текущий сервер';
    state.status = 'reconnecting';
    const nextAttempt = retryPause ? `Через секунду попробуем «${next.name}».` : `Пробуем «${next.name}».`;
    state.warning = `Сервер «${failedName}» недоступен. ${nextAttempt}`;
    host.log(`Сервер недоступен: ${reason}. Запланировано переключение на ${next.name}.`, 'reconnecting');
    host.pushState();

    const subscriptionId = state.activeSubscriptionId;
    autoReconnectTimer = setTimeout(async () => {
      autoReconnectTimer = undefined;
      if (subscriptionId !== state.activeSubscriptionId) return;
      try {
        const available = host.servers();
        const candidate = available.find((item) => item.id === next.id);
        if (!candidate) throw new Error('Резервный сервер больше не доступен в подписке.');
        state.selectedServerId = candidate.id;
        const saved = host.subscriptions();
        const active = saved.find((item) => item.id === state.activeSubscriptionId);
        if (active) {
          active.selectedServerId = candidate.id;
          host.storeSubscriptions(saved);
        }
        await host.saveState();
        if (manualStopSince(disconnectId) || !automaticRecoveryActive) return;
        host.pushState();
        automaticAttemptStartedAt = performance.now();
        await startTunnel({ automatic: true, switchTrace });
      } catch (error) {
        if (manualStopSince(disconnectId) || !automaticRecoveryActive) return;
        switchTrace('Автопереключение завершилось ошибкой');
        automaticRecoveryActive = false;
        state.status = 'error';
        state.warning = `Не удалось автоматически переключить сервер: ${error.message}`;
        host.connectionNotices.failed();
        host.pushState();
      }
    }, retryPause);
    autoReconnectTimer.unref?.();
  }

  function recoverExitedCore(reason) {
    if (host.recoverLocalCore) void pauseForNetwork('core');
    else scheduleFailover(reason);
  }

  async function stopTunnel({ keepRecovery = false, immediate = false, operationId, keepNetwork = false } = {}) {
    host.abortDiagnostics();
    serverSwitchProbe?.abort();
    stopManualRecovery();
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
        host.pushState();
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
    host.pushState();
    await Promise.all([
      stopProcess(coreToStop, { force: immediate }),
      stopProcess(xrayToStop, { force: immediate })
    ]);
    await removeRuntimeConfig(coreConfigToRemove);
    await removeRuntimeConfig(xrayConfigToRemove);
    if (activeOperationId === tunnelOperationId) {
      state.status = 'disconnected';
      host.pushState();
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
      offline: 'Windows сообщает об отсутствии сети',
      core: 'остановилось ядро VPN'
    }[cause] || 'изменение доступности сети';
    if (cause === 'suspend') host.journalActivity.finishOutage('suspended');
    host.log(`VPN приостановлен: ${causeLabel}.`, cause === 'offline' && state.status === 'connected' ? 'network-offline' : 'paused');
    networkRecheckNeeded = false;
    networkReconnect = true;
    networkRetryAt = 0;
    const pending = (async () => {
      await stopTunnel({ keepNetwork: true });
      if (!networkReconnect) return;
      state.status = 'reconnecting';
      state.warning = networkSuspended ? 'Компьютер спит. VPN восстановится после пробуждения.'
        : 'Ожидаем восстановления сети…';
      host.log('Туннель остановлен; ожидаем восстановления сети.');
      host.pushState();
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
    const connectivityOptions = { staggerMs: probeStaggerMs(host.servers().find(item => item.id === checkedServerId)) };
    const stillCurrent = () => coreProcess === checkedCore && checkedCore.exitCode === null
      && activeHealthPort === checkedPort && state.selectedServerId === checkedServerId
      && tunnelOperationId === checkedOperation && networkSignature === checkedSignature
      && !networkSuspended && !networkReconnect && !networkTransition && host.isOnline() !== false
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
        host.log('Сеть изменилась; проверяем VPN без остановки туннеля.');
        let result = await check();
        if (!stillCurrent()) return;
        const confirmationDeadline = Date.now() + 10000;
        while (result.status !== 'ok') {
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (!stillCurrent()) return;
          result = await check();
          if (!stillCurrent()) return;
          if (result.status !== 'ok' && Date.now() >= confirmationDeadline) {
            host.log('После смены сети VPN недоступен в течение 10 секунд; восстанавливаем подключение.', 'network-failed');
            await pauseForNetwork('interfaces');
            return;
          }
        }
        if (activePool) activePool.activeConfirmedAt = Date.now();
        host.log('VPN доступен после смены сети; действующий туннель сохранён.', 'network-verified');
      } finally {
        healthCheckInFlight = false;
        scheduleManualRecoveryCheck();
      }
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
    if (host.isOnline() === false) {
      await pauseForNetwork('offline');
      return;
    }
    scheduleManualRecoveryCheck();
    // Other VPNs add/remove adapters while connecting. Keep the current tunnel
    // unless a protected check confirms that the settled network broke it.
    if (networkRecheckNeeded && !networkReconnect) {
      if (Date.now() - networkStableAt >= 2000) await checkChangedNetwork();
      return;
    }
    if (!networkReconnect || Date.now() - networkStableAt < 2000 || Date.now() < networkRetryAt) return;
    networkReconnect = false;
    host.log('Сеть доступна; повторная проверка подключения.');
    const operationId = tunnelOperationId;
    const disconnectId = manualDisconnectId;
    try { await startTunnel({ retry: true }); }
    catch {
      if (manualStopSince(disconnectId) || tunnelOperationId !== operationId + 1) return;
      state.status = 'error'; state.error = 'Не удалось восстановить VPN после смены сети.'; host.pushState();
    }
  }

  async function verifyServerBeforeSwitch(server) {
    if (state.status !== 'connected' || !coreProcess || !activeHealthPort || server.protocol === 'hysteria2') return { ok: true };
    const controller = new AbortController();
    serverSwitchProbe = controller;
    const operationId = tunnelOperationId;
    const child = coreProcess;
    const { signal } = controller;
    const profile = journalProfileLabel(server.id, server.transport);
    const stillCurrent = () => !signal.aborted && operationId === tunnelOperationId && child === coreProcess;
    try {
      const pool = activePool;
      const port = pool?.upstreamInterface && pool.key === poolKey(state, host.servers()) && pool.probePorts.get(server.id);
      let result;
      if (port) {
        result = await checkTunnelConnectivity(port, 5000, undefined, signal, { staggerMs: probeStaggerMs(server) });
        if (!stillCurrent()) return { ok: false };
        if (result.status === 'ok') return { ok: true };
        host.log(`Проверка профиля ${profile} в текущем пуле: ${result.status === 'timeout' ? 'тайм-аут' : 'ошибка'}. Проверяем отдельно.`);
      }
      const { interfaceName } = await detectWindowsDirectDns();
      if (!stillCurrent()) return { ok: false };
      result = interfaceName
        ? await probeServer(server, host.corePath(), host.xrayPath(), { signal, upstreamInterface: interfaceName })
        : undefined;
      if (!stillCurrent()) return { ok: false };
      if (result?.status === 'ok') {
        if (port) host.log(`Отдельная проверка профиля ${profile} пройдена. Туннель будет пересоздан для этого профиля.`);
        return { ok: true, verifiedSwitch: port ? { serverId: server.id, result } : undefined };
      }
      if (result) serverLatencies.set(server.id, { status: result.status, ms: result.ms, kind: 'tunnel', checkedAt: Date.now() });
      state.warning = result ? 'Выбранный сервер не прошёл проверку. Текущий VPN сохранён.'
        : 'Не удалось определить физический интерфейс для проверки. Текущий VPN сохранён.';
      const reason = !result ? 'физический интерфейс недоступен'
        : result.reason === 'dns' ? 'не удалось определить адрес сервера'
        : result.status === 'auth-error' ? 'отказ авторизации'
        : result.status === 'timeout' ? 'тайм-аут' : 'ошибка проверки';
      host.log(`Отдельная проверка профиля ${profile} не пройдена (${reason}). Текущий VPN сохранён.`);
      host.pushState();
      return { ok: false };
    } catch (error) {
      if (!stillCurrent()) return { ok: false };
      throw error;
    } finally {
      if (serverSwitchProbe === controller) serverSwitchProbe = undefined;
    }
  }

  function hotSwitchUnavailable(pool) {
    if (!pool) return 'пул не подготовлен';
    if (!coreProcess || coreProcess.exitCode !== null || !activeHealthPort) return 'ядро или порт проверки недоступны';
    if (!['connected', 'reconnecting'].includes(state.status)) return 'состояние туннеля изменилось';
    if (pool.key !== poolKey(state, host.servers())) return 'конфигурация пула изменилась';
    if (!pool.members.has(state.selectedServerId)) return 'сервер вне пула';
    return undefined;
  }

  async function tryHotSwitch(automatic, operationId, switchTrace, manualAttempt) {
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
    const wasRecovering = state.status === 'reconnecting';
    const target = host.servers().find(item => item.id === id);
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
    state.status = 'connecting'; state.error = ''; host.pushState();
    try {
      switchTrace?.('Запрос к селектору', profile);
      await selectOutbound(pool, id, controller.signal);
      outboundChanged = true;
      switchTrace?.('Селектор подтвердил смену');
      if (!manualAttempt) await closePreviousConnections(id);
      phase = 'проверка защищённого соединения';
      const result = await waitForVerifiedTunnel(child, activeHealthPort, 8000, controller.signal,
        message => host.log(`Переключение на профиль ${profile}. ${message}`), { staggerMs: probeStaggerMs(target) });
      assertTunnelOperation(operationId, automatic);
      if (child !== coreProcess || child.exitCode !== null) throw new Error('Core stopped');
      if (manualAttempt) {
        await closePreviousConnections(id);
        assertTunnelOperation(operationId, automatic);
        if (child !== coreProcess || child.exitCode !== null) throw new Error('Core stopped');
      }
      switchTrace?.('Новый выход ответил на защищённую проверку');
      pool.activeId = id;
      child.connectedServerId = id;
      pool.activeConfirmedAt = Date.now();
      const memory = selectionHistory();
      recordResult(memory.history, id, result); memory.lastSuccessfulId = id;
      serverLatencies.set(id, result);
      phase = 'сохранение состояния';
      await host.saveState();
      assertTunnelOperation(operationId, automatic);
      if (child !== coreProcess || child.exitCode !== null) throw new Error('Core stopped');
      state.status = 'connected'; state.warning = ''; automaticRecoveryActive = false;
      networkRetryAttempt = 0; networkRetryAt = 0;
      failedServerIds.clear();
      switchTrace?.('Горячее переключение завершено', switchNetworkState());
      host.connectionNotices.connected(host.servers().find(item => item.id === id)?.name || 'VPN');
      host.log(`Сервер переключён без перезапуска TUN. Защищённое соединение проверено. Профиль ${profile}.`, 'switched');
      scheduleReserveCheck();
      host.pushState();
      return true;
    } catch (error) {
      if (controller.signal.aborted || operationId !== tunnelOperationId) {
        switchTrace?.('Горячее переключение отменено', phase);
        return true;
      }
      const reason = error?.code === 'AUTH_FAILED' ? 'сервер отклонил авторизацию'
        : child.exitCode !== null ? 'ядро завершилось' : phase;
      switchTrace?.('Горячая проверка не пройдена', reason);
      if (!automatic && outboundChanged && previousId !== id && pool.activeId === previousId
        && coreProcess === child && child.exitCode === null) {
        let restored;
        try {
          switchTrace?.('Попытка вернуть прежний выход');
          await selectOutbound(pool, previousId, controller.signal);
          await closePreviousConnections(previousId);
          const previousServer = host.servers().find(item => item.id === previousId);
          restored = await checkTunnelReadiness(activeHealthPort, 3000, controller.signal, {
            staggerMs: probeStaggerMs(previousServer)
          });
        } catch { /* Continue to full verification if the previous route cannot be confirmed. */ }
        if (controller.signal.aborted || operationId !== tunnelOperationId) return true;
        if (restored?.status === 'ok' && coreProcess === child && child.exitCode === null) {
          state.selectedServerId = previousId;
          switchTrace?.('Прежний выход подтверждён', switchNetworkState());
          const saved = host.subscriptions();
          const active = saved.find(item => item.id === state.activeSubscriptionId);
          if (active) { active.selectedServerId = previousId; host.storeSubscriptions(saved); }
          pool.activeConfirmedAt = Date.now();
          let persisted = true;
          try { await host.saveState(); }
          catch { persisted = false; }
          if (controller.signal.aborted || operationId !== tunnelOperationId) return true;
          if (coreProcess !== child || child.exitCode !== null) return false;
          state.status = 'connected';
          state.warning = persisted ? 'Выбранный сервер не прошёл проверку. Предыдущий VPN восстановлен.'
            : 'Предыдущий VPN восстановлен. Не удалось сохранить выбор сервера.';
          host.log(`Быстрое переключение на профиль ${profile} не подтверждено (${reason}). Предыдущий VPN восстановлен без перезапуска TUN.`,
            wasRecovering ? 'recovered' : undefined);
          scheduleReserveCheck();
          host.pushState();
          return true;
        }
      }
      if (manualAttempt && outboundChanged) throw error;
      host.log(`Быстрое переключение не подтверждено (${reason}). Выполняется полная проверка подключения. Профиль ${profile}.`);
      return false;
    } finally {
      if (connectionController === controller) connectionController = undefined;
    }
  }

  async function startManualConnection(options) {
    const targetId = state.selectedServerId;
    const previousServer = host.servers().find(server => server.id !== targetId && server.id === coreProcess?.connectedServerId);
    let operationId = tunnelOperationId + 1;
    cancelAutomaticRecovery();
    clearTimeout(networkRetryTimer);
    networkReconnect = false;
    try {
      await startTunnel({ ...options, manualAttempt: true, previousServer });
    } catch (error) {
      if (operationId !== tunnelOperationId) return;
      const message = connectionErrorMessages[classifyConnectionError(error)];
      if (previousServer && !networkSuspended && host.isOnline() !== false) {
        state.selectedServerId = previousServer.id;
        operationId++;
        try {
          await startTunnel({ manualAttempt: true });
          if (operationId !== tunnelOperationId) return;
          if (state.status === 'connected') {
            state.warning = 'Не удалось подключиться к выбранному серверу. Предыдущий VPN восстановлен.';
            host.pushState();
            return;
          }
        } catch { /* The previous VPN could not be restored. */ }
        if (operationId !== tunnelOperationId) return;
        state.selectedServerId = targetId;
        const saved = host.subscriptions();
        const active = saved.find(item => item.id === state.activeSubscriptionId);
        if (active) { active.selectedServerId = targetId; host.storeSubscriptions(saved); }
      }
      const disconnect = manualDisconnect();
      const cleanupId = tunnelOperationId;
      await disconnect;
      if (cleanupId !== tunnelOperationId) return;
      state.warning = '';
      state.error = `VPN отключён. ${message}`;
      host.onConnectionFailure?.('MANUAL_CONNECTION_FAILED');
      host.pushState();
      return false;
    }
  }

  async function startTunnel({ automatic = false, retry = false, switchTrace, verifiedSwitch, manualAttempt = false, previousServer } = {}) {
    stopManualRecovery();
    serverSwitchProbe?.abort();
    if (!retry && !automatic) { networkRetryAttempt = 0; networkRetryAt = 0; }
    const operationId = ++tunnelOperationId;
    const rebuild = verifiedSwitch?.serverId === state.selectedServerId;
    if (state.killSwitch !== 'off' && !isTunnelActive()) { state.status = 'connecting'; host.pushState(); }
    const reuseProtection = !rebuild && state.killSwitch !== 'off' && activePool?.activeId !== state.selectedServerId
      && !networkSuspended && host.isOnline() !== false && !hotSwitchUnavailable(activePool);
    switchTrace?.('Начало шага WFP', switchNetworkState());
    let reusedProtection;
    try { reusedProtection = await armGuard(coreProcess ? activeTunName : '-', reuseProtection); }
    catch (error) {
      switchTrace?.('Ошибка применения WFP');
      if (operationId === tunnelOperationId) { state.status = 'error'; state.error = error.message; host.pushState(); }
      throw error;
    }
    switchTrace?.(reusedProtection ? 'Фильтры WFP сохранены' : 'Шаг WFP завершён', switchNetworkState());
    if (operationId !== tunnelOperationId) {
      switchTrace?.('Переключение отменено');
      return;
    }
    if (networkSuspended || host.isOnline() === false) {
      switchTrace?.('Переключение приостановлено', 'сеть недоступна или система приостановлена');
      if (manualAttempt) throw connectionError('NETWORK_FAILED', 'Сеть недоступна.');
      if (!isTunnelActive()) state.status = 'connecting';
      await pauseForNetwork(networkSuspended ? 'suspend' : 'offline');
      return;
    }
    networkReconnect = false;
    if (!rebuild && await tryHotSwitch(automatic, operationId, switchTrace, manualAttempt)) return;
    if (operationId !== tunnelOperationId) return;
    const candidate = previousServer && host.servers().find(item => item.id === state.selectedServerId);
    if (candidate && candidate.protocol !== 'hysteria2' && coreProcess?.connectedServerId === previousServer.id && activeHealthPort) {
      const child = coreProcess;
      const wasRecovering = state.status === 'reconnecting';
      const controller = new AbortController();
      serverSwitchProbe = controller;
      const { signal } = controller;
      state.status = 'connecting';
      host.pushState();
      try {
        const { interfaceName } = await detectWindowsDirectDns();
        if (operationId !== tunnelOperationId) return;
        if (interfaceName) {
          const result = await probeServer(candidate, host.corePath(), host.xrayPath(), { signal, upstreamInterface: interfaceName });
          if (operationId !== tunnelOperationId) return;
          if (result.status !== 'ok' && coreProcess === child && child.exitCode === null
            && (await checkTunnelReadiness(activeHealthPort, 3000, signal, { staggerMs: probeStaggerMs(previousServer) })).status === 'ok'
            && operationId === tunnelOperationId && coreProcess === child && child.exitCode === null) {
            state.selectedServerId = previousServer.id;
            const saved = host.subscriptions();
            const active = saved.find(item => item.id === state.activeSubscriptionId);
            if (active) { active.selectedServerId = previousServer.id; host.storeSubscriptions(saved); }
            await host.saveState();
            if (operationId !== tunnelOperationId || coreProcess !== child || child.exitCode !== null) return;
            state.status = 'connected';
            state.error = '';
            state.warning = 'Не удалось подключиться к выбранному серверу. VPN работает через предыдущий сервер.';
            switchTrace?.('Прежний выход подтверждён', switchNetworkState());
            host.log(state.warning, wasRecovering ? 'recovered' : undefined);
            host.pushState();
            return;
          }
        }
      } finally {
        if (serverSwitchProbe === controller) serverSwitchProbe = undefined;
      }
      if (operationId !== tunnelOperationId) return;
    }
    switchTrace?.('Начато полное переподключение', switchNetworkState());
    const startedAt = Date.now();
    const stage = (message) => host.log(`[Подключение ${operationId}, +${Date.now() - startedAt} мс] ${message}`);
    stage(automatic ? 'Автоматическое переключение сервера.' : retry ? 'Повторное подключение после смены сети.' : 'Подключение запрошено.');
    stage(`Среда: Temple Tunnel ${host.appVersion()}; Windows/ОС ${os.release()}; архитектура ${process.arch}; упакованная сборка: ${host.isPackaged() ? 'да' : 'нет'}.`);
    let startedCore;
    let startedXray;
    let coreConfigFile;
    let xrayConfigFile;
    await stopTunnel({ keepRecovery: automatic, operationId });
    stage('Предыдущий туннель остановлен.');
    if (operationId !== tunnelOperationId || (automatic && !automaticRecoveryActive)) return;
    let server = host.servers().find((item) => item.id === state.selectedServerId);
    if (!server) throw new Error('Сначала выберите сервер.');
    if (!isSupportedTransport(server.transport)) {
      throw new Error(`Сервер использует ${String(server.transport).toUpperCase()}, который пока не поддерживается. Выберите TCP, gRPC, WebSocket или HTTP.`);
    }
    const executable = host.corePath();
    if (!fs.existsSync(executable)) throw new Error('VPN-ядро sing-box не найдено. Переустановите приложение.');
    let useXray = server.transport === 'xhttp';
    const xrayExecutable = host.xrayPath();
    if (useXray && !fs.existsSync(xrayExecutable)) throw new Error('VPN-ядро Xray не найдено. Обновите приложение.');

    const ruleSetPaths = host.rulesPath();
    for (const rulePath of Object.values(ruleSetPaths)) {
      if (!fs.existsSync(rulePath)) throw new Error('Российские списки маршрутизации не найдены. Переустановите приложение.');
    }

    await fsp.mkdir(host.runtimeDir(), { recursive: true });
    if (operationId !== tunnelOperationId || (automatic && !automaticRecoveryActive)) return;
    const controller = new AbortController();
    connectionController = controller;
    const signal = controller.signal;
    const memory = selectionHistory();
    state.status = 'connecting';
    state.error = '';
    host.pushState();

    try {
      assertTunnelOperation(operationId, automatic);
      if (state.mode === 'selected' && !state.selectedApplications.length) {
        throw connectionError('LOCAL_CONFIG', 'Добавьте хотя бы одно приложение для VPN.');
      }
      const requestedServerId = server.id;
      const directDns = await detectWindowsDirectDns();
      assertTunnelOperation(operationId, automatic);
      stage(`Исходный DNS: ${directDns.source === 'windows-interface' ? 'настройки Windows' : 'резервный резолвер'}; привязка к физическому интерфейсу: ${directDns.interfaceName ? 'да' : 'нет'}.`);
      const candidates = state.connectionStrategy === 'manual' ? [server]
        : rankCandidates(host.servers().filter(item => isSupportedTransport(item.transport)), {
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
      const probeCandidate = (candidate, probeSignal) => {
        const label = crypto.createHash('sha256').update(candidate.id).digest('hex').slice(0, 12);
        stage(`Проверка кандидата ${label}; транспорт: ${candidate.transport}.`);
        return probeServer(candidate, executable, xrayExecutable, {
          signal: probeSignal,
          upstreamInterface: directDns.interfaceName,
          onStage: (name, ms) => stage(`Кандидат ${label}: ${name}, ${ms} мс.`)
        });
      };
      const resolveManualCandidate = async () => {
        if (server.transport === 'tcp' && server.security === 'reality') {
          const result = await probeCandidate(server, signal);
          if (result.status === 'ok') return { server, result };
        }
        // A probe that cannot confirm a profile must not veto an explicit connection.
        return { server, result: { resolvedServer: await resolveServer(server, undefined, 5000, signal) } };
      };
      const pending = manualAttempt ? resolveManualCandidate()
        : rebuild ? Promise.resolve({ server, result: verifiedSwitch.result })
        : candidates[0]?.protocol === 'hysteria2' ? directCandidate()
        : selectWorkingServer(candidates.filter(candidate => candidate.protocol !== 'hysteria2'), probeCandidate, {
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
      host.pushState();
      stage('Сервер выбран; готовим проверку основного туннеля.');
      stage(`DNS готов; сервер: ${crypto.createHash('sha256').update(server.id).digest('hex').slice(0, 12)}; транспорт: ${server.transport}; режим: ${state.mode}.`);
      assertTunnelOperation(operationId, automatic);
      stage(`Прямой DNS: UDP IPv4; источник ${directDns.source === 'windows-interface' ? 'сетевой интерфейс Windows' : 'резервный публичный резолвер'}; маршрут direct; физический выход ${directDns.interfaceName ? 'зафиксирован' : 'не определён, используется auto-detect'}.`);
      const poolCandidates = [resolvedServer, ...rankCandidates(host.servers().filter(item => isSupportedTransport(item.transport)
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
        xrayConfigFile = path.join(host.runtimeDir(), `xray-${crypto.randomUUID()}.json`);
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
          host.pushState();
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
            host.log('Резервный Xray остановился; работающий нативный туннель сохранён.');
            return;
          }
          activeHealthPort = 0;
          if (coreProcess) {
            const runningCore = coreProcess;
            coreProcess = null;
            try { runningCore.kill('SIGTERM'); } catch {}
          }
          if (!['connecting', 'disconnecting'].includes(state.status)) {
            host.log(`Xray завершился неожиданно: код ${Number.isInteger(code) ? code : 'не указан'}.`, 'core-exit');
            recoverExitedCore(`XHTTP-движок остановился${code ? ` с кодом ${code}` : ''}`);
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
      const tunId = crypto.randomBytes(6).toString('hex');
      const tunName = `temple-tun-${tunId}`;
      // Reusing the IPv6 prefix can also fail while another TUN still owns the address.
      const tunIPv6Prefix = `fd${tunId.slice(0, 2)}:${tunId.slice(2, 6)}:${tunId.slice(6, 10)}:${tunId.slice(10)}00`;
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
        tunIPv6Prefix,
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
        pool.key = poolKey(state, host.servers());
        pool.upstreamInterface = directDns.interfaceName;
      }
      assertTunnelOperation(operationId, automatic);
      coreConfigFile = path.join(host.runtimeDir(), `config-${crypto.randomUUID()}.json`);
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
      const hostExecutable = host.coreHostPath();
      const child = spawn(gracefulHost ? hostExecutable : executable,
        gracefulHost ? [executable, coreConfigFile] : ['run', '-c', coreConfigFile], {
        windowsHide: true,
        stdio: [gracefulHost ? 'pipe' : 'ignore', 'pipe', 'pipe']
      });
      child.gracefulHost = gracefulHost;
      stage(`Запуск sing-box: PID ${Number.isInteger(child.pid) ? child.pid : 'не получен'}; через core-host: ${gracefulHost ? 'да' : 'нет'}; обновлённое ядро: ${host.coreWasUpdated() ? 'да' : 'нет'}.`);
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
        host.pushState();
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
          host.log(`VPN-ядро завершилось неожиданно: код ${Number.isInteger(code) ? code : 'не указан'}.`, 'core-exit');
          recoverExitedCore(`VPN-туннель остановился${code ? ` с кодом ${code}` : ''}`);
        } else {
          if (state.status === 'disconnecting') {
            state.status = 'disconnected';
            host.pushState();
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
      const saved = host.subscriptions();
      const active = saved.find(item => item.id === state.activeSubscriptionId);
      if (active) { active.selectedServerId = server.id; host.storeSubscriptions(saved); }
      await host.saveState();
      assertTunnelOperation(operationId, automatic);
      if (coreProcess !== child || child.exitCode !== null) throw connectionError('ENGINE_FAILED', 'VPN-ядро остановилось до завершения подключения.');
      child.sessionTelemetry = createSessionTelemetry(clashApi, healthPort);
      child.clashApi = clashApi;
      child.routePreview = { route: pool ? config.route : routeWithoutPool, executable,
        hasIpv6: tun.address.some(address => address.includes(':')) };
      child.leakTestDns = config.dns;
      child.connectedServerId = server.id;
      state.status = 'connected';
      networkRetryAttempt = 0; networkRetryAt = 0;
      host.connectionNotices.connected(server.name);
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
            host.pushState();
          }
        }, 8000);
        warningClearTimer.unref?.();
      }
      host.log(useXray ? 'Соединение через Xray проверено и туннель запущен.' : 'VPN-соединение проверено и туннель запущен.',
        automatic ? 'recovered' : 'connected');
      switchTrace?.('Полное переподключение завершено', switchNetworkState());
      scheduleReserveCheck();
      host.pushState();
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
      if (manualAttempt) {
        stage(`Ошибка подключения: ${classifyConnectionError(error)}; код: ${error.code || 'NETWORK_FAILED'}.`);
        throw error;
      }
      state.status = 'error';
      state.warning = '';
      const reason = classifyConnectionError(error);
      state.error = ['NO_CANDIDATES', 'NO_WORKING_SERVER'].includes(error.code) ? error.message
        : reason === 'local' ? error.message : connectionErrorMessages[reason];
      host.onConnectionFailure?.(error.code);
      stage(`Ошибка подключения: ${reason}; код: ${error.code || 'NETWORK_FAILED'}.`);
      if (startedCore && (['auth', 'profile'].includes(reason) || (reason === 'network' && state.connectionStrategy === 'auto'))) {
        recordResult(memory.history, server.id, {status:'error',reason});
        if (reason === 'network') failedServerIds.add(server.id);
      }
      await host.saveState();
      if (operationId !== tunnelOperationId) return;
      if (error.code === 'RECOVERY_CANCELLED' || (automatic && !automaticRecoveryActive)) {
        state.status = 'disconnected';
        state.error = '';
        host.pushState();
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
        host.pushState();
      } else if (state.connectionStrategy === 'auto' && (isRecoverableTunnelError(error)
        || (startedCore && server.protocol === 'hysteria2' && error.code === 'AUTH_FAILED'))) {
        scheduleFailover(error.message);
      } else {
        automaticRecoveryActive = false;
        host.connectionNotices.failed();
        host.pushState();
      }
    } finally {
      if (connectionController === controller) connectionController = undefined;
    }
  }

  let leakTestBusy = false;

  async function readSessionTelemetry() {
    if (state.status !== 'connected' || !activeHealthPort) return null;
    const child = coreProcess;
    const operationId = tunnelOperationId;
    const telemetry = await child?.sessionTelemetry?.sample();
    return state.status === 'connected' && child === coreProcess && operationId === tunnelOperationId
      ? telemetry : null;
  }

  async function diagnoseNetwork() {
    const port = activeHealthPort;
    if (!port || state.status !== 'connected') return 'Сначала подключите VPN. Проверка использует локальный выход VPN и не подтверждает отсутствие утечек всех приложений.';
    const server = host.servers().find(item => item.id === state.selectedServerId);
    const [tls, dns, guard] = await Promise.all([
      checkTunnelConnectivity(port, 5000, undefined, undefined, { staggerMs: probeStaggerMs(server) }),
      require('./dns-health').checkDns(port, 5000),
      networkGuard?.inspect().catch(() => null)
    ]);
    if (activeHealthPort !== port) return 'Подключение изменилось во время проверки. Повторите проверку.';
    const tun = Object.entries(os.networkInterfaces()).find(([name]) => name === activeTunName)?.[1] || [];
    return `Выход VPN: ${tls.status === 'ok' ? 'доступен' : 'ошибка'}. DNS через VPN: ${dns.status === 'ok' ? 'работает' : 'ошибка'}. IPv6-интерфейс: ${tun.some(a => a.family === 'IPv6') ? 'есть' : 'не обнаружен'}. Kill switch: ${guard === null ? 'не удалось проверить' : guard ? 'активен' : 'выключен'}. Это проверка VPN-выхода; для проверки утечек конкретного приложения нужен отдельный сетевой тест.`;
  }

  async function leakTest() {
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
  }

  async function activeConnections() {
    if (!coreProcess) return { status: 'inactive' };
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
  }

  async function routePreview(request) {
    if (state.status !== 'connected' || !coreProcess?.routePreview) {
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
  }

  async function initializeGuard(guardExecutable, owner) {
    networkGuard = createGuard(guardExecutable, undefined, owner);
    try {
      await networkGuard.inspect();
      if (state.killSwitch === 'always') await armGuard();
      else if (networkGuard.active) state.warning = 'После предыдущего завершения осталась блокировка Kill switch. Подключите VPN или отключите Kill switch в настройках.';
    } catch (error) { state.warning = error.message; return error.code; }
  }

  function startMonitoring() {
    healthTimer = setInterval(() => {
      if (!awaitingServerRecovery) void checkActiveTunnelHealth();
    }, 10000);
    healthTimer.unref?.();
    networkTimer = setInterval(() => void pollNetwork().catch(() => {}), 2000);
    networkTimer.unref?.();
    void pollNetwork();
  }

  function suspend() {
    networkSuspended = true;
    void pauseForNetwork('suspend');
  }

  function resume() {
    networkSuspended = false;
    networkStableAt = Date.now();
  }

  function beginShutdown() {
    tunnelOperationId += 1;
    stopManualRecovery();
    connectionController?.abort();
    latencyController?.abort();
    return Promise.allSettled([selectionInFlight, latencyRefreshInFlight]);
  }

  async function shutdown() {
    await stopTunnel({ immediate: true }).catch(() => {});
    if (state.killSwitch === 'session') await networkGuard?.clear().catch(() => {});
    else if (state.killSwitch === 'always') await armGuard().catch(() => {});
  }

  function finishShutdown() {
    stopManualRecovery();
    clearTimeout(networkRetryTimer);
    clearTimeout(reserveTimer);
    reserveController?.abort();
    clearInterval(networkTimer);
    networkReconnect = false;
    tunnelOperationId += 1;
    connectionController?.abort();
    latencyController?.abort();
    cancelAutomaticRecovery();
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
  }

  async function applyGuardSettings(settings, tunnelRunning) {
    const { killSwitch } = settings;
    if (killSwitch === 'off') await networkGuard?.clear();
    else if (killSwitch === 'session' && !tunnelRunning) await networkGuard?.clear();
    else if (killSwitch === 'always' || tunnelRunning) {
      if (!networkGuard) throw new Error('Системная защита недоступна.');
      await networkGuard.apply(settings, guardCores(), tunnelRunning && coreProcess ? activeTunName : '-');
    }
  }

  return {
    manualStopSince,
    armGuard,
    manualDisconnect,
    refreshServerLatencies,
    scheduleReserveCheck,
    journalProfileLabel,
    beginServerSwitch,
    switchNetworkState,
    removeRuntimeConfig,
    cancelAutomaticRecovery,
    isTunnelActive,
    stopTunnel,
    verifyServerBeforeSwitch,
    startManualConnection,
    startTunnel,
    initializeGuard,
    startMonitoring,
    suspend,
    resume,
    beginShutdown,
    shutdown,
    finishShutdown,
    readSessionTelemetry,
    diagnoseNetwork,
    leakTest,
    activeConnections,
    routePreview,
    useState: settings => { state = settings; },
    loadHistory: history => { connectionMemory = history; },
    history: () => connectionMemory,
    manualDisconnectId: () => manualDisconnectId,
    tunnelOperationId: () => tunnelOperationId,
    resetLatencies: () => { serverLatencies = new Map(); },
    latencyFor: id => serverLatencies.get(id),
    recovering: () => automaticRecoveryActive || confirmingConnection || networkReconnect,
    retryAt: () => networkReconnect && state.status === 'reconnecting' ? networkRetryAt : 0,
    guardActive: () => Boolean(networkGuard?.active),
    guardKnown: () => Boolean(networkGuard?.known),
    inspectGuard: () => networkGuard?.inspect(),
    validateGuardSettings: settings => guardArguments(settings, guardCores()),
    applyGuardSettings
  };
}

module.exports = { createTunnelController };
