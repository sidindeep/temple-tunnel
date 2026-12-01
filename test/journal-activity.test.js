const test = require('node:test');
const assert = require('node:assert/strict');
const { createJournalActivity, formatJournalActivity } = require('../src/journal-activity');

test('the rolling timeline counts a connection once and aligns VPN events with its latest failure', () => {
  let now = 1_800_000;
  const activity = createJournalActivity(() => now);
  const flow = { application: 'Browser.exe', route: 'direct' };
  activity.recordFailure(flow);
  activity.recordVpn('https-failed');
  now += 59_000;
  activity.recordFailure(flow);
  activity.recordFailure({ application: 'browser.exe', route: 'vpn' });
  activity.recordVpn('recovered');
  activity.recordVpn('untrusted.example');
  now += 2_000;

  let summary = activity.snapshot();
  assert.equal(summary.end - summary.start, 900_000);
  assert.deepEqual(summary.rows, [{ application: 'Browser.exe', direct: 1, vpn: 1, unknown: 0, total: 2 }]);
  assert.equal(summary.buckets[13].vpnEvents, 1);
  assert.equal(summary.buckets[14].failures, 2);
  assert.equal(summary.buckets[14].vpnEvents, 1);
  assert.deepEqual(summary.events.map(event => event.label), ['Проверка HTTPS не прошла', 'VPN восстановился']);

  now += 898_001;
  summary = activity.snapshot();
  assert.equal(summary.total, 0);
  assert.equal(summary.events.length, 0);
  assert.equal(summary.buckets.reduce((total, bucket) => total + bucket.failures + bucket.vpnEvents, 0), 0);
});

test('the latest classified failure determines the filter and export without double counting', () => {
  const activity = createJournalActivity(() => 1_800_000);
  const browser = { application: 'Browser.exe', route: 'vpn' };
  activity.recordFailure(browser, 'reset');
  activity.recordFailure(browser, 'timeout');
  activity.recordFailure({ application: 'Chat.exe', route: 'direct' }, 'refused');
  assert.equal(activity.snapshot().total, 2);
  assert.equal(activity.snapshot('reset').total, 0);
  const filtered = activity.snapshot('timeout');
  assert.deepEqual(filtered.types.map(({ id, count }) => [id, count]),
    [['all', 2], ['reset', 0], ['refused', 1], ['timeout', 1]]);
  assert.equal(filtered.buckets[14].failures, 1);
  const exported = formatJournalActivity(filtered);
  assert.match(exported, /Выбранный тип сбоя: Тайм-ауты/);
  assert.match(exported, /Browser\.exe\t0\t1\t0\t1/);
  assert.doesNotMatch(exported, /Chat\.exe/);
});

test('opening the short summary keeps older failures, events and outages available for longer periods', () => {
  let now = 2 * 24 * 60 * 60_000;
  const activity = createJournalActivity(() => now);
  activity.recordFailure({ application: 'Browser.exe', route: 'vpn' }, 'timeout');
  activity.recordBlock({ application: 'Browser.exe', protocol: 'tcp' });
  activity.recordVpn('outage-confirmed');
  now += 60_000;
  activity.recordVpn('recovered');
  now += 20 * 60_000;
  assert.equal(activity.snapshot().total, 0);
  assert.equal(activity.snapshot('all', 17).minutes, 15);

  const report = activity.snapshot('timeout', 30);
  assert.equal(report.total, 1);
  assert.equal(report.blocks.length, 1);
  assert.equal(report.events.length, 2);
  assert.equal(report.outageInWindow, '1 мин');
  assert.equal(report.buckets[1].from - report.start, 120_000);
  assert.match(formatJournalActivity(report), /Browser\.exe\t0\t1\t0\t1/);

  const day = activity.snapshot('all', 1440);
  assert.equal(day.buckets.length, 24);
  assert.equal(day.total, 1);
  now += 24 * 60 * 60_000;
  const expired = activity.snapshot('all', 1440);
  assert.equal(expired.total + expired.events.length + expired.outages.length + expired.blocks.length, 0);
});

test('only confirmed outages count towards downtime and repeated signals share the same interval', () => {
  let now = 1_800_000;
  const activity = createJournalActivity(() => now);
  activity.recordVpn('dns-failed');
  now += 1000;
  activity.recordVpn('probe-recovered');
  assert.deepEqual(activity.snapshot().outages, []);

  activity.recordVpn('outage-confirmed');
  now += 10_000;
  activity.recordVpn('core-exit');
  now += 20_000;
  let report = activity.snapshot('refused');
  assert.equal(report.outages.length, 1);
  assert.equal(report.outages[0].duration, '30 с');
  assert.equal(report.outages[0].end, null);
  assert.match(formatJournalActivity(report), /30 с · Продолжается/);

  activity.recordVpn('switched');
  activity.recordVpn('network-offline');
  now += 1_000;
  activity.finishOutage('disconnected');
  report = activity.snapshot();
  assert.equal(report.outageInWindow, '31 с');
  assert.deepEqual(report.outages.map(({ label }) => label), ['VPN восстановился', 'VPN отключён']);
});

test('the downtime lane is clipped to the rolling window while the export retains the full duration', () => {
  let now = 1_800_000;
  const activity = createJournalActivity(() => now);
  activity.recordVpn('core-exit');
  now += 20 * 60_000;
  const report = activity.snapshot();
  assert.equal(report.outages[0].visibleFrom, report.start);
  assert.equal(report.outages[0].visibleTo, report.end);
  assert.equal(report.outageInWindow, '15 мин');
  assert.match(formatJournalActivity(report), /20 мин · Продолжается/);
});
