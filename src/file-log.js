const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

const CONNECTION_RESET_DIAGNOSTIC = 'Удалённая сторона сбросила отдельное соединение; это не означает отключение всего VPN.';
const CONNECTION_REFUSED_DIAGNOSTIC = 'Соединение отклонено.';
const CONNECTION_TIMEOUT_DIAGNOSTIC = 'Истёк тайм-аут сетевого запроса.';
const CONNECTION_FAILURES = new Map([
  [CONNECTION_RESET_DIAGNOSTIC, 'reset'],
  [CONNECTION_REFUSED_DIAGNOSTIC, 'refused'],
  [CONNECTION_TIMEOUT_DIAGNOSTIC, 'timeout']
]);
const CONNECTION_ROUTE_LABELS = { direct: 'напрямую', vpn: 'через VPN' };
const MAX_TRACKED_CONNECTIONS = 16384;
const RECENT_LOG_LIMIT = 120;
const RECENT_SCAN_BYTES = 512 * 1024;

function sanitizeLog(message) {
  return String(message)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(?:vless|hysteria2|hy2):\/\/\S+/gi, '[VPN PROFILE]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\bBearer\s+[^\s,"'}]+/gi, 'Bearer [REDACTED]')
    .replace(/(["']?(?:authorization|[\w-]*token|[\w-]*password|uuid|privateKey|publicKey|shortId)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[REDACTED]')
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '[UUID]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[EMAIL]')
    .trim();
}

async function createFileLog(directory, { protect, unprotect, maxBytes = 5 * 1024 * 1024, backups = 3, days = 7, onError = () => {} } = {}) {
  if (!protect || !unprotect) throw new Error('Защита Windows недоступна.');
  await fs.mkdir(directory, { recursive: true });
  const keyFile = path.join(directory, 'journal-key.dpapi');
  let key;
  try { key = Buffer.from(String(await unprotect(await fs.readFile(keyFile))), 'base64'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Не удалось открыть ключ журнала.');
    key = crypto.randomBytes(32);
    await fs.writeFile(keyFile, await protect(key.toString('base64')), { flag: 'wx', mode: 0o600 });
  }
  if (key.length !== 32) throw new Error('Неверный ключ журнала.');
  const file = path.join(directory, 'temple-tunnel.enc');
  const files = Array.from({ length: backups + 1 }, (_, i) => i ? `${file}.${i}` : file);
  let queue = Promise.resolve(), timer, pending = [], reported = false;
  async function prune() {
    for (const name of files) {
      try {
        const stat = await fs.stat(name);
        // Windows can retain an old creation time when a file is replaced. Keep active logs by last write.
        if (stat.mtimeMs < Date.now() - days * 86400000) await fs.rm(name);
      }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  await prune();
  function enqueue(work) {
    queue = queue.then(work).catch(() => { if (!reported) onError(); reported = true; });
    return queue;
  }
  function flush() {
    clearTimeout(timer); timer = undefined;
    const batch = pending; pending = [];
    if (!batch.length) return queue;
    return enqueue(async () => {
      await prune();
      for (const item of batch) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(item), 'utf8'), cipher.final()]);
        const line = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64') + '\n';
        let size = 0;
        try { size = (await fs.stat(file)).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (size && size + Buffer.byteLength(line) > maxBytes) {
          for (let i = backups; i >= 1; i--) {
            await fs.rm(files[i], { force: true });
            try { await fs.rename(files[i - 1], files[i]); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          }
        }
        await fs.appendFile(file, line, { mode: 0o600 });
      }
      reported = false;
    });
  }
  function decryptEntry(line) {
    const data = Buffer.from(line, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const item = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
    return { time: item.time, message: sanitizeLog(item.message) };
  }

  function readAfterFlush(read) {
    flush();
    const job = queue.then(read);
    queue = job.catch(() => {});
    return job;
  }

  return {
    write(message) {
      const clean = sanitizeLog(message).slice(0, Math.min(4096, Math.max(32, Math.floor(maxBytes / 12))));
      if (!clean) return;
      if (pending.length >= 1000) return; // Bound memory under a burst of core errors.
      pending.push({ time: new Date().toISOString(), message: clean });
      if (!timer) { timer = setTimeout(flush, 250); timer.unref?.(); }
    },
    flush,
    recentEntries() {
      return readAfterFlush(async () => {
        const entries = [];
        const cutoff = Date.now() - days * 86400000;
        let remaining = RECENT_SCAN_BYTES;
        for (const name of files) {
          let handle;
          try { handle = await fs.open(name, 'r'); } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
          }
          try {
            const { size } = await handle.stat();
            const start = Math.max(0, size - remaining);
            const chunks = [];
            for await (const chunk of handle.createReadStream({ start, autoClose: false })) chunks.push(chunk);
            const lines = Buffer.concat(chunks).toString('utf8').split('\n');
            remaining -= size - start;
            for (let index = lines.length - 1; index >= Number(start > 0); index--) {
              if (!lines[index]) continue;
              let entry;
              try { entry = decryptEntry(lines[index]); } catch { continue; }
              if (Date.parse(entry.time) >= cutoff) entries.push(entry);
              if (entries.length === RECENT_LOG_LIMIT) return entries.reverse();
            }
            if (!remaining) break;
          } finally {
            await handle.close();
          }
        }
        return entries.reverse();
      });
    },
    exportText() {
      return readAfterFlush(async () => {
        const rows = [];
        for (const name of [...files].reverse()) {
          let content;
          try { content = await fs.readFile(name, 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
          for (const line of content.split('\n').filter(Boolean)) {
            try {
              const { time, message } = decryptEntry(line);
              if (Date.parse(time) >= Date.now() - days * 86400000) rows.push(`${time}  ${message}`);
            } catch { rows.push('[Повреждённая запись пропущена]'); }
          }
        }
        return rows.join('\n') + '\n';
      });
    }
  };
}

// Keep only the executable basename and route for each connection, scoped to one core process.
function readSingBoxConnection(connections, message) {
  const line = message.replace(/\x1b\[[0-9;]*m/g, '');
  const match = /^(?:[+-]\d{4} \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} )?(TRACE|DEBUG|INFO|WARN|ERROR|FATAL|PANIC)\s+\[(\d{1,10}) [^\s\]]+\] ([^:\s]+): (.*)$/.exec(line);
  if (!match) return /^(?:[+-]\d{4} \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} )?(?:TRACE|DEBUG)\s/.test(line) ? null : undefined;
  const [, severity, id, component, detail] = match;
  const started = severity === 'INFO' && component.startsWith('inbound/')
    && /^inbound (?:packet |redirect )?connection from /.test(detail);
  if (started) {
    connections.delete(id);
  }

  let application;
  if (severity === 'INFO' && component === 'router' && detail.startsWith('found process path: ')) {
    const executable = detail.slice('found process path: '.length).split(/, user(?: id)?: /, 1)[0];
    const basename = path.win32.basename(executable);
    // Reject extra dots and address punctuation as well as control characters.
    if (path.win32.isAbsolute(executable) && /^[\p{L}\p{M}\p{N} _()+-]{1,120}\.exe$/iu.test(basename)) {
      application = basename;
    }
  }

  const dialFailure = component === 'connection'
    && /^(?:open (?:packet )?connection to \S+ |listen packet connection using +)using (outbound\/[^\s:]+): /.exec(detail);
  const outbound = severity === 'INFO' && /^outbound (?:packet )?connection(?: to |$)/.test(detail)
    ? component : dialFailure?.[1];
  let route;
  if (outbound === 'outbound/direct[direct]') route = 'direct';
  if (/^outbound\/(?:vless|hysteria2|socks)\[(?:proxy|node-[a-f0-9]{24})\]$/.test(outbound || '')
    || outbound === 'outbound/selector[proxy]') route = 'vpn';

  const fromTunnel = started && component === 'inbound/tun[tun-in]';
  if (fromTunnel || application || route) {
    const metadata = connections.get(id) || {};
    if (fromTunnel) {
      metadata.fromTunnel = true;
      metadata.protocol = detail.startsWith('inbound packet ') ? 'udp'
        : detail.startsWith('inbound connection ') ? 'tcp' : '';
    }
    if (application) metadata.application = application;
    if (route) metadata.route = route;
    connections.delete(id);
    connections.set(id, metadata);
    if (connections.size > MAX_TRACKED_CONNECTIONS) connections.delete(connections.keys().next().value);
  }
  const metadata = connections.get(id);
  const reject = severity === 'DEBUG' && component === 'router' && metadata?.fromTunnel && !metadata.blocked
    && /^match\[(\d+)\](?: .*)? => reject(?:\([a-z]+\))?$/.exec(detail);
  if (reject) {
    metadata.blocked = true;
    const reason = /\bip_version=6\b/.test(detail) ? 'ipv6' : 'rule';
    const rule = reason === 'ipv6' ? 'ipv6' : /\bdomain_suffix[=\[]/.test(detail) ? 'site'
      : /\bip_cidr[=\[]/.test(detail) ? 'address' : 'unknown';
    return { block: { application: metadata.application || '', protocol: metadata.protocol, reason,
      rule, ruleNumber: Number(reject[1]) + 1 } };
  }
  if (severity === 'INFO' || severity === 'DEBUG' || severity === 'TRACE') return null;
  const isTrafficError = component === 'connection' || component === 'router'
    || component === 'inbound/tun[tun-in]' || component.startsWith('outbound/');
  return { id, severity, application: metadata?.application, route: metadata?.route,
    traffic: metadata?.fromTunnel && isTrafficError ? metadata : undefined };
}

// Persist categories only; never pass raw core output or configuration into the journal.
function isLocalCoreFailure(message) {
  const text = String(message);
  if (!/error|fatal|fail|denied|not permitted|cannot/i.test(text)) return false;
  return /create adapter|open existing adapter|configure tun|create tun|open tun|initialize (?:wintun|tun)/i.test(text)
    || (/fatal/i.test(text) && /wintun|tun interface|inbound\/tun/i.test(text));
}

function coreDiagnostic(message) {
  const text = String(message).replace(/\x1b\[[0-9;]*m/g, '').toLowerCase();
  if (/create adapter|open existing adapter/.test(text) && /already exists|not found/.test(text)) return 'Windows ещё освобождает предыдущий VPN-адаптер: конфликт создания Wintun.';
  if (/open interface.*too much time/.test(text)) return 'Windows задерживает открытие VPN-адаптера.';
  if (/authentication failed|invalid user|invalid password/.test(text)) return 'Сервер отклонил авторизацию.';
  if (/detour to an empty direct outbound makes no sense/.test(text)) return 'Ошибка конфигурации DNS: ядро отклонило лишний detour на прямой выход.';
  if (isLocalCoreFailure(text)) {
    const phase = [
      [/set ipv6 address/, 'назначение IPv6'], [/set ipv4 address/, 'назначение IPv4'],
      [/set ipv6 dns/, 'настройка DNS IPv6'], [/set ipv4 dns/, 'настройка DNS IPv4'],
      [/set ipv6 options/, 'параметры IPv6'], [/set ipv4 options/, 'параметры IPv4'],
      [/fwpm|wfp|filter/, 'правила Windows Filtering Platform'],
      [/load.*(?:dll|library)|loading dll/, 'загрузка драйвера Wintun'],
      [/create adapter|create tun/, 'создание адаптера Wintun'],
      [/open existing adapter|open tun/, 'открытие адаптера Wintun'],
      [/startsession|start session/, 'запуск сессии Wintun']
    ].find(([pattern]) => pattern.test(text))?.[1] || 'запуск TUN';
    const cause = [
      [/access is denied|access denied|permission denied|not permitted/, 'доступ запрещён Windows'],
      [/privilege.*not held|requires elevation/, 'недостаточно системных привилегий'],
      [/digital signature|signature.*verif|invalid image hash/, 'Windows отклонила подпись драйвера'],
      [/file specified|module.*not.*found|unable to load library/, 'файл или модуль драйвера недоступен'],
      [/service.*(?:disabled|not.*started)|rpc server.*unavailable/, 'системная служба недоступна'],
      [/not supported|not implemented/, 'операция не поддерживается системой'],
      [/invalid parameter|parameter is incorrect/, 'Windows отклонила параметр интерфейса'],
      [/element not found|device.*not.*found|no such device/, 'интерфейс не найден Windows'],
      [/already exists/, 'интерфейс уже существует'],
      [/timeout|timed out/, 'тайм-аут системной операции']
    ].find(([pattern]) => pattern.test(text))?.[1] || 'причина не распознана';
    // Only explicitly labelled system error numbers may leave the raw line.
    const code = text.match(/\b(?:win32(?: error)?|windows error|os error|errno|error code|hresult)\s*[:=]?\s*(0x[0-9a-f]{1,8}|\d{1,5})\b/);
    return `Ошибка создания или запуска локального VPN-интерфейса. Этап: ${phase}; причина: ${cause}${code ? `; системный код: ${code[1]}` : ''}.`;
  }
  if (/operation not permitted|access is denied/.test(text)) return 'Сетевая операция отклонена; это не подтверждает ошибку запуска VPN-интерфейса.';
  if (/timeout|timed out|deadline exceeded/.test(text)) return CONNECTION_TIMEOUT_DIAGNOSTIC;
  if (/connection refused|actively refused/.test(text)) return CONNECTION_REFUSED_DIAGNOSTIC;
  if (/connection reset|forcibly closed|wsarecv/.test(text)) return CONNECTION_RESET_DIAGNOSTIC;
  if (/network is unreachable|network unreachable|no route to host|host is unreachable|unreachable network/.test(text)) return 'Нет сетевого маршрута до адреса назначения.';
  if (/no such host|name resolution|server misbehaving|nxdomain|dns.*(?:failed|error)/.test(text)) return 'Ошибка DNS: не удалось получить адрес сайта или сервера.';
  if (/context canceled|context cancelled|operation was canceled|operation canceled/.test(text)) return 'Сетевой запрос отменён приложением или при переключении соединения.';
  if (/connection closed|closed network connection|closed by (?:remote|peer)|stream.*canceled|\beof\b|broken pipe/.test(text)) return 'Отдельное соединение или поток закрыт; это не означает отключение всего VPN.';
  if (/quic.*(?:error|fail)|application error|transport error/.test(text)) return 'Ошибка транспорта QUIC/Hysteria2.';
  if (/tls|handshake|certificate/.test(text) && /error|fail/.test(text)) return 'Ошибка TLS/рукопожатия.';
  if (/error|fatal/.test(text)) {
    // Only fixed, allowlisted labels leave this function, never raw addresses or secrets.
    const area = /\bdns\b/.test(text) ? 'DNS' : /inbound\/tun|wintun|tun interface/.test(text) ? 'TUN'
      : /\bquic\b|hysteria2/.test(text) ? 'QUIC/Hysteria2' : /\btls\b/.test(text) ? 'TLS'
      : /\boutbound\b/.test(text) ? 'исходящее соединение' : /\binbound\b/.test(text) ? 'входящее соединение' : 'не определён';
    return `${/\bfatal\b/.test(text) ? 'Критическая ошибка' : 'Неклассифицированная ошибка'}; компонент: ${area}. Причина пока не распознана диагностикой.`;
  }
  if (/wintun/.test(text) && /installing|creating|initialized|loaded/.test(text)) return 'Подготовка драйвера или адаптера Wintun.';
  if (/started|listening/.test(text)) return 'Ядро запущено / порт открыт.';
  return '';
}

// stdout/stderr chunks are not lines. Keep an independent, bounded decoder for each stream.
function attachCoreLogReader(stream, onLine) {
  const decoder = new StringDecoder('utf8');
  let pending = '', overflow = false;
  function consume(text, end = false) {
    for (const part of text.split(/(?<=\n)/)) {
      if (!overflow) {
        pending += part;
        if (pending.length > 16384) { pending = ''; overflow = true; }
      }
      if (part.endsWith('\n')) {
        onLine(overflow ? 'ERROR diagnostic line exceeded limit' : pending.trimEnd());
        pending = ''; overflow = false;
      }
    }
    if (end && (pending || overflow)) {
      onLine(overflow ? 'ERROR diagnostic line exceeded limit' : pending);
      pending = ''; overflow = false;
    }
  }
  stream.on('data', chunk => consume(decoder.write(chunk)));
  stream.on('end', () => consume(decoder.end(), true));
}
module.exports = {
  createFileLog, sanitizeLog, coreDiagnostic, isLocalCoreFailure, attachCoreLogReader,
  readSingBoxConnection, CONNECTION_RESET_DIAGNOSTIC, CONNECTION_FAILURES, CONNECTION_ROUTE_LABELS, RECENT_LOG_LIMIT
};
