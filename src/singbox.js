const path = require('node:path');
const { customRules, proxyDns } = require('./routing-settings');
const { defaultDnsPolicy } = require('./security-settings');

function buildTls(server) {
  if (server.security === 'none') return undefined;

  const tls = {
    enabled: true,
    server_name: server.serverName,
    insecure: Boolean(server.allowInsecure)
  };

  if (server.fingerprint) {
    tls.utls = { enabled: true, fingerprint: server.fingerprint };
  }
  if (server.security === 'reality') {
    if (!server.publicKey) throw new Error('В REALITY-профиле отсутствует публичный ключ.');
    tls.reality = {
      enabled: true,
      public_key: server.publicKey,
      short_id: server.shortId || ''
    };
  }
  return tls;
}

function buildTransport(server) {
  if (!server.transport || server.transport === 'tcp') return undefined;
  if (server.transport === 'grpc') {
    const transport = { type: 'grpc', service_name: server.serviceName || '' };
    if (server.authority) transport.idle_timeout = '15s';
    return transport;
  }
  if (server.transport === 'ws' || server.transport === 'websocket') {
    const transport = { type: 'ws', path: server.path || '/' };
    if (server.hostHeader) transport.headers = { Host: server.hostHeader };
    return transport;
  }
  if (server.transport === 'httpupgrade') {
    const transport = { type: 'httpupgrade', path: server.path || '/' };
    if (server.hostHeader) transport.host = server.hostHeader;
    return transport;
  }
  if (server.transport === 'http' || server.transport === 'h2') {
    const transport = { type: 'http', path: server.path || '/' };
    if (server.hostHeader) transport.host = [server.hostHeader];
    return transport;
  }
  throw new Error(`Транспорт ${server.transport} пока не поддерживается.`);
}

function buildOutbound(server, bridgePort = 0, upstreamInterface) {
  const binding = upstreamInterface ? { bind_interface: upstreamInterface } : {};
  if (server.protocol === 'hysteria2') {
    return { type: 'hysteria2', tag: 'proxy', ...binding, server: server.host, server_port: server.port,
      password: server.password,
      tls: {enabled: true, server_name: server.serverName, insecure: Boolean(server.allowInsecure)},
      ...(server.obfs ? {obfs: server.obfs} : {})
    };
  }
  if (bridgePort) {
    return {
      type: 'socks',
      tag: 'proxy',
      server: '127.0.0.1',
      server_port: bridgePort,
      version: '5'
    };
  }
  const outbound = {
    type: 'vless',
    tag: 'proxy',
    ...binding,
    server: server.host,
    server_port: server.port,
    uuid: server.uuid,
    packet_encoding: server.packetEncoding || 'xudp'
  };
  if (server.flow) outbound.flow = server.flow;
  const tls = buildTls(server);
  if (tls) outbound.tls = tls;
  const transport = buildTransport(server);
  if (transport) outbound.transport = transport;
  return outbound;
}

function buildRuleSets(ruleSetPaths) {
  if (!ruleSetPaths) return [];
  return [
    { type: 'local', tag: 'geoip-ru', format: 'binary', path: ruleSetPaths.geoipRu },
    { type: 'local', tag: 'geosite-category-ru', format: 'binary', path: ruleSetPaths.geositeRu }
  ];
}

function escapeProcessPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applicationRules(applications, destination) {
  const paths = [];
  const names = [];
  const knownPaths = new Set();
  const knownNames = new Set();
  for (const application of applications) {
    const applicationPath = String(application.path || '').trim();
    if (applicationPath) {
      const windowsPath = path.win32.normalize(applicationPath);
      const identity = windowsPath.toLowerCase();
      if (!knownPaths.has(identity)) {
        knownPaths.add(identity);
        paths.push(`(?i)^${escapeProcessPattern(windowsPath)}$`);
      }
      continue;
    }
    const processName = String(application.processName || application.name || '').trim();
    const identity = processName.toLowerCase();
    if (identity && !knownNames.has(identity)) {
      knownNames.add(identity);
      names.push(`(?i)(?:^|[\\\\/])${escapeProcessPattern(processName)}$`);
    }
  }
  return [
    ...(paths.length ? [{ process_path_regex: paths, ...destination }] : []),
    ...(names.length ? [{ process_path_regex: names, ...destination }] : [])
  ];
}

