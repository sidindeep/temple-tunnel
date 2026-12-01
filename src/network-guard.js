const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
function guardError(error, action) {
  const stage = action === 'status' ? 'проверить' : 'применить';
  if (/WFP error owner-mismatch:/.test(String(error.stderr || ''))) return foreignGuard();
  const match = String(error.stderr || '').match(/WFP error (?:[a-z-]+: )?(\d+)/);
  const code = match ? Number(match[1]) : undefined;
  if (code === 5) return new Error(`Не удалось ${stage} системную защиту: Windows отказала в доступе. Запустите приложение от администратора.`);
  if (error.code === 'ENOENT') return new Error('Модуль системной защиты не найден. Восстановите установку приложения.');
  if (code === 0x80320004) return new Error('Ошибка модуля системной защиты: указан неизвестный слой WFP. Обновите приложение.');
  return new Error(`Не удалось ${stage} системную защиту.${code === undefined ? ' Проверьте установку приложения и службу BFE Windows.' : ` Код Windows: ${code}.`}`);
}
function foreignGuard() {
  return Object.assign(new Error('Системная защита принадлежит другому экземпляру Temple Tunnel.'), { code: 'GUARD_FOREIGN' });
}
function applicationPaths(applications) {
  return [...new Set(applications.map(item => {
    if (!item.path || !path.win32.isAbsolute(item.path) || !/\.exe$/i.test(item.path))
      throw new Error(`Для Kill switch добавьте EXE-файл приложения «${item.name || item.processName}» кнопкой «Добавить».`);
    return item.path;
  }))];
}
function guardArguments(state, corePaths, tun = '-') {
  const mode = state.mode;
  // Domain rules cannot be reproduced by a process firewall without stale DNS
  // exemptions. Protect the whole device if they add VPN traffic in selected mode.
  const effectiveMode = mode === 'selected' && state.customRouting?.proxy?.length ? 'full' : mode;
  const allow = [...corePaths];
  if (mode === 'bypass') allow.push(...applicationPaths(state.bypassApplications));
  const protect = effectiveMode === 'selected' ? applicationPaths(state.selectedApplications) : [];
  if (effectiveMode === 'selected' && !protect.length) throw new Error('Для Kill switch выберите приложения и их EXE-файлы.');
  return ['apply', effectiveMode, tun, ...allow.flatMap(p => ['--allow',p]), ...protect.flatMap(p => ['--protect',p])];
}
function createGuard(executable, execute = run, owner) {
  let queue = Promise.resolve(), active = false, known = false;
  let appliedPolicy;
  function enqueue(operation) {
    const pending = queue.catch(() => {}).then(operation);
    queue = pending;
    return pending;
  }
  async function command(args) {
    const [action, ...options] = args;
    const commandArgs = owner ? [`${action}-owned`, ...options, '--owner', owner] : args;
    try { return await execute(executable, commandArgs, { windowsHide: true, timeout: 15000, maxBuffer: 16384 }); }
    catch (error) { throw guardError(error, args[0]); }
  }
  function noteState(enabled) {
    active = enabled;
    known = true;
    require('./bootstrap-dns').setProtectedDns(enabled);
  }
  function forgetPolicy() {
    known = false;
    appliedPolicy = undefined;
  }
  async function readActive() {
    const status = (await command(['status'])).stdout.trim();
    if (status === 'foreign') throw foreignGuard();
    if (!['active', 'off'].includes(status)) throw new Error('Некорректный ответ системной защиты.');
    return status === 'active';
  }
  return {
    get active() { return active; },
    get known() { return known; },
    inspect: () => enqueue(async () => {
      try {
        const enabled = await readActive();
        if (!enabled) appliedPolicy = undefined;
        noteState(enabled);
        return enabled;
      } catch (error) { forgetPolicy(); throw error; }
    }),
    async apply(state, cores, tun, { reuseExisting = false } = {}) {
      const args = guardArguments(state, cores, tun);
      const policy = JSON.stringify(args);
      return enqueue(async () => {
        if (reuseExisting && tun && tun !== '-' && known && active && appliedPolicy === policy) {
          try {
            if (await readActive()) return true;
          } catch { /* Refresh the protection when its state cannot be confirmed. */ }
          forgetPolicy();
        }
        try {
          await command(args);
          appliedPolicy = policy;
          noteState(true);
          return false;
        } catch (error) { forgetPolicy(); throw error; }
      });
    },
    clear: () => enqueue(async () => {
      try {
        await command(['clear']);
        appliedPolicy = undefined;
        noteState(false);
      } catch (error) { forgetPolicy(); throw error; }
    })
  };
}
module.exports = { createGuard, guardArguments, applicationPaths, guardError };
