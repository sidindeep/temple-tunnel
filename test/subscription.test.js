const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeSubscriptionBody, downloadSubscription, isSupportedTransport, parseSubscription, parseVlessUri } = require('../src/subscription');
const { resolveServer } = require('../src/server-probe');
const { subscriptionDeviceHeaders } = require('../src/subscription-device');

const REALITY_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GRPC_KEY = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const REALITY = `vless://11111111-1111-4111-8111-111111111111@example.com:443?security=reality&type=tcp&sni=example.org&fp=chrome&pbk=${REALITY_KEY}&sid=abcd&flow=xtls-rprx-vision#Reality%20Node`;
const GRPC = `vless://22222222-2222-4222-8222-222222222222@grpc.example.com:8443?security=reality&type=grpc&serviceName=my-service&sni=cdn.example.com&pbk=${GRPC_KEY}&sid=00ff#GRPC`;
const XHTTP = `vless://33333333-3333-4333-8333-333333333333@xhttp.example.com:443?security=reality&type=xhttp&mode=stream-up&path=%2Fsecret&host=cdn.example.com&sni=www.example.com&fp=chrome&pbk=${REALITY_KEY}&sid=1234&extra=%7B%22xPaddingBytes%22%3A%22100-1000%22%7D#XHTTP`;
const PLACEHOLDER = 'vless://00000000-0000-0000-0000-000000000000@notice.example.com:443?security=none&type=tcp#Notice';
const DEVICE_NOTICE = PLACEHOLDER.replace('#Notice', '#' + encodeURIComponent(
  'Отсутствуют данные устройства: hwid, device_os, device_model, os_version'));

test('decodes a base64 subscription', () => {
  const encoded = Buffer.from(`${REALITY}\n${GRPC}`).toString('base64');
  assert.equal(decodeSubscriptionBody(encoded), `${REALITY}\n${GRPC}`);
});

test('accepts a direct VLESS key without a network request', async () => {
  const servers = await downloadSubscription(REALITY, () => {
    throw new Error('fetch must not be called for a direct key');
  });
  assert.equal(servers.length, 1);
  assert.equal(servers[0].host, 'example.com');
});

test('downloads HTTPS subscriptions without following redirects', async () => {
  let requestOptions;
  const servers = await downloadSubscription('https://provider.example/subscription', async (_url, options) => {
    requestOptions = options;
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(Buffer.byteLength(REALITY)) },
      text: async () => REALITY
    };
  });
  assert.equal(requestOptions.redirect, 'error');
  assert.match(requestOptions.headers['User-Agent'], /^TempleTunnel\/\d+\.\d+\.\d+$/);
  assert.equal(requestOptions.headers['x-hwid'], undefined);
  assert.equal(servers.length, 1);
});

test('retries a device registration challenge once on the original origin', async () => {
  const source = 'https://provider.example/subscription';
  const calls = [];
  const getDeviceHeaders = async origin => {
    assert.equal(origin, 'https://provider.example');
    return subscriptionDeviceHeaders(origin, async () => '11111111-1111-4111-8111-111111111111');
  };
  const servers = await downloadSubscription(source, async (url, options) => {
    calls.push({ url, ...options });
    return calls.length === 1 ? new Response(DEVICE_NOTICE)
      : new Response(REALITY, { headers: { 'subscription-userinfo': 'total=42' } });
  }, getDeviceHeaders);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['x-hwid'], undefined);
  assert.match(calls[1].headers['x-hwid'], /^[a-f0-9]{64}$/);
  assert.equal(calls[1].headers['x-device-os'], 'Windows');
  assert.ok(calls.every(request => request.url.href === source && request.redirect === 'error'));
  assert.equal(servers[0].transport, 'tcp');
  assert.equal(servers.metadata.total, 42);

  let retries = 0;
  await assert.rejects(downloadSubscription(source, async () => {
    retries++;
    return new Response(DEVICE_NOTICE);
  }, getDeviceHeaders), /требует регистрации/);
  assert.equal(retries, 2);
});

test('keeps a device ID stable for one subscription origin and different for other origins', async () => {
  const getHeaders = origin => subscriptionDeviceHeaders(origin,
    async () => '11111111-1111-4111-8111-ABCDEF111111');
  const first = await getHeaders('https://provider.example');
  assert.equal(first['x-hwid'], (await getHeaders('https://provider.example'))['x-hwid']);
  assert.notEqual(first['x-hwid'], (await getHeaders('https://other.example'))['x-hwid']);
});

