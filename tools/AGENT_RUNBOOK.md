# Temple Tunnel — Agent Runbook

Run commands from the project root. Sources: README.md and package.json.

## Commands

| Purpose | PowerShell command |
| --- | --- |
| Install dependencies | `pnpm install --frozen-lockfile` |
| Run desktop client | `pnpm start` |
| Tests | `node --test` |
| Unpacked application | `pnpm pack` |
| Windows NSIS installer | `pnpm.cmd run dist` |
| Packaged renderer smoke (synthetic data, no VPN connection) | `pnpm exec electron tools/ui-smoke.js --package-dir=artifacts/windows/win-unpacked` |
| Build network guard | `pnpm run build:guard` |

Windows build output: `artifacts/windows/`. Android APKs are built under
`android/app/build/outputs/apk/` and copied to `artifacts/android/` for release.
Diagnostic output belongs in `diagnostics/`. The source packaging assets are in `build/`.

The Windows installer build requires x64 Windows, PowerShell 7 (`pwsh`),
OpenJS-signed Node.js 24 x64, the .NET Framework 4.x compiler, and Visual Studio
C++ Build Tools with a Windows SDK. After `pnpm.cmd install --frozen-lockfile`,
`pnpm.cmd run dist` builds the optional Windows service and its WFP helper from
the checked-out sources before packaging.

### Signed online application releases

The public repository and allowed download origins are configured in
`src/release-channel.json`. Build the Windows installer with `pnpm dist`,
then copy it as `setup.exe` into a release staging directory. With the existing
offline release key, sign that directory as an application update and
include a UTC expiry. For example, when packaging version 0.14.17:

```powershell
$expiresAt = [DateTime]::UtcNow.AddDays(30).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
node tools/sign-update.js artifacts/windows/release-staging app 0.14.17 0.14.0 $expiresAt
```

Attach both `update.json` and `setup.exe` directly to the release tagged
`v0.14.17`. The client checks the latest public release's manifest, then pins
the installer request to the version in the signed manifest. Re-sign the
latest manifest before expiry to keep it available online. Keep the signing
key outside the repository. Release publication requires access to the
repository and is performed separately from building the client.

## Smoke check

Start the client only for an explicitly requested runtime check. Verify that its
window opens and displays connection controls. Connecting creates a system TUN
and changes routing; perform a VPN connection check only within the requested scope.
TUN requires administrator rights and the bundled VPN cores.
These runtime checks were not performed during instruction bootstrap.

### Server switching baseline on Windows

Use an elevated, isolated Windows session with dedicated VPN profiles and
console access. Provide two working profiles in the prepared pool and a working
profile outside the pool. Reuse the same profiles, Windows build, core version,
network and Kill Switch mode when comparing before and after results.

1. Connect the baseline server. Record the TUN interface index, Temple Tunnel's
   WFP filter IDs and current exit. Keep the raw WFP snapshot and public exit IP
   out of shared evidence. Record whether the exit matched the expected server.
2. Switch to a prepared profile, then to a profile outside the pool. Record the
   same fields after each transition and the first successful protected request.
3. Switch to automatic mode and make the active **test** peer unavailable while
   keeping the local core and the reserve peer running. Record the failover.
4. Export the application journal. Group the `[Смена сервера …]` entries by
   switch number within the application session. Subtract the start and end
   markers for the WFP step and for the selector request. Measure the interval
   from selection or detected failure to the first successful protected probe.
   The failover clock starts at detection and includes the scheduled wait.
5. Record whether the interface and filter IDs persisted. The journal's WFP
   field is the application's cached guard state and does not identify filters.
   Store sanitized results in `diagnostics/` and restore the test environment.

`node --test test/connection-lifecycle.test.js test/tunnel-pool.test.js` covers
the application lifecycle with simulated Windows components and the real
selector with local VLESS peers. Loopback measurements exercise the selector
and data path with the system TUN removed from the test configuration.

#### Release check with Kill Switch off

