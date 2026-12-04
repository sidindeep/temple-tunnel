const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogExport } = require('../src/service-log-export');
test('log export transfers a large Unicode snapshot in bounded chunks', async () => {
  const text = 'Соединение работает ✓\n'.repeat(150000);
  const exporter = createLogExport(async () => text), snapshot = await exporter.begin();
  assert.ok(snapshot.size > 4 * 1024 * 1024);
  const parts = []; let offset = 0;
  do {
    const part = exporter.read({ id: snapshot.id, offset });
    const data = Buffer.from(part.data, 'base64'); assert.ok(data.length <= 256 * 1024);
    parts.push(data); offset = part.next;
  } while (offset < snapshot.size);
  assert.equal(Buffer.concat(parts).toString('utf8'), text);
  assert.throws(() => exporter.read({ id: snapshot.id, offset: 0 }), /завершён/);
});
