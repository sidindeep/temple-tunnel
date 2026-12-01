const { isIP } = require('node:net');
const path = require('node:path');
const { domainToASCII } = require('node:url');
const { normalizeDns, normalizeRouting } = require('../routing-settings');
const { normalizeDnsPolicy, normalizeIpv6, normalizeKillSwitch } = require('../security-settings');
const { isSupportedTransport, isVlessPlaceholder } = require('../subscription');
const { MAX_LOG_BYTES } = require('./log-export');

const VERSION = 1;
const MAX_FRAME = 128 * 1024;
const MAX_SERVERS = 32;
const COMMANDS = new Set(['status', 'update-ready', 'connect', 'configure', 'switch', 'disconnect', 'connections', 'preview', 'blocks',
  'journal', 'recent-log', 'export-log', 'read-log', 'telemetry', 'diagnose', 'leak-test', 'probe-start', 'ping-start', 'diagnostic-poll', 'diagnostic-stop']);
const SERVER_ID = /^[a-f0-9]{24}$/;
const EXECUTABLE = /^[a-z]:\\(?:[^<>:"/\\|?*\x00-\x1f]+\\)*[^<>:"/\\|?*\x00-\x1f]+\.exe$/i;
const SERVER_TEXT = {
  name: 140, flow: 64, encryption: 1024, fingerprint: 48, publicKey: 128,
  shortId: 16, serviceName: 256, authority: 253, path: 1024, hostHeader: 253,
  spiderX: 1024, xhttpMode: 24, packetEncoding: 24
};

function invalid() {
  return new Error('Некорректная команда службы Temple Tunnel.');
}

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value;
}

function text(value, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.length)
    || /[\x00-\x1f\x7f]/.test(value)) throw invalid();
  return value;
}

function hostname(value) {
  const name = text(value, 253, true);
  if (isIP(name)) return name;
  if (/[\s:/\\@%?#]/.test(name)) throw invalid();
  const ascii = domainToASCII(name);
  if (!ascii || ascii.length > 253 || !ascii.replace(/\.$/, '').split('.').every(
    label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)
  )) throw invalid();
  return ascii;
}

function serverId(value) {
  if (typeof value !== 'string' || !SERVER_ID.test(value)) throw invalid();
  return value;
}

function choice(values) {
  return value => {
    if (!values.includes(value)) throw invalid();
    return value;
  };
}

function integer(limit) {
  return value => {
    if (!Number.isInteger(value) || value < 0 || value > limit) throw invalid();
    return value;
  };
}

function boolean(value) {
  if (typeof value !== 'boolean') throw invalid();
  return value;
}

function record(input, fields) {
  const result = {};
  for (const [key, value] of Object.entries(object(input))) {
    if (!Object.hasOwn(fields, key)) throw invalid();
    result[key] = fields[key](value);
  }
  return result;
}

const boundedRange = limit => value => {
  if (typeof value === 'string' && /^\d{1,8}(?:-\d{1,8})?$/.test(value)) {
    const [min, max = min] = value.split('-').map(Number);
    if (max >= min && max <= limit) return value;
  }
  return integer(limit)(value);
};
const xhttpText = value => text(value, 1024);
const xhttpHeaders = value => {
  const entries = Object.entries(object(value));
  if (entries.length > 32) throw invalid();
  return Object.fromEntries(entries.map(([name, value]) => {
    if (!/^[\w-]{1,128}$/.test(name) || name.toLowerCase() === '__proto__') throw invalid();
    return [name, text(value, 1024)];
  }));
};
const xhttpAlpn = value => {
  if (!Array.isArray(value) || value.length > 8) throw invalid();
  return value.map(item => text(item, 64, true));
};
const xhttpFields = {
  host: xhttpText, path: xhttpText, mode: choice(['auto', 'packet-up', 'stream-up', 'stream-one']),
  headers: xhttpHeaders,
  xPaddingBytes: boundedRange(65536), uplinkChunkSize: boundedRange(10485760),
  scMaxEachPostBytes: boundedRange(10485760), scMinPostsIntervalMs: boundedRange(60000),
  scStreamUpServerSecs: boundedRange(86400), sessionIDLength: boundedRange(1024),
  scMaxBufferedPosts: integer(256), serverMaxHeaderBytes: integer(1048576),
  xPaddingObfsMode: boolean, noGRPCHeader: boolean, noSSEHeader: boolean,
  xPaddingKey: xhttpText, xPaddingHeader: xhttpText, xPaddingPlacement: xhttpText, xPaddingMethod: xhttpText,
  uplinkHTTPMethod: xhttpText, sessionIDPlacement: xhttpText, sessionIDKey: xhttpText, sessionIDTable: xhttpText,
  seqPlacement: xhttpText, seqKey: xhttpText, uplinkDataPlacement: xhttpText, uplinkDataKey: xhttpText,
  xmux: value => record(value, {
    maxConcurrency: boundedRange(1024), maxConnections: boundedRange(1024), cMaxReuseTimes: boundedRange(100000),
    hMaxRequestTimes: boundedRange(100000), hMaxReusableSecs: boundedRange(86400), hKeepAlivePeriod: integer(86400)
  })
};

function xhttpExtra(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > 16 * 1024) throw invalid();
  return record(value, {
    ...xhttpFields,
    // StreamConfig also accepts local file paths, other transports and
    // outbound references. Only these network fields cross into SYSTEM.
    downloadSettings: input => record(input, {
      address: hostname, port: integer(65535), network: choice(['xhttp', 'splithttp']),
      security: choice(['none', 'tls', 'reality']),
      xhttpSettings: value => record(value, xhttpFields),
      tlsSettings: value => record(value, {
        serverName: hostname, fingerprint: xhttpText, alpn: xhttpAlpn, allowInsecure: boolean
      }),
      realitySettings: value => record(value, {
        serverName: hostname, fingerprint: xhttpText, publicKey: xhttpText, shortId: xhttpText, spiderX: xhttpText
      }),
      sockopt: value => record(value, { tcpFastOpen: boolean, tcpNoDelay: boolean, tcpKeepAliveInterval: integer(86400) })
    })
  });
}

