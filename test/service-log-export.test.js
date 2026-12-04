const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createFileLog } = require('../src/file-log');
const { createLogExport } = require('../src/windows-service/log-export');
const { createDesktopServiceSession } = require('../src/windows-service/desktop-session');
const { normalizeRequest, VERSION, MAX_FRAME } = require('../src/windows-service/protocol');

test('service exports an encrypted journal in bounded frames and preserves UTF-8 across frame boundaries', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'temple-service-log-'));
  try {
    const protection = {
      protect: async value => Buffer.from(value, 'utf8'),
      unprotect: async value => value
    };
    const journal = await createFileLog(root, protection);
    for (let index = 0; index < 60; index++) {
      journal.write(`Проверка ${index} ${'сбой '.repeat(180)} password=private-secret`);
    }
    await journal.flush();
    const stored = await fs.readFile(path.join(root, 'temple-tunnel.enc'), 'utf8');
    assert.doesNotMatch(stored, /Проверка|private-secret/);
    const archive = createLogExport(await createFileLog(root, protection));
    const requests = [];
    const desktop = createDesktopServiceSession(async (command, data) => {
      requests.push(command);
      const request = normalizeRequest({ version: VERSION, command, ...data });
      const result = command === 'export-log' ? await archive.start() : archive.read(request.id, request.offset);
      const response = { version: VERSION, ok: true, result };
      assert.ok(Buffer.byteLength(JSON.stringify(response)) < MAX_FRAME);
      return response;
    }, { getState: () => ({}), getServers: () => [], pushState() {} });
    const exported = await desktop.exportLog();
    assert.match(exported, /Проверка 0 /);
    assert.match(exported, /Проверка 59 /);
    assert.match(exported, /password=\[REDACTED\]/);
    assert.doesNotMatch(exported, /private-secret|\uFFFD/);
    assert.ok(requests.filter(name => name === 'read-log').length > 1);
    assert.equal(archive.read('a'.repeat(24), 0), null);
    assert.throws(() => normalizeRequest({ version: VERSION, command: 'read-log', id: 'a'.repeat(24), offset: -1 }));
  } finally {
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
  }
});
