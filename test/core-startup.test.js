const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const {EventEmitter}=require('node:events');
const {connectionError,classifyConnectionError,connectionErrorMessages}=require('../src/connection-errors');
const {coreDiagnostic,isLocalCoreFailure,readSingBoxConnection,CONNECTION_RESET_DIAGNOSTIC,CONNECTION_FAILURES,CONNECTION_ROUTE_LABELS}=require('../src/file-log');
const {createJournalActivity,formatJournalActivity}=require('../src/journal-activity');

test('an actual route reject is recorded once for TUN and exported without destination data', () => {
  const connections = new Map();
  const activity = createJournalActivity(() => 1800000);
  readSingBoxConnection(connections, 'INFO [12 0ms] inbound/tun[tun-in]: inbound packet connection from 192.0.2.1:78');
  readSingBoxConnection(connections, 'INFO [12 0ms] router: found process path: C:\\Users\\Private\\Browser.exe');
  assert.equal(readSingBoxConnection(connections, 'DEBUG [12 0ms] router: match[4] => sniff'), null);
  const reject = 'DEBUG [12 1ms] router: match[5] domain_suffix=private.example => reject';
  const event = readSingBoxConnection(connections, reject);
  activity.recordBlock(event.block);
  assert.equal(readSingBoxConnection(connections, reject), null);
  assert.equal(readSingBoxConnection(connections, 'DEBUG [34 0ms] router: match[4] => reject'), null);
  const snapshot = activity.snapshot();
  assert.deepEqual(snapshot.blocks, [{ at: 1800000, application: 'Browser.exe', protocol: 'udp',
    rule: 'site', ruleNumber: 6, label: 'Правило маршрутизации' }]);
  assert.equal(snapshot.total, 0);
  assert.match(formatJournalActivity(snapshot), /Browser\.exe\tUDP/);
  assert.doesNotMatch(formatJournalActivity(snapshot), /private\.example|192\.0\.2/);
});
const source=fs.readFileSync(require.resolve('../src/tunnel-controller'),'utf8');
function verificationFixture(status, freshAuth = false) {
 const child={exitCode:null,authErrorCount:4};
 const context=vm.createContext({Date,setTimeout,connectionError,connectionErrorMessages,
  xrayProcess:null,waitForLocalPort:async()=>{},host:{log:()=>{}},
  checkTunnelReadiness:async()=>{if(freshAuth)child.authErrorCount++;return {status,ms:12};}});
 vm.runInContext(source.slice(source.indexOf('async function waitForVerifiedTunnel('),source.indexOf('function waitForProcessExit(')),context);
 return ()=>context.waitForVerifiedTunnel(child,12345);
}
test('historical auth failures cannot reject a verified connection',async()=>{
 assert.equal((await verificationFixture('ok')()).status,'ok');
});
test('successful TLS proof wins over concurrent auth diagnostics',async()=>{
 assert.equal((await verificationFixture('ok',true)()).status,'ok');
});
test('fresh auth refusal during a failed verification retains its classification',async()=>{
 await assert.rejects(verificationFixture('error',true)(),{code:'AUTH_FAILED'});
});
function fixture(readyAt,abortedAt=Infinity){
 let now=0,slow=0;
 const context=vm.createContext({Date:class extends Date{static now(){return now;}},connectionError,connectionErrorMessages,
  setTimeout:(callback,ms)=>{now+=ms;queueMicrotask(callback);},
  net:{createConnection:()=>{const socket=new EventEmitter();socket.setTimeout=()=>{};socket.destroy=()=>{};
   queueMicrotask(()=>socket.emit(now>=readyAt?'connect':'error',Object.assign(Error('private.example token=secret'),{code:'ECONNREFUSED'})));return socket;}},
  child:{exitCode:null},signal:{get aborted(){return now>=abortedAt;}},onSlow:()=>slow++});
 vm.runInContext(source.slice(source.indexOf('async function waitForLocalPort('),source.indexOf('function validateCoreConfig(')),context);
 return {context,now:()=>now,slow:()=>slow};
}
test('slow Windows startup is allowed past five seconds and reports the local phase once',async()=>{
 const f=fixture(6600);await f.context.waitForLocalPort(f.context.child,12345,20000,'sing-box',f.context.signal,f.context.onSlow);
 assert.equal(f.now(),6600);assert.equal(f.slow(),1);
});
test('core startup timeout is a local failure, never a server/network failure',async()=>{
 const f=fixture(Infinity);
 f.context.child.startupLineCounts={stdout:2,stderr:1};
 f.context.child.startupLastDiagnostic='Windows задерживает открытие VPN-адаптера.';
 await assert.rejects(f.context.waitForLocalPort(f.context.child,12345,20000,'sing-box',f.context.signal),error=>{
  assert.equal(error.code,'CORE_READY_TIMEOUT');assert.equal(classifyConnectionError(error),'local');
  assert.match(error.diagnostic,/порт отклоняет соединение/);
  assert.match(error.diagnostic,/stdout 2, stderr 1/);
  assert.match(error.diagnostic,/задерживает открытие VPN-адаптера/);
  assert.doesNotMatch(error.diagnostic,/private\.example|secret|12345/);
  return true;
 });
});
test('silent core timeout reports missing diagnostic evidence',async()=>{
 const f=fixture(Infinity);
 await assert.rejects(f.context.waitForLocalPort(f.context.child,12345,8000,'sing-box',f.context.signal),error=>{
  assert.match(error.diagnostic,/stdout 0, stderr 0/);
  assert.match(error.diagnostic,/распознанных сообщений от ядра нет/);
  return true;
 });
});
test('manual cancellation stops a delayed Windows startup',async()=>{
 const f=fixture(Infinity,400);
 await assert.rejects(f.context.waitForLocalPort(f.context.child,12345,20000,'sing-box',f.context.signal),{code:'ABORT_ERR'});
 assert.equal(f.now(),400);
});
test('journal identifies the Wintun collision without retaining raw core output',()=>{
 assert.match(coreDiagnostic('configure tun interface: (create adapter: Cannot create a file when that file already exists. | open existing adapter: Element not found.)'),/конфликт/);
 assert.match(coreDiagnostic('open interface take too much time to finish!'),/задерживает/);
});

