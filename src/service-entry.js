const { readMessages, send } = require('./service-rpc');
const { validateRequest } = require('./service-contract');
const platform = require('./service-platform');
let started = false;
let inFlight = 0;
// The native host assigns the runtime to its Job Object before sending start.
// No privileged work or child process is allowed before that handshake.
readMessages(process.stdin, message => {
  if (message.control === 'start' && !started) {
    started = true;
    platform.configure(message.options);
    for (const name of ['state:changed', 'notification'])
      platform.events.on(name, data => send(process.stdout, { event: name, data }));
    require('./runtime');
    return;
  }
  if (!started) throw new Error('Missing service startup handshake.');
  if (message.control === 'shutdown') { platform.app.quit(); return; }
  if (message.control === 'power') { platform.powerMonitor.emit(message.event); return; }
  void (async () => {
    let response;
    let counted = false;
    try {
      validateRequest(message);
      if (inFlight >= 128) throw new Error('Служба занята. Повторите действие позже.');
      inFlight++; counted = true;
      response = { result: await platform.dispatch(message.method, message.params) };
    } catch (error) { response = { error: { message: error.message || 'Ошибка службы.' } }; }
    finally { if (counted) inFlight--; }
    try { send(process.stdout, { clientId: message.clientId, id: message.id, ...response }); }
    catch { send(process.stdout, { clientId: message.clientId, id: message.id, error: { message: 'Ответ службы превышает допустимый размер или канал недоступен.' } }); }
  })().catch(() => platform.app.quit());
}, () => process.exit(1));
process.stdin.on('end', () => started ? platform.app.quit() : process.exit(1));
process.on('uncaughtException', () => { process.stderr.write('Service runtime failed.\n'); process.exit(1); });
process.on('unhandledRejection', () => { process.stderr.write('Service runtime rejected an operation.\n'); process.exit(1); });
