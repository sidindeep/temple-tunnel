const { execFile } = require('node:child_process');
const { BlockList, isIP } = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { normalizeRouting } = require('./routing-settings');

const execute = promisify(execFile);
const protocols = new Map([
  ['tcp', { network: 'tcp', protocol: '', port: 443 }],
  ['udp', { network: 'udp', protocol: '', port: 443 }],
  ['quic', { network: 'udp', protocol: 'quic', port: 443 }],
  ['dns', { network: 'udp', protocol: 'dns', port: 53 }]
]);
const nonPublic = [
  '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16',
  '224.0.0.0/4', '0.0.0.0/32', 'fc00::/7', '::1/128', 'fe80::/10', 'ff00::/8', '::/128'
];
const ruleFields = new Set([
  'inbound', 'network', 'protocol', 'port', 'ip_version', 'ip_is_private', 'ip_cidr', 'domain_suffix',
  'process_name', 'process_path_regex', 'rule_set', 'action', 'outbound'
]);
const list = value => Array.isArray(value) ? value : [value];
const ipType = address => isIP(address) === 6 ? 'ipv6' : 'ipv4';
class RoutePreviewInputError extends Error {}

function matchesSubnet(address, ranges) {
  const block = new BlockList();
  for (const range of list(ranges)) {
    const [network, bits] = range.split('/');
    block.addSubnet(network, Number(bits), ipType(network));
  }
  return block.check(address, ipType(address));
}

function normalizeInput(request) {
  const { destination, address = '', application = '', protocol, port } = request || {};
  const target = typeof destination === 'string' ? destination.trim().toLowerCase() : '';
  if (!target || target.length > 253 || target.includes('/') || target.startsWith('*')) {
    throw new RoutePreviewInputError('Укажите домен или IP без пути и порта.');
  }
  const targetFamily = isIP(target);
  let domain = '';
  if (!targetFamily) {
    try { [domain] = normalizeRouting({ direct: [target] }).direct; }
    catch { throw new RoutePreviewInputError('Укажите домен или IP без пути и порта.'); }
  }
  if (typeof address !== 'string' || (address.trim() && !isIP(address.trim()))) {
    throw new RoutePreviewInputError('Укажите корректный IP назначения.');
  }
  if (targetFamily && address.trim()) throw new RoutePreviewInputError('Дополнительный IP нужен только для домена.');
  if (typeof application !== 'string' || application.length > 1024 || /[\x00-\x1f]/.test(application)
    || (application.trim() && !/\.exe$/i.test(application.trim()))
    || (/[\\/]/.test(application) && !path.win32.isAbsolute(application.trim()))) {
    throw new RoutePreviewInputError('Укажите имя EXE или полный путь к нему.');
  }
  const service = protocols.get(protocol);
  if (!service) throw new RoutePreviewInputError('Выберите протокол.');
  const destinationPort = port === '' || port === undefined ? service.port : Number(port);
  if (!Number.isInteger(destinationPort) || destinationPort < 1 || destinationPort > 65535) {
    throw new RoutePreviewInputError('Укажите порт от 1 до 65535.');
  }
  return { domain, ip: targetFamily ? target : address.trim(), application: path.win32.normalize(application.trim() || '.'),
    ...service, port: destinationPort };
}

function matchApplication(patterns, filename) {
  if (filename === '.') return undefined;
  const fullPath = path.win32.isAbsolute(filename);
  let unknown = false;
  for (const pattern of list(patterns)) {
    // These are the anchored, escaped Windows path and basename matchers emitted by buildConfig.
    const expression = new RegExp(pattern.slice('(?i)'.length), 'i');
    if (expression.test(filename)) return true;
    if (!fullPath && pattern.startsWith('(?i)^')) {
      const literalPath = pattern.slice('(?i)^'.length, -1).replace(/\\(.)/g, '$1');
      if (path.win32.basename(literalPath).toLowerCase() === filename.toLowerCase()) unknown = true;
    }
  }
  return unknown ? undefined : false;
}