// Windows DNS Client may resolve names for any process through this shared host.
function isSharedHost(app) {
  return path.win32.basename(String(app.path?.trim() || app.processName || app.name || '').trim()).toLowerCase() === 'svchost.exe';
}

function buildDns({ mode, applications, useRussianBypass, customRouting, dnsPreset, healthPort = 0, ipv6Policy = 'block', dnsPolicy = defaultDnsPolicy, directDns, upstreamInterface }) {
  const rules = [
    {
      domain_suffix: ['.local', '.localhost', '.lan'],
      action: 'route',
      server: 'dns-direct'
    }
  ];
  if (healthPort) rules.unshift({ inbound: 'dns-health-in', action: 'route', server: 'dns-proxy', disable_cache: true });

  // Match the TUN exception order, including queries to its DNS peer.
  if (mode === 'bypass') {
    rules.push(...applicationRules((applications || []).filter(app => !isSharedHost(app)), { action: 'route', server: 'dns-direct' }));
  }
  rules.push(...customRules(customRouting, true));
  if (dnsPolicy === 'routing' && useRussianBypass) {
    rules.push({ rule_set: 'geosite-category-ru', action: 'route', server: 'dns-direct' });
  }
  if (dnsPolicy === 'routing' && mode === 'selected') {
    rules.push(...applicationRules(applications, { action: 'route', server: 'dns-proxy' }));
    // Windows DNS Client sends system lookups from a shared service, not the
    // requesting EXE. Keep explicit domain exceptions above this fallback.
    rules.push({ process_name: ['svchost.exe'], action: 'route', server: 'dns-proxy' });
  }

  return {
    servers: [
      // New DNS transports dial directly by default. An empty direct outbound
      // as an explicit detour is rejected at start by sing-box 1.13 (check passes).
      directDns ? { type: 'udp', tag: 'dns-direct', server: directDns, server_port: 53,
        ...(upstreamInterface ? { bind_interface: upstreamInterface } : {}) } : { type: 'local', tag: 'dns-direct' },
      proxyDns(dnsPreset)
    ],
    rules,
    final: dnsPolicy === 'vpn' || mode !== 'selected' ? 'dns-proxy' : 'dns-direct',
    reverse_mapping: true,
    strategy: ipv6Policy === 'block' ? 'ipv4_only' : 'prefer_ipv4'
  };
}

