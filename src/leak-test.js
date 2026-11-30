const { execFile } = require('node:child_process');
const { Resolver } = require('node:dns/promises');
const { isIP } = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { previewRoute } = require('./route-preview');
const { readExit, exitProbeExecutable } = require('./session-telemetry');

const execute = promisify(execFile);
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const resolverName = 'whoami.ds.akahelp.net.';
const targets = { IPv4: '1.1.1.1', IPv6: '2606:4700:4700::1111' };
const commandOptions = { windowsHide: true, timeout: 6500, maxBuffer: 8192 };

function normalizeIp(value) {
  const family = isIP(value);
  if (family === 6) return new URL(`http://[${value}]/`).hostname.slice(1, -1);
  return family === 4 ? value : null;
}

async function lookupExit(address, port, signal) {
  const { ip } = await readExit(port, signal, address);
  return isIP(ip) === isIP(address) ? normalizeIp(ip) : null;
}

function resolverIp(records) {
  for (const record of records) {
    const value = /^ns\s+(\S+)$/i.exec(record.trim())?.[1] || '';
    const ip = normalizeIp(value);
    if (ip) return ip;
  }
  return null;
}

async function lookupResolver(port, signal) {
  if (port) {
    const resolver = new Resolver({ timeout: 5000, tries: 1 });
    resolver.setServers([`127.0.0.1:${port}`]);
    if (signal?.aborted) return null;
    const cancel = () => resolver.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    try { return resolverIp((await resolver.resolveTxt(resolverName)).map(parts => parts.join(' '))); }
    finally { signal?.removeEventListener('abort', cancel); }
  }
  const command = `$ErrorActionPreference = 'Stop'
    Resolve-DnsName -Name '${resolverName}' -DnsOnly -NoHostsFile -Type TXT |
      ForEach-Object { if ($_.Strings) { $_.Strings -join ' ' } }`;
  const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
    { ...commandOptions, signal });
  return resolverIp(stdout.split(/\r?\n/));
}

async function expectedIpRoute(active, address) {
  const result = await previewRoute(active, { destination: address, application: exitProbeExecutable, protocol: 'tcp' });
  if (result.status === 'ready') return result.route;
  if (result.status === 'outside-tun') return 'outside-tun';
  return 'unknown';
}

function formatResult({ label, expected, system, control }) {
  const route = { vpn: 'через VPN', direct: 'напрямую', block: 'блокировка',
    'outside-tun': 'вне TUN', unknown: 'зависит от правил' }[expected];
  let outcome;
  if (!system) outcome = 'от Windows нет ответа';
  else if (expected === 'block') outcome = 'внимание: получен ответ при ожидаемой блокировке';
  else if (!control) outcome = 'контрольный запрос через VPN не ответил';
  else if (system === control) outcome = 'адреса совпали';
  else if (expected === 'vpn') outcome = 'внимание: адрес отличается от контрольного';
  else outcome = 'адреса различаются';
  return `${label} · ожидается ${route} · ${outcome}. Windows: ${system || '—'}. VPN: ${control || '—'}.`;
}

async function expectedDnsRoute(active, dns) {
  const route = {
    rule_set: active.route.rule_set,
    rules: dns.rules.filter(rule => rule.inbound !== 'dns-health-in').map(({ server, ...rule }) =>
      server ? { ...rule, outbound: server.replace(/^dns-/, '') } : rule),
    final: dns.final.replace(/^dns-/, '')
  };
  // Windows may issue the request from its shared DNS Client service.
  const result = await previewRoute({ ...active, route }, {
    destination: resolverName.slice(0, -1), protocol: 'dns'
  });
  return result.status === 'ready' ? result.route : 'unknown';
}

async function runLeakTest({ port, active, dns, signal },
  { exit = lookupExit, resolver = lookupResolver, expectedRoute = expectedIpRoute } = {}) {
  const observe = async probe => {
    try { return await probe(); } catch { return null; }
  };
  const ipv4AndIpv6 = Object.entries(targets).map(async ([label, address]) => {
    const [expected, system, control] = await Promise.all([
      observe(() => expectedRoute(active, address)),
      observe(() => exit(address, 0, signal)),
      observe(() => exit(address, port, signal))
    ]);
    return { label, expected: expected || 'unknown', system, control };
  });
  const checkDns = async () => {
    const [expected, system, control] = await Promise.all([
      observe(() => expectedDnsRoute(active, dns)),
      observe(() => resolver(0, signal)), observe(() => resolver(port, signal))
    ]);
    return { label: 'DNS', expected: expected || 'unknown', system, control };
  };
  const results = await Promise.all([...ipv4AndIpv6, checkDns()]);
  return results.map(formatResult).join('\n');
}

module.exports = { runLeakTest };
