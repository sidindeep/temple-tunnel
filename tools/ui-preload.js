const { contextBridge } = require('electron');
let speedProgress;

const selectedApplications = [
  { name: 'Telegram', processName: 'Telegram.exe', path: '', custom: false },
  { name: 'ChatGPT', processName: 'ChatGPT.exe', path: '', custom: false }
];
const bypassApplications = [
  { name: 'Example Game', processName: 'ExampleGame.exe', path: 'C:\\Apps\\ExampleGame.exe', custom: true }
];

let mockState = {
  subscriptionConfigured: true,
  subscriptions: [
    { id: 'primary', name: 'Основная', serverCount: 3, active: true, metadata: {upload:1073741824,download:2147483648,total:10737418240,expire:1800000000},updatedAt:Date.now() },
    { id: 'backup', name: 'Резервная', serverCount: 2, active: false }
  ],
  activeSubscriptionId: 'primary',
  servers: [
    { id: 'two', name: '🇫🇮 Финляндия', host: 'fi.example.test', port: 443, transport: 'grpc', security: 'reality', supported: true, latencyStatus: 'ok', latencyMs: 92, latencyKind: 'endpoint' },
    { id: 'three', name: 'XHTTP Preview', host: 'xhttp.example.test', port: 8443, transport: 'xhttp', security: 'reality', supported: true, latencyStatus: 'pending', latencyMs: null, latencyKind: 'endpoint' },
    { id: 'one', name: '🇳🇱 Нидерланды', host: 'nl.example.test', port: 443, transport: 'tcp', security: 'reality', supported: true, latencyStatus: 'ok', latencyMs: 48, latencyKind: 'tunnel' }
  ],
  selectedServerId: 'one',
  applications: selectedApplications,
  suggestedApplications: [
    { name: 'Telegram', processName: 'Telegram.exe', glyph: 'T' },
    { name: 'WhatsApp', processName: 'WhatsApp.exe', glyph: 'W' },
    { name: 'Discord', processName: 'Discord.exe', glyph: 'D' },
    { name: 'Claude', processName: 'Claude.exe', glyph: 'C' },
    { name: 'ChatGPT', processName: 'ChatGPT.exe', glyph: 'G' },
    { name: 'Codex', processName: 'Codex.exe', glyph: '⌘' },
    { name: 'Cursor', processName: 'Cursor.exe', glyph: 'C' },
    { name: 'Slack', processName: 'slack.exe', glyph: 'S' }
  ],
  mode: 'selected',
  status: 'disconnected',
  error: '',
  warning: 'Сервер недоступен. Через 2 секунды переключимся на резервный.',
  recovering: true,
  logs: []
};

