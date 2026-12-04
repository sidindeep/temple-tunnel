const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { build } = require('../package.json');
const preview = require('../build/service-preview.cjs');
const service = require('../build/service-install.json');
const execute = promisify(execFile);

test('Service Preview gets its own profile, elevation level and Program Files installer', () => {
  assert.notEqual(preview.appId, build.appId);
  assert.equal(preview.appId, service.appId);
  assert.notEqual(preview.extraMetadata.name, require('../package.json').name);
  assert.equal(preview.win.requestedExecutionLevel, 'asInvoker');
  assert.equal(build.win.requestedExecutionLevel, 'requireAdministrator');
  assert.equal(preview.nsis.perMachine, true);
  assert.equal(preview.nsis.allowToChangeInstallationDirectory, false);
  assert.notEqual(preview.nsis.include, build.nsis.include);
  assert.ok(preview.extraResources.some(resource => resource.to === 'service/bin/network-guard.exe'));
  assert.ok(preview.extraResources.some(resource => resource.to === 'bin/TempleTunnelService.exe'));
});

test('uninstall stops the matching test service and clears only its own WFP filters', { skip: process.platform !== 'win32' }, async () => {
  const script = path.join(__dirname, 'support/service-install-fixture.ps1');
  const helper = path.resolve(__dirname, '../build/manage-service.ps1');
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', script, '-Helper', helper], { timeout: 10000, windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), {
    owned: ['stop', 'wait', 'status-owned', 'clear-owned', 'delete'],
    foreign: ['stop', 'wait', 'status-owned', 'delete'],
    mismatch: true
  });
});
