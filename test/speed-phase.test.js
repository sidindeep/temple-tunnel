const test = require('node:test');
const assert = require('node:assert/strict');
const { runSpeedPhase } = require('../src/speed-phase');
const { assessStability, rollingRates } = require('../src/speed-stability');
test('a rising ramp is not mistaken for a plateau; zeros remain stalls', () => {
  assert.equal(assessStability([10,20,40]), 'growing');
  assert.equal(assessStability([100,105,102]), 'stable');
  assert.equal(assessStability([100,0,100]), 'variable');
  assert.equal(assessStability([0,0,0]), 'insufficient');
  assert.equal(assessStability([100]), 'insufficient');
  assert.deepEqual(rollingRates([0,100,100,100]), [50,100,100]);
});
const stop = signal => new Promise(resolve => {
  if (signal.aborted) return resolve({error:'PHASE_ENDED'});
  signal.addEventListener('abort', () => resolve({error:'PHASE_ENDED'}), {once:true});
});
test('three upload lanes run together and stalled time remains in the average', async () => {
  const seen = new Set();
  const result = await runSpeedPhase({ direction:'upload', lanes:[1,2,3], durationMs:100,
    minWarmupMs:0, maxWarmupMs:0, tickMs:10,
    ping: async () => ({status:200,reused:true,elapsedMs:1}),
    transfer: async (lane, signal) => {
      if (seen.has(lane)) return stop(signal);
      seen.add(lane); return {status:200,uploadBytes:4000000,elapsedMs:1,reused:true};
    } });
  assert.equal(seen.size,3); assert.equal(result.streams,3);
  assert.equal(result.bytes,12000000); assert.equal(result.measuredMs,100);
  assert.equal(result.mbps,960); assert.equal(result.stability,'insufficient');
});
test('cancellation stops every pending lane promptly', async () => {
  const controller = new AbortController(); let started = 0;
  const pending = runSpeedPhase({ direction:'upload',lanes:[1,2,3],durationMs:1000,
    minWarmupMs:30,maxWarmupMs:100,tickMs:10,signal:controller.signal,
    ping: signal => stop(signal), transfer: (_lane,signal) => { started++; return stop(signal); } });
  controller.abort(); const result = await pending;
  assert.equal(started,3); assert.equal(result.bytes,0); assert.equal(result.stability,'insufficient');
});
test('HTTP 429 on one stream stops the entire phase', async () => {
  const result = await runSpeedPhase({direction:'upload',lanes:[1,2,3],durationMs:1000,
    minWarmupMs:0,maxWarmupMs:0,tickMs:10,ping: signal => stop(signal),
    transfer: async (lane,signal) => lane === 1 ? {status:429,retryAt:1234} : stop(signal) });
  assert.equal(result.failure.status,429); assert.equal(result.failure.retryAt,1234);
});
test('adaptive warmup excludes an initial burst while keeping the transfer alive', async () => {
  let calls = 0;
  const result = await runSpeedPhase({ direction:'download',lanes:[1],durationMs:80,
    minWarmupMs:60,maxWarmupMs:120,tickMs:10,
    ping: async () => ({status:200,reused:true,elapsedMs:1}),
    transfer: async (_lane,signal,onData) => {
      calls++; onData(100000000);
      const timer = setInterval(() => onData(1024),2);
      const result = await stop(signal); clearInterval(timer); return result;
    } });
  assert.equal(calls,1); assert.ok(result.warmupMs >= 60);
  assert.equal(result.measuredMs,80); assert.ok(result.bytes > 0 && result.bytes < 1000000);
  assert.equal(result.perSecondMbps.length,8);
});
