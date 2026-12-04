const MINUTE = 60_000;
const DEFAULT_MINUTES = 15;
const MAX_MINUTES = 24 * 60;
const PERIODS = new Set([DEFAULT_MINUTES, 30, 60, 180, 360, MAX_MINUTES]);
const MAX_CONNECTIONS = 16_384;
const MAX_EVENTS = 512;
const BLOCK_LABELS = new Map([
  ['rule', 'Правило маршрутизации'],
  ['ipv6', 'Блокировка IPv6']
]);

const FAILURE_TYPES = new Map([
  ['all', 'Все типы'],
  ['reset', 'Сбросы'],
  ['refused', 'Отказы'],
  ['timeout', 'Тайм-ауты']
]);

const VPN_EVENTS = new Map([
  ['connected', 'Туннель подключён'],
  ['recovered', 'VPN восстановился'],
  ['dns-failed', 'Проверка DNS не прошла'],
  ['https-failed', 'Проверка HTTPS не прошла'],
  ['probe-recovered', 'Повторная проверка VPN прошла'],
  ['outage-confirmed', 'Недоступность VPN подтверждена'],
  ['network-offline', 'VPN приостановлен из-за отсутствия сети'],
  ['network-failed', 'VPN недоступен после смены сети'],
  ['network-verified', 'VPN доступен после смены сети'],
  ['server-unavailable', 'VPN-сервер недоступен'],
  ['reconnecting', 'Запланировано переподключение'],
  ['switched', 'Сервер переключён'],
  ['paused', 'VPN приостановлен'],
  ['core-exit', 'Ядро VPN неожиданно остановилось'],
  ['disconnect', 'Запрошено отключение VPN']
]);
const VPN_OUTAGE_STARTS = new Set(['outage-confirmed', 'network-failed', 'network-offline', 'core-exit']);
const VPN_OUTAGE_RECOVERIES = new Set(['connected', 'recovered', 'switched', 'network-verified']);
const VPN_OUTAGE_END_LABELS = {
  recovered: 'VPN восстановился',
  disconnected: 'VPN отключён',
  suspended: 'Наблюдение приостановлено',
  ongoing: 'Продолжается'
};

function durationText(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  if (!seconds && milliseconds > 0) return 'меньше 1 с';
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  return [Math.floor(minutes / 60) && `${Math.floor(minutes / 60)} ч`, minutes % 60 && `${minutes % 60} мин`,
    seconds % 60 && `${seconds % 60} с`].filter(Boolean).join(' ');
}

function createJournalActivity(now = Date.now) {
  const observedSince = now();
  const connections = new Map();
  const vpnEvents = [];
  const blocks = [];
  const vpnOutages = [];
  let activeOutageStart, lastDroppedAt = -Infinity;

  function recordFailure(connection, type) {
    connections.delete(connection);
    connections.set(connection, { at: now(), type });
    if (connections.size > MAX_CONNECTIONS) {
      const oldest = connections.keys().next().value;
      lastDroppedAt = Math.max(lastDroppedAt, connections.get(oldest).at);
      connections.delete(oldest);
    }
  }

  function finishOutage(outcome, at = now()) {
    if (activeOutageStart === undefined) return;
    const end = Math.max(at, activeOutageStart);
    vpnOutages.push({ start: activeOutageStart, end, outcome });
    activeOutageStart = undefined;
    if (vpnOutages.length > MAX_EVENTS) lastDroppedAt = Math.max(lastDroppedAt, vpnOutages.shift().end);
  }

  function recordVpn(kind) {
    const label = VPN_EVENTS.get(kind);
    if (!label) return;
    const at = now();
    if (VPN_OUTAGE_STARTS.has(kind)) activeOutageStart ??= at;
    if (VPN_OUTAGE_RECOVERIES.has(kind)) finishOutage('recovered', at);
    vpnEvents.push({ at, label });
    if (vpnEvents.length > MAX_EVENTS) lastDroppedAt = Math.max(lastDroppedAt, vpnEvents.shift().at);
  }

  function recordBlock({ application, protocol, reason, rule, ruleNumber }) {
    blocks.push({ at: now(), application, protocol, rule, ruleNumber, label: BLOCK_LABELS.get(reason) || BLOCK_LABELS.get('rule') });
    if (blocks.length > MAX_EVENTS) lastDroppedAt = Math.max(lastDroppedAt, blocks.shift().at);
  }

  function snapshot(requestedFilter = 'all', requestedMinutes = DEFAULT_MINUTES) {
    const filter = FAILURE_TYPES.has(requestedFilter) ? requestedFilter : 'all';
    const minutes = PERIODS.has(requestedMinutes) ? requestedMinutes : DEFAULT_MINUTES;
    const types = Array.from(FAILURE_TYPES, ([id, label]) => ({ id, label, count: 0 }));
    const typesById = new Map(types.map(type => [type.id, type]));
    const end = now(), start = end - minutes * MINUTE;
    const retentionStart = end - MAX_MINUTES * MINUTE;
    const bucketCount = minutes === MAX_MINUTES ? 24 : DEFAULT_MINUTES;
    const bucketMs = (end - start) / bucketCount;
    const buckets = Array.from({ length: bucketCount }, (_, index) => ({
      from: start + index * bucketMs, failures: 0, vpnEvents: 0
    }));
    const bucketFor = at => buckets[Math.min(bucketCount - 1, Math.floor((at - start) / bucketMs))];
    const applications = new Map();
    let total = 0;
    for (const [item, { at, type }] of connections) {
      if (at < retentionStart) { connections.delete(item); continue; }
      if (at < start || at > end) continue;
      typesById.get('all').count++;
      const failureType = typesById.get(type);
      if (failureType && type !== 'all') failureType.count++;
      if (filter !== 'all' && filter !== type) continue;
      const name = item.application?.toLowerCase() || '';
      const row = applications.get(name) || { application: item.application || '', direct: 0, vpn: 0, unknown: 0, total: 0 };
      row[item.route || 'unknown']++;
      row.total++;
      total++;
      applications.set(name, row);
      bucketFor(at).failures++;
    }
    while (vpnEvents.length && vpnEvents[0].at < retentionStart) vpnEvents.shift();
    while (blocks.length && blocks[0].at < retentionStart) blocks.shift();
    const events = vpnEvents.filter(event => event.at >= start && event.at <= end);
    for (const event of events) bucketFor(event.at).vpnEvents++;
    while (vpnOutages.length && vpnOutages[0].end < retentionStart) vpnOutages.shift();
    const outages = vpnOutages.filter(outage => outage.end >= start && outage.start <= end);
    if (activeOutageStart !== undefined && activeOutageStart <= end) {
      outages.push({ start: activeOutageStart, end: null, outcome: 'ongoing' });
    }
    let outageInWindow = 0;
    const outageRows = outages.map(outage => {
      const observedUntil = outage.end ?? end;
      const visibleFrom = Math.max(start, outage.start);
      const visibleTo = Math.min(end, observedUntil);
      outageInWindow += Math.max(0, visibleTo - visibleFrom);
      return {
        start: outage.start, end: outage.end, visibleFrom, visibleTo,
        duration: durationText(observedUntil - outage.start), label: VPN_OUTAGE_END_LABELS[outage.outcome]
      };
    });
    const rows = [...applications.values()].sort((a, b) => b.total - a.total || a.application.localeCompare(b.application));
    return {
      start, end, minutes, observedSince, total, buckets, rows, events, filter, types, outages: outageRows,
      blocks: blocks.filter(block => block.at >= start && block.at <= end),
      outageInWindow: durationText(outageInWindow), partial: lastDroppedAt >= start
    };
  }

  return { recordFailure, recordVpn, recordBlock, finishOutage, snapshot };
}

