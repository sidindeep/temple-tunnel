const test = require('node:test');
const assert = require('node:assert/strict');
const {buildConfig} = require('../src/singbox');
const options = {server:{host:'192.0.2.1',port:443,uuid:'test',security:'none'},applications:[],mode:'full',ruleSetPaths:{geoipRu:'geoip.srs',geositeRu:'geosite.srs'}};
test('full protection keeps Russian traffic in VPN by default',()=>{
  const config=buildConfig(options);
  assert.equal(config.route.rules.some(rule=>rule.rule_set),false);
  assert.equal(config.dns.rules.some(rule=>rule.rule_set),false);
  assert.equal(config.route.final,'proxy');
});
test('full protection can bypass Russian domains and IPs with direct DNS',()=>{
  const config=buildConfig({...options,russianSitesViaVpn:false,dnsPolicy:'routing'});
  const rule=config.route.rules.find(rule=>rule.rule_set);
  assert.deepEqual(rule.rule_set,['geoip-ru','geosite-category-ru']);
  assert.equal(rule.outbound,'direct');
  assert.equal(config.dns.rules.find(rule=>rule.rule_set).server,'dns-direct');
  assert.equal(config.route.final,'proxy');
  assert.equal(config.dns.final,'dns-proxy');
});
test('full mode preference does not change split modes',()=>{
  for (const mode of ['selected','bypass']) {
    const base={...options,mode,applications:[{processName:'test.exe'}]};
    assert.deepEqual(buildConfig({...base,russianSitesViaVpn:true}),buildConfig({...base,russianSitesViaVpn:false}));
  }
});

test('default VPN DNS protects split routing and keeps Russian web traffic direct', () => {
  const config = buildConfig({ ...options, mode: 'bypass',
    applications: [{ processName: 'browser.exe' }] });
  assert.equal(config.inbounds[0].strict_route, true);
  const dnsInterception = config.route.rules.findIndex(rule => rule.port === 53 && rule.action === 'hijack-dns');
  const appBypass = config.route.rules.findIndex(rule => rule.process_path_regex);
  assert.ok(dnsInterception >= 0 && dnsInterception < appBypass);
  assert.equal(config.route.rules[appBypass].outbound, 'direct');
  assert.equal(config.route.rules.find(rule => rule.rule_set?.includes('geosite-category-ru')).outbound, 'direct');
  assert.equal(config.dns.rules.find(rule => rule.rule_set?.includes('geosite-category-ru')), undefined);
  assert.equal(config.dns.rules.find(rule => rule.domain_suffix?.includes('.lan')).server, 'dns-direct');
  assert.equal(config.dns.final, 'dns-proxy');
  assert.equal(config.dns.servers.find(server => server.tag === 'dns-proxy').detour, 'proxy');
});