function normalizeServer(input) {
  const server = object(input);
  const { protocol, security, port } = server;
  const transport = text(server.transport, 24, true).toLowerCase();
  if (!isSupportedTransport(transport) || !Number.isInteger(port) || port < 1 || port > 65535
    || !['none', 'tls', 'reality'].includes(security)
    || (server.allowInsecure !== undefined && typeof server.allowInsecure !== 'boolean')) throw invalid();
  const result = {
    id: serverId(server.id), protocol, transport, security, host: hostname(server.host), port,
    serverName: hostname(server.serverName || server.host), allowInsecure: server.allowInsecure === true
  };
  for (const [key, limit] of Object.entries(SERVER_TEXT)) {
    if (server[key] !== undefined) result[key] = text(server[key], limit);
  }
  if (server.xhttpExtra !== undefined) {
    if (protocol !== 'vless' || transport !== 'xhttp') throw invalid();
    result.xhttpExtra = xhttpExtra(server.xhttpExtra);
  }
  result.name ||= 'VPN';
  if (protocol === 'vless' && transport !== 'hysteria2') {
    result.uuid = text(server.uuid, 36, true);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(result.uuid)
      || isVlessPlaceholder(result.uuid)) throw invalid();
    if (server.alpn !== undefined) {
      if (!Array.isArray(server.alpn) || server.alpn.length > 8) throw invalid();
      result.alpn = server.alpn.map(value => text(value, 64, true));
    }
  } else if (protocol === 'hysteria2' && transport === 'hysteria2' && security === 'tls') {
    result.password = text(server.password, 1024, true);
    if (server.obfs !== undefined) {
      if (object(server.obfs).type !== 'salamander') throw invalid();
      result.obfs = { type: 'salamander', password: text(server.obfs.password, 512, true) };
    }
  } else throw invalid();
  return result;
}

