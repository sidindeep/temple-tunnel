# Temple Tunnel — Agent Runbook

Run commands from the project root. Sources: README.md and package.json.

## Commands

| Purpose | PowerShell command |
| --- | --- |
| Install dependencies | `pnpm install --frozen-lockfile` |
| Run GUI (requires installed service) | `pnpm start` |
| Tests | `node --test` |
| Unpacked application, including service | `pnpm run pack` |
| Windows NSIS installer, including service | `pnpm run dist` |
| Build native service host | `pnpm run build:service` |
| Build network guard | `pnpm run build:guard` |

For a new Windows build with product changes, bump the version in `package.json`
and run `pnpm run dist` with the default output directory. The version in the
installer filename distinguishes builds in `artifacts/windows/`.

Android APKs are built under
`android/app/build/outputs/apk/` and copied to `artifacts/android/` for release.
Diagnostic output belongs in `diagnostics/`. The source packaging assets are in `build/`.

Windows packaging requires PowerShell 7, the .NET Framework C# compiler,
Visual Studio C++ Build Tools, and the Windows SDK. The dist script compiles
the native service and WFP helper into artifacts/service/.

## Smoke check

Start the client only for an explicitly requested runtime check. Verify that its
window opens and displays connection controls. Connecting creates a system TUN
and changes routing; perform a VPN connection check only within the requested scope.
TUN requires the installed SYSTEM service and bundled VPN cores. GUI is
asInvoker. Closing GUI leaves VPN running; disconnect through its VPN control.
Service installation is a separate system operation; ordinary tests do not
install it or use real personal settings. See [service runbook](../docs/windows-service.md).
These runtime checks were not performed during instruction bootstrap.

## Logs and private data

Use the application's Journal -> Export log action for sanitized text.
Since 0.15.0 encrypted service logs are under `%ProgramData%\TempleTunnel\service\logs`;
older client logs remain under `%APPDATA%\temple-tunnel\logs`. Do not read user data
outside the project without explicit authorization. Never copy subscription URLs,
VLESS keys, decrypted profiles, or raw core output into project memory.

## Project map

- `src/main.js`, `src/gui.js`: Electron GUI entry point.
- `src/runtime.js`: service-owned settings, subscriptions and local RPC.
- `src/tunnel-controller.js`: tunnel, recovery, WFP and VPN diagnostics.
- `src/service/WindowsService.cs`: SCM, authenticated local transport and process lifetime.
- `src/preload.js`, `src/renderer/`: desktop UI bridge and renderer.
- `src/singbox.js`, `src/xray.js`: VPN core integrations.
- `test/`: tests; `tools/`: development helpers.
- `vendor/`: bundled runtime components; inspect only when relevant to the task.
- `docs/`: product and release documentation.
- `tools/project-memory/specs/technology-stack.md`: verified stack inventory.

## Known verification limits

README.md says kill-switch packet behavior still needs administrator-level
verification. The bootstrap did not install dependencies, run tests, build,
launch the app, or alter system routing.

## GI tester entrypoint

GI chat commands: `gi test` explains local scenarios; `gi test start` executes
the selected scenario; `gi full test` requests full-system verification.
Current commands, smoke checks, and verification limits are listed above.
Use `templates/PROJECT_TESTING.template.md` if a canonical scenario inventory
is needed. Keep required content, approved sources or synthetic preparation,
destination fields, input acceptance, and cleanup/retention in the local contract.