function formatJournalActivity({ start, end, observedSince, total, rows, events, filter, types, outages, outageInWindow, partial, blocks = [] }) {
  const timestamp = new Intl.DateTimeFormat('ru-RU', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'shortOffset'
  });
  const lines = [
    'Temple Tunnel · Сводка сбоев',
    `Период: ${timestamp.format(start)} — ${timestamp.format(end)}`,
    'Данные текущего запуска приложения.',
    `Выбранный тип сбоя: ${FAILURE_TYPES.get(filter)}`,
    `Уникальных соединений со сбоями: ${total}`
  ];
  if (observedSince > start) lines.push(`Наблюдение с ${timestamp.format(observedSince)}.`);
  if (partial) lines.push('Часть записей за этот период недоступна из-за лимита хранения.');

  lines.push('', 'Разбивка всех соединений со сбоями по последнему типу сбоя');
  for (const { id, label, count } of types) {
    if (id !== 'all') lines.push(`${label}: ${count}`);
  }

  lines.push('', 'Соединения со сбоями по приложениям и маршрутам');
  if (rows.length) {
    lines.push(['Приложение', 'Напрямую', 'Через VPN', 'Маршрут неизвестен', 'Всего'].join('\t'));
    for (const row of rows) {
      lines.push([row.application || 'Приложение неизвестно', row.direct, row.vpn, row.unknown, row.total].join('\t'));
    }
  } else {
    lines.push('За этот период нет зарегистрированных сбоев соединений.');
  }

  lines.push('', 'События VPN');
  if (events.length) {
    for (const { at, label } of events) lines.push(`${timestamp.format(at)}  ${label}`);
  } else {
    lines.push('За этот период нет зарегистрированных событий VPN.');
  }
  lines.push('', 'Блокировки правилами маршрутизации');
  for (const { at, application, protocol, label, ruleNumber } of blocks) {
    lines.push([timestamp.format(at), application || 'Приложение неизвестно', protocol?.toUpperCase() || '—',
      ruleNumber ? `${label} №${ruleNumber}` : label].join('\t'));
  }
  if (!blocks.length) lines.push('За этот период блокировок не зарегистрировано.');
  lines.push('', 'Подтверждённые сбои VPN', `Длительность в пределах периода: ${outageInWindow}`);
  if (outages.length) {
    for (const outage of outages) {
      const endTime = timestamp.format(outage.end ?? end);
      lines.push(`${timestamp.format(outage.start)} — ${endTime} · ${outage.duration} · ${outage.label}`);
    }
  } else {
    lines.push('За этот период подтверждённых сбоев VPN нет.');
  }
  return lines.join('\r\n') + '\r\n';
}

module.exports = { createJournalActivity, formatJournalActivity };
