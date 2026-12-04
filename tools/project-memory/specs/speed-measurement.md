# Speed measurement

## Google exit country

The Home “Страна по Google” action uses the same checked server IDs and
validation as speed measurement. The country queue and speed measurement
are mutually exclusive. A temporary `probeServer` proxy handles each server
sequentially, without selecting it or changing the system tunnel.
An isolated, in-memory Electron session loads a fixed anonymous Google query
through that proxy, after clearing storage and connections from the previous
probe. No user browsing session or credentials are involved.
The result is accepted only when the search footer identifies the source as
the IP address and explicitly names a recognized country. A CAPTCHA is recorded
for the current server. Three consecutive CAPTCHAs or HTTP 429 stop the queue
and start a 60-second local pause. There is no background retry or CAPTCHA
submission. A consent result offers a single-server recheck that can show
Google's consent page in the isolated window through the new temporary proxy.
Only user interaction can submit consent. The window closes once the check ends,
is cancelled, or reaches its 60-second interactive deadline. The background
page check has an 8.5-second deadline. Tunnel failure, tunnel timeout, page
failure, HTTP errors, and loaded results missing the IP country are distinct.
The renderer receives status, optional country code and label, and optional HTTP
status. Raw pages and IP addresses are not persisted. Completed results remain
beside their server when checking is stopped.

Home provides mode selection, direct start, cancellation and live progress above its server list,
without navigation. Home and the detailed speed screen share a single queue, mode, selected IDs,
busy state and status; results appear beside servers on both screens. The speed test measures every supported server
selected by explicit checkbox IDs in a snapshot of the active subscription sequentially.
Each result defaults to three compact metrics: mean download, mean upload and idle median HTTP response.
Ranges, dips, stability, loaded response and timestamp are in a collapsed native details element.
Disclosure state survives list rerenders per subscription/server/list and clears on subscription change.
Insufficient/growing confidence stays visible next to the affected speed; failed/cancelled status stays visible.
Home reserves its scroll area for the server list, without a second panel scrollbar.
No system TUN connection is required. `server-probe.js` owns disposable core lifecycle,
TLS verification and cleanup; its optional `withProxy(port, signal)` callback runs only after successful
verification, before cleanup. It receives the probe cancellation/deadline signal.
The active adapter is `src/librespeed.js`, using Node HTTPS keepalive through an explicit loopback
HTTP CONNECT proxy, with TLS certificate verification. Provider settings live in `src/speed-test-config.js`.
The previous Cloudflare/curl adapter remains in `src/speed-test.js` but is no longer called by the UI.
No profile or system routing settings are changed. Before a queue, main detects the physical interface
using the existing Windows DNS/interface discovery and passes its name to probe cores.
Both sing-box remote outbounds and Xray remote sockets bind to that interface when available.
If discovery supplies no physical interface, system routing can still affect the test.

Quick/full both measure download and upload. Quick retains 4 second load windows including ramp-up.
Full uses adaptive bulk warmup, at least 3 seconds and at most 12, then a 10 second sample window per direction.
Warmup retains the same connections and requests; there is no disconnect at the sample boundary.
Download bytes/second bins and loaded-response samples exclude warmup. Upload uses three independent
keepalive load connections and credits completed 4 MB POSTs acknowledged inside the full sample window.
Mean denominator is the whole measured window, including stalls, not the time through the last acknowledgment.
Individual crossing-boundary blocks introduce measurement granularity; fewer than six measured confirmations
flags upload confidence as insufficient. Upload range uses two-second rolling confirmed-throughput bins.
Record `warmupMs` and actual `measuredMs`. Download range excludes incomplete second bins.
Load and HTTP-response samples use separate warmed connections. Ten idle samples precede loading;
fewer than five valid reused-connection idle samples fail explicitly.
Downloads request 100 MiB at a time; uploads use 4 MB POST bodies with acknowledged bytes/time,
excluding incomplete final POSTs. A 512-request phase cap protects against a malformed fast-empty endpoint.
`speed-metrics.js` owns count/min/max/median/p95/spread; zeros remain samples and missing data remain null.
Download range uses second bins; upload uses rolling two-second bins, explicitly labelled in UI.
Latency summaries describe HTTP response times, not ICMP RTT or UDP loss.
Retry-After supports seconds and HTTP dates.
Main keeps an in-memory cooldown until Retry-After, or 60 seconds if none is usable;
the fallback is a client policy, not a claim about the server's actual limit.
Upload errors retain a completed download result for the UI.
Main-process probe budgets include setup: 30 seconds quick, 85 seconds full per server.
Failures become per-server rows and the queue continues, except HTTP 429:
the queue stops with `rate-limited` to avoid further requests.
Cancellation stops transfer and proxy processes, then stops the queue.
Results are transient, rendered with textContent and never persisted.
Only one queue runs at a time. Manual tunnel stop also cancels the queue.

