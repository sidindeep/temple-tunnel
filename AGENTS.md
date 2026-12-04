# Agent Instructions

This runtime entrypoint uses focused modules under `patterns/AGENTS_RUNTIME/`.
Load only needed modules; specific project instructions, contracts, memory, and
runbooks override shared defaults.

## Project

Temple Tunnel is a Windows Electron client for VLESS subscriptions and per-app tunneling. Product context: README.md. Entry point: src/main.js. Stack: tools/project-memory/specs/technology-stack.md.

## Goal And Loading Contract

- Define a bounded goal and success criteria. Clarify only material scope gaps.
- Load matching runtime modules before concrete work. For broad or unclear
  tasks, load modules 01, 03, 06 and every matching task module.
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
- Before implementation, fixes, or refactoring, load modules 04, 06, and 15;
  follow the mechanism gate in `patterns/ARCHITECTURE_AND_CODE_QUALITY.md`:
  trace the scenario, correct causes at the contract owner, and justify bypasses.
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

## Runtime Routing

- Purpose, RAG, memory, summaries, connected projects: `01-purpose.md`
- Repository map: `02-repository-map.md`; precedence/scope: `03-rule-precedence.md`
- Authoring, configuration, quality, inventories: `04-content-and-authoring.md`
- Windows shell/networking: `05-windows-command-policy.md`
- Token economy and info/stack/logic/refactor: `06-tool-usage-and-token-economy.md`
- Startup/restore: `07-startup.md`; scope/evidence/cleanup: `07-scope-and-evidence.md`
- Config: `08-config-service.md`; task manager: `08-task-manager.md`; sprints: `08-sprint.md`
- Publication: `09-production.md`; deploy: `09-deploy-gateway.md`; FTP: `09-ftp.md`
- Runtime/restart/defaults: `09-runtime-and-defaults.md`; tester: `09-testing.md`;
  full-system tests: `09-full-testing.md`
- Build/install: `09-build-and-install.md`; memory operations: `09-project-memory-operations.md`
- Private/missing context: `10-private-scope-and-missing-context.md`
- Language: `11-language-preferences.md`; UI: `12-ui-and-focus.md`; progress: `13-progress-updates.md`
- Updates: `14-update-intake.md`; verification: `15-verification.md` and `15-final-review.md`; Git: `16-git-policy.md`
- Roles: `17-agent-role-office.md`; product engineering: `18-startup-product-engineering.md`
- Game modding: `19-game-modding.md`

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
