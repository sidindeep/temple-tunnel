const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize } = require('../src/speed-metrics');
const { createClient } = require('../src/librespeed');
test('a stall remains a zero-speed sample and contributes to the range', () => {
  const values = [300, 320, 0, 2, 280, 310];
  const result = summarize(values);
  assert.equal(result.min, 0); assert.equal(result.max, 320); assert.equal(result.spread, 320);
  assert.equal(result.median, 300); assert.deepEqual(values, [300, 320, 0, 2, 280, 310]);
});
test('missing samples do not become a false zero-speed result', () => {
  assert.deepEqual(summarize([NaN, undefined, -1]), { count: 0, min: null, max: null,
    median: null, p95: null, spread: null });
});
test('response tails and single samples remain distinguishable', () => {
  assert.equal(summarize(Array.from({length: 20}, (_, i) => i + 1)).p95, 20);
  assert.equal(summarize([50]).count, 1);
  assert.equal(summarize([50]).spread, 0);
});
test('a pre-cancelled LibreSpeed measurement does not contact the proxy', async () => {
  const controller = new AbortController(); controller.abort();
  const report = await createClient(12345, controller.signal).measure();
  assert.equal(report.status, 'cancelled'); assert.deepEqual(report.phases, {});
});
test('invalid proxy and insecure endpoint fail before network I/O', () => {
  assert.throws(() => createClient(0), /прокси/);
  assert.throws(() => createClient(12345, undefined, undefined, { endpointUrl: 'http://example.com' }), /HTTPS/);
});
test('cancellation interrupts a real pending CONNECT handshake and releases the socket', async () => {
  const http = require('node:http');
  const server = http.createServer();
  const controller = new AbortController();
  server.on('connect', (_request, socket) => {
    socket.on('error', () => {});
    controller.abort();
    socket.destroy();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await createClient(server.address().port, controller.signal).measure();
    assert.equal(result.status, 'cancelled');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
