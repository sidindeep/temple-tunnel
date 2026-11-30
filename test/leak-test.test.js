const test = require('node:test');
const assert = require('node:assert/strict');
const { runLeakTest } = require('../src/leak-test');

const port = 47890;
const dns = { final: 'dns-proxy', rules: [] };
const active = {
  hasIpv6: true,
  route: {
    rules: [{ inbound: 'tun-in', ip_version: 6, action: 'reject' }],
    final: 'proxy'
  }
};

test('compares separate Windows and VPN probes against the active routing rules', async () => {
  const calls = [];
  const report = await runLeakTest({ port, active, dns }, {
    exit: async (target, proxy) => {
      calls.push([target, proxy]);
      return target === '1.1.1.1' ? '192.0.2.9' : '2001:db8::9';
    },
    resolver: async proxy => proxy ? '192.0.2.53' : '198.51.100.53'
  });
  assert.deepEqual(calls, [
    ['1.1.1.1', 0], ['1.1.1.1', port], ['2606:4700:4700::1111', 0], ['2606:4700:4700::1111', port]
  ]);
  const [ipv4, ipv6, resolver] = report.split('\n');
  assert.match(ipv4, /IPv4.*через VPN.*адреса совпали/);
  assert.match(ipv6, /IPv6.*блокировка.*внимание/);
  assert.match(resolver, /DNS.*через VPN.*внимание.*198\.51\.100\.53.*192\.0\.2\.53/);
});

test('distinguishes intentional direct routing and unavailable probes', async () => {
  const report = await runLeakTest({
    port, active: { hasIpv6: false, route: { rules: [], final: 'direct' } },
    dns: { final: 'dns-direct', rules: [{ process_name: ['svchost.exe'], action: 'route', server: 'dns-proxy' }] }
  }, {
    exit: async (target, proxy) => {
      if (target !== '1.1.1.1') throw new Error('test timeout');
      return proxy ? '192.0.2.9' : '198.51.100.9';
    },
    resolver: async proxy => proxy ? null : '198.51.100.53'
  });
  const [ipv4, ipv6, resolver] = report.split('\n');
  assert.match(ipv4, /IPv4.*напрямую.*адреса различаются/);
  assert.doesNotMatch(ipv4, /внимание/);
  assert.match(ipv6, /IPv6.*вне TUN.*нет ответа/);
  assert.match(resolver, /DNS.*зависит от правил.*контрольный запрос через VPN не ответил/);
});

test('honors a DNS domain blocked by the active configuration', async () => {
  const report = await runLeakTest({
    port, active, dns: { ...dns, rules: [{ domain_suffix: ['akahelp.net'], action: 'reject' }] }
  }, {
    exit: async () => null,
    resolver: async proxy => proxy ? '192.0.2.53' : null
  });
  assert.match(report, /DNS.*блокировка.*нет ответа/);
});
