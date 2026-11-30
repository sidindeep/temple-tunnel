const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildConfig } = require('../src/singbox');
const { previewRoute, RoutePreviewInputError } = require('../src/route-preview');

const server = { host: '192.0.2.1', port: 443, uuid: '550e8400-e29b-41d4-a716-446655440000', security: 'none' };
const application = 'C:\\Apps\\Browser.exe';
const request = { destination: 'site.example', address: '192.0.2.9', application, protocol: 'tcp' };
function active(mode, options) {
  const { route } = buildConfig({ server, applications: [{ path: application }], mode,
    customRouting: { direct: ['site.example'], block: ['blocked.example'] }, ...options });
  return { route, hasIpv6: true, executable: path.resolve('vendor/sing-box/sing-box.exe') };
}

test('preview distinguishes a site rule, private address, app bypass and rejected connection in their configured order', async () => {
  const selected = active('selected');
  const site = await previewRoute(selected, request);
  assert.equal(site.route, 'direct');
  assert.equal(site.rule, 'site');
  assert.deepEqual(selected.route.rules[site.ruleNumber - 1].domain_suffix, ['site.example']);
  const rejected = await previewRoute(selected, { ...request, destination: 'blocked.example', protocol: 'quic' });
  assert.equal(rejected.route, 'block');
  assert.equal(selected.route.rules[rejected.ruleNumber - 1].action, 'reject');
  const privateAddress = await previewRoute(selected, { ...request, destination: 'blocked.example', address: '10.0.0.1' });
  assert.equal(privateAddress.rule, 'local');
  assert.equal(privateAddress.route, 'direct');
  const bypass = await previewRoute(active('bypass'), { ...request, application: application.toUpperCase(),
    destination: 'blocked.example' });
  assert.equal(bypass.route, 'direct');
  assert.equal(bypass.rule, 'application');
});

test('preview handles unknown earlier fields, IP literals, DNS and an uncaptured IPv6 address', async () => {
  const selected = active('selected');
  const missing = await previewRoute(selected, { ...request, application: 'Browser.exe', address: '' });
  assert.equal(missing.status, 'conditional');
  assert.ok(missing.missing.includes('address'));
  const ambiguous = await previewRoute(selected, { ...request, destination: 'other.example', application: 'Browser.exe' });
  assert.ok(ambiguous.missing.includes('application'));
  const ip = await previewRoute(selected, { ...request, destination: '192.168.10.2', address: '', protocol: 'udp' });
  assert.deepEqual([ip.status, ip.route, ip.rule], ['ready', 'direct', 'local']);
  const dns = await previewRoute(selected, { ...request, destination: '1.1.1.1', address: '', protocol: 'dns' });
  assert.deepEqual([dns.route, dns.rule], ['dns', 'dns']);
  const ipv6 = await previewRoute({ ...selected, hasIpv6: false }, { ...request, destination: '2001:db8::1', address: '' });
  assert.equal(ipv6.status, 'outside-tun');
  for (const invalid of [{ destination: 'a/b' }, { port: 70000 }, { application: 'relative/path.exe' }]) {
    await assert.rejects(previewRoute(selected, { ...request, ...invalid }), RoutePreviewInputError);
  }
});

test('preview queries the actual binary domain list without resolving the site', { skip: process.platform !== 'win32' }, async () => {
  const activeConfig = active('selected', { ruleSetPaths: {
    geoipRu: path.resolve('vendor/sing-box/rules/geoip-ru.srs'),
    geositeRu: path.resolve('vendor/sing-box/rules/geosite-category-ru.srs')
  } });
  const matched = await previewRoute(activeConfig, { ...request, destination: 'yandex.ru' });
  assert.deepEqual([matched.status, matched.route, matched.rule], ['ready', 'direct', 'rule-set']);
  const missed = await previewRoute(activeConfig, { ...request, destination: 'example.com' });
  assert.deepEqual([missed.status, missed.route, missed.rule], ['ready', 'vpn', 'application']);
});
