const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { closeOldOutboundConnections, preparePool, selectOutbound, poolKey } = require('../src/tunnel-pool');
const { configureClashApi, readTraffic } = require('../src/session-telemetry');
const { buildConfig } = require('../src/singbox');
const { reserveLoopbackPort } = require('../src/loopback-port');
const profile = id => ({id,transport:'tcp',security:'none',host:'127.0.0.1',port:443,
  uuid:'550e8400-e29b-41d4-a716-446655440000'});
async function port() {
  const server = net.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const value=server.address().port;await new Promise(resolve=>server.close(resolve));return value;
}
async function healthPort() {
  return reserveLoopbackPort({ udp: true });
}
function get(pool, token=pool.secret) {
  return new Promise((resolve,reject)=>{
    http.get({host:'127.0.0.1',port:pool.port,path:'/proxies/proxy',headers:{Authorization:`Bearer ${token}`}},res=>{
      let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({code:res.statusCode,body:JSON.parse(body)}));
    }).on('error',reject);
  });
}
async function openConnect(proxyPort, targetPort) {
  const socket = net.createConnection({ host: '127.0.0.1', port: proxyPort });
  let response = '';
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(2000) });
    socket.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    const deadline = AbortSignal.timeout(2000);
    while (!response.includes('\r\n\r\n')) {
      const [chunk] = await once(socket, 'data', { signal: deadline });
      response += chunk;
    }
    assert.match(response, /^HTTP\/1\.[01] 200\b/);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
async function echoRoundTrip(socket, payload) {
  const reply = once(socket, 'data', { signal: AbortSignal.timeout(2000) });
  socket.write(payload);
  assert.equal(String((await reply)[0]), payload);
}
test('group is bounded, secret is fresh, and XHTTP falls back to its bridge',()=>{
  const candidates=Array.from({length:9},(_,i)=>profile(String(i)));
  const config={};const api=configureClashApi(config,12345);
  const pool=preparePool(config,candidates[0],candidates,api);
  assert.equal(pool.members.size,5);assert.equal(config.experimental.clash_api.external_controller,'127.0.0.1:12345');
  assert.notEqual(pool.secret,configureClashApi({},12345).secret);
  assert.equal(preparePool({}, {...candidates[0],transport:'xhttp'},candidates,api),null);
  assert.notEqual(poolKey({mode:'full'},candidates),poolKey({mode:'selected'},candidates));
});
for (const pooled of [false, true]) test(pooled
  ? 'real sing-box switches native outbounds without restarting and preserves traffic counters'
  : 'real sing-box reports traffic counters for a single outbound without a selector', async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'temple-pool-test-'));
  let child;
  try {
    const apiPort=await port(),health=await healthPort();
    const directPort = pooled ? await port() : null;
    const a=profile('a'), b=profile('b');a.port=await port();b.port=await port();
    const config=buildConfig({server:a,applications:[],mode:'full',healthPort:health});
    const api=configureClashApi(config,apiPort);
    const pool=preparePool(config,a,pooled?[b]:[],api);
    config.inbounds=config.inbounds.filter(item=>item.type!=='tun');
    if (pooled) {
      config.inbounds.push({ type: 'mixed', tag: 'direct-test', listen: '127.0.0.1', listen_port: directPort });
      config.route.rules.unshift({ inbound: 'direct-test', action: 'route', outbound: 'direct' });
    }
    // Local VLESS peers exercise the actual data path without touching the system TUN or Internet.
    for(const server of [a,b]) {
      config.inbounds.push({type:'vless',tag:server.id,listen:'127.0.0.1',listen_port:server.port,users:[{uuid:server.uuid}]});
      config.route.rules.unshift({inbound:server.id,action:'route',outbound:'direct'});
    }
    const file=path.join(dir,'config.json');await fs.writeFile(file,JSON.stringify(config));
    child=spawn(path.join(__dirname,'../vendor/sing-box/sing-box.exe'),['run','-c',file],{windowsHide:true,stdio:'pipe'});
    let diagnostic='';child.stderr.on('data',chunk=>diagnostic+=chunk);
    child.on('error',()=>{});
    let ready=false;
    for(let i=0;i<100;i++) {
      try { await readTraffic(api); ready=true; break; } catch {}
      if(child.exitCode!==null)break;await delay(20);
    }
    assert.ok(ready,diagnostic);
    await assert.rejects(readTraffic({...api, secret:'wrong-secret'}), /rejected/);
    assert.deepEqual(await readTraffic(api), { uploadTotal:0, downloadTotal:0 });
    const echo=net.createServer(socket=>socket.pipe(socket));echo.listen(0,'127.0.0.1');await once(echo,'listening');
    try {
      for(const [index, server] of (pool ? [b,a] : [a]).entries()) {
        if (pool) {
          await selectOutbound(pool,server.id);
          assert.equal((await get(pool)).body.now,pool.members.get(server.id));
        }
        await new Promise((resolve,reject)=>{
          const socket=net.createConnection({host:'127.0.0.1',port:health});
          const timer=setTimeout(()=>socket.destroy(Error('Proxy data timeout')),2000);
          let received='',sent=false;
          socket.on('connect',()=>socket.write(`CONNECT 127.0.0.1:${echo.address().port} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
          socket.on('data',chunk=>{
            received+=chunk;
            if(!sent&&received.includes('\r\n\r\n')){assert.match(received,/200/);sent=true;received='';socket.write('verified-payload');}
            else if(sent&&received.includes('verified-payload')){socket.destroy();resolve();}
          });
          socket.on('error',reject);socket.on('close',()=>clearTimeout(timer));
        });
        const totals = await readTraffic(api);
        assert.ok(totals.uploadTotal >= 16 * (index + 1));
        assert.ok(totals.downloadTotal >= 16 * (index + 1));
        assert.equal(child.exitCode,null);
      }
      if (pool) {
        const held = [];
        try {
          const viaVpn = await openConnect(health, echo.address().port);
          held.push(viaVpn);
          const viaDirect = await openConnect(directPort, echo.address().port);
          held.push(viaDirect);
          await echoRoundTrip(viaVpn, 'old-vpn-socket');
          await echoRoundTrip(viaDirect, 'old-direct-socket');
          const vpnClosed = once(viaVpn, 'close', { signal: AbortSignal.timeout(2000) });
          viaVpn.resume();
          await selectOutbound(pool, b.id);
          const newVpn = await openConnect(health, echo.address().port);
          held.push(newVpn);
          await echoRoundTrip(newVpn, 'new-vpn-before-cleanup');
          assert.deepEqual(await closeOldOutboundConnections(pool, b.id), { closed: 1, missed: 0 });
          await assert.doesNotReject(vpnClosed, 'the old VPN tunnel must close');
          assert.equal(viaDirect.destroyed, false);
          await echoRoundTrip(viaDirect, 'same-direct-socket');
          await echoRoundTrip(newVpn, 'new-vpn-socket');
          assert.equal((await get(pool)).body.now, pool.members.get(b.id));
        } finally {
          for (const socket of held) socket.destroy();
        }
      }
    }finally{await new Promise(resolve=>echo.close(resolve));}
    if (pool) {
      const controller=new AbortController();controller.abort();
      await assert.rejects(selectOutbound(pool,'b',controller.signal),{name:'AbortError'});
    }
  } finally {
    if(child&&child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
    await fs.rm(dir,{recursive:true,force:true});
  }
});
