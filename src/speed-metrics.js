function summarize(values) {
  const sorted = values.filter(value => Number.isFinite(value) && value >= 0).sort((a,b) => a-b);
  if (!sorted.length) return { count: 0, min: null, max: null, median: null, p95: null, spread: null };
  const min = sorted[0], max = sorted.at(-1);
  return { count: sorted.length, min, max, median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * .95))], spread: max - min };
}
function percentile(values, fraction) {
  const sorted = values.filter(value => Number.isFinite(value) && value >= 0).sort((a,b) => a-b);
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position), upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}
module.exports = { summarize, percentile };
