const test = require('node:test');
const assert = require('node:assert/strict');
const { buildConfig } = require('../src/singbox');
const { guardArguments,createGuard,guardError } = require('../src/network-guard');
const { normalizeKillSwitch,normalizeIpv6,normalizeDnsPolicy } = require('../src/security-settings');
const base = {server:{host:'192.0.2.1',port:443,uuid:'test',security:'none'},applications:[],mode:'full'};
test('native WFP errors distinguish missing layer from insufficient privileges', () => {
  const layer = guardError({stderr:'WFP error enumeration-open: 2150760452'},'status');
  assert.match(layer.message,/слой WFP/); assert.doesNotMatch(layer.message,/администратора/);
  assert.match(guardError({stderr:'WFP error enumeration-open: 5'},'status').message,/администратора/);
  assert.match(guardError({code:'ENOENT'},'status').message,/не найден/);
});
test('service WFP commands require ownership-capable helper verbs and report foreign filters', async () => {
  const calls = [];
  const owner = '97c75d14-033c-42d7-a317-4bdb795ab25b';
  const guard = createGuard('guard', async (_binary, args) => {
    calls.push(args);
    if (args[0] === 'status-owned') return { stdout: 'foreign' };
    throw Object.assign(new Error(), { stderr: 'WFP error owner-mismatch: 5' });
  }, owner);
  await assert.rejects(guard.inspect(), { code: 'GUARD_FOREIGN' });
  assert.equal(guard.known, false);
  await assert.rejects(guard.clear(), { code: 'GUARD_FOREIGN' });
  assert.deepEqual(calls, [
    ['status-owned', '--owner', owner], ['clear-owned', '--owner', owner]
  ]);
});
test('IPv6 is captured and rejected before direct LAN routes when disabled', () => {
  const config = buildConfig({...base,ipv6Policy:'block'});
  assert.ok(config.inbounds[0].address.some(address => address.includes(':')));
  const reject = config.route.rules.findIndex(r => r.ip_version === 6 && r.action === 'reject');
  assert.ok(reject >= 0 && reject < config.route.rules.findIndex(r => r.ip_is_private));
  assert.equal(config.dns.strategy,'ipv4_only');
});
test('IPv6 tunnel mode keeps explicit DNS exceptions with VPN as default', () => {
  const config = buildConfig({...base,ipv6Policy:'tunnel',dnsPolicy:'vpn',mode:'bypass',applications:[{name:'Game.exe'}],customRouting:{direct:['example.com']}});
  assert.equal(config.route.rules.some(r => r.ip_version === 6 && r.action === 'reject'),false);
  assert.equal(config.dns.final, 'dns-proxy');
  assert.equal(config.dns.rules.find(r => r.domain_suffix?.includes('example.com')).server, 'dns-direct');
  assert.equal(config.dns.rules.find(r => r.process_path_regex).server, 'dns-direct');
  assert.equal(config.inbounds[0].strict_route, true);
});
test('firewall requires absolute executable paths and keeps bypass exceptions explicit', () => {
  assert.throws(() => guardArguments({mode:'selected',selectedApplications:[{name:'Browser',path:''}]},[]),/EXE/);
  const state = {mode:'bypass',bypassApplications:[{path:'C:\\Apps\\Game.exe'}]};
  const args = guardArguments(state,['C:\\VPN\\sing-box.exe'],'temple-tun-123');
  assert.deepEqual(args,['apply','bypass','temple-tun-123','--allow','C:\\VPN\\sing-box.exe','--allow','C:\\Apps\\Game.exe']);
  assert.equal(guardArguments({mode:'selected',customRouting:{proxy:['example.com']}},[])[1],'full');
});
test('failed firewall transaction preserves active state and serialized recovery', async () => {
  let fail = false; const calls=[];
  const guard = createGuard('guard', async (_exe,args) => {calls.push(args[0]); if(fail)throw Error(); return {stdout:'active'};});
  await guard.inspect(); assert.equal(guard.active,true);
  fail=true; await assert.rejects(guard.clear()); assert.equal(guard.active,true);
  fail=false; await guard.clear(); assert.equal(guard.active,false);
  assert.deepEqual(calls,['status','clear','clear']);
});
test('unrecognized protection policies are rejected', () => {
  for (const fn of [normalizeKillSwitch,normalizeIpv6,normalizeDnsPolicy]) assert.throws(() => fn('bogus'));
});

test('guard reuses only a confirmed policy for the same TUN and checks after queued changes', async () => {
  const calls = [];
  let present = true;
  const guard = createGuard('guard', async (_exe, [action]) => {
    calls.push(action);
    if (action !== 'status') present = action === 'apply';
    return { stdout: present ? 'active' : 'off' };
  });
  const state = { mode: 'full' };
  const cores = ['C:\\VPN\\sing-box.exe'];
  const reuse = { reuseExisting: true };
  await guard.inspect();
  assert.equal(await guard.apply(state, cores, 'first', reuse), false);
  assert.equal(await guard.apply(state, cores, 'first', reuse), true);
  assert.equal(await guard.apply(state, cores, 'second', reuse), false);
  const newCore = ['C:\\VPN\\updated-sing-box.exe'];
  assert.equal(await guard.apply(state, newCore, 'second', reuse), false);
  present = false;
  assert.equal(await guard.apply(state, newCore, 'second', reuse), false);
  const clear = guard.clear();
  const rearm = guard.apply(state, newCore, 'second', reuse);
  await clear;
  assert.equal(await rearm, false);
  assert.deepEqual(calls, ['status', 'apply', 'status', 'apply', 'apply', 'status', 'apply', 'clear', 'apply']);
});
