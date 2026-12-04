const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { ServiceClient, readMessages, send } = require('../src/service-rpc');
const { MAX_MESSAGE, validateRequest } = require('../src/service-contract');

function fixture(timeout = 1000) {
  const input = new PassThrough(), output = new PassThrough();
  const requests = [];
  readMessages(input, request => requests.push(request));
  const client = new ServiceClient({ timeout, connect: async () => ({ input, output, close() { input.destroy(); output.destroy(); } }) });
  return { input, output, client, requests };
}
test('RPC correlates out-of-order replies and delivers state events', async () => {
  const f = fixture(); const seen = []; f.client.on('state:changed', state => seen.push(state));
  const first = f.client.request('state:get'), second = f.client.request('settings:update', { mode: 'full' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 2);
  send(f.output, { id: f.requests[1].id, result: 'second' });
  send(f.output, { event: 'state:changed', data: { status: 'connected' } });
  send(f.output, { id: f.requests[0].id, result: 'first' });
  assert.equal(await first, 'first'); assert.equal(await second, 'second');
  assert.deepEqual(seen, [{ status: 'connected' }]); f.client.close();
});
test('lost connection rejects an uncertain mutation without replaying it', async () => {
  const f = fixture(); const result = f.client.request('tunnel:toggle');
  const check = assert.rejects(result, /Результат команды неизвестен/);
  await new Promise(resolve => setImmediate(resolve)); f.output.end(); await check;
  assert.equal(f.requests.length, 1); assert.equal(f.client.pending.size, 0); f.client.close();
});
test('RPC times out without converting an uncertain mutation into success', async () => {
  const f = fixture(10); await assert.rejects(f.client.request('tunnel:toggle'), /не ответила вовремя/);
  assert.equal(f.requests.length, 1); f.client.close();
});
test('RPC preserves split UTF-8 messages and rejects oversized or invalid input', () => {
  const stream = new PassThrough(), seen = [];
  readMessages(stream, value => seen.push(value));
  const bytes = Buffer.from('{"result":"Подключено"}\n');
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  assert.deepEqual(seen, [{ result: 'Подключено' }]);
  const bad = new PassThrough(); let rejected = 0;
  readMessages(bad, () => assert.fail(), () => rejected++);
  bad.write(Buffer.alloc(MAX_MESSAGE + 1, 32)); assert.equal(rejected, 1);
  assert.throws(() => validateRequest({ id: 1, method: 'exec', params: { command: 'arbitrary' } }), /Недопустимая/);
});
