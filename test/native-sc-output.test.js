const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const project = path.resolve(__dirname, '..');

test('native SCM command runner drains non-UTF-8 output and preserves failure codes', {
  skip: process.platform !== 'win32', timeout: 45000
}, async t => {
  const diagnostics = path.join(project, 'diagnostics');
  await fs.mkdir(diagnostics, { recursive: true });
  const root = await fs.mkdtemp(path.join(diagnostics, 'sc-output-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = path.join(root, 'NativeScFixture.cs'), executable = path.join(root, 'fixture.exe');
  // Compile the actual product command runner into an isolated test executable.
  // No SCM registration, installed files, service data or routes are touched.
  await fs.writeFile(source, String.raw`
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Reflection;
using System.Text;
class NativeScFixture {
  static int Main(string[] args) {
    if (args.Length == 2 && args[0] == "--emit") {
      byte[] bytes = new byte[128 * 1024];
      for (int n = 0; n < bytes.Length; n++) bytes[n] = n % 97 == 0 ? (byte)10 : (byte)0xE3;
      using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
      using (var error = Console.OpenStandardError()) error.Write(bytes, 0, bytes.Length);
      return int.Parse(args[1]);
    }
    Console.OutputEncoding = new UTF8Encoding(false, true);
    var start = new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "--emit " + args[0]);
    start.UseShellExecute = false; start.CreateNoWindow = true;
    start.RedirectStandardOutput = true; start.RedirectStandardError = true;
    start.StandardOutputEncoding = new UTF8Encoding(false, true);
    start.StandardErrorEncoding = new UTF8Encoding(false, true);
    try {
      typeof(TempleService).GetMethod("RunScCommand", BindingFlags.Static | BindingFlags.NonPublic)
        .Invoke(null, new object[] { start });
      Console.WriteLine("command completed"); return 0;
    } catch (TargetInvocationException error) {
      var native = error.InnerException as Win32Exception;
      if (native == null) throw;
      Console.WriteLine("win32=" + native.NativeErrorCode); return 1;
    }
  }
}
`, 'utf8');
  const compiler = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  await run(compiler, ['/nologo', '/platform:x64', '/target:exe', '/main:NativeScFixture',
    '/reference:System.ServiceProcess.dll', '/reference:System.Security.dll', '/reference:System.Web.Extensions.dll',
    '/out:' + executable, path.join(project, 'src/service/WindowsService.cs'), source],
  { windowsHide: true, timeout: 20000 });
  const success = await run(executable, ['0'], { windowsHide: true, timeout: 10000 });
  assert.equal(success.stdout.trim(), 'command completed');
  assert.equal(success.stderr, '');
  await assert.rejects(run(executable, ['5'], { windowsHide: true, timeout: 10000 }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout.trim(), 'win32=5');
    assert.equal(error.stderr, '');
    return true;
  });
});
