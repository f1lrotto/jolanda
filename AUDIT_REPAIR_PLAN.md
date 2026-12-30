# Audit repairs

Baseline: `8e759d88d1a2cf5ef862390d810b72b5fe8ec6da`.

The coordinator assigns bounded implementation to Sol workers, freezes the combined
candidate for independent review, returns actionable findings to the owning worker,
and repeats relevant checks before release. No commit or push is part of this task.

## Acceptance checklist

- [x] Renew and fence active request/conversation leases; successful long-running
      turns retain accounting and exclusive ownership, and lost ownership stops work.
- [x] Read and revalidate conversation state after locking; concurrent replies cannot
      use stale history or exceed the ten-answer cap.
- [x] Recognize SSE completion, retain terminal usage, and reject premature EOF;
      completed streams do not wait for transport closure.
- [x] Enforce serialized current-content and total text prompt limits, including
      escaping and the minimum supported configuration.
- [x] Keep active reminders visible even when uncertain receipts are retained.
- [x] Atomically admit manual news runs before publisher requests and preserve
      cooldown, request deduplication, revision fencing, and crash safety.
- [x] Restrict news planning to eligible observations and relevant deduplication
      records; preserve durable delivery guarantees.
- [x] Repair the reproduced MongoDB driver cursor timeout bug with a native pnpm
      patch; verify multi-batch transactional reads and preserved timeout behavior.
- [x] Move shared Discord delivery infrastructure to a neutral module and remove
      production helpers used only by obsolete tests.
- [x] Cover startup/shutdown composition and add CI for format, checks, and build.
- [x] Align documentation with actual behavior and author Slovak/English release notes.
- [x] Freeze and independently review the exact candidate, including a high-stakes
      accounting/concurrency pass; resolve actionable findings and re-review changes.
- [x] Run `pnpm format`, `pnpm check`, `pnpm build`, dependency audit, and representative
      demonstrations using isolated state; identify mocks and unavailable live checks.
- [x] Discover and verify the running Jolanda Herdr pane, restart in place, and verify
      MongoDB/Discord startup, command registration, and automatic announcement outcomes.

## Preserved behavior and limits

Keep existing commands, permissions, saved settings, privacy controls, successful-usage
accounting, and conservative handling of uncertain Discord sends. No destructive
migration, forced announcement resend, or new dependency is planned. Long inference
has no arbitrary total/idle deadline; lease renewal must support that existing policy.
Native media sandboxing, provider privacy guarantees, infrastructure backups/alerts,
and production load measurements remain deployment limitations rather than claims
that a source-code repair can establish.

## Evidence

Baseline audit: 1,415 tests passed, 68 live tests skipped; coverage 98.07% lines and
92.38% branches. Type/lint/format/build and production dependency audit passed.
Runtime demonstrations use a disposable MongoDB replica set and synthetic data:

- The identical 150-document transaction fails on the original driver with MongoDB
  error 2, then returns all 150 documents with the patch.
- With 20 active and 20 uncertain reminders, the list returns all 20 active first
  plus five uncertain receipts; both locale renderers fit Discord's limit.
- Two manual-news admissions in the same window return `admitted`, then `busy`.
  Integration also exercises the production news parser with mocked HTTP: the
  first command fetches; the blocked and duplicate commands make no further calls.
- At the minimum 16,000-character prompt configuration, ordinary, escaped, and
  control/Unicode inputs fit the full serialized text budget. Unicode truncation
  retains valid surrogate boundaries.
- Mocked SSE tests demonstrate completion without transport closure and failure
  for EOF before the terminal marker. No provider call is implied.

A real Docker build passed frozen installation, compilation, and production prune
with the driver patch. Production dependency audit reports no known vulnerabilities.
Final gates passed: `pnpm format`, `pnpm check`, `pnpm build`, and `pnpm audit --prod`.
The full suite passed 1,453 tests; 68 opt-in live cases were skipped. Coverage is
95.87% statements, 92.21% branches, 95.90% functions, and 97.85% lines; all thresholds
passed. Sol implementation/review iterations and the independent Astra
accounting/concurrency review finished without remaining actionable findings.

Released `2026-09-20T12:36:28Z` by restarting the verified Jolanda Herdr pane in its
existing directory. The new process logged MongoDB and Discord connections;
command registration completed without errors. One automatic release announcement
was sent, with no rejected, uncertain, failed, or unavailable announcement observed.
Two automatic news deliveries succeeded, and the prior recurring news error did
not recur during the first minute of observation. Other panes were preserved.
No commit or push was performed.

The exact implementation/configuration candidate, highlighted review, and raw
validation/demo/release evidence are retained privately outside Git at:
`~/.local/share/technical-review-recap/discord-factcheck/20260920T124910Z-wnaf82uz/`.
Candidate ID: `sha256:376695ed8cb793d16d4767db82109229b3dce8924e8993d53a293526a333744f`.
The operational checklist itself is excluded from that immutable code capture.
The paid OpenRouter release gate is skipped for this release at the user's request.
