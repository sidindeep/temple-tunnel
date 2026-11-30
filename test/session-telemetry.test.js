const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const http = require('node:http');
const { once } = require('node:events');
const { createSessionTelemetry, readActiveConnections } = require('../src/session-telemetry');

test('session rates use elapsed sample time and recover after an unavailable counter', async () => {
  let time = 5000;
  const inputs = [
    { uploadTotal: 10, downloadTotal: 120 },
    { uploadTotal: 210, downloadTotal: 1120 },
    null,
    { uploadTotal: 400, downloadTotal: 2000 },
    { uploadTotal: 400, downloadTotal: 2000 }
  ];
  const session = createSessionTelemetry({}, 0, {
    now: () => time,
    traffic: async () => {
      const input = inputs.shift();
      if (!input) throw new Error('unavailable');
      return input;
    },
    lookupExit: async () => undefined
  });
  const first = session.sample();
  assert.equal(session.sample(), first);
  assert.equal((await first).downloadRate, undefined);
  time += 2000;
  assert.deepEqual(await session.sample(), { elapsedSeconds: 2, uploadTotal: 210, downloadTotal: 1120,
    uploadRate: 100, downloadRate: 500, exit: undefined });
  time += 1000;
  assert.deepEqual(await session.sample(), { elapsedSeconds: 3, exit: undefined });
  time += 1000;
  assert.equal((await session.sample()).downloadRate, undefined);
  time += 1000;
  assert.equal((await session.sample()).downloadRate, 0);
});

test('selector changes invalidate pending exit-IP lookups without resetting uptime', async () => {
  let time = 10;
  const lookups = [];
  const session = createSessionTelemetry(undefined, 1234, {
    now: () => time,
    lookupExit: (port, signal) => new Promise(resolve => lookups.push({ port, signal, resolve }))
  });
  await session.sample();
  assert.equal(lookups[0].port, 1234);
  session.resetExit();
  assert.equal(lookups[0].signal.aborted, true);
  time += 5000;
  assert.equal((await session.sample()).elapsedSeconds, 5);
  lookups[1].resolve({ ip: '192.0.2.2' });
  lookups[0].resolve({ ip: '192.0.2.1' });
  await nextTurn();
  assert.deepEqual((await session.sample()).exit, { ip: '192.0.2.2' });
  assert.equal(lookups.length, 2);
});

test('active TUN connections reflect the core route without exposing private paths or health probes', async t => {
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/connections');
    assert.equal(request.headers.authorization, 'Bearer test');
    response.end(JSON.stringify({ connections: [
      { id: 'a', metadata: { type: 'tun/tun-in', host: 'vpn.example', network: 'tcp', destinationPort: '443',
        processPath: 'C:\\Users\\Private\\browser.exe (domain\\user)' }, chains: ['node-example', 'proxy'],
      rule: 'process_path_regex=(?i)^C:\\Users\\Private\\browser\\.exe$ => route(proxy)' },
      { id: 'b', metadata: { type: 'tun/tun-in', destinationIP: '2001:db8::1', network: 'udp' },
        chains: ['direct'], rule: 'domain_suffix=direct.example => route(direct)' },
      { id: 'c', metadata: { type: 'tun/tun-in' }, chains: ['unexpected'], rule: 'final' },
      { id: 'd', metadata: { type: 'mixed/health-in', host: 'probe.example' }, chains: ['proxy'] }
    ] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { rows, total } = await readActiveConnections({ port: server.address().port, secret: 'test' });
  assert.equal(total, 3);
  assert.deepEqual(rows.map(({ application, destination, route, rule, protocol, port }) =>
    [application, destination, route, rule, protocol, port]), [
    ['browser.exe', 'vpn.example', 'vpn', 'application', 'tcp', 443],
    ['', '2001:db8::1', 'direct', 'site', 'udp', null],
    ['', '', 'unknown', 'default', '', null]
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /Private|probe\.example|domain\\\\user/);
});
