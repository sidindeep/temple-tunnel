const { summarize } = require('./speed-metrics');
const { assessStability, rollingRates } = require('./speed-stability');
const { analyzeSpeedSamples } = require('./speed-analysis');

// Transport-independent phase owner: concurrent load, ramp detection, full-window accounting.
async function runSpeedPhase({ direction, lanes, transfer, ping, signal, durationMs,
  minWarmupMs, maxWarmupMs, onProgress = () => {}, maxRequests = 512,
  tickMs = 1000, now = () => performance.now() }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const started = now();
  let sampleStart = minWarmupMs === 0 ? started : undefined;
  let sampleEnd = sampleStart === undefined ? undefined : sampleStart + durationMs;
  let warmupState = minWarmupMs === 0 ? 'not-assessed' : undefined;
  let endTimer = sampleStart === undefined ? undefined : setTimeout(abort, durationMs);
  let total = 0, requests = 0, completed = 0, measuredCompleted = 0, failure, stopped = false, failedHttpSamples = 0;
  let lastTick = started, lastBytes = 0;
  const warmBins = [], bins = Array(Math.ceil(durationMs / tickMs)).fill(0), responses = [];
  const transfers = [];
  const credit = bytes => {
    const timestamp = now(); total += bytes;
    if (sampleStart !== undefined && timestamp >= sampleStart && timestamp < sampleEnd) {
      const index = Math.floor((timestamp - sampleStart) / tickMs);
      if (index < bins.length) bins[index] += bytes;
      return true;
    }
  };
  const fail = result => { if (!failure) failure = result; controller.abort(); };
  const ticker = setInterval(() => {
    const timestamp = now();
    if (sampleStart === undefined) {
      warmBins.push((total - lastBytes) * 8 / Math.max(1, timestamp - lastTick) / 1000);
      lastBytes = total; lastTick = timestamp;
      const state = assessStability(rollingRates(warmBins));
      if (timestamp - started >= minWarmupMs && (state === 'stable' || timestamp - started >= maxWarmupMs)) {
        warmupState = state;
        sampleStart = timestamp; sampleEnd = sampleStart + durationMs;
        endTimer = setTimeout(abort, durationMs);
      }
    }
    const elapsed = sampleStart === undefined ? 0 : Math.min(durationMs, timestamp - sampleStart);
    onProgress({ phase: direction, ramping: sampleStart === undefined,
      mbps: elapsed > 0 ? bins.reduce((a,b) => a+b, 0) * 8 / elapsed / 1000 : 0 });
    if (sampleEnd !== undefined && timestamp >= sampleEnd) controller.abort();
    if (timestamp - started >= maxWarmupMs + durationMs + tickMs * 2) controller.abort();
  }, tickMs);
  const collect = (async () => {
    while (!controller.signal.aborted && !stopped) {
      const began = now();
      const result = await ping(controller.signal);
      const ended = now();
      if (result.status === 429) { fail(result); break; }
      if (sampleStart !== undefined && began >= sampleStart && ended <= sampleEnd) {
        if (!result.error && result.status === 200 && result.reused) responses.push(result.elapsedMs);
        else if (!controller.signal.aborted) failedHttpSamples++;
      }
      if (!controller.signal.aborted && !stopped) await new Promise(resolve => {
        const timer = setTimeout(done, 200);
        function done() { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); }
        controller.signal.addEventListener('abort', done, { once: true });
        if (controller.signal.aborted) done();
      });
    }
  })();
  try {
    await Promise.all(lanes.map(async lane => {
      while (!controller.signal.aborted && !stopped) {
        if (requests >= maxRequests) { fail({ error: 'REQUEST_BUDGET' }); break; }
        requests++;
        const result = await transfer(lane, controller.signal, direction === 'download' ? credit : () => {});
        if (transfers.length < 24) transfers.push({ elapsedMs: result.elapsedMs, received: result.received,
          reused: result.reused, status: result.status, error: result.error });
        if (controller.signal.aborted) break;
        if (result.status === 429 || (result.status && result.status !== 200) || result.error) { fail(result); break; }
        if (direction === 'upload' && result.status === 200) { if (credit(result.uploadBytes)) measuredCompleted++; completed++; }
      }
    }));
  } finally {
    stopped = true; controller.abort(); clearInterval(ticker); clearTimeout(endTimer); await collect;
    signal?.removeEventListener('abort', abort);
  }
  const measuredMs = sampleStart === undefined ? 0 : Math.max(0, Math.min(durationMs, now() - sampleStart));
  const binCount = Math.min(bins.length, Math.floor(measuredMs / tickMs));
  const seconds = bins.slice(0, binCount).map(bytes => bytes * 8 / tickMs / 1000);
  const ranges = direction === 'upload' ? rollingRates(seconds) : seconds;
  const aggregate = summarize(ranges);
  const speedAnalysis = analyzeSpeedSamples(seconds, tickMs);
  let stability = speedAnalysis.state;
  if (minWarmupMs === 0) stability = 'not-assessed';
  else if (stability === 'stable' && warmupState !== 'stable') stability = 'not-confirmed';
  const bytes = bins.reduce((a,b) => a+b, 0);
  if (!bytes || measuredMs < durationMs * .8 || (direction === 'upload' ? measuredCompleted < 6 : seconds.length < 3)) stability = 'insufficient';
  const mbps = measuredMs > 0 ? bytes * 8 / measuredMs / 1000 : null;
  return { bytes, mbps, steadyMbps: stability === 'stable' ? mbps : null,
    measuredMs, warmupMs: sampleStart === undefined ? now() - started : sampleStart - started,
    warmupState, stability, requests, completedBlocks: completed, measuredBlocks: measuredCompleted, streams: lanes.length,
    responseSamples: responses, failedHttpSamples, transfers, speedRange: aggregate, speedAnalysis,
    perSecondMbps: seconds, sampleKind: direction === 'upload' ? 'confirmed-two-seconds' : 'seconds',
    failure, error: failure ? 'Не удалось завершить передачу.' : bytes ? undefined : 'Недостаточно переданных данных.' };
}

module.exports = { runSpeedPhase };
