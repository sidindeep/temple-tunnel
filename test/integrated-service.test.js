const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { name, build } = require('../package.json');
const integrated = require('../build/integrated-service.cjs');
const manifest = require('../build/integrated-service-install.json');
const preview = require('../build/service-install.json');

test('the in-place upgrade retains Temple Tunnel identity and can supply its own service', () => {
  assert.equal(name, 'temple-tunnel');
  assert.equal(integrated.appId, build.appId);
  assert.equal(integrated.productName, build.productName);
  assert.equal(integrated.win.requestedExecutionLevel, 'asInvoker');
  assert.equal(build.win.requestedExecutionLevel, 'requireAdministrator');
  assert.equal(integrated.artifactName, build.artifactName);
  assert.equal(integrated.nsis.shortcutName, build.nsis.shortcutName);
  assert.equal(integrated.nsis.allowToChangeInstallationDirectory, build.nsis.allowToChangeInstallationDirectory);
  assert.notEqual(manifest.name, preview.name);
  assert.ok(integrated.extraResources.some(resource => resource.to === 'bin/integrated-service-install.json'));
  assert.ok(integrated.extraResources.some(resource => resource.to === 'tray.ico' && resource.from === 'build/icon.ico'));
});

test('the tray menu dispatches stop through the desktop service session', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const begin = source.indexOf('function createServiceTray()');
  const end = source.indexOf('async function openProcessPicker()', begin);
  let createMenu, items, running = true, stops = 0;
  vm.runInNewContext(source.slice(begin, end) + 'createServiceTray()', {
    path, __dirname, app: { isPackaged: false }, tray: undefined, showMainWindow() {},
    Menu: { buildFromTemplate: template => template },
    Tray: class {
      setToolTip() {}
      on(event, callback) { if (event === 'right-click') createMenu = callback; }
      popUpContextMenu(template) { items = template; }
    },
    serviceSession: { canStopService: () => running, async stopService() { stops++; running = false; } }
  });
  createMenu();
  const stop = items.find(item => item.label === 'Остановить службу');
  assert.equal(stop.enabled, true);
  await stop.click();
  assert.equal(stops, 1);
  createMenu();
  assert.equal(items.find(item => item.label === 'Остановить службу').enabled, false);
});

test('the integrated executable elevates only in the standard Windows mode', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const begin = source.indexOf('function needsStandardModeElevation()');
  const end = source.indexOf('app.whenReady()', begin);
  const check = (serviceMode, integrated, platform = 'win32') => vm.runInNewContext(
    source.slice(begin, end) + 'needsStandardModeElevation()', {
      process: { platform, resourcesPath: 'C:/App/resources' }, path,
      app: { isPackaged: true }, serviceMode,
      require: () => ({ existsSync: () => integrated })
    }
  );
  assert.equal(check(false, true), true);
  assert.equal(check(true, true), false);
  assert.equal(check(false, false), false);
  assert.equal(check(false, true, 'linux'), false);
});

test('the ordinary desktop uses the integrated service only after an explicit installer selection', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const begin = source.indexOf('function readIntegratedService()');
  const end = source.indexOf('function requirePackagedUpdateMode()', begin);
  let marker;
  const owner = 'S-1-5-21-1-2-3-1000';
  const reader = vm.runInNewContext(source.slice(begin, end) + '\nreadIntegratedService', {
    path: path.win32,
    process: { resourcesPath: 'C:\\App\\resources', env: { ProgramW6432: 'C:\\Program Files' } },
    execFileSync(helper, argumentsList) {
      assert.equal(helper, 'C:\\App\\resources\\bin\\TempleTunnelService.exe');
      assert.equal(argumentsList.join(), 'current-user-sid');
      return owner + '\r\n';
    },
    require(file) {
      if (file !== 'node:fs') {
        assert.equal(file, 'C:\\App\\resources\\bin\\integrated-service-install.json');
        return manifest;
      }
      return { readFileSync(filename) {
        assert.equal(filename, 'C:\\Program Files\\Temple Tunnel Service Runtime\\service-enabled');
        if (marker === undefined) throw new Error('missing');
        return marker;
      } };
    }
  });
  assert.equal(reader(), undefined);
  marker = JSON.stringify({ service: preview.name, owner });
  assert.equal(reader(), undefined);
  marker = JSON.stringify({ service: manifest.name, owner: 'S-1-5-21-1-2-3-1001' });
  assert.equal(reader(), undefined);
  marker = JSON.stringify({ service: manifest.name, owner });
  assert.equal(reader(), manifest);
});
