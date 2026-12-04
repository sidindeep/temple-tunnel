const { execFile } = require('node:child_process');
const { MAX_FRAME, VERSION, normalizeRequest } = require('./protocol');

function createServiceClient(executable, serviceName = 'TempleTunnelService') {
  if (!/^TempleTunnelService(?:-[a-f0-9]{12})?$/.test(serviceName)) throw new Error('Invalid Windows service name.');
  async function request(command, details) {
    const body = normalizeRequest({ ...details, version: VERSION, command });
    const frame = JSON.stringify({ version: VERSION, ...body });
    if (Buffer.byteLength(frame) > MAX_FRAME) throw new RangeError('Windows service request is too large.');
    return new Promise((resolve, reject) => {
      const child = execFile(executable, ['request', serviceName, '-'], {
        encoding: 'utf8', windowsHide: true, timeout: 95000, maxBuffer: MAX_FRAME + 2
      }, (error, stdout) => {
        if (error) {
          reject(Object.assign(new Error('Служба Temple Tunnel недоступна.'), { code: 'SERVICE_UNAVAILABLE' }));
          return;
        }
        try {
          const reply = JSON.parse(stdout);
          if (reply?.version !== VERSION || typeof reply.ok !== 'boolean') throw new Error();
          resolve(reply);
        } catch {
          reject(Object.assign(new Error('Служба Temple Tunnel вернула некорректный ответ.'), { code: 'SERVICE_PROTOCOL' }));
        }
      });
      // The callback reports an unavailable helper even if stdin closes first.
      child.stdin.on('error', () => {});
      child.stdin.end(frame + '\n');
    });
  }
  function control(action, timeout) {
    return new Promise((resolve, reject) => {
      execFile(executable, [action, serviceName], { encoding: 'utf8', windowsHide: true, timeout },
        (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
    });
  }
  request.status = async () => {
    const status = await control('status', 3500).catch(() => 'unavailable');
    return ['stopped', 'starting', 'stopping', 'running', 'missing'].includes(status) ? status : 'unavailable';
  };
  request.start = async () => {
    try {
      await control('start-elevated', 120000);
    } catch (error) {
      if (error.code === 2) return false;
      throw new Error('Не удалось запустить службу Temple Tunnel.');
    }
    return true;
  };
  request.stop = async () => {
    try {
      await control('stop-elevated', 120000);
    } catch (error) {
      if (error.code === 2) return false;
      throw new Error('Не удалось подтвердить остановку службы Temple Tunnel.');
    }
    return true;
  };
  return request;
}

module.exports = { createServiceClient };
