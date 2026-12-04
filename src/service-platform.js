const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const events = new EventEmitter();
const powerMonitor = new EventEmitter();
const handlers = new Map();
const app = new EventEmitter();
let options, startup, ready = false, quitting = false, stopping = false;

function configure(configuration) {
  if (options) throw new Error('Runtime already configured.');
  options = configuration;
  process.resourcesPath = configuration.resources;
  app.isPackaged = configuration.packaged;
}
app.getPath = name => {
  if (name !== 'userData' || !options) throw new Error('Unknown service data path.');
  return options.data;
};
app.getVersion = () => require('../package.json').version;
app.isStopping = () => stopping;
app.isOnline = () => Object.values(os.networkInterfaces()).flat().some(item => !item.internal && item.family === 'IPv4');
app.whenReady = () => ({ then(callback) {
  startup = Promise.resolve().then(callback).then(() => { ready = true; events.emit('ready'); });
  startup.catch(() => { process.stderr.write('Service runtime startup failed.\n'); app.quit(); });
  return startup;
} });
app.quit = () => {
  stopping = true;
  let prevented = false;
  app.emit('before-quit', { preventDefault() { prevented = true; } });
  if (!prevented && !quitting) { quitting = true; process.exit(ready ? 0 : 1); }
};
function protect(operation, input) {
  if (!options?.nativeHost) throw new Error('Windows encryption host unavailable.');
  const output = execFileSync(options.nativeHost, [operation], {
    input: Buffer.from(input).toString('base64'), encoding: 'utf8', windowsHide: true,
    timeout: 15000, maxBuffer: 16 * 1024 * 1024
  });
  return Buffer.from(output.trim(), 'base64');
}
const safeStorage = {
  isEncryptionAvailable: () => process.platform === 'win32' && Boolean(options?.nativeHost),
  encryptString: value => protect('--protect', Buffer.from(value, 'utf8')),
  decryptString: value => protect('--unprotect', value).toString('utf8')
};
const ipcMain = { handle(name, callback) {
  if (handlers.has(name)) throw new Error('Duplicate service method: ' + name);
  handlers.set(name, callback);
} };
async function dispatch(method, params) {
  if (stopping) throw new Error('Служба останавливается.');
  if (!ready) throw new Error('Служба запускается. Повторите действие через несколько секунд.');
  const handler = handlers.get(method);
  if (!handler) throw new Error('Команда службы не поддерживается.');
  return handler({}, params);
}
module.exports = { app, safeStorage, ipcMain, events, powerMonitor, configure, dispatch };
