const { build } = require('../package.json');

module.exports = {
  ...build,
  win: { ...build.win, requestedExecutionLevel: 'asInvoker' },
  nsis: { ...build.nsis, include: 'build/integrated-service.nsh' },
  extraResources: [
    ...build.extraResources,
    { from: 'build/integrated-service-install.json', to: 'bin/integrated-service-install.json' },
    { from: 'artifacts/windows-service/TempleTunnelService.exe', to: 'bin/TempleTunnelService.exe' }
  ]
};
