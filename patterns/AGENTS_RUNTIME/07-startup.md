## Startup, Goal, And Restore

### First Concrete Task

- Greetings, thanks, and status-neutral replies without a task, path, command,
  error, or project question need only a brief reply and a question about what
  comes next. Skip startup restore and project file reads.
- Before task-specific restore, planning, or execution, check accepted updates
  once per chat. Use project-local `tools/get-gi-context.ps1` for GI commands
  and `tools/check-instruction-kit-updates.ps1` for ordinary tasks when present.
  Resolve the shared source independently of the consuming project. Compare
  only the installed version in `tools/project-memory/instruction-kit.json`
  with accepted `VERSION.md` first. If the versions are equal and there are no
  explicit skips, report zero pending and stop the update check without reading
  `CHANGELOG.md`, `INDEX.md`, or migration entries or bodies. Keep explicit
  skips pending at equal versions.
  During startup, skip `updates/`, old chat examples, broad project reads,
  and unrelated repositories.
- If source resolution, refresh, or version reading fails, report the step,
  reason, and unknown pending count. Continue independent work under installed
  rules. A stale cache cannot prove successful startup.
- Report the pending count, including zero, in one compact line or the first
  substantive reply. With a newer version or explicit skips, enumerate and
  read only the pending migrations and apply them before task-specific work.

### Apply And Verify Migrations

- `update_check.enabled: true` authorizes checks and automatic application.
  Missing update-check and auto-apply keys default to true. Only JSON boolean
  `false` at `update_check.enabled` or `update_check.auto_apply_pending_migrations`
  disables application. Cite the metadata path, key, and value for an opt-out.
  Invalid JSON or non-boolean values leave the policy unverified.
- The checker supplies evidence and the agent applies migrations automatically.
  A notice-only helper, unsupported `-Apply`, or missing executor does not
  disable application. Use the checker or read metadata directly if a legacy
  startup helper only announces availability. No additional user command or
  confirmation is required.
- Report a concrete source-access, filesystem, repository-scope, safety, merge,
  or configuration blocker as the reason application did not complete.
  Continue independent work under installed rules. An explicit `gi обновить`
  remains incomplete while application is blocked.
- Follow the accepted `migrations/README.md` applicability contract, including
  for historical Verify And Record sections. Merge the ordered batch, including
  later host adapters. Verify installed files, project-preserving merges, and
  applicable installation checks before `-RecordApplied`. Recheck the version
  and pending count. Missing or conflicting files and failed installation
  checks block recording.
- Report configuration, activation or trust, and live verification for each
  host separately. Codex owns `/hooks`, `hooks/list`, CLI omission, and
  Desktop service checks. OpenCode owns plugin loading and response-loop
  checks. Run source-library regressions during library maintenance. Host
  activation gaps leave runtime unverified and allow recording verified
  installation. Use manual fallback until activation is verified and keep
  explicitly requested runtime checks open. Zero pending does not prove
  runtime readiness.
- For Unity, follow `20-unity-projects.md` after setup or updates and on the
  first task even at equal versions. Reuse setup evidence from bootstrap or
  the context builder.

### Restore And Start Work

- For `gi start`, `gi restore`, and title-only first messages, restore local
  instructions, the latest handoff, and compact Git state. Read the handoff's
  content for the topic, decisions, blockers, and next direction. Keep the
  response compact and defer unrelated runbooks, memory, logs, diffs, and older
  summaries. Treat prior plans and outgoing commits as context. Ask for the
  current task when the user has supplied only a startup command or title.
- Derive the goal and observable completion criteria from the current task.
  Clarify material unknowns while continuing independent work. For a genuinely
  undefined product, establish audience, outcome, and success criteria before
  dependent implementation. Carry a clear bounded task through without
  reconfirmation. Reference the goal in the first planning reply and after
  major changes, then report results and blockers against its criteria.
- Route `gi start sprint`, `gi sprint start`, and equivalents through the
  configured task manager. For `gi local sprint`, `gi sprint local`,
  `gi локальный спринт`, `gi спринт локально`, and equivalents, read the
  routed module and work only from supplied chat context or the documented
  project-local checklist. Keep the task manager untouched.
- For `gi init`, `init`, `инит`, `инициализируй`, or `инит правила`
  targeting the shared source, read local instructions and follow
  `BOOTSTRAP.md` in the active project. This includes
  `https://github.com/Dimosfil/general-instructions.git`,
  `Dimosfil/general-instructions.git`, a Markdown link, a known shared
  checkout or cache, and `GENERAL_INSTRUCTIONS_HOME`. Git initialization,
  OpenCode setup, folder creation, and other project or skill creation require
  their own explicit request.
