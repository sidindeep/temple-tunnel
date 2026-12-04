const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeSpeedSamples } = require('../src/speed-analysis');

test('one end-of-window dip does not label an otherwise steady upload as frequently variable', () => {
  const samples = [480,480,480,480,480,512,480,480,448,256];
  const result = analyzeSpeedSamples(samples);
  assert.equal(result.state,'isolated-dip');
  assert.equal(result.typical.median,480);
  assert.ok(result.typical.min > 420); assert.ok(result.typical.max < 490);
  assert.equal(result.worstSampleMbps,256); assert.equal(result.dipCount,1);
  assert.equal(result.worstDip.durationMs,1000); assert.equal(result.worstDip.atEnd,true);
  assert.deepEqual(samples,[480,480,480,480,480,512,480,480,448,256]);
});
test('repeated drops are distinct from a single interruption and remain visible as zeros', () => {
  const result = analyzeSpeedSamples([100,100,0,100,100,100,0,100,100,100]);
  assert.equal(result.state,'frequent-variation'); assert.equal(result.dipCount,2);
  assert.equal(result.totalDipMs,2000); assert.equal(result.worstSampleMbps,0);
});
test('a long outage is not hidden by a typical range or renamed a short dip', () => {
  const result = analyzeSpeedSamples([100,100,100,100,100,100,0,0,0,0]);
  assert.equal(result.state,'sustained-dip'); assert.equal(result.longestDipMs,4000);
  assert.equal(result.worstDip.durationMs,4000);
});
test('growing speed is detected across the window without mistaking recovery from one dip for ramp-up', () => {
  assert.equal(analyzeSpeedSamples([10,20,30,40,50,60,70,80,90,100]).state,'growing');
  assert.equal(analyzeSpeedSamples([100,100,100,100,0,100,100,100,100,100]).state,'isolated-dip');
});
test('stable small variation, insufficient samples and missing intervals remain distinguishable', () => {
  assert.equal(analyzeSpeedSamples([100,102,98,101,100,99,102,100,98,101]).state,'stable');
  assert.equal(analyzeSpeedSamples([100,100]).state,'insufficient');
  assert.equal(analyzeSpeedSamples([0,0,0,0,0,0]).state,'insufficient');
  assert.equal(analyzeSpeedSamples([100,100,undefined,100,100,100]).state,'insufficient');
});
test('worst dip duration belongs to that event, not to a separate longer shallow dip', () => {
  const result = analyzeSpeedSamples([100,70,70,100,100,0,100,100,100,100]);
  assert.equal(result.worstDip.minMbps,0); assert.equal(result.worstDip.durationMs,1000);
  assert.equal(result.longestDipMs,2000);
});
test('a fluctuating window with a higher middle is not described as continuing growth', () => {
  const result = analyzeSpeedSamples([141,177,125,218,207,201,262,186,161,229]);
  assert.equal(result.state,'frequent-variation');
});
