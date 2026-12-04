const { spawn } = require('node:child_process');
function requestServiceStart(executable, launch = spawn) {
  return requestServiceControl(executable, '--request-start', {
    timeout: 'Запуск службы не подтверждён. Проверьте её состояние в Windows.',
    failure: 'Служба не запущена. Подтвердите запрос Windows или восстановите установку приложения.'
  }, launch);
}
function requestServiceStop(executable, launch = spawn) {
  return requestServiceControl(executable, '--request-stop', {
    timeout: 'Остановка службы не подтверждена. Проверьте её состояние в Windows.',
    failure: 'Службу не удалось остановить. Подтвердите запрос Windows и проверьте состояние службы.'
  }, launch);
}
function requestServiceControl(executable, command, messages, launch) {
  return new Promise((resolve, reject) => {
    const child = launch(executable, [command], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); reject(new Error(messages.timeout)); }, 150000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (code === 4) reject(new Error('Запустите установленную копию Temple Tunnel из Program Files.'));
      else if (code === 2) reject(new Error(serviceMessage('not-installed')));
      else if (code === 3) reject(new Error(messages.timeout));
      else reject(new Error(messages.failure));
    });
  });
}
function serviceMessage(state) {
  const messages = {
    stopped: 'Служба Temple Tunnel остановлена. Нажмите «Запустить службу» и подтвердите запрос Windows.',
    pending: 'Служба Temple Tunnel запускается или останавливается. Подождите несколько секунд.',
    'not-installed': 'Служба Temple Tunnel не установлена. Установите приложение с помощью установщика.',
    'access-denied': 'Windows не разрешила доступ к службе. Восстановите установку для вашей учётной записи.',
    'pipe-timeout': 'Служба работает, но её канал связи не отвечает. Восстановите установку приложения.'
  };
  return messages[state] || 'Нет связи со службой Temple Tunnel. Проверьте её запуск или восстановите установку приложения.';
}
module.exports = { requestServiceStart, requestServiceStop, serviceMessage };
