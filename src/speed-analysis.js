const { percentile } = require('./speed-metrics');

// Descriptive client heuristic over observed bins, not a prediction or an SLA.
function analyzeSpeedSamples(samples, sampleMs = 1000) {
  const valid = value => Number.isFinite(value) && value >= 0;
  const values = samples.filter(valid);
  const median = percentile(values, .5);
  const typical = { count: values.length, median, min: percentile(values, .1), max: percentile(values, .9), coverage: .8 };
  const minimum = values.length ? Math.min(...values) : null;
  const episodes = [];
  let active;
  for (const [index, value] of samples.entries()) {
    if (valid(value) && median > 0 && value < median * .8) {
      if (!active) active = { startMs: index * sampleMs, durationMs: 0, minMbps: value };
      active.durationMs += sampleMs;
      active.minMbps = Math.min(active.minMbps, value);
    } else if (active) { episodes.push(active); active = undefined; }
  }
  if (active) episodes.push(active);
  for (const episode of episodes) {
    episode.dropPercent = (1 - episode.minMbps / median) * 100;
    episode.atEnd = episode.startMs + episode.durationMs === samples.length * sampleMs;
  }
  const worstDip = [...episodes].sort((a,b) => a.minMbps - b.minMbps || b.durationMs - a.durationMs)[0] || null;
  const totalDipMs = episodes.reduce((sum, episode) => sum + episode.durationMs, 0);
  const longestDipMs = episodes.length ? Math.max(...episodes.map(episode => episode.durationMs)) : 0;
  let state = 'insufficient';
  if (values.length >= 5 && values.length === samples.length && median > 0) {
    const width = Math.max(2, Math.floor(samples.length / 3));
    const beginning = percentile(samples.slice(0, width), .5);
    const middle = percentile(samples.slice(width, -width), .5);
    const ending = percentile(samples.slice(-width), .5);
    const spread = (typical.max - typical.min) / median;
    if (ending > beginning * 1.2 && ending - beginning > median * .15
      && middle >= beginning && ending > middle * 1.08) state = 'growing';
    else if (episodes.length === 1 && totalDipMs <= 2000 && totalDipMs / (samples.length * sampleMs) <= .25 && spread <= .45) state = 'isolated-dip';
    else if (longestDipMs > 2000) state = 'sustained-dip';
    else if (episodes.length > 1 || spread > .35) state = 'frequent-variation';
    else state = 'stable';
  }
  return { state, typical, worstSampleMbps: minimum, sampleMs, observedMs: values.length * sampleMs,
    dipCount: episodes.length, totalDipMs, longestDipMs, worstDip };
}

module.exports = { analyzeSpeedSamples };
