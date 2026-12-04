const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createUpdateTransfer } = require('../src/service-update-transfer');
const { createUpdates } = require('../src/signed-updates');
const keys = crypto.generateKeyPairSync('ed25519');
const files = ['sing-box.exe','xray.exe'].map(name => ({ name, size: 3, version: '1.0.0',
  sha256: crypto.createHash('sha256').update('abc').digest('hex') }));
function envelope() {
  const payload = Buffer.from(JSON.stringify({ schema: 1, product: 'temple-tunnel', kind: 'cores',
    version: '1.0.0', minApp: '0.14.0', maxApp: '1.0.0', files }));
  return Buffer.from(JSON.stringify({ payload: payload.toString('base64'), signature: crypto.sign(null, payload, keys.privateKey).toString('base64') })).toString('base64');
}
async function fixture(t) {
  const root = path.resolve(__dirname, '../diagnostics'); await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'service-upload-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const updates = createUpdates(path.join(directory, 'updates'), keys.publicKey, '0.15.0');
  const transfers = createUpdateTransfer(path.join(directory, 'incoming'), updates, keys.publicKey, '0.15.0', async generation => {
    await updates.activate(generation); return 'activated';
  });
  return { transfers, updates, directory };
}
test('service verifies a streamed core update before activating it', async t => {
  const { transfers, updates, directory } = await fixture(t);
  const { id } = await transfers.begin({ envelope: envelope() });
  for (const file of files) {
    await transfers.chunk({ id, name: file.name, offset: 0, data: Buffer.from('a').toString('base64') });
    await transfers.chunk({ id, name: file.name, offset: 1, data: Buffer.from('bc').toString('base64') });
  }
  assert.equal(await transfers.finish({ id }), 'activated');
  assert.equal((await updates.current('cores')).manifest.version, '1.0.0');
  assert.deepEqual(await fs.readdir(path.join(directory, 'incoming')), []);
});
test('service rejects paths, missing/repeated chunks, overlapping uploads and tampered binaries', async t => {
  const { transfers, updates } = await fixture(t);
  await assert.rejects(transfers.begin({ envelope: Buffer.from('{}').toString('base64') }), /Подпись/);
  let { id } = await transfers.begin({ envelope: envelope() });
  await assert.rejects(transfers.begin({ envelope: envelope() }), /передачи/);
  await assert.rejects(transfers.chunk({ id, name: '../file', offset: 0, data: 'YWJj' }), /Некорректная/);
  await assert.rejects(transfers.chunk({ id, name: files[0].name, offset: 1, data: 'YWJj' }), /последовательность/);
  await assert.rejects(transfers.finish({ id }), /не завершена/);
  ({ id } = await transfers.begin({ envelope: envelope() }));
  for (const file of files) await transfers.chunk({ id, name: file.name, offset: 0, data: Buffer.from('bad').toString('base64') });
  await assert.rejects(transfers.chunk({ id, name: files[0].name, offset: 0, data: 'YWJj' }), /последовательность/);
  await assert.rejects(transfers.finish({ id }), /сумма/);
  assert.equal(await updates.current('cores'), null);
});
