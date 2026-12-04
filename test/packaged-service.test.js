const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { ServiceClient } = require('../src/service-rpc');
const project = path.resolve(__dirname, '..');
const resources = path.join(project, 'artifacts/windows/win-unpacked/resources');
const executable = path.join(resources, '../Temple Tunnel.exe');
const nativeHost = path.join(resources, 'bin/temple-service.exe');
test('packaged headless runtime serves RPC, imports encrypted settings and survives GUI detachment', {
  skip: process.platform !== 'win32' || !syncFs.existsSync(nativeHost), timeout: 30000
}, async t => {
  const diagnostics = path.join(project, 'diagnostics'); await fs.mkdir(diagnostics, { recursive: true });
  const root = await fs.mkdtemp(path.join(diagnostics, 'packaged-service-test-'));
  const data = path.join(root, 'data'); await fs.mkdir(data);
  const script = path.join(root, 'entry.asar-smoke.cjs');
  // Use the real packaged runtime; replace only external network/WFP adapters.
  // This test deliberately never creates a TUN, downloads rules or reads a profile.
  await fs.writeFile(script, [
    "const Module=require('node:module'),load=Module._load;",
    "Module._load=function(name,parent,isMain){",
    " if(name==='./rule-updater')return {validateRule:async()=>{},loadCachedRules:async()=>null,updateRules:async()=>null};",
    " if(name==='./network-guard'){const real=load.apply(this,arguments);return {...real,createGuard:()=>({active:false,known:true,inspect:async()=>false,clear:async()=>{},apply:async()=>{throw Error('Live WFP forbidden in packaged smoke');}})};}",
    " return load.apply(this,arguments);};",
    "require(" + JSON.stringify(path.join(resources, 'app.asar/src/service-entry.js')) + ");"
  ].join('\n'));
  const pipe = 'TempleTunnel.PackagedTest.' + crypto.randomUUID();
  const host = spawn(nativeHost, ['--console', executable, script, data, resources, pipe], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  host.stderr.resume();
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    host.stdin.end(); host.kill(); await delay(200);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await new Promise((resolve,reject) => {
    const timeout = setTimeout(() => reject(Error('Packaged host timeout')), 10000);
    host.once('error', reject); host.once('exit', code => { clearTimeout(timeout); reject(Error('Packaged host exited: '+code)); });
    host.stdout.once('data', () => { clearTimeout(timeout); resolve(); });
  });
  function connect() {
    const client = new ServiceClient({ timeout: 10000, connect: async () => {
      const child = spawn(nativeHost, ['--client-test',pipe,String(host.pid)], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
      child.stderr.resume();
      await new Promise((resolve,reject) => { child.once('spawn',resolve); child.once('error',reject); });
      return { input: child.stdin, output: child.stdout, close() { child.stdin.end(); child.kill(); } };
    } });
    clients.push(client); return client;
  }
  const first = connect(); let initial;
  for (let n = 0; n < 40; n++) {
    try { initial = await first.request('state:get'); break; }
    catch (error) { if (!/запускается/.test(error.message)) throw error; await delay(100); }
  }
  assert.equal(initial.serviceAvailable, true);
  assert.equal(initial.version, require('../package.json').version, 'Rebuild the package before this smoke test');
  assert.equal(initial.storageReadOnly, false);
  const server = { id:'synthetic-server',name:'Synthetic',host:'192.0.2.1',port:443,transport:'tcp',security:'none',uuid:'synthetic-private-credential' };
  const imported = await first.request('storage:import', {
    settings: { activeSubscriptionId:'synthetic-sub',selectedServerId:server.id,mode:'bypass',killSwitch:'off' },
    subscriptions: [{ id:'synthetic-sub',name:'Проверка службы ✓',source:'synthetic-private-source',servers:[server],selectedServerId:server.id }],
    servers: [], subscription:'',routing:{proxy:[],direct:[],block:[]},connectionMemory:{}
  });
  assert.equal(imported.subscriptionConfigured, true);
  assert.equal(imported.subscriptions[0].name, 'Проверка службы ✓');
  const persisted = await fs.readFile(path.join(data, 'settings.json'), 'utf8');
  assert.doesNotMatch(persisted, /synthetic-private-source|synthetic-private-credential/);
  await assert.rejects(first.request('storage:import', {}), /пустое хранилище/);
  await assert.rejects(first.request('diagnostic:start', { serverId: 'unknown', timeoutMs: 5000 }), /Недопустимый сервер/);
  await first.request('servers:set-favorite', { subscriptionId: 'synthetic-sub', serverId: server.id, favorite: true });
  first.close(); const second = connect();
  const snapshot = await second.request('state:get');
  assert.equal(snapshot.subscriptions[0].name, 'Проверка службы ✓'); assert.equal(snapshot.status, 'disconnected');
  assert.equal(snapshot.servers[0].favorite, true);
  assert.deepEqual(await second.request('logs:connections'), { status: 'inactive' });
  assert.equal((await second.request('logs:activity', { minutes: 30 })).minutes, 30);
  const log = await second.request('logs:export'); const part = await second.request('logs:read', { id: log.id, offset: 0 });
  assert.match(Buffer.from(part.data, 'base64').toString('utf8'), /Запуск Temple Tunnel/);
  second.close();
  const stopped = new Promise((resolve,reject) => {
    const timeout = setTimeout(() => reject(Error('Graceful service stop timed out')), 10000);
    host.once('exit', code => { clearTimeout(timeout); resolve(code); });
  });
  host.stdin.end(); assert.equal(await stopped, 0);
});
