const fs = require('node:fs');
const vm = require('node:vm');

const filename = require.resolve('../../src/tunnel-controller');
const source = fs.readFileSync(filename, 'utf8');

// Keep the existing lifecycle harness's fault injection inside the controller
// scope, while loading it through the same module contract as Electron.
function loadTunnelController(context) {
  const module = { exports: {} };
  const signature = 'function createTunnelController(state, host) {';
  const instrumented = source.replace(signature, `${signature}
  const verifyTunnel = waitForVerifiedTunnel;
  globalThis.runTunnelTest = expression => eval(expression);`);
  vm.compileFunction(instrumented, ['require', 'module'], {
    filename, parsingContext: context
  })(context.require, module);
  return module.exports;
}

module.exports = { loadTunnelController };
