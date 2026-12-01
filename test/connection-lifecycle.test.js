const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadTunnelController } = require('./support/load-tunnel-controller.cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

async function harness({ strategy = 'auto', probeDelay = 5, verifyError, verifyDelay = 0, switchError, switchDelay = 0, allOffline = false, xhttp = false, reserveDelay = 0, hysteria = false, realityXray = false, ipv6Disabled = false } = {}) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'temple-lifecycle-'));
  const sourcePath = path.join(__dirname, '../src/main.js');
  const realRequire = createRequire(sourcePath);
  const seen = { notices: [], probes: [], switches: [], logs: [], tunStarts: 0, tunNames:[], saves: 0, verified: 0, online: true, reserveChecks:0, healthChecks:0,
    interfaces: {Ethernet:[{family:'IPv4',internal:false,address:'192.0.2.10',mac:'02:00:00:00:00:01'}]} };
  const handlers = {};
  const profiles = ['a','b','c'].map(id=>({id,name:id,host:'192.0.2.1',port:443,transport:'tcp',security:'none',uuid:'test'}));
  if(xhttp)for(const profile of profiles)profile.transport='xhttp';
  if(realityXray)for(const profile of profiles)Object.assign(profile,{security:'reality',publicKey:'test'});
  if(hysteria)for(const profile of profiles)Object.assign(profile,{protocol:'hysteria2',transport:'hysteria2',password:'test',security:'tls',serverName:'example.com'});
  const context = vm.createContext({
    require(name) {
      if (name === './tunnel-controller') return loadTunnelController(context);
      if(name==='node:timers/promises')return {setTimeout:(ms,...args)=>delay(seen.googleResults && ms===1500 ? 0 : ms,...args)};
      if(name==='node:os')return {...os,networkInterfaces:()=>seen.interfaces};
      if(name==='node:perf_hooks')return {performance:{now:()=>seen.healthMonotonicMs??realRequire(name).performance.now()}};
      if(name==='./windows-ipv6')return {detectWindowsIPv6:async()=>({disabled:ipv6Disabled,status:'read',components:ipv6Disabled?4294967295:0})};
      if(name==='./windows-dns')return {detectWindowsDirectDns:async()=>({server:'192.0.2.53',source:'windows-interface',interfaceName:'Ethernet'})};
      if(name==='./connection-notices')return {createConnectionNotices:()=>realRequire(name).createConnectionNotices((title,body)=>seen.notices.push({title,body}))};
      if(name==='electron')return {clipboard:{readText:async()=>seen.clipboardText},net:{isOnline:()=>seen.online},dialog:{showMessageBox:async()=>({response:0})},app:{getVersion:()=>realRequire('../package.json').version,disableHardwareAcceleration(){},requestSingleInstanceLock:()=>true,
        on(name,handler){handlers[`app:${name}`]=handler;},quit(){seen.quits=(seen.quits||0)+1;},whenReady:()=>({then(){}})},
        ipcMain:{handle:(name,handler)=>{handlers[name]=handler;}}};
      if(name==='./tunnel-pool')return {...realRequire(name),closeOldOutboundConnections:async()=>({closed:0,missed:0}),selectOutbound:async(_pool,id,signal)=>{
        seen.switches.push(id);if(switchDelay)await delay(switchDelay,undefined,{signal});if(switchError)throw switchError;
      }};
      if(name==='./latency')return {...realRequire(name),checkTunnelReadiness:async()=>{
        seen.healthChecks++;
        if(seen.healthDelay)await delay(seen.healthDelay);
        const advance=seen.healthClockAdvances?.shift();if(Number.isFinite(advance))seen.now+=advance;
        const monotonicAdvance=seen.healthMonotonicAdvances?.shift();
        if(Number.isFinite(monotonicAdvance))seen.healthMonotonicMs+=monotonicAdvance;
        const result = seen.healthResults?.shift() || seen.healthStatus || 'ok';
        return typeof result === 'string' ? {status:result} : result;
      },checkTunnelConnectivity:async(_port,_timeout,_probe,signal)=>{
        seen.reserveChecks++;if(reserveDelay)await delay(reserveDelay,undefined,{signal});return seen.reserveResult || {status:'ok',ms:20,kind:'tunnel'};
      }};
      if(name==='node:fs')return {...fs,existsSync:()=>true};
      if(name==='node:child_process')return {execFile:realRequire(name).execFile,spawn(_exe,args) {
        seen.tunStarts++;
        const config=JSON.parse(fs.readFileSync(args.includes('-c') ? args[args.indexOf('-c')+1] : args.at(-1)));
        const tun=config.inbounds?.find(i=>i.type==='tun');if(tun){seen.tunNames.push(tun.interface_name);seen.tunAddresses=tun.address;seen.dns=config.dns;seen.config=config;}
        else if(config.outbounds?.some(outbound=>outbound.protocol==='vless'))seen.xrayConfig=config;
        const child=new EventEmitter();child.exitCode=null;child.stdout=new PassThrough();child.stderr=new PassThrough();
        child.kill=()=>{queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0);});return true;};
        child.stdin=new PassThrough();child.stdin.on('finish',()=>child.kill());
        return child;
      }};
      if(name==='./server-probe')return {resolveServer:async server=>server,probeServer:async(server,_exe,_xray,{signal,upstreamInterface})=>{
        seen.probes.push(server.id);
        seen.probeInterface = upstreamInterface;
        if(seen.googleResults)return seen.googleResults.shift();
        try { await delay(probeDelay,undefined,{signal}); }
        catch { return {status:'cancelled'}; }
        if(allOffline)return {status:'timeout',reason:'network',ms:null};
        if(seen.unreachableServer === server.id)return {status:'timeout',reason:'network',ms:null};
        if(server.id==='a')return {status:'auth-error',reason:'auth',ms:null};
        return {status:'ok',ms:5,kind:'tunnel',resolvedServer:realityXray?{...server,connectionEngine:'xray'}:server};
      }};
      return realRequire(name);
    },
    setTimeout,clearTimeout,setInterval,clearInterval,AbortController,console,process,Buffer,
    __dirname:path.dirname(sourcePath),directory,profiles,strategy,seen,verifyError,verifyDelay
  });
  vm.runInContext(fs.readFileSync(sourcePath, 'utf8'), context);
  context.runTunnelTest(`
    runtimeDir = () => directory;
    rulesPath = () => ({});
    servers = () => profiles;
    subscriptions = () => [{id:'sub',servers:profiles}];
    storeSubscriptions = () => {};
    saveState = async () => { seen.saves++; };
    log = message => { seen.logs.push(message); }; pushState = () => {};
    validateCoreConfig = async () => {};
    let nextPort = 12345; allocateLoopbackPort = async () => nextPort++;
    waitForLocalPort = async () => {};
    waitForVerifiedTunnel = async () => {seen.verified++;if(verifyDelay)await new Promise(resolve=>setTimeout(resolve,verifyDelay));if(verifyError)throw verifyError;return {status:'ok',ms:5,kind:'tunnel'};};
    state.mode='full';state.selectedServerId='a';state.activeSubscriptionId='sub';state.connectionStrategy=strategy;
    globalThis.start = startTunnel;globalThis.stop = stopTunnel;globalThis.disconnect = manualDisconnect;
    globalThis.activateUpdate = activateCoreUpdate;
    globalThis.operationIds = () => ({tunnelOperationId,manualDisconnectId});
    globalThis.snapshot = () => ({status:state.status,selected:state.selectedServerId,error:state.error,
      recovery:automaticRecoveryActive,history:selectionHistory(),running:Boolean(coreProcess)});
  `);
  const source=fs.readFileSync(sourcePath,'utf8');
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('subscription:paste'"), source.indexOf("  ipcMain.handle('subscription:import-file'")),context);
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('update:check'"), source.indexOf("  ipcMain.handle('update:install'")),context);
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('recovery:cancel'"), source.indexOf("  ipcMain.handle('apps:add'")),context);
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('google-region:cancel'"), source.indexOf("  ipcMain.handle('speed:cancel'")),context);
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('settings:update'"), source.indexOf("  ipcMain.handle('tunnel:toggle'")),context);
  return {context,seen,handlers,async dispose(){await context.stop({immediate:true});await fsp.rm(directory,{recursive:true,force:true});}};
}

test('clipboard import waits for Electron 44 and validates the plain text before returning it', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  const sender = h.context.runTunnelTest('mainWindow = { webContents: {} }; mainWindow.webContents');
  const paste = h.handlers['subscription:paste'];
  h.seen.clipboardText = '  https://example.com/sub  ';
  assert.equal(await paste({ sender: {} }), null);
  const result = await paste({ sender });
  assert.equal(result.source, 'https://example.com/sub');
  assert.match(result.report, /HTTPS-подписка/);
  h.seen.clipboardText = '';
  await assert.rejects(paste({ sender }), /В буфере обмена нет текста/);
});

test('online update downloads and launches only after affirmative confirmation', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  h.seen.updateEvents = [];
  const sender = h.context.runTunnelTest(`
    mainWindow = { webContents: { send() { seen.updateEvents.push('progress'); } } };
    signedUpdates = {
      checkOnline: async () => { seen.updateEvents.push('manifest'); return { status: 'available', version: '0.15.0', size: 1048576 }; },
      stageOnline: async () => { seen.updateEvents.push('download'); return { id: 'release' }; }
    };
    confirmApplicationUpdate = async () => { seen.updateEvents.push('confirm'); return seen.confirmUpdate; };
    launchSignedInstaller = async (generation, version) => {
      seen.updateEvents.push(['install', generation.id, version].join(':'));
      return 'installer';
    };
    mainWindow.webContents
  `);
  const check = h.handlers['update:check'];
  assert.equal(await check({ sender: {} }), null);
  assert.equal(await check({ sender }), 'Отменено.');
  assert.deepEqual(h.seen.updateEvents, ['manifest', 'confirm']);
  h.seen.confirmUpdate = true;
  assert.equal(await check({ sender }), 'installer');
  assert.deepEqual(h.seen.updateEvents.slice(2), ['manifest', 'confirm', 'progress', 'download', 'install:release:0.15.0']);
});

test('Google queue continues past one CAPTCHA and a tunnel timeout, then pauses on HTTP 429', async t => {
  const h = await harness(); t.after(() => h.dispose());
  h.seen.googleResults = [
    { status: 'ok', measurement: { status: 'challenge' } },
    { status: 'timeout' },
    { status: 'ok', measurement: { status: 'rate-limited' } }
  ];
  const event = { sender: { isDestroyed: () => false, send() {} } };
  const result = await h.handlers['google-region:start'](event, ['a', 'b', 'c']);
  assert.equal(result.status, 'rate-limited');
  assert.equal(result.reason, 'rate-limited');
  assert.deepEqual(Array.from(result.results, entry => entry.status), ['challenge', 'tunnel-timeout', 'rate-limited']);
  assert.deepEqual(h.seen.probes, ['a', 'b', 'c']);
  const retry = await h.handlers['google-region:start'](event, ['b']);
  assert.equal(retry.retryAt, result.retryAt);
  assert.equal(h.seen.probes.length, 3);
});

test('Google queue pauses after three consecutive CAPTCHAs', async t => {
  const h = await harness(); t.after(() => h.dispose());
  h.seen.googleResults = Array.from({ length: 3 }, () => ({ status: 'ok', measurement: { status: 'challenge' } }));
  const event = { sender: { isDestroyed: () => false, send() {} } };
  const result = await h.handlers['google-region:start'](event, ['a', 'b', 'c']);
  assert.equal(result.status, 'rate-limited');
  assert.equal(result.reason, 'challenge');
  assert.equal(result.results.length, 3);
});

test('Windows with DisabledComponents FFFFFFFF connects using an IPv4 TUN', async t => {
 const h=await harness({ipv6Disabled:true});t.after(()=>h.dispose());
 await h.context.start();
 assert.equal(h.context.snapshot().status,'connected');
 assert.equal(h.seen.tunAddresses.length,1);
 assert.ok(h.seen.tunAddresses.every(address=>!address.includes(':')));
 assert.ok(h.seen.logs.some(line=>line.includes('0xffffffff')));
});

function fakeGuard(h, mode = 'session') {
  h.context.runTunnelTest(`state.killSwitch='${mode}';seen.guardEvents=[];seen.guardActive=false;
    networkGuard={get active(){return seen.guardActive;},async apply(_state,_cores,tun){
      seen.guardEvents.push(tun || '-');if(seen.guardFailure)throw new Error('Firewall unavailable');seen.guardActive=true;
    },async clear(){seen.guardEvents.push('clear');seen.guardActive=false;}};`);
}

test('startup fixes direct DNS on the physical resolver with Kill switch on or off', async t => {
  for (const protection of ['off', 'session']) {
    const h = await harness(); t.after(() => h.dispose());
    if (protection !== 'off') fakeGuard(h, protection);
    await h.context.start();
    assert.equal(h.context.snapshot().status, 'connected');
    const direct = h.seen.dns.servers.find(server => server.tag === 'dns-direct');
    assert.equal(direct.type, 'udp');
    assert.equal(direct.server, '192.0.2.53');
    assert.equal(direct.detour, undefined);
    assert.equal(direct.bind_interface, 'Ethernet');
    assert.ok(h.seen.logs.some(line => line.includes('Прямой DNS: UDP IPv4')));
  }
});

test('startup keeps native VPN members and direct fallback on the detected physical interface',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    const native=h.seen.config.outbounds.filter(outbound=>outbound.type==='vless');
    assert.ok(native.length>=2);
    assert.ok(native.every(outbound=>outbound.bind_interface==='Ethernet'));
    assert.equal(h.seen.config.outbounds.find(outbound=>outbound.tag==='direct').bind_interface,'Ethernet');
    assert.equal(h.seen.config.dns.servers.find(server=>server.tag==='dns-direct').bind_interface,'Ethernet');
    assert.equal(h.context.snapshot().status,'connected');
  }finally{await h.dispose();}
});

test('Xray binds remote members to the physical interface while sing-box bridges remain on loopback',async()=>{
  const h=await harness({xhttp:true});
  try {
    await h.context.start();
    const bridges=h.seen.config.outbounds.filter(outbound=>outbound.type==='socks');
    assert.ok(bridges.length>=2);
    assert.ok(bridges.every(outbound=>outbound.server==='127.0.0.1' && outbound.bind_interface===undefined));
    assert.ok(h.seen.xrayConfig.outbounds.length>=2);
    assert.ok(h.seen.xrayConfig.outbounds.every(outbound=>outbound.streamSettings.sockopt.interface==='Ethernet'));
    assert.equal(h.seen.config.outbounds.find(outbound=>outbound.tag==='direct').bind_interface,'Ethernet');
    assert.equal(h.context.snapshot().status,'connected');
  }finally{await h.dispose();}
});

test('kill switch arms before core startup and survives a core failure',async()=>{
  const h=await harness();fakeGuard(h);
  try{
    await h.context.start();assert.equal(h.seen.guardActive,true);assert.equal(h.seen.guardEvents[0],'-');
    assert.ok(h.seen.guardEvents.some(value=>value.startsWith('temple-tun-')));
    h.context.runTunnelTest("coreProcess.exitCode=1;coreProcess.emit('exit',1)");
    assert.equal(h.seen.guardActive,true);
    await h.context.runTunnelTest('manualDisconnect()');assert.equal(h.seen.guardActive,false);
  }finally{await h.dispose();}
});
test('service restores the selected server after sing-box or Xray exit with protection held', async t => {
  for (const engine of ['sing-box', 'xray']) {
    const h = await harness({ strategy: 'manual', xhttp: engine === 'xray' });
    t.after(() => h.dispose());
    fakeGuard(h);
    h.context.runTunnelTest("host.recoverLocalCore = true; state.selectedServerId = 'b'");
    await h.context.start();
    assert.equal(h.context.snapshot().status, 'connected');
    const state = h.context.snapshot();
    const child = engine === 'xray' ? 'xrayProcess' : 'coreProcess';
    await h.context.runTunnelTest(`${child}.exitCode = 1; ${child}.emit('exit', 1); networkTransition`);
    assert.equal(h.context.snapshot().status, 'reconnecting');
    assert.equal(h.seen.guardActive, true);
    await h.context.runTunnelTest('pollNetwork();');
    await h.context.runTunnelTest('networkStableAt = 0; pollNetwork();');
    assert.equal(h.context.snapshot().status, 'connected');
    assert.equal(h.context.snapshot().selected, state.selected);
    assert.ok(!h.seen.guardEvents.includes('clear'));
    await h.context.disconnect();
    assert.equal(h.seen.guardActive, false);
  }
});

test('permanent kill switch remains armed after manual disconnect',async()=>{
  const h=await harness();fakeGuard(h,'always');
  try{await h.context.start();await h.context.runTunnelTest('manualDisconnect()');assert.equal(h.seen.guardActive,true);assert.equal(h.seen.guardEvents.at(-1),'-');}
  finally{await h.dispose();}
});
test('firewall failure prevents starting an unprotected VPN',async()=>{
  const h=await harness();fakeGuard(h);h.seen.guardFailure=true;
  try{await assert.rejects(h.context.start(),/Firewall/);assert.equal(h.seen.tunStarts,0);assert.equal(h.context.snapshot().status,'error');}
  finally{await h.dispose();}
});

test('a verified TCP fallback starts Xray alongside the working TUN',async()=>{
 const h=await harness({realityXray:true});
 try{await h.context.start();assert.equal(h.context.snapshot().status,'connected');assert.equal(h.seen.tunStarts,2);assert.equal(h.context.runTunnelTest('activePool.bridgeIds.has(state.selectedServerId)'),true);
 assert.equal(h.context.runTunnelTest('[...activePool.members.keys()].every(id=>activePool.bridgeIds.has(id))'),true);}
 finally{await h.dispose();}
});

test('a cold manual TCP/REALITY connection uses the verified Xray fallback for the selected server', async t => {
  const h = await harness({ strategy: 'manual', realityXray: true });
  t.after(() => h.dispose());
  h.context.runTunnelTest("state.selectedServerId = 'b'");

  await h.context.runTunnelTest('startManualConnection()');

  assert.deepEqual(h.seen.probes, ['b']);
  assert.equal(h.context.snapshot().status, 'connected');
  assert.equal(h.context.snapshot().selected, 'b');
  assert.equal(h.context.runTunnelTest('activePool.bridgeIds.has(state.selectedServerId)'), true);
  assert.equal(h.seen.tunNames.length, 1);
});

test('an inconclusive TCP/REALITY probe still allows the manual connection', async t => {
  const h = await harness({ strategy: 'manual', realityXray: true, allOffline: true });
  t.after(() => h.dispose());

  await h.context.runTunnelTest('startManualConnection()');

  assert.deepEqual(h.seen.probes, ['a']);
  assert.equal(h.context.snapshot().status, 'connected');
  assert.equal(h.context.snapshot().selected, 'a');
  assert.equal(h.seen.tunStarts, 1);
});

test('Hysteria authenticates only in the main core and does not warm reserve sessions',async()=>{
 const h=await harness({hysteria:true});
 try{
  await h.context.start();
  assert.equal(h.context.snapshot().status,'connected');
  assert.deepEqual(h.seen.probes,[]);
  assert.equal(h.seen.tunStarts,1);assert.equal(h.seen.verified,1);
  assert.equal(h.context.runTunnelTest('activePool.probePorts.size'),0);
  assert.equal(h.context.snapshot().history.lastSuccessfulId,'a');
 }finally{await h.dispose();}
});

test('manual recovery retries immediately and only pauses after consecutive fast failures', async t => {
  const h = await harness({ strategy: 'manual' });
  t.after(() => h.dispose());
  h.context.runTunnelTest("state.selectedServerId = 'b'");
  await h.context.start();
  const checks = h.seen.healthChecks;
  const timers = [];
  h.context.setTimeout = (run, ms) => {
    const timer = { run, ms, cancelled: false };
    timers.push(timer);
    return timer;
  };
  h.context.clearTimeout = timer => {
    if (timers.includes(timer)) timer.cancelled = true;
    else clearTimeout(timer);
  };
  h.seen.healthStatus = 'timeout';
  h.seen.healthMonotonicMs = 0;
  h.seen.healthMonotonicAdvances = [100, 100, 100, 1200];
  h.context.runTunnelTest("scheduleFailover('server offline')");

  for (const [index, expectedDelay] of [0, 0, 0, 1000].entries()) {
    assert.equal(timers[index].ms, expectedDelay);
    timers[index].run();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.seen.healthChecks, checks + index + 1);
    assert.equal(h.context.snapshot().selected, 'b');
  }
  assert.equal(timers[4].ms, 0);
  h.context.setTimeout = setTimeout;
  await h.context.disconnect();
  assert.equal(timers[4].cancelled, true);
  assert.deepEqual(h.seen.switches, []);
});

test('manual server outage preserves the TUN and recovers on the same server',async()=>{
 const h=await harness({hysteria:true,strategy:'manual'});
 try{
  h.context.runTunnelTest("state.mode='bypass';state.bypassApplications=[{processName:'Tanki.exe'}]");
  await h.context.start();
  h.context.runTunnelTest("globalThis.originalCore=coreProcess;scheduleFailover('server offline')");
  assert.equal(h.context.snapshot().status,'reconnecting');
  assert.equal(h.context.snapshot().running,true);
  assert.equal(h.seen.notices.length,1);
  assert.equal(h.seen.notices[0].title,'Соединение VPN потеряно');
  assert.match(h.seen.notices[0].body,/этого сервера/);
  h.seen.healthStatus='timeout';
  await h.context.runTunnelTest('checkActiveTunnelHealth()');
  assert.equal(h.context.snapshot().status,'reconnecting');
  assert.equal(h.seen.notices.length,1);
  assert.equal(h.context.runTunnelTest('coreProcess===originalCore'),true);
  h.seen.healthStatus='ok';
  await h.context.runTunnelTest('checkActiveTunnelHealth()');
  assert.equal(h.context.snapshot().status,'connected');
  assert.equal(h.context.snapshot().selected,'a');
  assert.equal(h.seen.tunStarts,1);
  assert.deepEqual(h.seen.switches,[]);
  assert.equal(h.context.runTunnelTest('state.warning'),'');
  assert.equal(h.seen.notices.length,2);
  assert.equal(h.seen.notices[1].title,'VPN восстановлен');
  const profile = createHash('sha256').update('a').digest('hex').slice(0, 12);
  assert.ok(h.seen.logs.some(line => line.includes('восстановлено без перезапуска туннеля')
    && line.includes(`${profile}, транспорт hysteria2`)));
 }finally{await h.dispose();}
});

test('stopping a retained tunnel cancels recovery and subsequent health checks',async()=>{
 const h=await harness({hysteria:true,strategy:'manual'});
 try{
  await h.context.start();
  h.context.runTunnelTest("scheduleFailover('server offline')");
  await h.context.stop({immediate:true});
  await h.context.runTunnelTest('checkActiveTunnelHealth()');
  assert.equal(h.context.snapshot().status,'disconnected');
  assert.equal(h.context.snapshot().running,false);
  assert.equal(h.context.runTunnelTest('awaitingServerRecovery'),false);
  assert.equal(h.seen.notices.length,1);
 }finally{await h.dispose();}
});

test('manual core exit reports VPN stopped before cleanup clears notices',async()=>{
 const h=await harness({hysteria:true,strategy:'manual'});
 try{
  await h.context.start();
  h.context.runTunnelTest("coreProcess.exitCode=1;coreProcess.emit('exit',1)");
  await delay(30);
  assert.equal(h.context.snapshot().status,'error');
  assert.equal(h.seen.notices.length,1);
  assert.equal(h.seen.notices[0].title,'VPN отключён');
  assert.ok(h.seen.logs.some(message=>message.includes('VPN-ядро завершилось неожиданно: код 1')));
 }finally{await h.dispose();}
});

test('mixed subscriptions can fall back to Hysteria without a disposable session',async()=>{
 const h=await harness({allOffline:true});
 try{
  h.context.runTunnelTest("Object.assign(profiles[1],{protocol:'hysteria2',transport:'hysteria2',password:'test',security:'tls',serverName:'example.com'})");
  await h.context.start();
  assert.equal(h.context.snapshot().status,'connected');
  assert.equal(h.context.snapshot().selected,'b');
  assert.ok(!h.seen.probes.includes('b'));
 }finally{await h.dispose();}
});

test('stopping during Hysteria main verification cannot publish a late success',async()=>{
 const h=await harness({hysteria:true});
 try{
  h.context.runTunnelTest('waitForVerifiedTunnel=async()=>{seen.verified++;await new Promise(resolve=>setTimeout(resolve,100));return {status:"ok",ms:5}}');
  const pending=h.context.start();
  while(!h.seen.verified)await delay(1);
  assert.equal(h.context.snapshot().status,'connecting');
  await h.context.stop({immediate:true});await pending;
  assert.equal(h.context.snapshot().status,'disconnected');
  assert.equal(h.context.snapshot().running,false);
 }finally{await h.dispose();}
});

test('failed Hysteria main verification never reports a successful manual connection',async()=>{
 const h=await harness({hysteria:true,strategy:'manual',verifyError:Object.assign(Error('auth'),{code:'AUTH_FAILED'})});
 try{
  await h.context.start();
  assert.deepEqual(h.seen.probes,[]);
  assert.equal(h.context.snapshot().status,'error');
  assert.equal(h.context.snapshot().running,false);
  assert.notEqual(h.context.snapshot().history.lastSuccessfulId,'a');
 }finally{await h.dispose();}
});

test('failed Hysteria verification schedules automatic recovery and stop cancels it',async()=>{
 const h=await harness({hysteria:true,verifyError:Object.assign(Error('auth'),{code:'AUTH_FAILED'})});
 try{
  await h.context.start();
  assert.equal(h.context.snapshot().recovery,true);
  await h.context.stop({immediate:true});
  assert.equal(h.context.snapshot().status,'disconnected');
  assert.equal(h.context.snapshot().recovery,false);
 }finally{await h.dispose();}
});

test('outage schedules a quick retry and stop cancels the pending retry',async()=>{
  const h=await harness({allOffline:true});
  try {
    await h.context.start();
    assert.equal(h.context.snapshot().status,'reconnecting');
    const remaining=h.context.runTunnelTest('networkRetryAt-Date.now()');
    assert.ok(remaining>1500 && remaining<=2000);
    assert.equal(h.context.runTunnelTest('networkRetryAttempt'),1);
    await h.context.stop({immediate:true});
    assert.equal(h.context.runTunnelTest('networkRetryAt'),0);
    assert.equal(h.context.runTunnelTest('networkRetryAttempt'),0);
    assert.equal(h.context.runTunnelTest('networkReconnect'),false);
    assert.equal(h.context.snapshot().status,'disconnected');
  } finally {await h.dispose();}
});

test('the recovery button stops retries when no candidate is reachable', async t => {
  const h = await harness({ allOffline: true });
  t.after(() => h.dispose());
  await h.context.start();
  assert.equal(h.context.snapshot().status, 'reconnecting');
  const probeCount = h.seen.probes.length;

  const state = await h.handlers['recovery:cancel']();
  assert.equal(state.status, 'disconnected');
  assert.equal(state.recovering, false);
  assert.equal(state.retryAt, 0);
  assert.match(state.warning, /остановлено пользователем/);
  await h.context.runTunnelTest('pollNetwork()');
  assert.equal(h.seen.probes.length, probeCount);
  assert.equal(h.seen.tunStarts, 0);
});

test('successful connection resets accumulated retry delay',async()=>{
  const h=await harness();
  try {
    h.context.runTunnelTest('networkRetryAttempt=3;networkRetryAt=Date.now()+15000');
    await h.context.start({retry:true});
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.context.runTunnelTest('networkRetryAttempt'),0);
    assert.equal(h.context.runTunnelTest('networkRetryAt'),0);
  } finally {await h.dispose();}
});

test('auto selection starts TUN only for a verified winner and remembers it',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    const state=h.context.snapshot();
    assert.equal(state.status,'connected');assert.equal(state.selected,'b');
    assert.equal(h.seen.tunStarts,1);assert.equal(h.seen.verified,1);
    assert.equal(state.history.lastSuccessfulId,'b');
    assert.equal(state.history.history.a.failures,1);
  } finally {await h.dispose();}
});

test('manual selection never tries a different server or starts TUN on a bad key',async()=>{
  const h=await harness({strategy:'manual'});
  try {
    await h.context.start();
    assert.deepEqual(h.seen.probes,['a']);assert.equal(h.seen.tunStarts,0);
    const state=h.context.snapshot();assert.equal(state.status,'error');assert.equal(state.selected,'a');
    assert.equal(state.recovery,false);assert.match(state.error,/авторизацию/);
  } finally {await h.dispose();}
});

test('stop during selection cancels the operation without late TUN or error state',async()=>{
  const h=await harness({probeDelay:1000});
  try {
    const pending=h.context.start();
    while(!h.seen.probes.length)await delay(1);
    await h.context.stop({immediate:true});await pending;
    assert.equal(h.seen.tunStarts,0);assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.context.snapshot().error,'');assert.equal(h.context.snapshot().recovery,false);
  } finally {await h.dispose();}
});

