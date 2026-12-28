## Verification

Apply the whole-task gate in `03-rule-precedence.md`.

For full scope track areas, entry points, setting owners and consumers in one
inventory with evidence, exclusions, findings and blockers. Keep unchecked
areas open. Search alone cannot verify a fix.

Run required checks and requested full test or release workflows. Otherwise
choose minimal checks by behavior, layers, risk and contract. Skip tests that
only restate trivial reversible edits. Before heavy runs verify authorization,
profile, scope and resource use. If unauthorized, use focused checks.
Repeat or broaden only for changes, failures, open concerns or required gates
within scope. Report gaps and continue independent work.

For behavior/architecture changes, check the pre-edit mechanism mapping, scenario
result, invariants, and side effects under `patterns/ARCHITECTURE_AND_CODE_QUALITY.md`.
Reject undocumented bypasses and tests merely mirroring code. A restored final
state does not prove intermediate effects safe; report live verification gaps.

For an affected module boundary, inspect direct and indirect dependency and call paths.
Verify through the normal entry point that success, failure, and fallback paths
respect the contract and that any bypass stays within its documented scope.

Before replication apply Pilot And Independent Review from the architecture
pattern. Record the counterexample outcome and reviewed revision even with
optional final review off.

For consequential invariants, use controlled cases to show the check accepts a
representative conforming case and detects a representative violation. Reuse
existing evidence when sufficient and report verification gaps.

For configurable behavior, inspect identifier-selected branches, embedded limits,
defaults and mappings, and competing policies. Vary contract data to verify that
the normal entry point uses the authoritative value. Check the documented outcomes
for valid, missing and invalid data. Trace moved rules through old fallback paths.
If target storage is unavailable, verify the prepared data package offline and
report unapplied changes and pending live checks. Follow
`patterns/CONFIGURATION_BOUNDARIES.md`.

For documentation-only changes:

```powershell
git diff --check
```

For larger changes, reread the edited files and confirm links, paths, and
checklists still match the repository layout.

For a meaningful feature, workflow, business-rule, data-model, integration, or
architecture change, compare the scoped diff with the relevant durable
contracts before calling the task complete. Check each changed behavior,
state transition, failure path, invariant, and architecture decision against
the current source and tests. Update the affected focused project-memory spec
in the same scope, or record why an existing spec already covers it. Check
affected user-facing documentation separately, and verify links and current
implementation maps. A report, handoff summary, ticket, or commit message does
not satisfy this contract check. Do not expand the check into a whole-project
audit when the change is narrow.
When a spec is added, renamed, moved, or retired, check the project-memory
README or canonical spec index and its relative links in the same batch.

After API, admin-tool, or service writes that include Russian or other
non-ASCII text, read the saved value back through the API or product UI and
check the stored data, not only terminal display. Treat literal `????`,
replacement characters such as `�` or `пїЅ`, and whole mojibake fragments such
as `Р Сџ`, `Р С™`, `РЎРѓ`, or `РЎвЂљ` where readable text is expected as failures.
Do not flag a single normal Cyrillic letter such as `Р` or `С` by itself as
corruption.

If adding a file under `templates/`, `patterns/`, or `checklists/`, update
`INDEX.md` in the same change.
