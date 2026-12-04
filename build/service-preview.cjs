const { build } = require('../package.json');
const service = require('./service-install.json');

module.exports = {
  ...build,
  appId: service.appId,
  productName: service.productName,
  extraMetadata: { name: 'temple-tunnel-service-preview', productName: service.productName },
  artifactName: 'Temple-Tunnel-Service-Preview-${version}.${ext}',
  directories: { ...build.directories, output: 'artifacts/windows-service-preview' },
  win: { ...build.win, requestedExecutionLevel: 'asInvoker' },
  nsis: {
    ...build.nsis,
    include: 'build/service-preview.nsh',
    perMachine: true,
    allowToChangeInstallationDirectory: false,
    runAfterFinish: false,
    shortcutName: service.productName
  },
  extraResources: [
    { from: 'build/service-install.json', to: 'bin/service-install.json' },
    { from: 'build/manage-service.ps1', to: 'bin/manage-service.ps1' },
    { from: 'artifacts/windows-service/TempleTunnelService.exe', to: 'bin/TempleTunnelService.exe' },
    { from: 'artifacts/windows-service', to: 'service', filter: ['node.exe', 'TempleTunnelService.exe'] },
    { from: 'artifacts/windows-service/network-guard.exe', to: 'service/bin/network-guard.exe' },
    { from: 'artifacts/windows-service/worker', to: 'service', filter: ['package.json', 'src/**/*.js', '!src/renderer/**'] },
    ...build.extraResources
      .filter(resource => resource.from !== 'vendor/network-guard')
      .map(resource => ({ ...resource, to: 'service/' + resource.to }))
  ]
};