async function ruleSetMatches(set, value, executable) {
  if (!executable || set?.type !== 'local' || !set.path || !['binary', 'source'].includes(set.format)) return undefined;
  try {
    const { stdout, stderr } = await execute(executable,
      ['rule-set', 'match', '--disable-color', '--format', set.format, '--', set.path, value],
      { windowsHide: true, timeout: 1500, maxBuffer: 128 * 1024 });
    return /^match rules\./m.test(`${stdout}\n${stderr}`);
  } catch { return undefined; }
}

function ruleDescription(rule) {
  if (rule.action === 'hijack-dns') return 'dns';
  if (rule.ip_version === 6 && rule.action === 'reject') return 'ipv6';
  if (rule.process_name || rule.process_path_regex) return 'application';
  if (rule.ip_is_private) return 'local';
  if (rule.domain_suffix) return 'site';
  if (rule.ip_cidr) return 'address';
  if (rule.rule_set) return 'rule-set';
  return 'unknown';
}

async function matchRule(rule, input, active) {
  if ((rule.inbound && !list(rule.inbound).includes('tun-in'))
    || (rule.port && !list(rule.port).includes(input.port))
    || (rule.network && !list(rule.network).includes(input.network))
    || (rule.protocol && !list(rule.protocol).includes(input.protocol))) return false;
  if (Object.keys(rule).some(key => !ruleFields.has(key))) return ['unsupported'];
  const missing = [];
  if (rule.ip_version) {
    if (input.ip && isIP(input.ip) !== rule.ip_version) return false;
    if (!input.ip) missing.push('address');
  }
  if (rule.process_name) {
    if (input.application === '.') missing.push('application');
    else if (!list(rule.process_name).includes(path.win32.basename(input.application))) return false;
  }
  if (rule.process_path_regex) {
    const matches = matchApplication(rule.process_path_regex, input.application);
    if (matches === false) return false;
    if (matches === undefined) missing.push('application');
  }
  if (rule.domain_suffix && !list(rule.domain_suffix).some(suffix =>
    input.domain === suffix || input.domain.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`))) return false;
  if (rule.ip_is_private || rule.ip_cidr) {
    if (!input.ip) missing.push('address');
    else if (!matchesSubnet(input.ip, rule.ip_cidr || nonPublic)) return false;
  }
  if (rule.rule_set) {
    const answers = await Promise.all(list(rule.rule_set).map(async tag => {
      const set = active.route.rule_set?.find(item => item.tag === tag);
      if (tag === 'geoip-ru' && !input.ip) return 'address';
      if (tag === 'geosite-category-ru' && !input.domain) return false;
      if (!['geoip-ru', 'geosite-category-ru'].includes(tag)) return 'rule-set';
      return (await ruleSetMatches(set, tag === 'geoip-ru' ? input.ip : input.domain, active.executable)) ?? 'rule-set';
    }));
    if (!answers.includes(true)) {
      if (answers.every(answer => answer === false)) return false;
      missing.push(...answers.filter(answer => typeof answer === 'string'));
    }
  }
  return missing.length ? missing : true;
}

const routeLabel = outbound => ({ proxy: 'vpn', direct: 'direct' })[outbound] || 'unknown';

async function previewRoute(active, request) {
  const input = normalizeInput(request);
  if (isIP(input.ip) === 6 && !active.hasIpv6) return { status: 'outside-tun' };
  const missing = new Set();
  for (const [index, rule] of active.route.rules.entries()) {
    if (rule.action === 'sniff') continue;
    const match = await matchRule(rule, input, active);
    if (match === false) continue;
    if (Array.isArray(match)) {
      for (const item of match) missing.add(item);
      continue;
    }
    if (!['route', 'reject', 'hijack-dns'].includes(rule.action)) {
      missing.add('unsupported');
      continue;
    }
    const route = rule.action === 'reject' ? 'block'
      : rule.action === 'hijack-dns' ? 'dns' : routeLabel(rule.outbound);
    return { status: missing.size ? 'conditional' : 'ready', route,
      rule: ruleDescription(rule), ruleNumber: index + 1, missing: [...missing] };
  }
  return { status: missing.size ? 'conditional' : 'ready', route: routeLabel(active.route.final),
    rule: 'default', missing: [...missing] };
}

module.exports = { previewRoute, RoutePreviewInputError };
