const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const project = path.resolve(__dirname, '..');

test('NSIS nsExec reports native status and safe install failure details without a console', {
  skip: process.platform !== 'win32', timeout: 30000
}, async t => {
  await run('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(project,'tools/build-service.ps1')], { windowsHide:true, timeout:20000 });
  const diagnostics = path.join(project, 'diagnostics'); await fs.mkdir(diagnostics, { recursive:true });
  const root = await fs.mkdtemp(path.join(diagnostics, 'installer-service-test-'));
  t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:5, retryDelay:100 }));
  const rb = createRequire(require.resolve('electron-builder'));
  const ar = createRequire(rb.resolve('app-builder-lib'));
  const nsisTools = ar('./toolsets/windows.js');
  const [compiler,plugins] = await Promise.all([nsisTools.getMakeNsisPath(), nsisTools.getNsisPluginsPath()]);
  const output = path.join(root,'command-output.txt'), failure = path.join(root,'service-install-error.txt');
  const setup = path.join(root,'command-test.exe'), script = path.join(root,'command-test.nsi');
  // This path cannot pass protected-layout validation even when tests run elevated.
  const missingApp = path.join(root, 'never-installed.exe');
  const helper = path.join(project,'artifacts/service/temple-service.exe');
  await fs.mkdir(path.join(root,'resources/bin'), { recursive:true });
  await fs.copyFile(helper, path.join(root,'resources/bin/temple-service.exe'));
  await fs.writeFile(script, `Unicode true
!include LogicLib.nsh
!include "${path.join(project,'build/installer.nsh')}"
!define APP_EXECUTABLE_FILENAME "never-installed.exe"
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
OutFile "${setup}"
!addplugindir /x86-unicode "${path.join(plugins,'x86-unicode')}"
Section
  nsExec::ExecToStack /TIMEOUT=15000 '"${helper}" --status'
  Pop $0
  Pop $1
  FileOpen $2 "${output}" w
  FileWrite $2 "$0$\\r$\\n$1"
  FileClose $2
  StrCpy $INSTDIR "${root}"
  !insertmacro customInstall
SectionEnd
`);
  await run(compiler.path, ['/V2',script], { windowsHide:true, timeout:10000, env:{...process.env,...compiler.env} });
  await assert.rejects(run(setup, [], { windowsHide:true, timeout:20000 }), { code:1 });
  const result = await fs.readFile(output,'utf8');
  const [code,...body] = result.split(/\r?\n/);
  assert.equal(code,'0', result);
  const status = JSON.parse(body.join('\n').trim());
  assert.ok(['stopped','running','pending','not-installed'].includes(status.state));
  const failed = await fs.readFile(failure, 'utf8');
  assert.match(failed, /Helper exit: 1/);
  assert.match(failed, /Temple service failed: stage=(administrator|program-files-path); type=\w+; hresult=0x[0-9A-F]{8}/);
  assert.ok(!failed.includes(root), 'Failure exposed a personal application path');
  assert.ok(!failed.includes('stop-previous-service'), 'Invalid input reached service mutation');

  // A missing synthetic worker raises a real Win32 failure without registering SCM.
  await assert.rejects(run(helper, ['--console', missingApp, path.join(root,'worker.cjs'),root,project,'TempleTunnel.MissingWorker.Test'],
    { windowsHide:true, timeout:5000 }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /type=Win32Exception; hresult=0x[0-9A-F]{8}; win32=2/);
      assert.ok(!error.stderr.includes(root), 'Win32 failure exposed a worker path');
      return true;
    });
});