test('network permission errors cannot poison a running TUN or combine across log lines',()=>{
 const context=vm.createContext({Date,coreDiagnostic,isLocalCoreFailure,host:{log:()=>{}}});
 vm.runInContext(source.slice(source.indexOf('function readDiagnosticCoreLog('),source.indexOf('function chooseTunAddress(')),context);
 const child={};
 context.readDiagnosticCoreLog(child,'sing-box',Buffer.from('INFO Wintun initialized\nERROR outbound: dial tcp: operation not permitted\n'));
 assert.equal(child.localFailure,undefined);
 context.readDiagnosticCoreLog(child,'sing-box',Buffer.from('ERROR inbound/tun[tun-in]: packet write: access is denied\n'));
 assert.equal(child.localFailure,undefined);
 context.readDiagnosticCoreLog(child,'sing-box',Buffer.from('FATAL start service: initialize tun: access is denied\n'));
 assert.equal(child.localFailure,true);
 assert.equal(isLocalCoreFailure('configure tun interface: create adapter: Cannot create a file when that file already exists.'),true);
});

test('DNS transport startup errors are local configuration failures with their safe reason',async()=>{
 const context=vm.createContext({Date,coreDiagnostic,isLocalCoreFailure,host:{log:()=>{}}});
 vm.runInContext(source.slice(source.indexOf('function readDiagnosticCoreLog('),source.indexOf('function chooseTunAddress(')),context);
 const child={};
 context.readDiagnosticCoreLog(child,'sing-box','FATAL start service: start dns/udp[dns-direct]: detour to an empty direct outbound makes no sense','stderr');
 assert.equal(child.localFailure,undefined);
 assert.match(child.configFailureMessage,/Ошибка конфигурации DNS:/);
 const f=fixture(Infinity);f.context.child.configFailureMessage=child.configFailureMessage;
 await assert.rejects(f.context.waitForLocalPort(f.context.child,12345,20000,'sing-box',f.context.signal),error=>error.code==='LOCAL_CONFIG');
});
test('core output tracking stores only counts and fixed diagnostic categories',()=>{
 const logs=[];
 const context=vm.createContext({Date,coreDiagnostic,isLocalCoreFailure,host:{log:message=>logs.push(message)}});
 vm.runInContext(source.slice(source.indexOf('function readDiagnosticCoreLog('),source.indexOf('function chooseTunAddress(')),context);
 const child={};
 context.readDiagnosticCoreLog(child,'sing-box','ERROR open interface take too much time to finish! private.example token=secret','stderr');
 assert.equal(child.startupLineCounts.stderr,1);
 assert.equal(child.startupLineCounts.stdout,0);
 assert.match(child.startupLastDiagnostic,/Windows задерживает/);
 assert.doesNotMatch(JSON.stringify(child.startupLastDiagnostic)+logs.join(' '),/private\.example|secret/);
});