test('local TUN error stops without cycling through more VPN servers',async()=>{
  const h=await harness({verifyError:Object.assign(Error('TUN permissions'),{code:'TUN_FAILED'})});
  try {
    await h.context.start();
    const state=h.context.snapshot();
    assert.equal(state.status,'error');assert.equal(state.recovery,false);assert.equal(state.running,false);
    assert.equal(h.seen.tunStarts,1);assert.equal(state.history.lastSuccessfulId,'');
  } finally {await h.dispose();}
});

test('stale cleanup without a config cannot delete a newer runtime config',async()=>{
  const h=await harness();
  try {
    await h.context.runTunnelTest(`(async()=>{
      coreConfigPath=path.join(directory,'new.json');await fsp.writeFile(coreConfigPath,'{}');
      await removeRuntimeConfig(undefined);
      globalThis.configSurvived=await fsp.readFile(coreConfigPath,'utf8');
    })()`);
    assert.equal(h.context.configSurvived,'{}');
  } finally {await h.dispose();}
});

test('changing selection policy keeps an established healthy tunnel',async()=>{
  const h=await harness();
  try {
    fakeGuard(h);
    await h.context.start();
    const guardEvents=h.seen.guardEvents.length;
    const activeTun=h.seen.guardEvents.at(-1);
    for(const connectionStrategy of ['manual','auto']) {
      const state=await h.handlers['settings:update'](null,{connectionStrategy});
      assert.equal(state.connectionStrategy,connectionStrategy);assert.equal(state.status,'connected');
    }
    assert.equal(h.seen.tunStarts,1);
    assert.equal(h.seen.guardEvents.length,guardEvents);
    assert.match(activeTun,/^temple-tun-/);
  } finally {await h.dispose();}
});

