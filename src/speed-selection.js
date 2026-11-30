const { isSupportedTransport } = require('./subscription');
function selectSpeedCandidates(servers, ids, emptyMessage = 'Отметьте серверы для проверки скорости.') {
  if (!Array.isArray(ids) || !ids.length || ids.length > servers.length || ids.some(id => typeof id !== 'string')) {
    throw new Error(emptyMessage);
  }
  const byId = new Map(servers.map(server => [server.id, server]));
  return [...new Set(ids)].map(id => {
    const server = byId.get(id);
    if (!server || !isSupportedTransport(server.transport)) throw new Error('Выбранный сервер больше недоступен в активной подписке.');
    return server;
  });
}
module.exports = { selectSpeedCandidates };
