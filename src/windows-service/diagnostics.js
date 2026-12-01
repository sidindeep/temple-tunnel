const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function createServiceDiagnostics({ probe, ping }) {
  let current;

  function start(work) {
    if (current && !current.done) return null;
    const id = randomBytes(12).toString('hex');
    const job = { id, controller: new AbortController(), response: { phase: 'pending' }, done: false };
    current = job;
    job.completed = Promise.resolve().then(() => work(job)).then(
      result => { job.response = { phase: 'done', result }; },
      () => { job.response = { phase: 'done', result: { status: 'error' } }; }
    ).finally(() => { job.done = true; });
    return { id };
  }

  return {
    startProbe(server, timeoutMs) {
      return start(async job => {
        const credentials = { username: randomBytes(16).toString('hex'), password: randomBytes(24).toString('hex') };
        const result = await probe(server, {
          timeoutMs, signal: job.controller.signal, proxyCredentials: credentials,
          withProxy: async (port, signal) => {
            if (signal.aborted) return;
            job.response = { phase: 'ready', port, credentials };
            await delay(timeoutMs, undefined, { signal }).catch(() => {});
          }
        });
        return { status: result.status, reason: result.reason };
      });
    },
    startPing(servers) {
      return start(async job => {
        const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(300000)]);
        return { results: await ping(servers, signal) };
      });
    },
    poll(id) { return current?.id === id ? current.response : null; },
    stop(id) {
      if (!current || (id && current.id !== id)) return;
      current.controller.abort();
      return current.completed;
    }
  };
}

module.exports = { createServiceDiagnostics };
