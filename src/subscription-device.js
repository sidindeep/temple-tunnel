const { execFile } = require('node:child_process');
const { createHmac } = require('node:crypto');
const { release } = require('node:os');
const { promisify } = require('node:util');

const execute = promisify(execFile);

async function readWindowsMachineGuid() {
  const { stdout } = await execute('reg.exe', [
    'query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'
  ], { windowsHide: true, timeout: 3000, maxBuffer: 4096 });
  return stdout.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]{36})\s*$/im)?.[1];
}

async function subscriptionDeviceHeaders(origin, readMachineGuid = readWindowsMachineGuid) {
  let guid;
  try {
    guid = await readMachineGuid();
  } catch {
    // Report a fixed error below without including registry output.
  }
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(guid || '')) {
    throw new Error('Подписка требует регистрации устройства. Не удалось создать идентификатор Windows для подписки.');
  }
  const hwid = createHmac('sha256', guid.toLowerCase())
    .update('TempleTunnel HWID v1\0').update(origin).digest('hex');
  return {
    'x-hwid': hwid,
    'x-device-os': 'Windows',
    'x-device-model': 'Windows PC',
    'x-ver-os': release()
  };
}

module.exports = { subscriptionDeviceHeaders };