test('sing-box resets use the matching application and outbound without disclosing endpoints', () => {
  const logs = [];
  const journalActivity = createJournalActivity();
  const context = vm.createContext({
    Date, coreDiagnostic, isLocalCoreFailure, readSingBoxConnection, CONNECTION_RESET_DIAGNOSTIC, CONNECTION_FAILURES, CONNECTION_ROUTE_LABELS,
    host: { journalActivity, log: message => logs.push(message) }
  });
  vm.runInContext(source.slice(source.indexOf('function readDiagnosticCoreLog('), source.indexOf('function chooseTunAddress(')), context);
  const child = { singBoxConnections: new Map() };
  const emit = (head, body) => context.readDiagnosticCoreLog(child, 'sing-box', head + body, 'stderr');
  const reset = 'connection: connection download closed: read tcp 192.0.2.10:12->[2001:db8::1]:443: connection reset by peer';
  emit('+0300 2026-11-21 20:53:34 \x1b[36mINFO\x1b[0m [\x1b[38;5;199m123\x1b[0m 2ms] ',
    'router: found process path: C:\\Users\\Private\\Браузер.exe, user: Private');
  emit('INFO [456 2ms] ', 'router: found process path: C:\\Apps\\Chat App.exe');
  emit('INFO [123 3ms] ', 'outbound/direct[direct]: outbound connection to wsarecv.example:443');
  emit('INFO [456 3ms] ', 'outbound/socks[node-0123456789abcdef01234567]: outbound connection to hidden.example:443');
  assert.deepEqual(logs, []);

  emit('ERROR [456 4ms] ', reset);
  emit('ERROR [789 4ms] ', reset);
  emit('ERROR [123 4ms] ', reset);
  emit('ERROR [123 4ms] ', reset);
  emit('INFO [123 0ms] ', 'inbound/tun[tun-in]: inbound connection from 192.0.2.10:12');
  emit('INFO [123 1ms] ', 'router: found process path: C:\\Apps\\sensitive.example.exe');
  emit('ERROR [123 2ms] ', 'connection: open connection to hidden.example:443 using outbound/selector[proxy]: connection reset');

  assert.equal(logs.length, 4);
  assert.match(logs[0], /\[sing-box, stderr, ERROR\].*Приложение: Chat App\.exe\. Маршрут: через VPN\./);
  assert.match(logs[1], /Приложение: не определено\. Маршрут: не определён\./);
  assert.match(logs[2], /Приложение: Браузер\.exe\. Маршрут: напрямую\./);
  assert.match(logs[3], /Приложение: не определено\. Маршрут: через VPN\./);
  const stored = JSON.stringify([logs, [...child.singBoxConnections.values()]]);
  assert.doesNotMatch(stored, /Private|\.example|192\.0\.2\.10|2001:db8|0123456789abcdef/);
  emit('ERROR [123 3ms] ', reset);
  emit('ERROR [123 4ms] ', 'connection: connection refused');
  emit('ERROR [123 5ms] ', 'connection: dial timed out');
  assert.deepEqual(journalActivity.snapshot().rows, [{ application: '', direct: 0, vpn: 1, unknown: 0, total: 1 }]);

  emit('INFO [123 0ms] ', 'inbound/tun[tun-in]: inbound connection from 192.0.2.10:13');
  emit('INFO [123 1ms] ', 'router: found process path: C:\\Apps\\Browser.exe');
  emit('INFO [123 2ms] ', 'outbound/direct[direct]: outbound connection to hidden.example:443');
  emit('ERROR [123 3ms] ', reset);
  emit('INFO [124 0ms] ', 'inbound/mixed[health-in]: inbound connection from 192.0.2.10:14');
  emit('ERROR [124 3ms] ', reset);
  assert.equal(journalActivity.snapshot().total, 2);
  assert.equal(journalActivity.snapshot().rows.find(row => row.application === 'Browser.exe').direct, 1);
  assert.doesNotMatch(JSON.stringify(journalActivity.snapshot()), /Private|\.example|192\.0\.2\.10|2001:db8|0123456789abcdef/);
  assert.doesNotMatch(formatJournalActivity(journalActivity.snapshot()), /Private|\.example|192\.0\.2\.10|2001:db8|0123456789abcdef/);
});
