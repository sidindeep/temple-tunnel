const { randomBytes } = require('node:crypto');

const CHUNK_BYTES = 48 * 1024;
const MAX_LOG_BYTES = 24 * 1024 * 1024;

function createLogExport(log) {
  let current;
  let expires;

  function read(id, offset) {
    if (!current || current.id !== id || offset >= current.data.length) return null;
    const end = Math.min(offset + CHUNK_BYTES, current.data.length);
    const data = current.data.toString('base64', offset, end);
    return { id, data, next: end < current.data.length ? end : null };
  }

  return {
    async start() {
      if (!log) return null;
      const data = Buffer.from(await log.exportText(), 'utf8');
      if (data.length > MAX_LOG_BYTES) throw new RangeError('Service log exceeds the export limit.');
      const id = randomBytes(12).toString('hex');
      clearTimeout(expires);
      current = { id, data };
      expires = setTimeout(() => { current = undefined; }, 120000);
      expires.unref();
      return read(id, 0) || { id, data: '', next: null };
    },
    read
  };
}

module.exports = { createLogExport, MAX_LOG_BYTES };
