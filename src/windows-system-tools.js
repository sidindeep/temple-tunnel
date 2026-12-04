const { win32 } = require('node:path');

const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

module.exports = { powershell };