Contract: `speed:start(mode, serverIds)` returns `{status, results}`; `speed-selection.js`
validates nonempty IDs against the active snapshot, deduplicates and preserves request order.
Foreign, unsupported or empty selections fail before spawning a core. There is no fallback to all servers.
`speed:progress` carries subscription ID, server ID/name, index/total and phase (`warming`, `download`, `upload`, `result`).
`speed:cancel` aborts the queue. The UI retains completed rows on cancellation.
Both lists sort successful finite latency values ascending, with unmeasured/failed profiles last;
ties retain subscription order. UI selections are independent of selectedServerId and survive search filtering.
The launch snapshots checked IDs in sorted order and freezes checkboxes during the queue.
Results are cached in renderer memory by subscription/server pair and shown beside each server.
Subscription switches clear checkboxes and cancel the queue; stale progress cannot enter another subscription's view.
Tests: `test/speed-selection.test.js`, `test/renderer-navigation.test.js`, `tools/ui-smoke.js`.

Phase mechanism: `librespeed.js` owns TLS/proxy transport; `speed-phase.js` owns concurrent lane
lifecycle, ramp/sample windows, cancellation, request budget and full-window byte accounting;
`speed-stability.js` owns the client heuristic. Warmup uses three recent rolling two-second rates:
positive samples, spread <=25% of median and no ongoing >15% increase across the recent window.
Measurement also rejects large overall variation, missing data and incomplete windows.
Measurement classification now comes from `speed-analysis.js`, while `speed-stability.js`
retains the short-window warmup detector. The analysis keeps all raw seconds, including zeros.
Usual throughput is the linearly interpolated median; typical range is interpolated P10–P90.
Dip episodes are contiguous bins below 80% of that median. Preserve worst-sample value,
worst episode duration/depth and whether it touches the end of the window; durations have bin resolution.
Missing intervals remain missing and prevent a confident classification.
Rising first/middle/last section medians with continuing growth into the last section are marked growing;
a higher last section alone is insufficient if the middle already peaked. A single event <=2 seconds and <=25% of the window,
with otherwise modest typical variation, is isolated-dip. Longer events are sustained-dip;
multiple events or a broad typical range are frequent-variation. Thresholds are descriptive client policy.
The UI shows typical range and worst episode separately, retaining raw min/max in details.
An isolated event is not called constantly unstable, but still does not populate steadyMbps.
Replay validation uses saved reports, without launching more network tests.
`steadyMbps` is populated only for a stable full-mode result; average remains visible with a preliminary
label otherwise. Quick mode never claims stable throughput. These thresholds are client heuristics,
not an SLA. Tests cover rising ramps, stalls, adaptive boundary exclusion, three concurrent lanes,
full-window denominator, cancellation and HTTP 429 aborting all lanes.

Real multistream check: `diagnostics/runs/true-finland-usa-multistream-results.json`.
Finland: download ~275 Mbps (still growing), upload ~435 Mbps with two-second confirmed range
416–464 Mbps, stable warmup and measured window, 136 acknowledged blocks inside a full 10 seconds.
USA: download ~59 Mbps and upload ~32 Mbps (range 16–64), both variable; upload had 10 acknowledged
blocks in the full 10 second window. This confirms feasibility of the three-lane path and exposes
the old single-lane figures as insufficient to establish a maximum upload capacity.

