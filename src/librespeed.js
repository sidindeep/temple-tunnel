const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { summarize } = require('./speed-metrics');
const { runSpeedPhase } = require('./speed-phase');
const config = require('./speed-test-config');
const { proxyAuthorization } = require('./latency');
function summary(samples) {
  const sorted = [...samples].sort((a,b) => a-b);
  const stats = summarize(sorted);
  return { count: stats.count, minMs: stats.min, maxMs: stats.max, medianMs: stats.median,
    p95Ms: stats.p95, spreadMs: stats.spread };
}
function createClient(proxyPort, signal, connectHost, { mode = 'full', onProgress = () => {}, endpointUrl = config.endpoint, proxyCredentials } = {}) {
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error('Локальный прокси недоступен.');
  const endpoint = new URL(endpointUrl);
  if (endpoint.protocol !== 'https:') throw new Error('Для проверки требуется HTTPS.');
  connectHost ||= endpoint.hostname;
  const phaseMs = mode === 'quick' ? config.quickDurationMs : config.fullDurationMs;
  const warmupMs = mode === 'quick' ? 0 : config.fullWarmupMs;
  const pause = ms => delay(ms, undefined, { signal }).catch(() => {});
  const agents = [];
  const pending = new Set();
  function agent() {
    const a = new https.Agent({ keepAlive: true, maxSockets: 1 });
    a.createConnection = (options, callback) => {
      let settled = false;
      const done = (error, socket) => { if (settled) return; settled = true; callback(error, socket); };
      const connect = http.request({ hostname: '127.0.0.1', port: proxyPort, method: 'CONNECT',
        path: `${connectHost}:443`, agent: false,
        headers: proxyCredentials ? { 'Proxy-Authorization': proxyAuthorization(proxyCredentials) } : undefined });
      pending.add(connect);
      const timer = setTimeout(() => connect.destroy(new Error('CONNECT_TIMEOUT')), 5000);
      connect.on('error', error => { clearTimeout(timer); pending.delete(connect); done(error); });
      connect.on('connect', (response, socket, head) => {
        clearTimeout(timer); pending.delete(connect);
        if (response.statusCode !== 200) { socket.destroy(); done(new Error('PROXY_REJECTED')); return; }
        const secure = tls.connect({ socket, servername: endpoint.hostname, rejectUnauthorized: true });
        // Own TLS handshakes even before the Agent receives the socket.
        const abort = () => secure.destroy(new Error('CANCELLED'));
        signal?.addEventListener('abort', abort, { once: true });
        secure.once('close', () => signal?.removeEventListener('abort', abort));
        if (head.length) secure.unshift(head);
        const deadline = setTimeout(() => secure.destroy(new Error('TLS_TIMEOUT')), 5000);
        secure.once('error', error => { clearTimeout(deadline); done(error); });
        secure.once('secureConnect', () => { clearTimeout(deadline); done(null, secure); });
      });
      connect.end();
    };
    agents.push(a); return a;
  }
  const pingAgent = agent();
  const loadAgent = agent();
  const uploadAgents = Array.from({ length: config.uploadStreams }, () => agent());
  const close = () => { for (const req of pending) req.destroy(); for (const a of agents) a.destroy(); };
  signal?.addEventListener('abort', close, { once: true });
  function request(relative, { body, lane = loadAgent, timeout = 5000, onData = () => {}, stopSignal } = {}) {
    return new Promise(resolve => {
      const started = performance.now();
      let status, received = 0;
      let retryAt;
      const req = https.request(new URL(relative, endpoint), { agent: lane, method: body ? 'POST' : 'GET',
        headers: { 'Accept-Encoding': 'identity', ...(body ? { 'Content-Length': body.length, 'Content-Type': 'application/octet-stream' } : {}) } });
      pending.add(req);
      const timer = setTimeout(() => req.destroy(new Error('REQUEST_TIMEOUT')), timeout);
      const abort = () => req.destroy(new Error('PHASE_ENDED'));
      stopSignal?.addEventListener('abort', abort, { once: true });
      let finished = false;
      const finish = error => {
        if (finished) return; finished = true;
        clearTimeout(timer); pending.delete(req); stopSignal?.removeEventListener('abort', abort);
        resolve({ status, retryAt, error: error?.message, received, elapsedMs: performance.now() - started, reused: Boolean(req.reusedSocket) });
      };
      req.once('error', finish);
      req.once('response', response => {
        status = response.statusCode;
        if (status === 429) {
          const raw = response.headers['retry-after'];
          retryAt = /^\d+$/.test(raw || '') ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
          if (!Number.isFinite(retryAt)) retryAt = Date.now() + 60000;
        }
        response.on('data', chunk => { received += chunk.length; if (status === 200) onData(chunk.length); });
        response.once('error', finish);
        response.once('end', () => finish());
      });
      if (signal?.aborted || stopSignal?.aborted) abort();
      else req.end(body);
    });
  }
  async function ping(stopSignal) { return request('empty.php', { lane: pingAgent, timeout: 2000, stopSignal }); }
  function assertResponse(result, label) {
    if (signal?.aborted) throw new Error('CANCELLED');
    if (result.status === 429) {
      const error = new Error('Тестовый сервер ограничил частоту проверок. Повторите позже.');
      error.code = 'RATE_LIMITED'; error.retryAt = result.retryAt; throw error;
    }
    if (result.error || result.status !== 200) throw new Error(`${label}: ${result.status ? `HTTP ${result.status}` : 'нет ответа'}`);
  }
  async function measure() {
    const report = { provider: config.provider, endpoint: endpoint.origin, phases: {} };
    try {
      if (signal?.aborted) throw new Error('CANCELLED');
      onProgress({ phase: 'warming' });
      // Establish both TLS connections before collecting samples.
      for (const lane of [pingAgent, loadAgent]) {
        const result = await request('empty.php', { lane });
        assertResponse(result, 'Тестовый сервер недоступен');
      }
      const idle = [];
      for (let i = 0; i < 10 && !signal?.aborted; i++) {
        const result = await ping();
        if (result.status === 429) assertResponse(result);
        if (!result.error && result.status === 200 && result.reused) idle.push(result.elapsedMs);
        await pause(150);
      }
      if (signal?.aborted) throw Error('CANCELLED');
      if (idle.length < 5) throw Error('Недостаточно образцов отклика для проверки.');
      report.idle = summary(idle);
      const payload = randomBytes(config.uploadBytes);
      for (const direction of ['download', 'upload']) {
        const lanes = direction === 'upload' ? uploadAgents : [loadAgent];
        const prepared = await Promise.all(lanes.map(lane => request('empty.php', { lane })));
        for (const result of prepared) assertResponse(result, 'Не удалось подготовить передачу');
        const phase = await runSpeedPhase({ direction, lanes, signal, durationMs: phaseMs,
          minWarmupMs: warmupMs, maxWarmupMs: warmupMs ? config.maxWarmupMs : 0,
          ping: stopSignal => ping(stopSignal),
          onProgress: value => onProgress({ ...value, downloadMbps: report.phases.download?.mbps }),
          transfer: async (lane, stopSignal, onData) => {
            const result = await request(direction === 'download' ? 'garbage.php?ckSize=100' : 'empty.php', {
              lane, body: direction === 'upload' ? payload : undefined, stopSignal, onData,
              timeout: config.maxWarmupMs + phaseMs + 2000 });
            return { ...result, uploadBytes: payload.length };
          }
        });
        if (phase.failure?.status === 429) assertResponse(phase.failure);
        const { responseSamples, failure, ...result } = phase;
        report.phases[direction] = { ...result, response: summary(responseSamples) };
        if (phase.error || signal?.aborted) break;
        await pause(750);
      }
      return { ...report, status: signal?.aborted ? 'cancelled' : Object.values(report.phases).some(p => p.error) ? 'error' : 'complete',
        error: Object.values(report.phases).find(p => p.error)?.error,
        downloadMbps: report.phases.download?.mbps, uploadMbps: report.phases.upload?.mbps };
    } catch (error) {
      if (signal?.aborted) return { ...report, status: 'cancelled' };
      error.downloadMbps = report.phases.download?.mbps; error.phases = report.phases; error.idle = report.idle;
      throw error;
    } finally { signal?.removeEventListener('abort', close); close(); }
  }
  return { measure };
}
const measureSpeed = ({ proxyPort, signal, mode, onProgress, proxyCredentials }) => createClient(proxyPort, signal, undefined, { mode, onProgress, proxyCredentials }).measure();
module.exports = { createClient, measureSpeed };