test('core readiness timeout writes its safe diagnosis before the failure code',async()=>{
  const error=Object.assign(Error('sing-box startup timed out'),{
    code:'CORE_READY_TIMEOUT',
    diagnostic:'sing-box: порт отклоняет соединение; вывод: stdout 0, stderr 0; распознанных сообщений от ядра нет'
  });
  const h=await harness({verifyError:error});
  try {
    await h.context.start();
    const diagnosis=h.seen.logs.findIndex(message=>message.includes('Диагностика запуска:'));
    const failure=h.seen.logs.findIndex(message=>message.includes('код: CORE_READY_TIMEOUT'));
    assert.ok(diagnosis>=0 && failure>diagnosis);
    assert.match(h.seen.logs[diagnosis],/stdout 0, stderr 0/);
    assert.equal(h.context.snapshot().status,'error');
  } finally {await h.dispose();}
});

test('changing permanent protection to session while disconnected clears WFP filters',async()=>{
  const h=await harness();fakeGuard(h,'always');
  try {
    h.seen.guardActive=true;
    const state=await h.handlers['settings:update'](null,{killSwitch:'session'});
    assert.equal(state.killSwitch,'session');
    assert.deepEqual(Array.from(h.seen.guardEvents),['clear']);
    assert.equal(h.seen.guardActive,false);
  } finally {await h.dispose();}
});

