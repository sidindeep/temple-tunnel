const test = require('node:test');
const assert = require('node:assert/strict');
const { selectSpeedCandidates } = require('../src/speed-selection');
const servers = [{id:'a',transport:'tcp'}, {id:'b',transport:'grpc'}, {id:'c',transport:'unknown'}];
test('speed queue contains only selected profiles, in requested order, without modifying the subscription', () => {
  assert.deepEqual(selectSpeedCandidates(servers, ['b','a']).map(s => s.id), ['b','a']);
  assert.deepEqual(servers.map(s => s.id), ['a','b','c']);
  assert.deepEqual(selectSpeedCandidates(servers, ['a','a']).map(s => s.id), ['a']);
});
test('empty, foreign and unsupported selections cannot start a different queue', () => {
  for (const ids of [undefined, [], 'all', [1], ['foreign'], ['c']]) {
    assert.throws(() => selectSpeedCandidates(servers, ids));
  }
});
