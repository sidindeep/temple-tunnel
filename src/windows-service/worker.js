const { once } = require('node:events');
const readline = require('node:readline');
const path = require('node:path');
const { MAX_FRAME, VERSION } = require('./protocol');
const { createServiceRuntime } = require('./runtime');
const { createFileLog } = require('../file-log');
const { createServiceProtection } = require('./session-store');

async function write(value) {
  const frame = JSON.stringify(value);
  if (Buffer.byteLength(frame) > MAX_FRAME) {
    return write({ version: VERSION, ok: false, error: 'response-too-large' });
  }
  if (!process.stdout.write(frame + '\n')) await once(process.stdout, 'drain');
}

async function main() {
  const root = path.dirname(process.execPath);
  const fileLog = await createFileLog(path.join(root, 'logs'), createServiceProtection(root)).catch(() => undefined);
  const runtime = createServiceRuntime(root, undefined, undefined, fileLog);
  await runtime.initialize();
  await write({ version: VERSION, ready: true });
  void runtime.refreshRules();
  // The SCM host owns stdin. It verifies the client and bounds each frame
  // before passing it on. The host can also send a private NUL frame on
  // orderly stop. EOF on its own can mean that the host crashed.
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let stopping;
  lines.on('line', line => {
    if (stopping) return;
    if (line === '\0') {
      stopping = runtime.shutdown().catch(() => { process.exitCode = 1; });
    } else if (line === '\0suspend') runtime.suspend();
    else if (line === '\0resume') runtime.resume();
  });
  for await (const line of lines) {
    if (stopping) break;
    if (line.startsWith('\0')) continue;
    let request;
    try { request = JSON.parse(line); } catch { /* Report a protocol error. */ }
    const response = await runtime.dispatch(request);
    if (!stopping) await write(response);
  }
  await stopping;
}

main().catch(() => { process.exitCode = 1; });
