const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyEnvelope, verifyFiles } = require('./signed-updates');

// Incoming bytes are stored only under a service-owned directory. The GUI
// cannot ask the privileged runtime to open a user-supplied path.
function createUpdateTransfer(root, updates, publicKey, version, activate) {
  let active;
  let queue = Promise.resolve();
  const serial = action => {
    const operation = queue.catch(() => {}).then(action); queue = operation; return operation;
  };
  async function cleanup() {
    if (!active) return;
    const directory = active.directory; clearTimeout(active.timer); active = undefined;
    await fs.rm(directory, { recursive: true, force: true });
  }
  function identify(input) {
    if (!active || input?.id !== active.id) throw new Error('Передача обновления не найдена.');
    return active;
  }
  return {
    begin: input => serial(async () => {
      if (active) throw new Error('Дождитесь завершения передачи обновления.');
      if (typeof input?.envelope !== 'string' || input.envelope.length > 90000) throw new Error('Некорректный манифест.');
      const bytes = Buffer.from(input.envelope, 'base64');
      const manifest = verifyEnvelope(bytes, publicKey, version);
      if (manifest.kind !== 'cores') throw new Error('Установщик приложения запускается через GUI.');
      await fs.mkdir(root, { recursive: true });
      const directory = await fs.mkdtemp(path.join(root, 'upload-'));
      try {
        await fs.writeFile(path.join(directory, 'update.json'), bytes, { flag: 'wx' });
        active = { id: crypto.randomUUID(), directory, manifest, received: new Map() };
        active.timer = setTimeout(() => void serial(cleanup).catch(() => {}), 10 * 60 * 1000);
        active.timer.unref();
        return { id: active.id };
      } catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error; }
    }),
    chunk: input => serial(async () => {
      const upload = identify(input);
      const file = upload.manifest.files.find(file => file.name === input.name);
      if (!file || typeof input.data !== 'string' || input.data.length > 350000) throw new Error('Некорректная часть обновления.');
      const bytes = Buffer.from(input.data, 'base64'), offset = upload.received.get(file.name) || 0;
      if (!bytes.length || bytes.length > 256 * 1024 || input.offset !== offset || offset + bytes.length > file.size)
        throw new Error('Неверная последовательность частей обновления.');
      await fs.writeFile(path.join(upload.directory, file.name), bytes, { flag: offset ? 'a' : 'wx' });
      upload.received.set(file.name, offset + bytes.length);
      return { received: offset + bytes.length };
    }),
    finish: input => serial(async () => {
      const upload = identify(input);
      try {
        if (upload.manifest.files.some(file => upload.received.get(file.name) !== file.size)) throw new Error('Передача обновления не завершена.');
        await verifyFiles(upload.directory, upload.manifest);
        return await activate(await updates.stage(path.join(upload.directory, 'update.json')));
      } finally { await cleanup(); }
    }),
    abort: input => serial(async () => { identify(input); await cleanup(); })
  };
}
module.exports = { createUpdateTransfer };
