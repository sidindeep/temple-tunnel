const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const { isIP } = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { domainToASCII } = require('node:url');

const execute = promisify(execFile);
const EXIT_LOOKUP_INTERVAL_MS = 60_000;
const MAX_CONNECTIONS_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_CONNECTIONS = 200;

function configureClashApi(config, port) {
  const secret = randomBytes(32).toString('hex');
  config.experimental = {
    ...config.experimental,
    clash_api: { external_controller: `127.0.0.1:${port}`, secret }
  };
  return { port, secret };
}

async function readConnectionSnapshot({ port, secret }, signal = AbortSignal.timeout(800)) {
  const response = await new Promise((resolve, reject) => {
    http.get({
      hostname: '127.0.0.1', port, path: '/connections', agent: false,
      headers: { Authorization: `Bearer ${secret}` },
      signal
    }, resolve).once('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error('Clash API rejected the traffic request');
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of response) {
    length += chunk.length;
    if (length > MAX_CONNECTIONS_RESPONSE_BYTES) throw new Error('Clash API traffic response is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readTraffic(api) {
  const { uploadTotal, downloadTotal } = await readConnectionSnapshot(api);
  if (![uploadTotal, downloadTotal].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid Clash API traffic counters');
  }
  return { uploadTotal, downloadTotal };
}

function connectionRule(rule) {
  if (typeof rule !== 'string') return 'unknown';
  if (rule === 'final') return 'default';
  if (/\bprocess_(?:path(?:_regex)?|name)[=\[]/.test(rule)) return 'application';
  if (/\bdomain(?:_suffix|_keyword|_regex)?[=\[]/.test(rule)) return 'site';
  if (/\bip_is_private(?:=true)?\b/.test(rule)) return 'local';
  if (/\bip_cidr[=\[]/.test(rule)) return 'address';
  if (/\brule_set[=\[]/.test(rule)) return 'rule-set';
  if (/\binbound[=\[]/.test(rule)) return 'inbound';
  return 'unknown';
}

function activeConnection(entry) {
  const { metadata, id, chains, rule, start } = entry || {};
  if (metadata?.type !== 'tun/tun-in' || typeof id !== 'string' || id.length > 64) return null;
  const host = typeof metadata.host === 'string' ? metadata.host : '';
  const ip = typeof metadata.destinationIP === 'string' && isIP(metadata.destinationIP) ? metadata.destinationIP : '';
  const domain = host.length <= 253 && !/[^\p{L}\p{M}\p{N}.\-_]/u.test(host) ? domainToASCII(host) : '';
  const executable = typeof metadata.processPath === 'string'
    ? path.win32.basename(metadata.processPath.replace(/(\.exe) \([^\r\n]*\)$/i, '$1')) : '';
  const port = Number(metadata.destinationPort);
  return {
    id,
    application: /^[\p{L}\p{M}\p{N} _.()+-]{1,120}\.exe$/iu.test(executable) ? executable : '',
    destination: isIP(host) ? host : domain || ip,
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
    protocol: ['tcp', 'udp'].includes(metadata.network) ? metadata.network : '',
    route: Array.isArray(chains) && chains.includes('proxy') ? 'vpn'
      : Array.isArray(chains) && chains.includes('direct') ? 'direct' : 'unknown',
    rule: connectionRule(rule),
    startedAt: typeof start === 'string' ? Date.parse(start) || 0 : 0
  };
}

async function readActiveConnections(api) {
  const { connections } = await readConnectionSnapshot(api);
  if (connections !== null && !Array.isArray(connections)) throw new Error('Invalid Clash API connections');
  const rows = (connections || []).map(activeConnection).filter(Boolean);
  rows.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  return { total: rows.length, rows: rows.slice(0, MAX_ACTIVE_CONNECTIONS) };
}

const exitProbeExecutable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');

async function readExit(proxyPort, signal, host = 'www.cloudflare.com') {
  const authority = isIP(host) === 6 ? `[${host}]` : host;
  const proxy = proxyPort
    ? ['--proxy', `http://127.0.0.1:${proxyPort}`, '--noproxy', '']
    : ['--noproxy', '*'];
  const { stdout } = await execute(exitProbeExecutable, ['-q', '--globoff', ...proxy,
    '--fail', '--silent', '--max-time', '5', `https://${authority}/cdn-cgi/trace`],
  { signal, windowsHide: true, timeout: 6000, maxBuffer: 8192 });
  const ip = /^ip=([^\r\n]+)$/m.exec(stdout)?.[1];
  if (!isIP(ip || '')) throw new Error('Invalid VPN exit address');
  const country = /^loc=([A-Z]{2})$/m.exec(stdout)?.[1];
  return { ip, country: country === 'XX' ? undefined : country };
}

function createSessionTelemetry(api, proxyPort, { traffic = readTraffic, lookupExit = readExit,
  now = () => performance.now() } = {}) {
  const startedAt = now();
  let previous, pending, exit, exitRequest, nextExitLookupAt = 0;
  return {
    resetExit() {
      exitRequest?.abort();
      exitRequest = undefined;
      exit = undefined;
      nextExitLookupAt = 0;
    },
    sample() {
      if (!exitRequest && now() >= nextExitLookupAt) {
        const request = new AbortController();
        exitRequest = request;
        nextExitLookupAt = now() + EXIT_LOOKUP_INTERVAL_MS;
        void lookupExit(proxyPort, request.signal).then(result => {
          if (exitRequest === request) exit = result;
        }).catch(() => {}).finally(() => {
          if (exitRequest === request) exitRequest = undefined;
        });
      }
      if (!pending) {
        pending = (async () => {
          const totals = api ? await traffic(api).catch(() => null) : null;
          const at = now();
          const elapsed = previous ? (at - previous.at) / 1000 : 0;
          const rates = totals && previous && elapsed > 0
            && totals.downloadTotal >= previous.downloadTotal && totals.uploadTotal >= previous.uploadTotal
            ? {
              downloadRate: (totals.downloadTotal - previous.downloadTotal) / elapsed,
              uploadRate: (totals.uploadTotal - previous.uploadTotal) / elapsed
            } : {};
          previous = totals ? { ...totals, at } : undefined;
          return { elapsedSeconds: Math.floor((at - startedAt) / 1000), ...totals, ...rates, exit };
        })().finally(() => { pending = undefined; });
      }
      return pending;
    }
  };
}

module.exports = { configureClashApi, createSessionTelemetry, readConnectionSnapshot, readActiveConnections,
  readTraffic, readExit, exitProbeExecutable };