Real selected-pair validation: True Finland and Singapore ran sequentially through the product
selection validator and `measureSpeed` full mode. Evidence: `diagnostics/runs/true-finland-singapore-results.json`.
Finland: ~309/193 Mbps, idle/upload HTTP medians ~65/108 ms.
Singapore: ~90/40 Mbps, idle/upload HTTP medians ~365/364 ms.
Singapore download second bins started ~1, 17, 110 Mbps then held ~118–119 Mbps;
the low minimum was initial ramp-up, not a late stall. Neither run had failed loaded HTTP samples.

Verification: `test/speed-test.test.js`, `test/server-probe.test.js`, `tools/ui-smoke.js`.

## Public alternative trial, 2026-10-30 (Moscow)

Before the provider switch, a real diagnostic tested all eight TL profiles with
physical-interface binding. Six could not establish the verified proxy connection.
On the two working profiles, LibreSpeed Frankfurt (Clouvider), listed in the official
`https://librespeed.org/backend-servers/servers.php` directory, completed download and upload.
Backend: `https://fra.speedtest.clouvider.net/backend/`, `garbage.php?ckSize=100` and `empty.php`.
POST of 10,000,000 bytes returned HTTP 413; 4,000,000 bytes returned HTTP 200.
This verifies these two sizes, not the exact server upload limit or permission for unlimited use.
Download samples: 233 and 370 Mbps; upload: 26 and 46 Mbps. Upload samples were short
(1.23 and 0.70 seconds), so these are feasibility results, not stable capacity estimates.
Concurrent HTTP response timings include fresh proxy/TLS setup, not pure network RTT or UDP loss.
Helsinki LibreSpeed returned 503; Tele2 HTTP timed out through both working TL profiles.
Sanitized evidence (ignored): `diagnostics/runs/public-speed-TL-results.json` and
`diagnostics/runs/public-speed-TL-small-upload-results.json`.

## Corrected diagnostic method, True subscription

The initial 4 MB upload probes were feasibility checks and underestimated sustained upload.
Use warmed keepalive HTTPS with a separate reused connection for response samples;
exclude CONNECT/TLS setup from response measurements. HTTP response time remains distinct from ICMP RTT.
Run an 8 second window in each direction. Count received download bytes and completed/acknowledged
4 MB upload POST bodies; upload throughput uses the time through the last completed POST,
not queued writes or the incomplete final request. Capture per-second download throughput and p95 response.
Require enough valid samples; keep transient failures and stalls explicit rather than hiding them.

Real diagnostic, 2026-10-30 Moscow: Finland ~252/192 Mbps, median warmed HTTP response
66 ms idle / 97 ms during upload. Sweden retry ~168/111 Mbps, 53 ms idle / 57 ms during upload.
Sweden download dropped from ~222–358 Mbps in its first four seconds to ~1–3 Mbps in its last three.
An earlier Sweden run had ~310 Mbps download; this demonstrates observed variability, not its cause.
Direct physical Wi-Fi completed small requests but bulk data stalled, so no clean baseline capacity
was obtained and the VPN's share of the bottleneck cannot be isolated from these runs.
Evidence: `diagnostics/runs/steady-true-results.json`, `steady-true-sweden-results.json`,
and `steady-true-initial-results.json` (all ignored). Diagnostic sources live beside the evidence.
These improvements now feed the product UI through the LibreSpeed adapter; an installed build is not yet updated.

## Sweden repeats and volatility UI

The scenario is home queue -> existing probe lifecycle -> LibreSpeed transport and metrics -> IPC results
-> expandable renderer details. No alternate tunnel lifecycle or settings writes are introduced.
The native transport was promoted from the verified diagnostic; `speed-metrics.js` owns aggregation.
Verification: metrics/cancellation tests, existing probe tests, mock Electron UI smoke and three real Sweden runs.
Evidence: `diagnostics/runs/steady-sweden-repeated-results.json` (ignored).
Two Frankfurt runs yielded ~301/203 and ~279/201 Mbps; Amsterdam yielded ~251/196 Mbps.
No 1–3 Mbps collapse repeated. This does not establish the cause of the earlier single failure.
Idle HTTP medians ~49–54 ms; upload medians ~60–79 ms, with a maximum individual sample ~230 ms.