test('honors the provider HWID challenge header regardless of the response body', async () => {
  const source = 'https://provider.example/subscription';
  for (const status of [200, 404]) {
    let requests = 0;
    const servers = await downloadSubscription(source, async (_url, options) => {
      requests++;
      return options.headers['x-hwid'] ? new Response(REALITY) : new Response(
        status === 200 ? PLACEHOLDER : null,
        { status, headers: { 'x-hwid-not-supported': 'true' } }
      );
    }, async () => ({ 'x-hwid': 'synthetic-device-id' }));
    assert.equal(requests, 2);
    assert.equal(servers.length, 1);
  }
});

test('reports an exhausted device limit without registering again', async () => {
  await assert.rejects(downloadSubscription('https://provider.example/subscription',
    async () => new Response(PLACEHOLDER, {
      status: 404,
      headers: { 'x-hwid-max-devices-reached': 'true', 'x-hwid-not-supported': 'true' }
    }),
    async () => assert.fail('An exhausted device limit must not trigger another request')
  ), /Достигнут лимит устройств/);
});

test('rejects insecure subscription URLs', async () => {
  await assert.rejects(() => downloadSubscription('http://provider.example/subscription'), /только HTTPS/i);
});

test('rejects an oversized declared subscription response', async () => {
  await assert.rejects(() => downloadSubscription('https://provider.example/subscription', async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(6 * 1024 * 1024) },
    text: async () => REALITY
  })), /слишком большой/i);
});

test('rejects an excessively large pasted key', async () => {
  await assert.rejects(() => downloadSubscription(`vless://${'a'.repeat(300 * 1024)}`), /слишком большие/i);
});

test('parses VLESS REALITY fields', () => {
  const server = parseVlessUri(REALITY);
  assert.equal(server.name, 'Reality Node');
  assert.equal(server.security, 'reality');
  assert.equal(server.transport, 'tcp');
  assert.equal(server.flow, 'xtls-rprx-vision');
  assert.equal(server.publicKey, REALITY_KEY);
});

test('rejects a malformed REALITY public key', () => {
  const invalid = REALITY.replace(REALITY_KEY, '12345');
  assert.throws(() => parseVlessUri(invalid), /некорректный публичный ключ/i);
});

test('rejects provider placeholders that point to loopback', () => {
  const placeholder = REALITY.replace('example.com', '127.0.0.1');
  assert.throws(() => parseVlessUri(placeholder), /служебную заглушку/i);
});

test('rejects an HTTPS subscription containing only a VLESS placeholder with a nil UUID', async () => {
  await assert.rejects(downloadSubscription('https://provider.example/subscription', async () =>
    new Response(PLACEHOLDER)), /служебную заглушку с нулевым UUID/);
});

test('skips nil UUID placeholders while retaining valid VLESS and Hysteria 2 profiles', () => {
  const hy2 = 'hysteria2://test-password@hy2.example.com:443#Valid';
  const servers = parseSubscription(`${PLACEHOLDER}\n${REALITY}\n${hy2}`);
  assert.deepEqual(servers.map(server => server.protocol), ['vless', 'hysteria2']);
  assert.deepEqual(servers.importReport, { skipped: 1, duplicates: 0 });
});

test('VLESS IPv6 literals bypass DNS and IPv6 loopback is rejected', async () => {
  const server = parseVlessUri('vless://11111111-1111-4111-8111-111111111111@[2001:db8::1]:443?security=tls');
  assert.equal(server.host, '2001:db8::1');
  assert.equal((await resolveServer(server, () => { throw Error('DNS must not be used'); })), server);
  assert.throws(() => parseVlessUri('vless://11111111-1111-4111-8111-111111111111@[::1]:443?security=tls'), /служебную заглушку/i);
});

test('parses gRPC transport', () => {
  const [first, second] = parseSubscription(`${REALITY}\n${GRPC}`);
  assert.equal(first.host, 'example.com');
  assert.equal(second.transport, 'grpc');
  assert.equal(second.serviceName, 'my-service');
});

test('reports supported and unsupported transports', () => {
  assert.equal(isSupportedTransport('tcp'), true);
  assert.equal(isSupportedTransport('gRPC'), true);
  assert.equal(isSupportedTransport('xhttp'), true);
  assert.equal(isSupportedTransport('quic'), false);
});

test('parses XHTTP transport parameters', () => {
  const server = parseVlessUri(XHTTP);
  assert.equal(server.transport, 'xhttp');
  assert.equal(server.xhttpMode, 'stream-up');
  assert.equal(server.path, '/secret');
  assert.equal(server.hostHeader, 'cdn.example.com');
  assert.deepEqual(server.xhttpExtra, { xPaddingBytes: '100-1000' });
});
