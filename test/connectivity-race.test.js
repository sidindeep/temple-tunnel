const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const {checkTunnelConnectivity,measureTunnelLatency,probeStaggerMs,STAGGERED_PROBE_MS} = require('../src/latency');
test('first success cancels outstanding probes without waiting',async()=>{
  let cancelled=0;
  const result=await checkTunnelConnectivity(1,3000,async(_port,_timeout,target,signal)=>{
    if(target.host==='www.google.com') return {status:'ok',ms:12};
    return new Promise(resolve=>signal.addEventListener('abort',()=>{cancelled++;resolve({status:'cancelled'});},{once:true}));
  });
  assert.equal(result.status,'ok');assert.equal(cancelled,2);
});
test('early errors do not discard a later success',async()=>{
  const result=await checkTunnelConnectivity(1,3000,async(_port,_timeout,target)=>{
    if(target.host==='1.1.1.1') throw Error('offline');
    if(target.host==='www.google.com') return {status:'error'};
    await new Promise(resolve=>setTimeout(resolve,10));return {status:'ok',ms:10};
  });
  assert.equal(result.status,'ok');
});
test('all failed probes preserve the original fallback result',async()=>{
  const result=await checkTunnelConnectivity(1,3000,async(_port,_timeout,target)=>({status:target.host==='1.1.1.1'?'timeout':'error'}));
  assert.equal(result.status,'timeout');
});
test('abort closes a real pending proxy socket',async()=>{
  const sockets=new Set();
  let accept;
  const accepted=new Promise(resolve=>{accept=resolve;});
  const server=net.createServer(socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));accept(socket);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const controller=new AbortController();
    const pending=measureTunnelLatency(server.address().port,3000,undefined,controller.signal);
    const socket=await accepted;
    const closed=new Promise(resolve=>socket.once('close',resolve));
    socket.resume();controller.abort();
    assert.equal((await pending).status,'cancelled');await closed;
    assert.equal(sockets.size,0);
  }finally{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));}
});
test('pre-aborted probe does not connect',async()=>{
  const controller=new AbortController();controller.abort();
  assert.equal((await measureTunnelLatency(1,3000,undefined,controller.signal)).status,'cancelled');
});

test('parent cancellation closes all three endpoint checks',async()=>{
  const controller=new AbortController();let closed=0;
  const pending=checkTunnelConnectivity(1,3000,async(_p,_t,_target,signal)=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>{closed++;resolve({status:'cancelled'});},{once:true});
  }),controller.signal);
  await Promise.resolve();controller.abort();
  assert.equal((await pending).status,'cancelled');assert.equal(closed,3);
});

test('staggered probing avoids launching backup targets when primary succeeds quickly',async()=>{
  const started=[];
  const result=await checkTunnelConnectivity(1,3000,async(_p,_t,target)=>{
    started.push(target.host);
    return {status:'ok',ms:15};
  },undefined,{staggerMs:80});
  assert.equal(result.status,'ok');
  assert.deepEqual(started,['1.1.1.1']);
});

test('staggered probing promotes next target immediately on fast error and cancels pending timers on abort',async()=>{
  const started=[];
  const result=await checkTunnelConnectivity(1,3000,async(_p,_t,target)=>{
    started.push(target.host);
    if(target.host==='1.1.1.1') return {status:'error',ms:null};
    return {status:'ok',ms:20};
  },undefined,{staggerMs:500});
  assert.equal(result.status,'ok');
  assert.deepEqual(started,['1.1.1.1','www.google.com']);

  const controller=new AbortController();
  const abortStarted=[];
  const pending=checkTunnelConnectivity(1,3000,async(_p,_t,target,signal)=>{
    abortStarted.push(target.host);
    return new Promise(resolve=>signal.addEventListener('abort',()=>resolve({status:'cancelled'}),{once:true}));
  },controller.signal,{staggerMs:500});
  await Promise.resolve();controller.abort();
  assert.equal((await pending).status,'cancelled');
  assert.deepEqual(abortStarted,['1.1.1.1']);
});

test('probeStaggerMs enables staggered probing only for REALITY and XHTTP profiles',()=>{
  assert.equal(probeStaggerMs({transport:'tcp',security:'reality'}),STAGGERED_PROBE_MS);
  assert.equal(probeStaggerMs({transport:'xhttp',security:'tls'}),STAGGERED_PROBE_MS);
  assert.equal(probeStaggerMs({transport:'ws',security:'tls'}),0);
  assert.equal(probeStaggerMs(null),0);
});

test('the third target can answer near the end of the shared verification window', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  for (const [budget, spacing, responseTime] of [[3000, 400, 2000], [600, 200, 190]]) {
    const started = [];
    const pending = checkTunnelConnectivity(1, budget, (_port, timeout, target, signal) => {
      started.push([target.host, timeout]);
      return new Promise(resolve => {
        const timer = setTimeout(
          () => resolve(target.host === 'www.microsoft.com' ? { status: 'ok' } : { status: 'timeout' }),
          target.host === 'www.microsoft.com' ? responseTime : timeout
        );
        signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      });
    }, undefined, { staggerMs: STAGGERED_PROBE_MS });

    await flush();
    assert.deepEqual(started, [['1.1.1.1', budget]]);
    t.mock.timers.tick(spacing);
    await flush();
    assert.deepEqual(started[1], ['www.google.com', budget - spacing]);
    t.mock.timers.tick(spacing);
    await flush();
    assert.deepEqual(started[2], ['www.microsoft.com', budget - 2 * spacing]);
    t.mock.timers.tick(responseTime);
    assert.equal((await pending).status, 'ok');
  }
});