test('manual stop during a core update cannot reconnect the VPN later',async()=>{
  const h=await harness({verifyDelay:80});
  try {
    await h.context.start();
    h.context.runTunnelTest(`checkCoreUpdate=async()=>{};signedUpdates={
      activate:async generation=>generation,
      rollbackCores:async()=>{seen.rollbacks=(seen.rollbacks||0)+1;return null;}
    };`);
    const pending=h.context.activateUpdate({id:'new',directory:h.context.directory,manifest:{kind:'cores'}});
    while(h.seen.tunStarts<2)await delay(1);
    await h.context.disconnect();
    assert.equal(h.context.operationIds().manualDisconnectId,1);
    const message=await pending;
    assert.match(message,/остановлен.*пользователем/);
    assert.equal(h.seen.tunStarts,2);
    assert.equal(h.seen.rollbacks||0,0);
    assert.equal(h.context.snapshot().status,'disconnected');
  } finally {await h.dispose();}
});

test('manual stop during a settings write prevents the late restart',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    h.context.runTunnelTest('saveState = () => new Promise(resolve => { globalThis.releaseSave = resolve; })');
    const pending=h.handlers['settings:update'](null,{mode:'bypass'});
    assert.equal(typeof h.context.releaseSave,'function');
    await h.context.disconnect();
    h.context.releaseSave();
    h.context.runTunnelTest('saveState = async () => {}');
    await pending;
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.seen.tunStarts,1);
  } finally {await h.dispose();}
});

