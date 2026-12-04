const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { measurePhase, measureSpeed, retryAt } = require('../src/speed-test');

function fakeTransport(children, transmit = true) {
  return (_exe, args) => {
    assert.equal(args[args.indexOf('--proxy') + 1], 'http://127.0.0.1:12345');
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    if (transmit) setImmediate(() => child.stdout.write('HTTP/1.1 200 OK\r\n\r\n'));
    const timer = setInterval(() => { if (transmit) child.stdout.write(Buffer.alloc(10000)); }, 5);
    child.once('close', () => clearInterval(timer));
    child.kill = () => { child.killed = true; clearInterval(timer); };
    children.push(child);
    return child;
  };
}
test('download measures transferred data and stops every stream', async () => {
  const children = [];
  const result = await measurePhase({ proxyPort: 12345, spawnProcess: fakeTransport(children),
    warmupMs: 10, durationMs: 100, timeoutMs: 1000 });
  assert.equal(result.status, 'complete'); assert.ok(result.mbps > 0);
  assert.ok(children.every(child => child.killed));
});
test('cancellation stops the stream without returning a completed result', async () => {
  const children = []; const controller = new AbortController();
  const pending = measureSpeed({ proxyPort: 12345, mode: 'full', signal: controller.signal,
    spawnProcess: fakeTransport(children, false) });
  controller.abort();
  assert.equal((await pending).status, 'cancelled');
  assert.equal(children.length, 1); assert.ok(children.every(child => child.killed));
});
test('unreachable endpoint times out and cleans up', async () => {
  const children = [];
  await assert.rejects(measurePhase({ proxyPort: 12345, spawnProcess: fakeTransport(children, false),
    timeoutMs: 30 }), /вовремя/);
  assert.ok(children.every(child => child.killed));
});
test('missing VPN and process failure fail explicitly', async () => {
  await assert.rejects(measureSpeed({ proxyPort: 0 }), /подключите/);
  await assert.rejects(measurePhase({ proxyPort: 12345, spawnProcess: () => { throw Error(); } }), /запустить/);
});
test('Cloudflare HTTP 429 is reported as a rate limit', async () => {
  const children = [];
  const spawnFake = fakeTransport(children, false);
  const pending = measurePhase({ proxyPort: 12345, spawnProcess: spawnFake });
  children[0].stderr.write('curl: (22) The requested URL returned error: 429');
  children[0].emit('close', 22);
  await assert.rejects(pending, { code: 'RATE_LIMITED' });
  assert.equal(children.length, 1);
});
test('upload counts confirmed POST bodies and stops its processes', async () => {
  const children = [];
  const result = await measurePhase({ proxyPort: 12345, upload: true, warmupMs: 0,
    durationMs: 100, timeoutMs: 1000, spawnProcess: (_exe, args) => {
      assert.ok(args.includes('https://speed.cloudflare.com/__up'));
      assert.ok(args.includes('@-'));
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      child.stdin.resume();
      const timer = setTimeout(() => { child.stdout.write('HTTP/1.1 200 OK\r\n\r\n1000000'); child.emit('close', 0); }, 20);
      child.kill = () => { child.killed = true; clearTimeout(timer); };
      children.push(child);
      return child;
    } });
  assert.equal(result.status, 'complete'); assert.ok(result.mbps > 0);
  assert.ok(result.bytes >= 1000000);
  assert.ok(children.length <= 8);
});
test('fragmented headers honor Retry-After and stop immediately', async () => {
  const children = [];
  const pending = measurePhase({ proxyPort: 12345, spawnProcess: fakeTransport(children, false) });
  children[0].stdout.write('HTTP/1.1 429 Too Many Requests\r\nRetry-');
  children[0].stdout.write('After: 120\r\n\r\nerror body');
  await assert.rejects(pending, error => error.code === 'RATE_LIMITED' && error.retryAt > Date.now() + 119000);
  assert.ok(children[0].killed);
});
test('Retry-After supports seconds and HTTP dates, with a local fallback', () => {
  assert.equal(retryAt('30', 1000), 31000);
  assert.equal(retryAt('Thu, 01 Jan 1970 00:01:00 GMT', 1000), 60000);
  assert.equal(retryAt(undefined, 1000), 61000);
});
