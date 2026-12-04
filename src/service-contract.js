const SERVICE_NAME = 'TempleTunnelService';
const PIPE_NAME = 'TempleTunnel.Service.v1';
const MAX_MESSAGE = 4 * 1024 * 1024;
const REQUEST_TIMEOUT = 120000;
const METHODS = new Set([
  'state:get', 'storage:restore-backup', 'storage:import',
  'subscription:set', 'subscription:update', 'subscription:delete', 'subscription:select',
  'subscription:refresh', 'subscription:organize', 'servers:ping', 'network:diagnose',
  'session:telemetry', 'network:leak-test', 'servers:set-favorite',
  'diagnostic:start', 'diagnostic:poll', 'diagnostic:stop',
  'logs:activity', 'logs:recent', 'logs:connections', 'logs:preview-route', 'tunnel:set-enabled',
  'recovery:cancel', 'apps:add', 'apps:list-running', 'apps:add-process', 'apps:remove',
  'apps:toggle', 'routing:add-direct', 'routing:remove-direct', 'settings:update',
  'tunnel:toggle', 'logs:export', 'logs:read', 'update:begin', 'update:chunk', 'update:finish',
  'update:abort', 'update:rollback'
]);
function validateRequest(value) {
  if (!value || !Number.isSafeInteger(value.id) || value.id < 1 || !METHODS.has(value.method))
    throw new Error('Недопустимая команда службы.');
  return value;
}
function unavailableState(message) {
  return {
    version: require('../package.json').version, serviceAvailable: false, serviceMode: true, canStartService: false,
    subscriptionConfigured: false, subscriptions: [], servers: [], applications: [],
    suggestedApplications: [], activeSubscriptionId: '', selectedServerId: '',
    mode: 'bypass', connectionStrategy: 'auto', russianSitesViaVpn: true,
    customRouting: { proxy: [], direct: [], block: [] }, dnsPreset: 'legacy',
    killSwitch: 'off', ipv6Policy: 'block', dnsPolicy: 'routing', guardKnown: false,
    guardActive: false, status: 'unavailable', recovering: false, retryAt: 0,
    error: message, warning: 'Состояние VPN неизвестно: GUI не связан со службой.',
    logs: [], storageReadOnly: true, storageBackupAvailable: false
  };
}
module.exports = { SERVICE_NAME, PIPE_NAME, MAX_MESSAGE, REQUEST_TIMEOUT, METHODS, validateRequest, unavailableState };