function buildConfig({ server, applications, mode, russianSitesViaVpn = true, healthPort = 0, bridgePort = 0,
  tunAddress = '172.31.254.1/30', tunName = 'temple-tun', tunIPv6Prefix = 'fd7a:7465:6d70',
  systemIPv6Disabled = false, systemIPv6Components, ruleSetPaths, customRouting, dnsPreset,
  ipv6Policy = 'block', dnsPolicy = defaultDnsPolicy, directDns, upstreamInterface, logBlockEvents = false }) {
  if (!server) throw new Error('Сначала выберите сервер.');
  const normalizedApplications = Array.isArray(applications) ? applications : [];
  if (mode === 'selected' && applicationRules(normalizedApplications, {}).length === 0) {
    throw new Error('Для раздельного туннелирования добавьте хотя бы одно приложение.');
  }

  const ruleSets = buildRuleSets(ruleSetPaths);
  const useRussianBypass = (mode !== 'full' || russianSitesViaVpn === false) && ruleSets.length === 2;

  const rules = [];
  if (healthPort) {
    rules.push({ inbound: 'dns-health-in', action: 'hijack-dns' });
    rules.push({ inbound: 'health-in', action: 'route', outbound: 'proxy' });
  }
  if (mode === 'bypass' && normalizedApplications.length) {
    if (normalizedApplications.some(isSharedHost)) {
      rules.push({ inbound: 'tun-in', process_name: ['svchost.exe'], port: 53, action: 'hijack-dns' });
    }
    // Our assigned DNS peer is a local resolver, never an external destination.
    // Other DNS sockets from an excluded EXE keep their native destination.
    const octets = tunAddress.split('/')[0].split('.').map(Number);
    octets[3] += 1;
    rules.push({ inbound: 'tun-in', ip_cidr: [`${octets.join('.')}/32`,
      ...(!systemIPv6Disabled ? [`${tunIPv6Prefix}::2/128`] : [])], port: 53, action: 'hijack-dns' });
  }
  if (mode === 'bypass') {
    rules.push(...applicationRules(normalizedApplications, { inbound: 'tun-in', action: 'route', outbound: 'direct' }));
  }
  if (dnsPolicy === 'vpn') {
    rules.push({ inbound: 'tun-in', port: 53, action: 'hijack-dns' });
  }
  // Capture both families for protected traffic. Only a confirmed OS setting
  // removes IPv6 addressing; strict_route guards any still-enabled transition
  // interfaces in that case. Explicitly excluded EXEs remain outside this policy.
  if (ipv6Policy === 'block') rules.push({ inbound: 'tun-in', ip_version: 6, action: 'reject' });
  rules.push(
    { action: 'sniff' },
    { protocol: 'dns', action: 'hijack-dns' },
    { ip_is_private: true, action: 'route', outbound: 'direct' },
    { process_name: ['xray.exe', 'Temple Tunnel.exe'], action: 'route', outbound: 'direct' }
  );
  rules.push(...customRules(customRouting));

  if (useRussianBypass) {
    rules.push({
      rule_set: ['geoip-ru', 'geosite-category-ru'],
      action: 'route',
      outbound: 'direct'
    });
  }

  if (mode === 'selected') {
    rules.push(...applicationRules(normalizedApplications, { action: 'route', outbound: 'proxy' }));
  }

  return {
    $schema: 'https://sing-box.sagernet.org/schema.json',
    // The core emits applied reject rules at DEBUG, before Clash can track a connection.
    log: { level: logBlockEvents && rules.some(rule => rule.action === 'reject') ? 'debug' : 'info', timestamp: true },
    // UDP DNS over the Xray SOCKS bridge can stall while TCP traffic already works.
    // Keep the same resolver, but use HTTPS unless the user chose another provider.
    dns: buildDns({ mode, applications: normalizedApplications, useRussianBypass, customRouting,
      dnsPreset: bridgePort && (!dnsPreset || dnsPreset === 'legacy') ? 'cloudflare' : dnsPreset, healthPort,
      ipv6Policy: systemIPv6Disabled ? 'block' : ipv6Policy, dnsPolicy, directDns, upstreamInterface }),
    inbounds: [
      {
        type: 'tun',
        tag: 'tun-in',
        interface_name: tunName,
        address: systemIPv6Disabled ? [tunAddress] : [tunAddress, `${tunIPv6Prefix}::1/126`],
        mtu: 1500,
        auto_route: true,
        // Windows strict_route blocks DNS queries sent on other interfaces.
        // Split routing can opt out for compatibility with another VPN's DNS.
        strict_route: dnsPolicy === 'vpn' || mode === 'full' || (systemIPv6Disabled
          && (!Number.isInteger(systemIPv6Components) || (systemIPv6Components & 0x11) !== 0x11)),
        stack: 'mixed'
      },
      ...(healthPort ? [{
        type: 'direct', tag: 'dns-health-in', listen: '127.0.0.1',
        listen_port: healthPort, network: 'udp'
      }, {
        type: 'mixed',
        tag: 'health-in',
        listen: '127.0.0.1',
        listen_port: healthPort
      }] : [])
    ],
    outbounds: [buildOutbound(server, bridgePort, upstreamInterface), { type: 'direct', tag: 'direct',
      ...(upstreamInterface ? { bind_interface: upstreamInterface } : {}) }],
    route: {
      rules,
      rule_set: ruleSets,
      final: mode === 'full' || mode === 'bypass' ? 'proxy' : 'direct',
      auto_detect_interface: true,
      default_domain_resolver: 'dns-direct'
    }
  };
}

module.exports = { applicationRules, buildConfig, buildDns, buildOutbound, buildRuleSets, buildTls, buildTransport };
