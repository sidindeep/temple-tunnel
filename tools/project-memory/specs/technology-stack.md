# Technology Stack

Last reviewed: 2026-09-16, during GI bootstrap.
Evidence: package.json, README.md and the src/ directory listing.

| Layer | Technology | Evidence |
| --- | --- | --- |
| Desktop runtime | Electron ^44.1.1; JavaScript; Windows | package.json |
| Application entry | src/main.js | package.json main |
| UI | Electron renderer and preload bridge | src/renderer/, src/preload.js |
| VPN | sing-box and Xray-core 26.11.9 (bundled Windows x64); VLESS and Hysteria 2 | [Xray-core release](https://github.com/XTLS/Xray-core/releases/tag/v26.11.9), README.md |
| Speed measurement | Public LibreSpeed, Node HTTPS keepalive over disposable core proxy; legacy Cloudflare adapter retained | src/librespeed.js, src/speed-test-config.js, src/speed-metrics.js, src/server-probe.js |
| Storage | Electron safeStorage / Windows DPAPI; encrypted profiles and logs | README.md |
| QR import | jsqr 1.4.0 | package.json |
| Development QR tooling | qrcode 1.5.4 | package.json |
| Packages | pnpm and pnpm-lock.yaml | README.md, lockfile presence |
| Packaging | electron-builder ^26.15.3, Windows NSIS, PowerShell 7; output in artifacts/windows/ | package.json, tools/build-service-preview.ps1 |
| Tests | Node.js built-in test runner | package.json scripts.test |

JavaScript dependency versions above are manifest declarations. The bundled Xray version was verified against the Windows executable.
Commands and operations: ../../AGENT_RUNBOOK.md.
External network services are user-selected subscription and VPN endpoints;
do not persist their private addresses or credentials in agent memory.

## Gaps

Installed Node.js/pnpm versions, native toolchain, resolved dependency versions,
and runtime behavior were not checked during this documentation-only bootstrap.
