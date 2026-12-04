const { isServiceServerSupported, MAX_SERVERS } = require('./protocol');
const { setTimeout: delay } = require('node:timers/promises');
const { MAX_LOG_BYTES } = require('./log-export');

const SETTINGS_FIELDS = ['mode', 'connectionStrategy', 'russianSitesViaVpn', 'customRouting', 'dnsPreset',
  'killSwitch', 'ipv6Policy', 'dnsPolicy', 'selectedApplications', 'bypassApplications'];
const SESSION_COMMANDS = new Set(['status', 'connect', 'configure', 'switch', 'disconnect']);

function canSelectWithoutSwitch(snapshot) {
  return snapshot.status === 'disconnected' || (snapshot.status === 'error' && !snapshot.recovering);
}

function createDesktopServiceSession(request, { getState, getServers, pushState, notify = () => {} }) {
  const failureText = {
    GUARD_FOREIGN: 'Kill Switch принадлежит другому экземпляру Temple Tunnel.',
    GUARD_UNKNOWN: 'Служба не смогла прочитать состояние Kill Switch.',
    SESSION_UNREADABLE: 'Служба не смогла прочитать предыдущую сессию. Нажмите «Отключить», чтобы снять её блокировку.',
    MANUAL_CONNECTION_FAILED: 'Не удалось подключиться к выбранному серверу. VPN отключён.',
    SESSION_RECOVERY_FAILED: 'Служба не смогла восстановить VPN. Нажмите «Отключить», чтобы снять её блокировку.',
    SESSION_PERSIST_FAILED: 'Служба не смогла сохранить состояние сессии.'
  };
  let latest;
  let warning = '';
  let serviceStatus;
  let serviceStarting = false;
  let switchWarning = '';
  let pending;
  let closed = false;
  let commandPending = false;
  let commandFinished;
  const latencies = new Map();
  let pingController;

  function apply(snapshot) {
    if (closed) return;
    const state = getState();
    const changed = warning || JSON.stringify(latest) !== JSON.stringify(snapshot);
    if (latest && snapshot.notice && latest.notice?.id !== snapshot.notice.id) {
      notify(snapshot.notice.title, snapshot.notice.body);
    }
    if (snapshot.status !== latest?.status || snapshot.serverId !== latest?.serverId) switchWarning = '';
    latest = snapshot;
    warning = '';
    serviceStatus = 'running';
    state.status = snapshot.status;
    state.error = snapshot.status === 'error'
      ? failureText[snapshot.failure] || 'Служба Temple Tunnel не смогла подключиться к серверу VPN.'
      : snapshot.status === 'disconnected' && snapshot.failure === 'MANUAL_CONNECTION_FAILED' ? failureText[snapshot.failure] : '';
    if (snapshot.serverId && !canSelectWithoutSwitch(snapshot)) state.selectedServerId = snapshot.serverId;
    if (changed) pushState();
  }

  async function send(command, details) {
    let response;
    try { response = await request(command, details); }
    catch (error) {
      if (error.code === 'SERVICE_UNAVAILABLE' && !closed && !warning && SESSION_COMMANDS.has(command)) {
        warning = error.message;
        if (latest?.status === 'connected') getState().status = 'reconnecting';
        pushState();
      }
      throw error;
    }
    if (!response.ok) {
      if (response.result?.status && commandPending) apply(response.result);
      const message = {
        'unreachable-server': 'Не удалось проверить выбранный сервер. VPN работает через прежний сервер.',
        'stale-session': 'Активная сессия изменилась. Обновление подписки отложено.',
        'inactive-or-unknown-server': 'Этот сервер недоступен для текущего подключения.',
        'disconnect-first': 'Сначала отключите текущий VPN.',
        'diagnostic-busy': 'Проверка уже выполняется.',
        'log-unavailable': 'Зашифрованный журнал службы недоступен.'
      }[response.error] || failureText[response.result?.failure] || 'Служба Temple Tunnel отклонила команду.';
      throw Object.assign(new Error(message), { code: response.error });
    }
    return response.result;
  }

  function refresh() {
    if (commandPending || closed) return Promise.resolve();
    if (!pending) pending = send('status').then(snapshot => {
      if (!commandPending) apply(snapshot);
    }).catch(async error => {
      if (error.code !== 'SERVICE_UNAVAILABLE' || !request.status) return;
      const status = await request.status();
      if (!closed && serviceStatus !== status) {
        serviceStatus = status;
        pushState();
      }
    }).finally(() => { pending = undefined; });
    return pending;
  }

  async function runExclusive(action) {
    if (closed || commandPending) throw new Error('Дождитесь завершения текущей команды.');
    commandPending = true;
    let release;
    commandFinished = new Promise(resolve => { release = resolve; });
    try {
      await pending;
      return await action();
    } finally {
      commandPending = false;
      commandFinished = undefined;
      release();
    }
  }

  function exclusive(action) {
    return runExclusive(async () => {
      const current = await send('status');
      apply(current);
      return action(current);
    });
  }

  function canStopService() {
    return !closed && !commandPending && !serviceStarting && serviceStatus === 'running' && Boolean(request.stop);
  }

  function change(action) {
    return exclusive(async current => { apply(await action(current)); });
  }

  function withIdleServiceForUpdate(action) {
    return exclusive(async snapshot => {
      if (snapshot.busy || !snapshot.guardKnown || snapshot.guardActive || snapshot.killSwitch === 'always'
        || !canSelectWithoutSwitch(snapshot) || snapshot.recovering) {
        throw new Error('Перед установкой обновления отключите VPN и Kill Switch в Temple Tunnel.');
      }
      if (!await send('update-ready')) {
        throw new Error('Установка недоступна, пока Windows видит активный TUN или системную защиту Temple Tunnel.');
      }
      return action();
    });
  }

  function configuration() {
    const state = getState();
    const settings = Object.fromEntries(SETTINGS_FIELDS.map(key => [key, state[key]]));
    const compatible = getServers().filter(isServiceServerSupported);
    const selected = compatible.find(server => server.id === state.selectedServerId);
    const servers = selected ? compatible.slice(0, MAX_SERVERS) : [];
    if (selected && !servers.includes(selected)) servers[servers.length - 1] = selected;
    return { settings, servers, serverId: selected?.id || '' };
  }

  function editConfiguration(action, background = false) {
    return exclusive(async current => {
      if (!current.guardKnown || current.busy) throw new Error('Дождитесь готовности службы Temple Tunnel.');
      const before = JSON.stringify(configuration());
      const result = await action();
      const next = configuration();
      if (before !== JSON.stringify(next)) {
        if (current.status === 'connected' && !next.servers.length && getServers().length) {
          throw new Error('В подписке нет сервера, поддерживаемого службой Temple Tunnel.');
        }
        apply(await send('configure', { ...next, background }));
      }
      return result;
    });
  }

  function toggle() {
    return change(snapshot => {
      if (!['disconnected', 'error'].includes(snapshot.status)
        || (snapshot.guardActive && snapshot.killSwitch !== 'always')) return send('disconnect');
      const next = configuration();
      if (!next.serverId) throw new Error('Выберите сервер, поддерживаемый службой Temple Tunnel.');
      return send('connect', next);
    });
  }

  async function setEnabled(enabled) {
    while (commandFinished) await commandFinished;
    return change(snapshot => {
      if (!enabled) {
        return snapshot.status === 'disconnected' && !snapshot.guardActive ? snapshot : send('disconnect');
      }
      if (!canSelectWithoutSwitch(snapshot)) return snapshot;
      const next = configuration();
      if (!next.serverId) throw new Error('Выберите сервер, поддерживаемый службой Temple Tunnel.');
      return send('connect', { ...next, defer: true });
    });
  }

  async function diagnostic(command, input, signal, onReady) {
    let ticket;
    try {
      signal.throwIfAborted();
      ticket = await send(command, input);
      while (!signal.aborted) {
        const job = await send('diagnostic-poll', { id: ticket.id });
        if (!job) return { status: 'error' };
        if (job.phase === 'done') return job.result;
        if (job.phase === 'ready') return await onReady(job);
        await delay(350, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (ticket) await send('diagnostic-stop', { id: ticket.id }).catch(() => {});
    }
    return { status: 'cancelled' };
  }

  async function probe(server, { timeoutMs, signal, withProxy }) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const operation = AbortSignal.any([signal, deadline]);
    try {
      const result = await diagnostic('probe-start', { server, timeoutMs }, operation,
        async ({ port, credentials }) => ({ status: 'ok', measurement: await withProxy(port, operation, credentials) }));
      return deadline.aborted && !signal.aborted ? { status: 'timeout' } : result;
    } catch { return { status: signal.aborted ? 'cancelled' : 'error' }; }
  }

  async function ping() {
    if (pingController) throw new Error('Проверка уже выполняется.');
    const controller = new AbortController();
    pingController = controller;
    try {
      const compatible = getServers().filter(isServiceServerSupported);
      const activeId = latest?.status === 'connected' ? latest.serverId : undefined;
      const targets = activeId ? compatible.filter(server => server.id === activeId) : compatible;
      for (const { id } of targets) latencies.set(id, { status: 'measuring', kind: 'tunnel' });
      pushState();
      for (let index = 0; index < targets.length && !controller.signal.aborted; index += MAX_SERVERS) {
        const result = await diagnostic('ping-start', { servers: targets.slice(index, index + MAX_SERVERS) },
          controller.signal, undefined);
        for (const measurement of result.results || []) latencies.set(measurement.id, measurement);
        pushState();
      }
    } finally {
      pingController = undefined;
      for (const [id, value] of latencies) if (value.status === 'measuring') latencies.delete(id);
      if (!closed) pushState();
    }
  }

  async function exportLog() {
    let page = await send('export-log');
    if (!page) throw new Error('Зашифрованный журнал службы недоступен.');
    const id = page.id;
    const buffers = [];
    let length = 0;
    while (page?.id === id && typeof page.data === 'string') {
      const buffer = Buffer.from(page.data, 'base64');
      length += buffer.length;
      if (length > MAX_LOG_BYTES) break;
      buffers.push(buffer);
      if (page.next === null) return Buffer.concat(buffers, length).toString('utf8');
      if (!buffer.length || page.next !== length) break;
      page = await send('read-log', { id, offset: length });
    }
    throw new Error('Экспорт журнала службы прерван. Повторите попытку.');
  }

  return {
    refresh, toggle, setEnabled, editConfiguration, withIdleServiceForUpdate,
    disconnect: () => change(() => send('disconnect')),
    switchServer: (serverId, saveSelection = () => {}) => exclusive(async snapshot => {
      if (switchWarning) {
        switchWarning = '';
        pushState();
      }
      if (snapshot.status === 'connected' || snapshot.status === 'reconnecting') {
        const server = getServers().find(item => item.id === serverId && isServiceServerSupported(item));
        let switched;
        try {
          switched = await send('switch', { serverId, server });
        } catch (error) {
          if (error.code !== 'unreachable-server') throw error;
          switchWarning = error.message;
          pushState();
          return;
        }
        apply(switched);
        if (switched.status === 'connected' && switched.serverId && switched.serverId !== serverId) {
          await saveSelection(switched.serverId);
          switchWarning = 'Не удалось подключиться к выбранному серверу. VPN работает через предыдущий сервер.';
          pushState();
          return;
        }
        if (switched.serverId !== serverId) throw new Error('Служба сохранила предыдущий сервер.');
      } else if (!canSelectWithoutSwitch(snapshot)) {
        throw new Error('Дождитесь подключения к VPN.');
      }
      return saveSelection(serverId);
    }),
    connections: () => send('connections'),
    preview: input => send('preview', { input }),
    journal: (filter, minutes) => send('journal', { filter, minutes }),
    recentLog: () => send('recent-log'),
    exportLog,
    telemetry: () => commandPending ? null : send('telemetry').catch(() => null),
    diagnose: () => exclusive(() => send('diagnose')),
    leakTest: () => exclusive(() => send('leak-test')),
    probe, ping, latencyFor: id => latencies.get(id),
    resetLatencies() { pingController?.abort(); latencies.clear(); },
    guardActive: () => Boolean(latest?.guardActive),
    guardKnown: () => Boolean(latest?.guardKnown) && !warning,
    canReleaseGuard: () => !warning && latest?.status === 'error' && latest.killSwitch !== 'always'
      && Boolean(latest.guardKnown && latest.guardActive),
    recovering: () => Boolean(latest?.recovering),
    retryAt: () => latest?.retryAt || 0,
    warning: () => warning || switchWarning,
    canStartService: () => serviceStatus === 'stopped' && !serviceStarting,
    canStopService,
    async stopService() {
      if (!canStopService()) return;
      await runExclusive(async () => {
        if (!await request.stop()) return;
        pingController?.abort();
        latest = undefined;
        serviceStatus = 'stopped';
        warning = '';
        switchWarning = '';
        const state = getState();
        state.status = 'disconnected';
        state.error = '';
        pushState();
      });
    },
    async startService() {
      if (closed || commandPending || serviceStatus !== 'stopped' || serviceStarting || !request.start) return;
      serviceStarting = true;
      pushState();
      try {
        if (await request.start()) await refresh();
      } finally {
        serviceStarting = false;
        pushState();
      }
    },
    close() { closed = true; pingController?.abort(); }
  };
}

module.exports = { createDesktopServiceSession };
