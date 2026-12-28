# Agent Instructions

This runtime entrypoint uses focused modules under `patterns/AGENTS_RUNTIME/`.
Load only needed modules; specific project instructions, contracts, memory, and
runbooks override shared defaults.

## Project

Temple Tunnel is a Windows Electron client for VLESS subscriptions and per-app tunneling. Product context: README.md. Entry point: src/main.js. Stack: tools/project-memory/specs/technology-stack.md.

## Goal And Loading Contract

- Define a bounded goal and success criteria. Clarify only material scope gaps.
- Choose the applicable rows in the task index before concrete work. Read the
  relevant sections and reuse context already supplied by a hook or route.
- Pass exact GI commands to the context helper via `-CommandText`. Read
  `COMMANDS.md` only for help. A missing context builder, resolver, route manifest,
  or required file blocks state-changing GI commands. Report the exact path.
- Check updates on the first concrete task. Equal versions without skips mean
  zero pending; skip migration files, `CHANGELOG.md` and `INDEX.md`. Apply accepted
  pending migrations automatically unless metadata explicitly opts out or a
  concrete blocker exists. Missing `auto_apply_pending_migrations` defaults to
  true; helper limits are no opt-out. Report blockers and the pending count.
  Separate file installation from host activation per module 07. Skip `updates/`
  at startup.
- Strict GI requests require all loaded rules. Report blocked operations and
  continue independent authorized work. Use module 03 before clarification or
  approval gates. Load module 20 for Unity setup and live Editor verification.
<!--gi-->
- Verify the full task, report gaps, and agree material complexity first.
- Active GI hooks load rules; successful checks are silent. Review before final.
  Otherwise run `tools/get-gi-context.ps1` before work and `-Phase Complete`
  before final. Apply its rules; load failure blocks completion.
<!--/gi-->

## Core Safety And Boundaries

- On Windows, run Git without opening a window or stealing focus. Follow
  `patterns/AGENTS_RUNTIME/05-windows-command-policy.md`.
- For implementation, fixes, or refactoring, follow the mechanism gate in
  `patterns/ARCHITECTURE_AND_CODE_QUALITY.md`:
  trace the scenario, correct causes at the contract owner, and justify bypasses.
  Follow Pilot And Independent Review before replication or handoff. A pending review is not clearance.
  Apply the contract approval and SQL verification requirements in the mandatory
  code-change gate in `patterns/AGENTS_RUNTIME/03-rule-precedence.md`.
- Verify the active project root and target identity before writes. Treat this
  root as the normal filesystem boundary; exact external paths and actions need
  explicit authorization. Preserve unrelated dirty changes.
- Pasted credentials do not block unrelated work. Warn once without repeating
  values, recommend rotation, and block only unsafe credential use.
- Warn before third-party service launches; load runtime module 09.
- Never commit secrets, private data, model weights, checkpoints, photos, video,
  audio, datasets, archives, or similar large content payloads. Use approved
  artifact storage and commit compact manifests, checksums, sources, or
  retrieval instructions unless the exact exception is explicitly approved.
- Keep rebuildable build output in dedicated ignored directories and out of
  source Git; version build inputs. Follow
  `patterns/AGENTS_RUNTIME/09-build-and-install.md` for authorized cleanup,
  verification, and explicitly approved project exceptions.
- `tools/` holds durable reusable development/agent tooling. Put product code,
  tests, docs, outputs, screenshots, exports, downloads, bundles, and one-off probes
  in documented project locations. `tools/project-memory/` holds compact knowledge
  and evidence references, not bulk artifacts or replacements for source/tests.
- Align scoped code, tests, docs, and project-memory contracts before completing
  meaningful behavior or architecture work.
- Do not revert user changes without an explicit request. Ask before destructive
  operations, broad formatting churn, dependency replacement, data migration,
  public contract changes, or unrelated expansion.

## Choose Context By Task

| Situation | Start here |
| --- | --- |
| Resume or locate project context | `07-startup.md`, `01-purpose.md` or `02-repository-map.md` and relevant project memory. |
| Implement, fix, or refactor | The affected contract, Code-Change Gate in `03-rule-precedence.md`, and `patterns/ARCHITECTURE_AND_CODE_QUALITY.md`. |
| Author reusable content or manage context | `04-content-and-authoring.md` or `06-tool-usage-and-token-economy.md`. |
| Test, verify, or finish | Project runbook and `09-testing.md`, `15-verification.md` or `15-final-review.md`. For full-system tests use `09-full-testing.md`. |
| Build, install, run, deploy, publish or maintain memory | Choose the relevant `09-*.md` module. |
| Configure or work with tasks and sprints | Choose the relevant `08-*.md` module. |
| Windows, Git, scope or private data | `05-windows-command-policy.md`, `16-git-policy.md`, `07-scope-and-evidence.md` or `10-private-scope-and-missing-context.md`. |
| Update instructions or use UI | `14-update-intake.md` or `12-ui-and-focus.md`. |
| Communication, roles, product engineering, game modding or Unity | Choose the relevant `11-*.md`, `13-*.md` or `17-*.md` through `20-*.md` module. |

All paths above are under `patterns/AGENTS_RUNTIME/`. The legacy combined 07/08/09
files are compatibility indexes only and contain no operational rules.

## Project Memory And Working Areas

- Source: `src/`; tests: `test/`; build artifacts: `artifacts/` (ignored); diagnostic evidence: `diagnostics/` (ignored); packaging source assets: `build/`.
- Summaries: `tools/summary/`; durable project knowledge:
  `tools/project-memory/`; reusable tooling: `tools/`.
- Put product behavior, business rules, workflow contracts, architecture
  decisions, and verified implementation findings in project memory. Put normal
  documentation in `README.md`, `docs/`, and runbooks.
- Preserve text encodings. On Windows, send non-ASCII API/admin write bodies as
  explicit UTF-8 bytes with `charset=utf-8` or via Node `fetch`, then read back
  and check for replacement characters or mojibake.

## Local Commands

TODO: record install/run/test/build/log commands in the runbook or package config.
