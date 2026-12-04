const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { requestServiceStart, requestServiceStop, serviceMessage } = require('../src/service-control');
test('service start requests the fixed native UAC action and waits for its result', async () => {
  let argumentsSeen;
  await requestServiceStart('protected-service.exe', (exe, args, options) => {
    argumentsSeen = { exe,args,options }; const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 0)); return child;
  });
  assert.equal(argumentsSeen.exe, 'protected-service.exe');
  assert.deepEqual(argumentsSeen.args, ['--request-start']);
  assert.equal(argumentsSeen.options.windowsHide, true);
});
test('cancelled service start is not reported as success', async () => {
  await assert.rejects(requestServiceStart('protected-service.exe', () => {
    const child = new EventEmitter(); queueMicrotask(() => child.emit('exit', 1)); return child;
  }), /не запущена/);
  assert.match(serviceMessage('stopped'), /остановлена/);
  assert.match(serviceMessage('not-installed'), /не установлена/);
  assert.match(serviceMessage('access-denied'), /не разрешила доступ/);
});
test('service stop requests the fixed elevated action and reports failure', async () => {
  const launch = code => (executable, args, options) => {
    assert.equal(executable, 'protected-service.exe');
    assert.deepEqual(args, ['--request-stop']);
    assert.equal(options.windowsHide, true);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', code));
    return child;
  };
  await requestServiceStop('protected-service.exe', launch(0));
  await assert.rejects(requestServiceStop('protected-service.exe', launch(1)), /не удалось остановить/);
  await assert.rejects(requestServiceStop('protected-service.exe', launch(3)), /не подтверждена/);
});