test('manual stop during subscription selection prevents the late restart',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
    vm.runInContext(source.slice(source.indexOf('async function selectSubscription('),source.indexOf('async function refreshSubscription(')), h.context);
    h.context.runTunnelTest(`subscriptions=()=>[{id:'sub',servers:profiles},{id:'other',servers:profiles}];
      saveState=()=>new Promise(resolve=>{globalThis.releaseSave=resolve;});`);
    const pending=h.context.selectSubscription('other');
    assert.equal(typeof h.context.releaseSave,'function');
    await h.context.disconnect();
    h.context.releaseSave();
    h.context.runTunnelTest('saveState=async()=>{}');
    await pending;
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.seen.tunStarts,1);
  } finally {await h.dispose();}
});

test('deleting the final subscription clears session protection',async()=>{
  const h=await harness();fakeGuard(h,'session');
  try {
    await h.context.start();
    const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
    vm.runInContext(source.slice(source.indexOf('async function deleteSubscription('),source.indexOf('async function selectSubscription(')), h.context);
    await h.context.deleteSubscription('sub');
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.seen.guardActive,false);
  } finally {await h.dispose();}
});

test('deleting the final subscription retains permanent protection',async()=>{
  const h=await harness();fakeGuard(h,'always');
  try {
    await h.context.start();
    const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
    vm.runInContext(source.slice(source.indexOf('async function deleteSubscription('),source.indexOf('async function selectSubscription(')), h.context);
    await h.context.deleteSubscription('sub');
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.seen.guardActive,true);
  } finally {await h.dispose();}
});

test('failed session cleanup is reported after deleting the final subscription',async()=>{
  const h=await harness();fakeGuard(h,'session');
  try {
    await h.context.start();
    const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
    vm.runInContext(source.slice(source.indexOf('async function deleteSubscription('),source.indexOf('async function selectSubscription(')), h.context);
    h.context.runTunnelTest('networkGuard.clear=async()=>{throw Error("Firewall cleanup failed");}');
    await assert.rejects(h.context.deleteSubscription('sub'),/Firewall cleanup failed/);
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.seen.guardActive,true);
  } finally {await h.dispose();}
});

test('normal exit clears session protection even when encrypted logging is unavailable',async()=>{
  const h=await harness();fakeGuard(h,'session');
  try {
    h.seen.guardActive=true;
    let prevented=false;
    h.handlers['app:before-quit']({preventDefault(){prevented=true;}});
    while(!h.seen.quits)await delay(1);
    assert.equal(prevented,true);
    assert.deepEqual(Array.from(h.seen.guardEvents),['clear']);
    assert.equal(h.seen.guardActive,false);
  } finally {await h.dispose();}
});

test('clicking a server explicitly selects manual mode and switches to that server',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    const state=await h.handlers['settings:update'](null,{selectedServerId:'c'});
    assert.equal(state.connectionStrategy,'manual');assert.equal(state.selectedServerId,'c');
    assert.equal(state.status,'connected');assert.deepEqual(h.seen.switches,['c']);
    assert.equal(h.seen.tunStarts,1);assert.equal(h.seen.verified,2);
    const trace = h.seen.logs.map(line => /^\[Смена сервера (\d+), вручную, \+(\d+) мс\] (.*)/.exec(line)).filter(Boolean);
    assert.deepEqual(new Set(trace.map(entry => entry[1])).size, 1);
    const stages = trace.map(entry => entry[3].split(' | ')[0]);
    assert.deepEqual(stages, [
      'Сервер выбран',
      'Начало шага WFP', 'Шаг WFP завершён', 'Запрос к селектору', 'Селектор подтвердил смену',
      'Новый выход ответил на защищённую проверку', 'Горячее переключение завершено'
    ]);
    assert.ok(trace.every((entry, index) => !index || Number(entry[2]) >= Number(trace[index - 1][2])));
    assert.ok(trace.at(-1)[3].includes(`TUN=${h.seen.tunNames[0]}`));
  } finally {await h.dispose();}
});

test('switching a prepared server keeps the WFP rules for the running TUN', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  h.seen.guardCommands = [];
  h.context.runTunnelTest(`
    state.killSwitch = 'session';
    networkGuard = createGuard('guard', async (_exe, args) => {
      seen.guardCommands.push(args[0]);
      return { stdout: 'active' };
    });
  `);
  await h.context.start();
  const guardStart = h.seen.guardCommands.length;
  const result = await h.handlers['settings:update'](null, { selectedServerId: 'c' });
  assert.equal(result.status, 'connected');
  assert.deepEqual(h.seen.switches, ['c']);
  assert.equal(h.seen.tunStarts, 1);
  assert.deepEqual(h.seen.guardCommands.slice(guardStart), ['status']);
  assert.ok(h.seen.logs.some(line => line.includes('Фильтры WFP сохранены')));
});

