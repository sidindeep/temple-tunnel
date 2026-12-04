const crypto = require('node:crypto');
const http = require('node:http');
const { buildOutbound } = require('./singbox');
const { readConnectionSnapshot } = require('./session-telemetry');

function poolKey(state, servers) {
  return crypto.createHash('sha256').update(JSON.stringify([
    state.activeSubscriptionId, state.mode, state.selectedApplications,
    state.bypassApplications, state.russianSitesViaVpn, state.customRouting, state.dnsPreset, state.ipv6Policy, state.dnsPolicy, state.killSwitch, servers
  ])).digest('hex');
}

// XHTTP members use distinct SOCKS listeners inside one shared Xray process.
function preparePool(config, active, candidates, api, bridgePorts = new Map(), probePorts = new Map()) {
  if (active.transport === 'xhttp' && !bridgePorts.has(active.id)) return null;
  const members = new Map();
  const outbounds = [];
  const direct = config.outbounds?.find(outbound => outbound.tag === 'direct') || { type: 'direct', tag: 'direct' };
  for (const server of [active, ...candidates]) {
    if (members.size >= 5) break;
    if (members.has(server.id) || (server.transport === 'xhttp' && !bridgePorts.has(server.id))) continue;
    if (active.connectionEngine === 'xray' && server.transport === 'tcp'
      && server.security === 'reality' && !bridgePorts.has(server.id)) continue;
    try {
      const tag = `node-${crypto.createHash('sha256').update(server.id).digest('hex').slice(0, 24)}`;
      outbounds.push({ ...buildOutbound(server, bridgePorts.get(server.id) || 0, direct.bind_interface), tag });
      members.set(server.id, tag);
    } catch { /* An invalid reserve must not prevent the working server starting. */ }
  }
  if (members.size < 2) return null;
  config.outbounds = [
    { type: 'selector', tag: 'proxy', outbounds: [...members.values()],
      default: members.get(active.id), interrupt_exist_connections: true },
    ...outbounds, direct
  ];
  const checks = new Map();
  for (const [id, listenPort] of probePorts) {
    if (!members.has(id)) continue;
    const tag = `check-${members.get(id)}`;
    config.inbounds.push({type:'mixed', tag, listen:'127.0.0.1', listen_port:listenPort});
    config.route.rules.unshift({inbound:tag, action:'route', outbound:members.get(id)});
    checks.set(id,listenPort);
  }
  return { ...api, members, bridgeIds:new Set(bridgePorts.keys()), probePorts:checks,
    activeId: active.id, checks:new Map(), activeConfirmedAt:Date.now() };
}

function selectOutbound(pool, id, signal) {
  const name = pool.members.get(id);
  if (!name) return Promise.reject(new Error('Server is not prepared'));
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: pool.port,
      path: '/proxies/proxy', method: 'PUT', signal,
      headers: { Authorization: `Bearer ${pool.secret}`, 'Content-Type': 'application/json' }
    }, response => {
      response.resume();
      response.on('end', () => response.statusCode === 204 ? resolve()
        : reject(new Error('Core rejected server switch')));
      response.on('error', reject);
    });
    const timer = setTimeout(() => request.destroy(new Error('Core switch timed out')), 2000);
    request.once('close', () => clearTimeout(timer));
    request.once('error', reject);
    request.end(JSON.stringify({ name }));
  });
}

function closeConnection({ port, secret }, id, signal) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, path: `/connections/${id}`, method: 'DELETE', agent: false, signal,
      headers: { Authorization: `Bearer ${secret}` }
    }, response => {
      response.resume();
      response.once('end', () => response.statusCode === 204 ? resolve() : reject(new Error('Core rejected connection close')));
      response.once('error', reject);
    });
    request.once('error', reject);
    request.end();
  });
}

async function closeOldOutboundConnections(pool, selectedId, signal) {
  const selected = pool.members.get(selectedId);
  if (!selected) throw new Error('Server is not prepared');
  const deadline = AbortSignal.timeout(1200);
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const { connections } = await readConnectionSnapshot(pool, cancellation);
  if (connections === null) return { closed: 0, missed: 0 };
  if (!Array.isArray(connections)) throw new Error('Invalid Clash API connections');
  const members = new Set(pool.members.values());
  const outdated = connections.filter(({ id, chains }) =>
    typeof id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
    && Array.isArray(chains) && chains.includes('proxy') && !chains.includes(selected)
    && chains.some(tag => members.has(tag)));
  let closed = 0;
  for (let index = 0; index < outdated.length && !cancellation.aborted; index += 8) {
    const batch = await Promise.allSettled(outdated.slice(index, index + 8)
      .map(({ id }) => closeConnection(pool, id, cancellation)));
    closed += batch.filter(result => result.status === 'fulfilled').length;
  }
  return { closed, missed: outdated.length - closed };
}

module.exports = { poolKey, preparePool, selectOutbound, closeOldOutboundConnections };