contextBridge.exposeInMainWorld('temple', {
  getState: async () => mockState,
  getActiveConnections: async () => ({
    status: 'ready', total: 3, rows: [
      { application: 'Browser.exe', destination: 'vpn.example', port: 443, protocol: 'tcp', route: 'vpn', rule: 'application' },
      { application: 'Mail.exe', destination: 'direct.example', port: 443, protocol: 'udp', route: 'direct', rule: 'site' },
      { application: '', destination: '2001:db8::1', port: 443, protocol: 'tcp', route: 'unknown', rule: 'unknown' }
    ]
  }),
  previewRoute: async request => request.address
    ? { status: 'ready', route: 'direct', rule: 'site', ruleNumber: 8, missing: [] }
    : { status: 'conditional', route: 'direct', rule: 'site', ruleNumber: 8, missing: ['address'] },
  getJournalActivity: async (filter = 'all', minutes = 15) => {
    const end = Date.now(), start = end - minutes * 60_000;
    const showFailures = filter === 'all' || filter === 'reset';
    const bucketCount = minutes === 1440 ? 24 : 15;
    const buckets = Array.from({ length: bucketCount }, (_, index) => ({
      from: start + index * (end - start) / bucketCount,
      failures: showFailures && index === 11 ? 3 : 0,
      vpnEvents: index === 11 ? 1 : 0
    }));
    return {
      start, end, minutes, total: showFailures ? 3 : 0, buckets, partial: false, filter,
      types: [
        { id: 'all', label: 'Все типы', count: 3 }, { id: 'reset', label: 'Сбросы', count: 3 },
        { id: 'refused', label: 'Отказы', count: 0 }, { id: 'timeout', label: 'Тайм-ауты', count: 0 }
      ],
      outages: [{
        start: buckets[11].from + 12_000, end: buckets[11].from + 42_000,
        visibleFrom: buckets[11].from + 12_000, visibleTo: buckets[11].from + 42_000,
        duration: '30 с', label: 'VPN восстановился'
      }],
      outageInWindow: '30 с',
      rows: showFailures ? [
        { application: 'Browser.exe', direct: 1, vpn: 1, unknown: 0, total: 2 },
        { application: '', direct: 0, vpn: 0, unknown: 1, total: 1 }
      ] : [],
      events: [{ at: buckets[11].from + 12_000, label: 'Проверка HTTPS не прошла' }],
      blocks: [{ at: buckets[12].from, application: 'Browser.exe', protocol: 'tcp', label: 'Правило маршрутизации' }]
    };
  },
  exportJournalActivity: async (filter, minutes) => filter === 'refused' && minutes === 1440,
  setSubscription: async (subscription) => {
    const id = `subscription-${mockState.subscriptions.length + 1}`;
    mockState.subscriptions = mockState.subscriptions
      .map((item) => ({ ...item, active: false }))
      .concat({ id, name: subscription.name || `Подписка ${mockState.subscriptions.length + 1}`, serverCount: 1, active: true });
    mockState.activeSubscriptionId = id;
    return mockState;
  },
  updateSubscription: async (subscription) => {
    mockState.subscriptions = mockState.subscriptions.map((item) => item.id === subscription.id
      ? { ...item, name: subscription.name || item.name }
      : item);
    return mockState;
  },
  deleteSubscription: async (id) => {
    mockState.subscriptions = mockState.subscriptions.filter((item) => item.id !== id);
    if (mockState.activeSubscriptionId === id) {
      mockState.activeSubscriptionId = mockState.subscriptions[0]?.id || '';
    }
    mockState.subscriptions = mockState.subscriptions.map((item) => ({
      ...item,
      active: item.id === mockState.activeSubscriptionId
    }));
    return mockState;
  },
  selectSubscription: async (id) => {
    mockState.activeSubscriptionId = id;
    mockState.subscriptions = mockState.subscriptions.map((item) => ({ ...item, active: item.id === id }));
    return mockState;
  },
  organizeSubscriptions: async (change) => {
    mockState.subscriptions = change.ids ? change.ids.map(id => mockState.subscriptions.find(s => s.id === id))
      : mockState.subscriptions.map(s => s.id === change.id ? {...s,hidden:change.hidden} : s);
    return mockState;
  },
  refreshSubscription: async () => mockState,
  checkUpdate: async () => 'Новых версий нет.',
  onUpdateStatus: () => {},
  importSubscriptionFile: async image => ({source:image?'https://example.com/qr':'vless://one\nvless://two',report:'Распознано: 2.'}),
  pasteSubscription: async () => ({ source: 'https://example.com/subscription', report: 'HTTPS-подписка.' }),
  getSessionTelemetry: async () => ({ elapsedSeconds: 42, downloadRate: 53100, uploadRate: 5800,
    downloadTotal: 1180000, uploadTotal: 32000, exit: { ip: '192.0.2.1', country: 'DE' } }),
  diagnoseNetwork: async () => 'Выход VPN: доступен. DNS через VPN: работает.',
  runLeakTest: async () => 'IPv4 · адреса совпали.\nIPv6 · от Windows нет ответа.\nDNS · адреса совпали.',
  installUpdate: async () => 'Подпись проверена.',
  rollbackUpdate: async () => 'Предыдущая версия восстановлена.',
  pingServers: async () => mockState,
  setServerFavorite: async (subscriptionId, serverId, favorite) => {
    if (mockState.activeSubscriptionId !== subscriptionId) throw new Error('Подписка сменилась.');
    mockState.servers = mockState.servers.map(server => server.id === serverId ? { ...server, favorite } : server);
    return mockState;
  },
  cancelRecovery: async () => {
    mockState = { ...mockState, status: 'disconnected', warning: 'Автоматическое переподключение остановлено пользователем.', recovering: false };
    return mockState;
  },
  addApplications: async () => mockState,
  removeApplication: async () => mockState,
  toggleApplication: async () => mockState,
  updateSettings: async (update) => {
    if (update.customRouting) update = {...update, customRouting:Object.fromEntries(Object.entries(update.customRouting).map(([key,value])=>[key,String(value).split('\n').filter(Boolean)]))};
    if (update.selectedServerId) update = { ...update, connectionStrategy: 'manual' };
    mockState = { ...mockState, ...update };
    if (update.mode) {
      mockState.applications = update.mode === 'bypass' ? bypassApplications : selectedApplications;
    }
    return mockState;
  },
  toggleTunnel: async () => {
    const active = ['connecting', 'connected', 'reconnecting', 'disconnecting'].includes(mockState.status);
    await new Promise((resolve) => setTimeout(resolve, 10));
    mockState = { ...mockState, status: active ? 'disconnected' : 'connected', error: '' };
    return mockState;
  },
  openLogs: async () => '',
  exportLogs: async () => '',
  onStateChanged: () => {},
  onSpeedProgress: callback => { speedProgress = callback; },
  startSpeedTest: async (_mode, ids) => {
    if (JSON.stringify(ids) !== JSON.stringify(['one', 'two'])) throw new Error('Unexpected speed selection');
    const results = [];
    for (const id of ids) {
    await new Promise(resolve => setTimeout(resolve, 30));
    const result = { phase: 'result', subscriptionId: mockState.activeSubscriptionId,
      serverId: id, serverName: mockState.servers.find(server => server.id === id).name,
      status: 'complete', downloadMbps: 100, uploadMbps: 50,
      idle: { count: 10, minMs: 48, maxMs: 55, medianMs: 50 },
      phases: { download: { stability: 'isolated-dip', warmupMs: 3000,
        speedAnalysis: { typical: {count:10,median:100,min:90,max:120}, worstSampleMbps:2,
          worstDip: {minMbps:2,durationMs:1000,dropPercent:98,atEnd:true} },
        speedRange: { count: 10, min: 2, max: 300, spread: 298 },
        response: { count: 25, minMs: 52, maxMs: 147, medianMs: 60 } },
      upload: { stability: 'growing', streams: 3, measuredMs:10000, sampleKind:'confirmed-two-seconds', warmupMs: 3000,
        speedRange: { count: 9, min: 40, max: 80, spread: 40 }, response: { count: 21, minMs: 50, maxMs: 100, medianMs: 65 } } } };
    speedProgress?.(result); results.push(result);
    }
    return { status: 'complete', results };
  },
  cancelSpeedTest: async () => {}
});
