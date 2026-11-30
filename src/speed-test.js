const { spawn } = require('node:child_process');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

function retryAt(value, now = Date.now()) {
  if (/^\d+$/.test(value || '')) return now + Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(now, date) : now + 60000;
}

// Cloudflare adapter. Use the existing forced-VPN HTTP proxy, never system routing.
function measurePhase({ proxyPort, signal, onProgress = () => {}, spawnProcess = spawn, upload = false,
  durationMs = 6000, warmupMs = 1000, timeoutMs = 12000 }) {
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    return Promise.reject(new Error('Сначала подключите VPN.'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let firstByteAt = 0;
    let bytes = 0;
    let requests = 0;
    let uploadSize = 1000000;
    let uploadConfirmedAt = 0;
    const children = new Set();
    const started = performance.now();
    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearInterval(ticker);
      signal?.removeEventListener('abort', cancel);
      for (const child of children) child.kill();
      children.clear();
      if (error) reject(error);
      else resolve({ status, mbps: speed(), bytes });
    };
    const speed = () => {
      const elapsed = firstByteAt ? (upload ? uploadConfirmedAt : performance.now()) - firstByteAt - warmupMs : 0;
      return elapsed > 0 ? bytes * 8 / elapsed / 1000 : 0;
    };
    const cancel = () => finish('cancelled');
    const ticker = setInterval(() => {
      const now = performance.now();
      const elapsed = firstByteAt ? now - firstByteAt : 0;
      onProgress({ mbps: speed(), elapsedMs: now - started,
        phase: !firstByteAt || elapsed < warmupMs ? 'warming' : upload ? 'upload' : 'download' });
      if (firstByteAt && elapsed >= warmupMs + durationMs) {
        finish('complete', bytes ? undefined : new Error('Недостаточно данных для замера.'));
      } else if (now - started >= timeoutMs) {
        finish('error', new Error('Cloudflare не ответил вовремя. Повторите проверку.'));
      }
    }, 250);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) return cancel();

    const download = () => {
      if (settled) return;
      if (++requests > 8) return finish('complete', bytes ? undefined : new Error('Недостаточно данных для замера.'));
      // curl ships with supported Windows versions; no shell or external executable lookup.
      const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
      let child;
      try {
        child = spawnProcess(executable, ['--proxy', `http://127.0.0.1:${proxyPort}`,
          '--noproxy', '', '--fail', '--silent', '--show-error', '--dump-header', '-', '--suppress-connect-headers',
          '--connect-timeout', '5', '--max-time', String(Math.ceil(timeoutMs / 1000) + 1),
          '--header', 'Accept-Encoding: identity',
          ...(upload ? ['--header', 'Expect:', '--request', 'POST', '--data-binary', '@-', '--output', 'NUL',
            '--write-out', '%{size_upload}', 'https://speed.cloudflare.com/__up'] :
            ['https://speed.cloudflare.com/__down?bytes=25000000'])],
        { windowsHide: true, stdio: [upload ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      } catch { return finish('error', new Error('Не удалось запустить проверку скорости.')); }
      children.add(child);
      let uploaded = '';
      if (upload) {
        if (!firstByteAt) firstByteAt = performance.now();
        child.stdin.on('error', () => {});
        child.stdin.end(randomBytes(uploadSize));
      }
      let diagnostics = '';
      let headers = Buffer.alloc(0);
      let headersDone = false;
      child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-1000); });
      child.stdout.on('data', chunk => {
        if (settled) return;
        if (!headersDone) {
          headers = Buffer.concat([headers, chunk]);
          if (headers.length > 65536 && headers.indexOf('\r\n\r\n') === -1) {
            return finish('error', new Error('Некорректный ответ Cloudflare.'));
          }
          let end;
          while ((end = headers.indexOf('\r\n\r\n')) !== -1) {
            const header = headers.subarray(0, end).toString();
            headers = headers.subarray(end + 4);
            const status = Number(header.match(/^HTTP\/\S+\s+(\d+)/)?.[1]);
            if (status >= 100 && status < 200) continue;
            headersDone = true;
            if (status === 429) {
              const error = new Error('Cloudflare временно ограничил частоту проверок. Повторите позже.');
              error.code = 'RATE_LIMITED';
              error.retryAt = retryAt(header.match(/^retry-after:\s*(.+)$/im)?.[1]?.trim());
              return finish('error', error);
            }
            if (status !== 200) return finish('error', new Error(`Cloudflare отклонил тестовый запрос (HTTP ${status || 'неизвестен'}).`));
            chunk = headers;
            headers = undefined;
            break;
          }
          if (!headersDone) return;
        }
        if (upload) { uploaded += chunk.toString(); return; }
        const now = performance.now();
        if (!firstByteAt) firstByteAt = now;
        if (now - firstByteAt >= warmupMs) bytes += chunk.length;
      });
      child.once('error', () => finish('error', new Error('Не удалось запустить curl для проверки скорости.')));
      child.once('close', code => {
        children.delete(child);
        if (settled) return;
        if (code !== 0) {
          const limited = code === 22 && /returned error: 429\b/.test(diagnostics);
          const error = new Error(limited ? 'Cloudflare временно ограничил частоту проверок. Повторите позже.'
            : 'Не удалось измерить скорость через Cloudflare. Повторите проверку.');
          if (limited) error.code = 'RATE_LIMITED';
          if (limited) error.retryAt = retryAt();
          finish('error', error);
        }
        else {
          if (upload) {
            bytes += Number(uploaded) || 0;
            uploadConfirmedAt = performance.now();
            uploadSize = Math.min(25000000, uploadSize * 5);
          }
          download();
        }
      });
    };
    download();
  });
}

async function measureSpeed(options) {
  const full = options.mode === 'full';
  const down = await measurePhase({ ...options, durationMs: full ? 12000 : 6000,
    timeoutMs: full ? 17000 : 12000 });
  if (!full || down.status !== 'complete') return { ...down, downloadMbps: down.mbps };
  let up;
  try { up = await measurePhase({ ...options, upload: true, warmupMs: 0, durationMs: 12000,
    timeoutMs: 17000, onProgress: progress => options.onProgress?.({ ...progress, downloadMbps: down.mbps }) });
  } catch (error) { error.downloadMbps = down.mbps; throw error; }
  return { status: up.status, downloadMbps: down.mbps, uploadMbps: up.mbps };
}

module.exports = { measureSpeed, measurePhase, retryAt };
