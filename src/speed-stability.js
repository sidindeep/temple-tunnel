const { summarize } = require('./speed-metrics');

// Client-side heuristic, not a guarantee of future connection quality.
function assessStability(rates) {
  const values = rates.filter(Number.isFinite);
  if (values.length < 3 || !values.some(value => value > 0)) return 'insufficient';
  const recent = values.slice(-3);
  const stats = summarize(recent);
  if (recent[2] > recent[0] * 1.15 && recent[2] > recent[1]) return 'growing';
  if (stats.median > 0 && stats.spread / stats.median <= .25) return 'stable';
  return 'variable';
}

function rollingRates(bins) {
  return bins.slice(1).map((value, i) => (bins[i] + value) / 2);
}

module.exports = { assessStability, rollingRates };