function applications(input = []) {
  if (!Array.isArray(input) || input.length > 128) throw invalid();
  return input.map(value => {
    const app = object(value);
    const processName = text(app.processName, 260, true);
    if (!/^[^<>:"/\\|?*]+\.exe$/i.test(processName)) throw invalid();
    if (app.path === undefined || app.path === '') return { processName };
    const executable = text(app.path, 1024, true);
    if (!EXECUTABLE.test(executable) || path.win32.normalize(executable) !== executable
      || path.win32.basename(executable).toLowerCase() !== processName.toLowerCase()
      || executable.split('\\').some(part => /[ .]$/.test(part))) throw invalid();
    return { processName, path: executable };
  });
}

function isServiceServerSupported(server) {
  try { normalizeServer(server); return true; }
  catch { return false; }
}

function normalizeConnect(input, required = true) {
  const { settings: rawSettings, servers: rawServers, serverId: id } = object(input);
  const settings = object(rawSettings);
  if (!['full', 'selected', 'bypass'].includes(settings.mode)
    || !['auto', 'manual'].includes(settings.connectionStrategy)
    || typeof settings.russianSitesViaVpn !== 'boolean'
    || !Array.isArray(rawServers) || (required && rawServers.length < 1) || rawServers.length > MAX_SERVERS) throw invalid();
  const servers = rawServers.map(normalizeServer);
  const ids = new Set(servers.map(server => server.id));
  if (ids.size !== servers.length || (servers.length ? !ids.has(serverId(id)) : id !== '')) throw invalid();
  return {
    servers, serverId: id,
    settings: {
      mode: settings.mode, connectionStrategy: settings.connectionStrategy,
      russianSitesViaVpn: settings.russianSitesViaVpn,
      killSwitch: normalizeKillSwitch(settings.killSwitch),
      ipv6Policy: normalizeIpv6(settings.ipv6Policy),
      dnsPolicy: normalizeDnsPolicy(settings.dnsPolicy),
      dnsPreset: normalizeDns(settings.dnsPreset),
      selectedApplications: applications(settings.selectedApplications),
      bypassApplications: applications(settings.bypassApplications),
      customRouting: normalizeRouting(settings.customRouting)
    }
  };
}

function normalizeRequest(raw) {
  const request = object(raw);
  if (request.version !== VERSION || !COMMANDS.has(request.command)) throw invalid();
  switch (request.command) {
    case 'connect': return { command: request.command, ...normalizeConnect(request),
      ...(request.defer === undefined ? {} : { defer: boolean(request.defer) }) };
    case 'configure': return { command: request.command, ...normalizeConnect(request, false),
      background: request.background === undefined ? false : boolean(request.background) };
    case 'switch': {
      const id = serverId(request.serverId);
      const server = request.server === undefined ? undefined : normalizeServer(request.server);
      if (server && server.id !== id) throw invalid();
      return { command: request.command, serverId: id, server };
    }
    case 'probe-start': return {
      command: request.command, server: normalizeServer(request.server), timeoutMs: integer(90000)(request.timeoutMs)
    };
    case 'ping-start': {
      if (!Array.isArray(request.servers) || request.servers.length > MAX_SERVERS) throw invalid();
      return { command: request.command, servers: request.servers.map(normalizeServer) };
    }
    case 'diagnostic-poll':
    case 'diagnostic-stop': return { command: request.command, id: serverId(request.id) };
    case 'journal': return { command: request.command, filter: request.filter, minutes: request.minutes };
    case 'read-log': return { command: request.command, id: serverId(request.id), offset: integer(MAX_LOG_BYTES)(request.offset) };
    case 'preview': {
      const { destination, address, application, protocol, port } = object(request.input);
      return { command: request.command, input: { destination, address, application, protocol, port } };
    }
    default: return { command: request.command };
  }
}

module.exports = { VERSION, MAX_FRAME, MAX_SERVERS, normalizeRequest, isServiceServerSupported };