test('manual selection attempts a prepared server despite a failed ping', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  await h.context.start();
  h.seen.reserveResult = { status: 'timeout', ms: null, kind: 'tunnel' };
  h.seen.probes.length = 0;
  const checks = h.seen.reserveChecks;
  const state = await h.handlers['settings:update'](null, { selectedServerId: 'c' });

  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'c');
  assert.equal(state.connectionStrategy, 'manual');
  assert.deepEqual(h.seen.switches, ['c']);
  assert.deepEqual(h.seen.probes, []);
  assert.equal(h.seen.reserveChecks, checks);
  assert.equal(h.seen.tunStarts, 1);
});

test('automatic failover starts immediately and pauses only after a streak of fast failed replacements', async t => {
  const h = await harness({ hysteria: true });
  t.after(() => h.dispose());
  h.context.runTunnelTest("profiles.push(...['d', 'e', 'f', 'g'].map(id => ({ ...profiles[0], id, name: id })))");
  await h.context.start();
  h.seen.healthMonotonicMs = 0;
  h.seen.reserveAttemptDurations = [100, 100, 100, 1200];
  h.context.runTunnelTest(`
    activePool = undefined;
    waitForVerifiedTunnel = async () => {
      seen.healthMonotonicMs += seen.reserveAttemptDurations.shift();
      throw new Error('temporary timeout');
    };
  `);
  const timers = [];
  h.context.setTimeout = (run, ms, ...args) => {
    if (ms !== 0 && ms !== 1000) return setTimeout(run, ms, ...args);
    const timer = { run, ms, cancelled: false };
    timers.push(timer);
    return timer;
  };
  h.context.clearTimeout = timer => {
    if (timers.includes(timer)) timer.cancelled = true;
    else clearTimeout(timer);
  };
  const tried = new Set([h.context.snapshot().selected]);
  h.context.runTunnelTest("scheduleFailover('server offline')");

  for (const [index, expectedDelay] of [0, 0, 0, 1000].entries()) {
    assert.equal(timers[index].ms, expectedDelay);
    await timers[index].run();
    assert.equal(h.context.snapshot().status, 'reconnecting');
    const selected = h.context.snapshot().selected;
    assert.ok(!tried.has(selected));
    tried.add(selected);
  }
  assert.equal(timers[4].ms, 0);
  h.context.setTimeout = setTimeout;
  await h.context.disconnect();
  assert.equal(timers[4].cancelled, true);
});

test('manual selection supersedes pending automatic recovery without restarting a prepared TUN', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  await h.context.start();
  h.context.runTunnelTest("scheduleFailover('temporary timeout')");
  assert.equal(h.context.snapshot().status, 'reconnecting');

  const state = await h.handlers['settings:update'](null, { selectedServerId: 'c' });

  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'c');
  assert.equal(state.connectionStrategy, 'manual');
  assert.equal(h.context.runTunnelTest('autoReconnectTimer'), undefined);
  assert.deepEqual(h.seen.switches, ['c']);
  assert.equal(h.seen.tunStarts, 1);
});

test('manual selection checks an unprepared XHTTP server independently before replacing a live tunnel', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  h.context.runTunnelTest("profiles.find(profile => profile.id === 'c').transport = 'xhttp'");
  await h.context.start();
  h.seen.probes.length = 0;
  const starts = h.seen.tunStarts;
  const state = await h.handlers['settings:update'](null, { selectedServerId: 'c' });

  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'c');
  assert.deepEqual(h.seen.probes, ['c']);
  assert.equal(h.seen.probeInterface, 'Ethernet');
  assert.deepEqual(h.seen.switches, []);
  assert.ok(h.seen.tunStarts > starts);
});

test('disconnecting during manual switching cancels the attempt without reviving the tunnel', async t => {
  const h = await harness({ switchDelay: 1000 });
  t.after(() => h.dispose());
  await h.context.start();
  const selecting = h.handlers['settings:update'](null, { selectedServerId: 'c' });
  while (!h.seen.switches.length) await delay(1);
  await h.context.disconnect();
  await selecting;

  assert.equal(h.context.snapshot().status, 'disconnected');
  assert.equal(h.context.snapshot().selected, 'c');
  assert.equal(h.context.snapshot().error, '');
});

test('a failed manual switch returns to a verified previous server without restarting the TUN', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  fakeGuard(h);
  await h.context.start();
  h.context.runTunnelTest("waitForVerifiedTunnel = async () => { throw new Error('temporary timeout'); }");
  const state = await h.handlers['settings:update'](null, { selectedServerId: 'c' });

  assert.deepEqual(h.seen.switches, ['c', 'b']);
  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'b');
  assert.match(state.warning, /Предыдущий VPN восстановлен/);
  assert.equal(h.context.snapshot().running, true);
  assert.equal(h.seen.tunStarts, 1);
  assert.equal(h.seen.guardActive, true);
});

test('a manual switch from reconnecting reports failure if neither server works', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  fakeGuard(h);
  await h.context.start();
  h.context.runTunnelTest("state.status = 'reconnecting'; awaitingServerRecovery = true");
  h.seen.healthStatus = 'timeout';
  h.context.runTunnelTest("waitForVerifiedTunnel = async () => { throw new Error('temporary timeout'); }");
  const state = await h.handlers['settings:update'](null, { selectedServerId: 'c' });

  assert.deepEqual(h.seen.switches, ['c', 'b']);
  assert.equal(state.status, 'disconnected');
  assert.equal(state.selectedServerId, 'c');
  assert.match(state.error, /VPN отключён/);
  assert.equal(h.context.snapshot().running, false);
  assert.equal(h.seen.guardActive, false);
  assert.equal(h.seen.guardEvents.at(-1), 'clear');
});

test('an unsuccessful independent attempt keeps the healthy previous tunnel unchanged', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  h.context.runTunnelTest("profiles.find(profile => profile.id === 'c').transport = 'xhttp'");
  await h.context.start();
  h.seen.probes.length = 0;
  h.seen.unreachableServer = 'c';
  const starts = h.seen.tunStarts;
  const state = await h.handlers['settings:update'](null, { selectedServerId: 'c' });

  assert.deepEqual(h.seen.probes, ['c']);
  assert.deepEqual(h.seen.switches, []);
  assert.equal(h.seen.tunStarts, starts);
  assert.equal(state.status, 'connected');
  assert.equal(state.selectedServerId, 'b');
  assert.match(state.warning, /VPN работает через предыдущий сервер/);
});

test('a failed fresh manual connection leaves permanent protection armed without retrying', async t => {
  const h = await harness({ strategy: 'manual', verifyError: new Error('temporary timeout') });
  t.after(() => h.dispose());
  fakeGuard(h, 'always');
  await h.context.runTunnelTest('startManualConnection()');

  assert.equal(h.context.snapshot().status, 'disconnected');
  assert.equal(h.context.snapshot().selected, 'a');
  assert.match(h.context.snapshot().error, /VPN отключён/);
  assert.equal(h.context.snapshot().recovery, false);
  assert.equal(h.context.snapshot().running, false);
  assert.deepEqual(h.seen.probes, []);
  assert.equal(h.seen.tunStarts, 1);
  assert.equal(h.seen.guardActive, true);
  assert.equal(h.seen.guardEvents.at(-1), '-');
});

