const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createServiceDiagnostics } = require('../src/windows-service/diagnostics');

test('service diagnostics publish a scoped authenticated proxy and stop it before releasing the slot', async () => {
  let credentials;
  let closed = false;
  const jobs = createServiceDiagnostics({
    async probe(_server, options) {
      credentials = options.proxyCredentials;
      await options.withProxy(46311, options.signal);
      closed = true;
      return { status: options.signal.aborted ? 'cancelled' : 'ok' };
    },
    async ping() { return []; }
  });
  const { id } = jobs.startProbe({}, 5000);
  assert.deepEqual(jobs.poll(id), { phase: 'pending' });
  await nextTurn();
  assert.deepEqual(jobs.poll(id), { phase: 'ready', port: 46311, credentials });
  assert.match(credentials.username, /^[a-f0-9]{32}$/);
  assert.match(credentials.password, /^[a-f0-9]{48}$/);
  assert.equal(jobs.poll('another-job'), null);
  await jobs.stop('another-job');
  assert.equal(jobs.startPing([]), null);
  await jobs.stop(id);
  assert.equal(closed, true);
  assert.deepEqual(jobs.poll(id), { phase: 'done', result: { status: 'cancelled', reason: undefined } });
  const ping = jobs.startPing([]);
  await nextTurn();
  assert.deepEqual(jobs.poll(ping.id), { phase: 'done', result: { results: [] } });
});