Use the isolated test profile with two working servers on distinct IP, port
or protocol combinations. Keep Kill Switch off and leave other VPNs disconnected.
For a TCP/REALITY and XHTTP pair, connect to XHTTP first so the client can
prepare both routes through Xray. Confirm both endpoints work individually.
Record TUN identity before and after each run with
`Get-NetAdapter -IncludeHidden | Where-Object Name -Like 'temple-*' |
Select-Object Name, ifIndex, InterfaceGuid`. Compare the expected exit for
each server. Two servers may share a public IP.

1. Select the prepared reserve in the server list. Confirm the journal records
   «Горячее переключение завершено», the interface identity stays the same,
   and traffic resumes. Keep the selector response and the verified connection
   timestamps. A full reconnect is a distinct result for the run.
2. Connect again to the baseline node. Select «Авто», then use
   `tools/test-server-outage.ps1` from an elevated PowerShell to block the active
   endpoint only. Pass the unpacked test build as `-BuildDirectory` and the
   actual endpoint as `-Peer 'TCP,IP,port'` or `'UDP,IP,port'`. Keep the shell
   waiting until the app confirms the reserve and traffic resumes. Record both
   time from rule installation and journal time from detected failure. Press
   Enter to remove the test rules.
3. Reconnect with both endpoints reachable and keep «Авто». Run the helper
   with both endpoints in the `-Peer` array. Confirm the app reports an
   unavailable connection or starts a visible retry countdown. Press
   «Остановить» while recovery is pending. With the block still applied,
   verify «Не подключено» and no new attempts for 20 seconds. If the client
   already reached a terminal error, verify the error and absence of retries,
   and repeat with cancellation while the countdown is visible. Press Enter
   to remove the rules and verify a new explicit connection works.

The helper changes only outbound firewall rules for the two bundled core
executables and the specified test endpoints. Use the bundled cores in the
isolated test profile. If shell shutdown prevents cleanup, use the displayed
run prefix in elevated PowerShell to remove the remaining rules for that
specific run.

### Kill Switch packet check

Run on an isolated Windows VM with an elevated session, a working test VPN
profile, and a controlled peer reachable over IPv4 and IPv6. Keep VM console
access independent of network connectivity. Record the initial guard state
and use a test client profile so the run does not change a user's settings.
To check elevation and WFP access without installing filters, use
`vendor\network-guard\network-guard.exe validate full -`. Packet evidence
requires capture at the adapter and observation at the peer.

Send identifiable TCP and UDP payloads from a test EXE to the peer's literal
IPv4 and IPv6 addresses. Send a unique DNS query through Windows DNS Client
and use a controlled resolver or authoritative zone. Record arrivals at the
peer and capture traffic on the VM's physical adapter. Establish a successful
baseline for each family and DNS before arming protection. An unavailable
family or resolver is an untested case.

| Case | Expected packet result |
| --- | --- |
| Full, active verified tunnel | Peer sees allowed traffic via the VPN exit. No direct test packets appear on the physical adapter. |
| Full, core process terminated unexpectedly and during recovery | No direct test packets from the protected EXE or direct port 53 queries. Test continuously across the transition. |
| Selected and bypass modes | Protected EXE remains blocked while the tunnel is down. In-scope direct EXE can reach the peer by literal IP. System DNS restrictions still apply. |
| Session protection, manual disconnect | Baseline direct traffic resumes. |
| Always protection, manual disconnect and UI exit | Protected direct traffic remains blocked until protection is disabled. |

Save only sanitized case outcomes and scoped captures under `diagnostics/`.
Restore the initial guard state and verify baseline connectivity before closing
the VM. If it was initially off and UI cleanup fails, the elevated
`vendor\network-guard\network-guard.exe clear` command removes Temple Tunnel
filters in the test VM.

## Logs and private data

Use the application's Journal -> Export log action for sanitized text.
Encrypted logs are under `%APPDATA%\temple-tunnel\logs`; do not read user data
outside the project without explicit authorization. Never copy subscription URLs,
VLESS keys, decrypted profiles, or raw core output into project memory.

## Project map

- `src/main.js`: Electron application entry point.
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
