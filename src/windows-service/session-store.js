const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');

const OWNER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function transform(executable, command, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [command], { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) reject(new Error('Не удалось обработать защищённое состояние службы.'));
        else resolve(Buffer.from(stdout.trim(), 'base64'));
      });
    child.stdin.on('error', () => {});
    child.stdin.end(input.toString('base64') + '\n');
  });
}

function createServiceProtection(root, protect = transform) {
  const executable = path.join(root, 'TempleTunnelService.exe');
  return {
    protect: input => protect(executable, 'protect-session', Buffer.from(input)),
    unprotect: input => protect(executable, 'unprotect-session', input)
  };
}

function createServiceSessionStore(root, transformInput = transform) {
  const dir = path.join(root, 'runtime');
  const ownerFile = path.join(dir, 'guard-owner');
  const filename = path.join(dir, 'session.dat');
  const { protect, unprotect } = createServiceProtection(root, transformInput);
  let queue = Promise.resolve();

  function enqueue(operation) {
    queue = queue.catch(() => {}).then(operation);
    return queue;
  }

  return {
    async owner() {
      await fs.mkdir(dir, { recursive: true });
      try { await fs.writeFile(ownerFile, randomUUID(), { flag: 'wx', mode: 0o600, flush: true }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const owner = await fs.readFile(ownerFile, 'utf8');
      if (!OWNER_ID.test(owner)) throw new Error('Некорректный владелец фильтров службы.');
      return owner;
    },
    async load() {
      let payload;
      try { payload = await fs.readFile(filename); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      if (payload.length > 256 * 1024) throw new RangeError('Состояние службы превышает допустимый размер.');
      const plain = await unprotect(payload);
      return JSON.parse(plain.toString('utf8'));
    },
    save(request) {
      return enqueue(async () => {
        const ciphertext = await protect(JSON.stringify(request));
        const temporary = filename + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temporary, ciphertext, { flag: 'wx', mode: 0o600, flush: true });
          await fs.rename(temporary, filename);
        } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
      });
    },
    clear() { return enqueue(() => fs.rm(filename, { force: true })); }
  };
}

module.exports = { createServiceSessionStore, createServiceProtection };