test('failed control API falls back to verified cold connection',async()=>{
  const h=await harness({switchError:Error('API unavailable')});
  fakeGuard(h);
  try {
    await h.context.start();
    await h.handlers['settings:update'](null,{selectedServerId:'c'});
    const profile = createHash('sha256').update('c').digest('hex').slice(0, 12);
    assert.ok(h.seen.logs.some(line => line.includes('выбор выхода в ядре')
      && line.includes(`${profile}, транспорт tcp`)));
    assert.ok(h.seen.logs.every(line => !line.includes('API unavailable')));
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.seen.tunStarts,2);assert.deepEqual(h.seen.switches,['c']);
    const trace = h.seen.logs.filter(line => line.startsWith('[Смена сервера '));
    assert.ok(trace.some(line => line.includes('Горячая проверка не пройдена')));
    assert.ok(trace.some(line => line.includes('Начато полное переподключение')));
    assert.ok(trace.some(line => line.includes(`Шаг WFP для нового TUN завершён | TUN=${h.seen.tunNames[1]}`)));
    assert.ok(trace.at(-1).includes(`Полное переподключение завершено | TUN=${h.seen.tunNames[1]}`));
  }finally{await h.dispose();}
});

test('XHTTP group switches verified servers while keeping both Xray and TUN processes',async()=>{
  const h=await harness({xhttp:true});
  try {
    await h.context.start();
    assert.equal(h.context.snapshot().status,'connected');assert.equal(h.seen.tunStarts,2);
    await h.handlers['settings:update'](null,{selectedServerId:'c'});
    assert.equal(h.context.snapshot().status,'connected');assert.deepEqual(h.seen.switches,['c']);
    assert.equal(h.seen.tunStarts,2);
  }finally{await h.dispose();}
});

test('reserve check uses existing core, preserves active server and does not write preferences',async()=>{
  const h=await harness();
  try {
    await h.context.start();const saves=h.seen.saves;
    await h.context.runTunnelTest('checkPreparedReserve()');
    assert.equal(h.seen.reserveChecks,1);assert.equal(h.seen.tunStarts,1);assert.equal(h.seen.saves,saves);
    assert.equal(h.context.snapshot().selected,'b');assert.equal(h.seen.switches.length,0);
    assert.equal(h.context.runTunnelTest("activePool.checks.get('c').status"),'ok');
  }finally{await h.dispose();}
});

test('a stopped standby Xray does not tear down a healthy native connection',async()=>{
  const h=await harness({xhttp:true});
  try {
    h.context.runTunnelTest("profiles.find(p=>p.id==='c').transport='tcp'");
    await h.context.start();
    await h.handlers['settings:update'](null,{selectedServerId:'c'});
    h.context.runTunnelTest("xrayProcess.exitCode=0;xrayProcess.emit('exit',0)");
    assert.equal(h.context.snapshot().status,'connected');assert.equal(h.context.snapshot().running,true);
    assert.equal(h.seen.tunStarts,2);
    assert.equal(h.context.runTunnelTest("activePool.members.has('b')"),false);
  }finally{await h.dispose();}
});

test('manual stop cancels a pending reserve check without late state updates',async()=>{
  const h=await harness({reserveDelay:1000});
  try {
    await h.context.start();const pending=h.context.runTunnelTest('checkPreparedReserve()');
    while(!h.seen.reserveChecks)await delay(1);
    await h.context.stop();await pending;
    assert.equal(h.context.snapshot().status,'disconnected');assert.equal(h.seen.tunStarts,1);
  }finally{await h.dispose();}
});

test('routing changes rebuild TUN instead of reusing a stale group',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.handlers['settings:update'](null,{russianSitesViaVpn:false});
    assert.equal(h.seen.tunStarts,2);assert.deepEqual(h.seen.switches,[]);
    assert.equal(h.seen.tunNames.length,2);assert.notEqual(h.seen.tunNames[0],h.seen.tunNames[1]);
    assert.ok(h.seen.tunNames.every(name=>/^temple-tun-[0-9a-f]{12}$/.test(name)));
  }finally{await h.dispose();}
});

test('DNS and domain settings rebuild the running tunnel and reject invalid edits before saving',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.handlers['settings:update'](null,{dnsPreset:'cloudflare',customRouting:{proxy:'example.com'}});
    assert.equal(h.seen.tunStarts,2);assert.equal(h.seen.switches.length,0);
    const saves=h.seen.saves;
    await assert.rejects(h.handlers['settings:update'](null,{dnsPreset:'google',customRouting:{proxy:'https://invalid.example'}}));
    assert.equal(h.seen.saves,saves);assert.equal(h.seen.tunStarts,2);
    assert.equal(h.context.runTunnelTest('state.dnsPreset'),'cloudflare');
  }finally{await h.dispose();}
});

test('offline connection waits without probing or penalizing servers; manual stop cancels it',async()=>{
  const h=await harness();
  try {
    h.seen.online=false;
    await h.context.start();
    assert.equal(h.context.snapshot().status,'reconnecting');
    assert.equal(h.seen.probes.length,0);
    await h.context.stop();h.seen.online=true;
    await h.context.runTunnelTest('pollNetwork()');
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.seen.tunStarts,0);
  }finally{await h.dispose();}
});

test('sleep cancels active TUN and wake restores a verified connection',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('networkSuspended=true; pauseForNetwork()');
    assert.equal(h.context.snapshot().status,'reconnecting');
    assert.equal(h.context.snapshot().history.history.b.failures,0);
    await h.context.runTunnelTest('networkSuspended=false; pollNetwork()');
    await h.context.runTunnelTest('networkStableAt=0; pollNetwork()');
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.context.snapshot().selected,'b');
  }finally{await h.dispose();}
});
test('network change records the reconnect cause before stopping the tunnel',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest("pauseForNetwork('interfaces')");
    assert.equal(h.context.snapshot().status,'reconnecting');
    assert.ok(h.seen.logs.some(message=>message.includes('смена сетевых интерфейсов')));
    assert.ok(h.seen.logs.some(message=>message.includes('Туннель остановлен')));
  }finally{await h.dispose();}
});

test('adding and removing another VPN adapter preserves the same healthy TUN process',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork();globalThis.originalCore=coreProcess');
    const initialStarts=h.seen.tunStarts;
    h.seen.interfaces['Kerio Virtual Network']=[{family:'IPv4',internal:false,address:'198.51.100.10',mac:'02:00:00:00:00:02'}];
    await h.context.runTunnelTest('pollNetwork()');
    assert.equal(h.seen.healthChecks,0);
    assert.equal(h.context.runTunnelTest('coreProcess===originalCore'),true);
    await h.context.runTunnelTest('networkStableAt=Date.now()-2001;pollNetwork()');
    delete h.seen.interfaces['Kerio Virtual Network'];
    await h.context.runTunnelTest('pollNetwork();networkStableAt=Date.now()-2001;pollNetwork()');
    assert.equal(h.seen.healthChecks,2);
    assert.equal(h.seen.tunStarts,initialStarts);
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.context.runTunnelTest('coreProcess===originalCore'),true);
    assert.equal(h.context.runTunnelTest('networkReconnect'),false);
    assert.ok(h.seen.logs.some(message=>message.includes('действующий туннель сохранён')));
    assert.equal(h.seen.logs.some(message=>message.includes('Туннель остановлен')),false);
  }finally{await h.dispose();}
});

test('a physical network address change retains a tunnel that still passes the protected check',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork();globalThis.originalCore=coreProcess');
    h.seen.interfaces.Ethernet[0].address='192.0.2.11';
    await h.context.runTunnelTest('pollNetwork();networkStableAt=Date.now()-2001;pollNetwork()');
    assert.equal(h.seen.healthChecks,1);
    assert.equal(h.seen.tunStarts,1);
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.context.runTunnelTest('coreProcess===originalCore'),true);
  }finally{await h.dispose();}
});

