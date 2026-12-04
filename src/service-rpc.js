const { EventEmitter } = require('node:events');
const { MAX_MESSAGE, REQUEST_TIMEOUT, validateRequest } = require('./service-contract');

// JSON lines over an authenticated local transport. Transport lifetime belongs
// to its caller; closing a GUI connection never stops the service runtime.
function readMessages(stream, onMessage, onInvalid = () => stream.destroy()) {
  let buffered = Buffer.alloc(0);
  stream.on('data', chunk => {
    buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
    let end;
    while ((end = buffered.indexOf(10)) !== -1) {
      if (end > MAX_MESSAGE) { onInvalid(); return; }
      const line = buffered.subarray(0, end); buffered = buffered.subarray(end + 1);
      try { onMessage(JSON.parse(line.toString('utf8'))); }
      catch { onInvalid(); return; }
    }
    if (buffered.length > MAX_MESSAGE) onInvalid();
  });
}
function send(stream, message) {
  const bytes = Buffer.from(JSON.stringify(message) + '\n');
  if (bytes.length > MAX_MESSAGE) throw new Error('Сообщение службы слишком большое.');
  if (stream.destroyed || stream.writableEnded || stream.writableLength > MAX_MESSAGE * 2)
    throw new Error('Канал службы недоступен.');
  stream.write(bytes);
}
class ServiceClient extends EventEmitter {
  constructor({ connect, timeout = REQUEST_TIMEOUT }) {
    super(); this.connect = connect; this.timeout = timeout; this.pending = new Map(); this.nextId = 0;
  }
  async open() {
    if (this.transport) return;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const transport = await this.connect();
      this.transport = transport;
      const close = () => {
        if (this.transport !== transport) return;
        this.transport = null;
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Связь со службой потеряна. Результат команды неизвестен.')); }
        this.pending.clear(); this.emit('disconnected');
      };
      transport.output.on('error', close); transport.output.on('end', close);
      transport.output.on('close', close); transport.input.on('error', close);
      readMessages(transport.output, message => {
        if (message.event) { this.emit(message.event, message.data); return; }
        const item = this.pending.get(message.id); if (!item) return;
        this.pending.delete(message.id); clearTimeout(item.timer);
        if (message.error) item.reject(new Error(message.error.message || 'Ошибка службы.'));
        else item.resolve(message.result);
      }, () => { transport.close(); close(); });
    })().finally(() => { this.opening = null; });
    return this.opening;
  }
  async request(method, params) {
    await this.open();
    if (!this.transport || this.transport.output.readableEnded || this.transport.output.destroyed)
      throw new Error('Связь со службой потеряна. Результат команды неизвестен.');
    if (this.pending.size >= 64) throw new Error('Слишком много ожидающих команд службы.');
    const id = ++this.nextId; validateRequest({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error('Служба не ответила вовремя. Результат команды неизвестен.'));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { send(this.transport.input, { id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  close() {
    const transport = this.transport;
    this.transport = null;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Соединение GUI со службой закрыто. Результат команды неизвестен.')); }
    this.pending.clear();
    if (transport) { transport.close(); this.emit('disconnected'); }
  }
}
module.exports = { ServiceClient, readMessages, send };
