const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { ServiceClient } = require('../src/service-rpc');
const execute = promisify(execFile);
const project = path.resolve(__dirname, '..');
const host = path.join(project, 'artifacts/service/temple-service.exe');
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function connect(pipe, pid) {
  return async () => {
    const child = spawn(host, ['--client-test', pipe, String(pid)], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    child.stderr.resume();
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    return { input: child.stdin, output: child.stdout, close() { child.stdin.end(); child.kill(); } };
  };
}
test('native service transport survives GUI exit, checks identity, preserves Unicode and owns descendants', {
  skip: process.platform !== 'win32', timeout: 40000
}, async t => {
  await execute('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(project,'tools/build-service.ps1')], { windowsHide: true, timeout: 20000 });
  const root = path.join(project, 'diagnostics'); await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'service-test-'));
  const script = path.join(directory, 'worker.cjs'), pipe = 'TempleTunnel.Test.' + crypto.randomUUID();
  await fs.writeFile(script, [
    "const {readMessages,send}=require(" + JSON.stringify(path.join(project, 'src/service-rpc')) + ");",
    "const {spawn}=require('node:child_process'); let value='начало',child,readyQueries=0;",
    "readMessages(process.stdin, msg=>{",
    " if(msg.control==='start'){child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});return;}",
    " if(msg.control==='shutdown'){child.kill();process.exit(0);}",
    " if(msg.method==='settings:update')value=msg.params.value;",
    " if(msg.method==='state:get')readyQueries++;",
    " send(process.stdout,{clientId:msg.clientId,id:msg.id,result:{value,pid:process.pid,child:child.pid,serviceAvailable:readyQueries>=2}});",
    "});setInterval(()=>{},1000);"
  ].join('\n'));
  const service = spawn(host, ['--console',process.execPath,script,directory,project,pipe], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  const errors = []; service.stderr.on('data', bytes => errors.push(bytes));
  let workerPid, childPid;
  t.after(async () => {
    service.stdin.end(); service.kill();
    for (let n = 0; n < 30 && (alive(workerPid) || alive(childPid)); n++) await delay(100);
    if (alive(workerPid)) process.kill(workerPid); if (alive(childPid)) process.kill(childPid);
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Native test host startup timeout')), 10000);
    service.once('error', reject); service.once('exit', code => { clearTimeout(timeout); reject(Error('Native host failed: '+code+' '+Buffer.concat(errors))); });
    service.stdout.once('data', () => { clearTimeout(timeout); resolve(); });
  });
  await execute(host, ['--ready-test',pipe,String(service.pid)], { windowsHide:true, timeout:10000 });
  const first = new ServiceClient({ connect: connect(pipe, service.pid), timeout: 5000 });
  t.after(() => first.close());
  const saved = await first.request('settings:update', { value: 'Служба работает ✓' });
  workerPid = saved.pid; childPid = saved.child; first.close(); await delay(150);
  assert.equal(alive(workerPid), true, 'GUI exit stopped the runtime');
  assert.equal(alive(childPid), true, 'GUI exit stopped a service descendant');
  const second = new ServiceClient({ connect: connect(pipe, service.pid), timeout: 5000 });
  t.after(() => second.close());
  assert.deepEqual(await second.request('state:get'), saved);
  const wrong = new ServiceClient({ connect: connect(pipe, service.pid + 100000), timeout: 5000 });
  t.after(() => wrong.close()); await assert.rejects(wrong.request('state:get'), /Связь со службой потеряна/);
  second.close(); service.kill();
  for (let n = 0; n < 30 && (alive(workerPid) || alive(childPid)); n++) await delay(100);
  assert.equal(alive(workerPid), false, 'Job Object did not stop runtime after host crash');
  assert.equal(alive(childPid), false, 'Job Object did not stop descendant after host crash');
});
test('native DPAPI helper round-trips without plaintext command arguments', { skip: process.platform !== 'win32' }, async () => {
  const { spawnSync } = require('node:child_process');
  const secret = Buffer.from('синтетический профиль ✓');
  const encrypted = spawnSync(host, ['--protect'], { input: secret.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(encrypted.status, 0); assert.notEqual(encrypted.stdout.trim(), secret.toString('base64'));
  const decrypted = spawnSync(host, ['--unprotect'], { input: encrypted.stdout, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(decrypted.status, 0); assert.deepEqual(Buffer.from(decrypted.stdout.trim(), 'base64'), secret);
});

test('native production SCM discovery needs query access only and reports a stopped/missing service precisely', { skip: process.platform !== 'win32' }, async () => {
  const { stdout } = await execute(host, ['--status'], { windowsHide:true, timeout:10000 });
  const status = JSON.parse(stdout);
  assert.ok(['running','stopped','pending','not-installed'].includes(status.state));
  assert.ok(Number.isSafeInteger(status.pid));
  if (['stopped','not-installed'].includes(status.state)) {
    try { await execute(host, ['--client'], { windowsHide:true, timeout:10000 }); assert.fail('Unavailable service unexpectedly connected'); }
    catch (error) {
      assert.equal(error.code, 1);
      const event = JSON.parse(error.stdout);
      assert.equal(event.event, 'service:status'); assert.equal(event.data.state, status.state);
    }
  }
});