test('network changes during startup do not abort the final connection verification',async()=>{
  const h=await harness({hysteria:true,strategy:'manual',verifyDelay:60});
  try {
    await h.context.runTunnelTest('pollNetwork()');
    const pending=h.context.start();
    for(let attempt=0;attempt<30 && !h.seen.verified;attempt++)await delay(5);
    assert.equal(h.seen.verified,1);
    h.seen.interfaces['Kerio Virtual Network']=[{family:'IPv4',internal:false,address:'198.51.100.10'}];
    await h.context.runTunnelTest('pollNetwork()');
    await pending;
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.seen.tunStarts,1);
    assert.equal(h.seen.healthChecks,0);
    assert.equal(h.context.runTunnelTest('networkReconnect'),false);
  }finally{await h.dispose();}
});

test('a brief outage after another VPN starts is confirmed before any TUN is stopped',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork();globalThis.originalCore=coreProcess');
    h.seen.interfaces['Kerio Virtual Network']=[{family:'IPv4',internal:false,address:'198.51.100.10'}];
    h.seen.healthResults=['timeout','ok'];
    await h.context.runTunnelTest('pollNetwork();networkStableAt=Date.now()-2001;pollNetwork()');
    assert.equal(h.seen.healthChecks,2);
    assert.equal(h.seen.tunStarts,1);
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.context.runTunnelTest('coreProcess===originalCore'),true);
    assert.equal(h.seen.logs.some(message=>message.includes('Туннель остановлен')),false);
  }finally{await h.dispose();}
});

test('a confirmed failure on a settled changed network pauses and restores a verified tunnel',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork()');
    h.seen.now=Date.now();
    h.context.runTunnelTest('Date.now=()=>seen.now');
    h.seen.interfaces.Ethernet[0].address='192.0.2.11';
    h.seen.healthResults=['timeout','timeout'];
    h.seen.healthClockAdvances=[0,10001];
    await h.context.runTunnelTest('pollNetwork();networkStableAt=Date.now()-2001;pollNetwork()');
    assert.equal(h.context.snapshot().status,'reconnecting');
    assert.equal(h.context.snapshot().running,false);
    assert.equal(h.seen.healthChecks,2);
    assert.equal(h.context.runTunnelTest('networkReconnect'),true);
    assert.ok(h.seen.logs.some(message=>message.includes('недоступен в течение 10 секунд')));
    await h.context.runTunnelTest('pollNetwork()');
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.seen.tunStarts,2);
    assert.equal(h.seen.verified,2);
  }finally{await h.dispose();}
});

test('overlapping polls reuse the network check and manual disconnect invalidates its result',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork()');
    h.seen.interfaces['Kerio Virtual Network']=[{family:'IPv4',internal:false,address:'198.51.100.10'}];
    await h.context.runTunnelTest('pollNetwork()');
    h.seen.healthDelay=60;
    h.seen.healthStatus='timeout';
    const pending=h.context.runTunnelTest('networkStableAt=Date.now()-2001;pollNetwork()');
    await delay(5);
    await h.context.runTunnelTest('pollNetwork()');
    assert.equal(h.seen.healthChecks,1);
    await h.context.disconnect();
    await pending;
    h.seen.healthStatus='ok';
    await h.context.runTunnelTest('pollNetwork()');
    assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.context.snapshot().running,false);
    assert.equal(h.seen.tunStarts,1);
    assert.equal(h.context.runTunnelTest('networkReconnect'),false);
    assert.equal(h.context.runTunnelTest('healthCheckInFlight'),false);
  }finally{await h.dispose();}
});

test('a newer adapter change invalidates a failed check of the previous network',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork();globalThis.originalCore=coreProcess');
    h.seen.interfaces['Kerio Virtual Network']=[{family:'IPv4',internal:false,address:'198.51.100.10'}];
    await h.context.runTunnelTest('pollNetwork()');
    h.seen.healthDelay=60;
    h.seen.healthStatus='timeout';
    const pending=h.context.runTunnelTest('networkStableAt=Date.now()-2001;pollNetwork()');
    await delay(5);
    delete h.seen.interfaces['Kerio Virtual Network'];
    await h.context.runTunnelTest('pollNetwork()');
    await pending;
    h.seen.healthStatus='ok';
    await h.context.runTunnelTest('networkStableAt=Date.now()-2001;pollNetwork()');
    assert.equal(h.seen.healthChecks,2);
    assert.equal(h.seen.tunStarts,1);
    assert.equal(h.context.snapshot().status,'connected');
    assert.equal(h.context.runTunnelTest('coreProcess===originalCore'),true);
    assert.equal(h.seen.logs.some(message=>message.includes('Туннель остановлен')),false);
  }finally{await h.dispose();}
});

test('an offline signal still pauses immediately even when an adapter recheck is pending',async()=>{
  const h=await harness();
  try {
    await h.context.start();
    await h.context.runTunnelTest('pollNetwork()');
    h.seen.interfaces.Ethernet[0].address='192.0.2.11';
    h.seen.online=false;
    await h.context.runTunnelTest('pollNetwork()');
    assert.equal(h.context.snapshot().status,'reconnecting');
    assert.equal(h.context.snapshot().running,false);
    assert.equal(h.seen.healthChecks,0);
    assert.ok(h.seen.logs.some(message=>message.includes('Windows сообщает об отсутствии сети')));
  }finally{await h.dispose();}
});

test('an entire unreachable batch does not quarantine every server',async()=>{
  const h=await harness({allOffline:true});
  try {
    await h.context.start();
    assert.equal(Object.keys(h.context.snapshot().history.history).length,0);
    assert.equal(h.seen.tunStarts,0);
  }finally{await h.dispose();}
});

test('immediate stop after start cannot be overtaken by asynchronous preflight',async()=>{
  const h=await harness();
  try {
    const pending=h.context.start();await h.context.stop();await pending;
    assert.equal(h.seen.tunStarts,0);assert.equal(h.context.snapshot().status,'disconnected');
  }finally{await h.dispose();}
});

test('stop during an outstanding hot switch cancels it without restarting TUN',async()=>{
  const h=await harness({switchDelay:1000});
  try {
    await h.context.start();
    h.context.runTunnelTest("state.selectedServerId='c'");
    const pending=h.context.start();
    while(!h.seen.switches.length)await delay(1);
    await h.context.stop();await pending;
    assert.equal(h.seen.tunStarts,1);assert.equal(h.context.snapshot().status,'disconnected');
    assert.equal(h.context.snapshot().running,false);
  }finally{await h.dispose();}
});

test('hot switch logs the target and failed probes before reporting verified recovery', async t => {
  const h = await harness();
  t.after(() => h.dispose());
  h.context.runTunnelTest("profiles.find(profile => profile.id === 'c').transport = 'ws'");
  await h.context.start();
  h.seen.logs.length = 0;
  h.seen.healthResults = [
    { status: 'timeout', kind: 'tunnel' },
    { status: 'error', kind: 'dns' },
    { status: 'ok', kind: 'tunnel', ms: 5 }
  ];
  h.context.runTunnelTest("state.selectedServerId = 'c'; waitForVerifiedTunnel = verifyTunnel");
  await h.context.start();

  const profile = createHash('sha256').update('c').digest('hex').slice(0, 12);
  const target = `${profile}, транспорт ws`;
  assert.ok(h.seen.logs.some(line => line.includes(target) && line.includes('HTTPS, тайм-аут')));
  assert.ok(h.seen.logs.some(line => line.includes(target) && line.includes('DNS, ошибка')));
  assert.ok(h.seen.logs.some(line => line.includes(target) && line.includes('Сервер переключён без перезапуска TUN')));
  assert.equal(h.seen.tunStarts, 1);
  assert.equal(h.context.snapshot().status, 'connected');
});
