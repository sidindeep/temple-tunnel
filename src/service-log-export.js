const crypto = require('node:crypto');
function createLogExport(readText) {
  let snapshot, generation = 0;
  return {
    async begin() {
      const operation = ++generation;
      const bytes = Buffer.from(await readText(), 'utf8');
      if (bytes.length > 32 * 1024 * 1024) throw new Error('Журнал слишком большой для экспорта.');
      if (generation !== operation) throw new Error('Начат другой экспорт журнала.');
      snapshot = { id: crypto.randomUUID(), bytes, expires: Date.now() + 120000 };
      return { id: snapshot.id, size: bytes.length };
    },
    read(input) {
      if (!snapshot || input?.id !== snapshot.id || Date.now() > snapshot.expires)
        throw new Error('Экспорт журнала завершён или устарел. Повторите экспорт.');
      if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > snapshot.bytes.length)
        throw new Error('Некорректная позиция экспорта.');
      const next = Math.min(input.offset + 256 * 1024, snapshot.bytes.length);
      const result = { data: snapshot.bytes.subarray(input.offset, next).toString('base64'), next, done: next === snapshot.bytes.length };
      if (result.done) snapshot = undefined;
      return result;
    }
  };
}
module.exports = { createLogExport };
