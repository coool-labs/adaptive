# Changelog

## [Unreleased]

## [2.0.0] — 2027-01-01

# pi-adaptive 2.0.0

Pi 2.0 adopts Adaptive's unified model sets and explicit pins, replacing tiers and the escalation ladder. Pi shares the settings v3 schema, default-set lifecycle and collapse/retention rules with the OpenCode plugin.

### Added

- **Model sets on Pi.** Sets have a label, bounded description, ordered failover models and an `Agent can choose` / `Pin only` policy. The shared `/adaptive` flow supports setup, model-set CRUD, descriptions, default selection, pins, modes, doctor, parked work and receipts with the Pi keyboard/TUI dialogs.
- **Pins and agent selection.** Global/session tri-state pins (`off`, exact model, model set) and one-shot `self` selection via the dynamic model-set catalog tool. Pins outrank agent selection and default; missing/empty pinned sets surface as broken pins.
- **Settings v3 and migration.** Legacy tier lists become `quick`/`standard`/`advanced` agent-selectable sets, old manual sets become `Pin only`, old pins become model pins, and historical receipts remain legacy-labelled. Session state moves to the v2 shape (`mode` + `pin`) while migrating old tier selections.
- **Single `adaptive/auto` virtual model.** Pi no longer exposes per-tier virtual models; physical models still pause immediately as before.

### Changed

- Removed the capability-tier ladder, escalation tool/budget and tier-only split from Pi. Infrastructure failures recover horizontally within the selected set, parking/resuming as needed; quality issues surface to the user or orchestrator.
- Shared `/adaptive` menu copy, attention rows, status and diagnostics match OpenCode and the web/Desktop surfaces.

### Tests

- 100% coverage across Pi source and tests, including settings/session migration, model-set routing, pins, parked-work retention, dialog flow and tools.
- Real Pi SDK/JSON/PTY E2E, packed host matrix against the minimum supported Pi 1.5.0 and latest, restart/migration durability, and two-process shared-file sync.

### Shared core

- feat: unify model sets and explicit pins across hosts (b0a81d9)

## [1.8.1] — 2026-12-27

# pi-adaptive 1.8.1

Pi now carries the same version number as the OpenCode plugin, so one release
train covers both. Routing is unchanged: this is the 1.0.5 work — which never
reached the registry — republished under the shared number.

### Changed

- Settings are now version 2 and share OpenCode's schema: they carry named model
  sets and route requests, and parked/receipt records use a `route` (tier or
  set) reference. Older payloads migrate on read. Pi still routes per tier only:
  it reads and validates model sets so a shared file is never rejected or
  corrupted, but it refuses to write them, and its session Tier control stays
  tier-only.

### Fixed

- An agent's `adaptive_tier` declaration now applies once, to the prompt that
  starts the next task, and is then spent; it is no longer read as a sticky
  session request. Only the user's session Tier (or a pinned virtual model) sets
  a standing tier, so the agent can ask for a tier but cannot pin one.

### Shared core

- feat: add manual model sets across core, OpenCode and Pi (07ec1fa)
- feat(core): let dialog flows label their confirm action (00b033d)
- fix: fail over sized subscription limits and dedupe admissions (ae5c16c)
- fix: make the agent tier declaration one-shot (2964bac)
- fix: bound the host no-route prompt/fail loop (79d22f5)
- fix: resume machine-paused goals without an event (a2c2817)
- fix: continue on a sibling when an OAuth session expires (7103e6c)

## [1.0.5] — 2026-12-26

# pi-adaptive 1.0.5

Settings now travel as version 2 — the same shape OpenCode writes — so a shared
settings file is never rejected or corrupted. Pi stays tier-only this release:
model sets are read and preserved, never written or routed.

### Changed

- Settings are now version 2 and share OpenCode's schema: they carry named model
  sets, route requests and receipt/parking records use a `route` (tier or set)
  reference, and all older payloads migrate on read. Pi routes per tier only
  this release: it reads and validates model sets so a shared file is never
  rejected or corrupted, but it refuses to write them, and its session Tier
  control stays tier-only.

### Fixed

- An agent's `adaptive_tier` declaration now applies once, to the prompt that starts the
  next task, and is then spent; it is no longer read as a sticky session request. Only
  the user's session Tier (or a pinned virtual model) sets a standing tier, so the agent
  can ask for a tier but cannot pin one. The declaration is spent at the next task and
  never outranks a user pin.

### Shared core

- feat: add manual model sets across core, OpenCode and Pi (07ec1fa)
- feat(core): let dialog flows label their confirm action (00b033d)
- fix: fail over sized subscription limits and dedupe admissions (ae5c16c)
- fix: make the agent tier declaration one-shot (2964bac)
- fix: bound the host no-route prompt/fail loop (79d22f5)
- fix: resume machine-paused goals without an event (a2c2817)
- fix: continue on a sibling when an OAuth session expires (7103e6c)

## [1.0.4] — 2026-11-24

# pi-adaptive 1.0.4

A provider's stated reset time now bounds how long a closed account stays
quarantined, and a successful request lifts a stale quota forecast so a
topped-up account is usable again right away.

### Fixed

- A provider reply that names an absolute reset instant
  (`Resets at 2026-11-23T16:00:00Z`) now quarantines the model until that
  instant instead of the default window, so a closed account is not retried
  every few minutes. The window is still capped at one day, an instant already
  in the past falls back to the default window, and localized prose times are
  not interpreted.
- A successful request now lifts the quota forecast recorded for its model and
  provider scopes, so a topped-up account is usable on the next admission
  instead of waiting for the old window to expire. Draining still stays until
  the operator lifts it.

### Tests

- Shared classifier, health-transition and registry coverage for declared
  reset instants and for success evidence lifting ancestor quota forecasts.

### Shared core

- fix: lift quota forecasts on success and narrate subagent recovery (b74cbed)
- fix: recover terminal rate limits and resume stalled goals (51e743d)

## [1.0.3] — 2026-11-22

# pi-adaptive 1.0.3

Pi now recognizes OpenAI's depleted-balance replies as quota exhaustion and
fails over to the next configured provider instead of retrying the account.
Contended state writes also wait long enough for a subagent burst to finish.

### Fixed

- OpenAI replies saying no credits remain or are left are classified as
  quota exhaustion. Both the shared-quota message and the textual
  `no credits remaining` / `no credits left` forms fail over to the next
  configured provider.
- A state-file lock now waits up to three seconds for a live holder. A busy
  subagent burst, or a host under CPU pressure, could previously exceed the
  one-second budget and fail a legitimate write open.

### Tests

- The Pi error corpus and subscription-recovery suite cover the no-credits
  reply and assert the failover.

### Shared core

- fix: route subagent first units and dedupe recovery (3347790)
- fix: open /adaptive from the slash menu on Enter (5cafbea)

## [1.0.2] — 2026-11-11

# pi-adaptive 1.0.2

- Fixes onboarding in hosts that bridge Pi's UI, such as PiChamber. When the
  host cannot draw Adaptive's picker, the dialog is now treated as dismissed
  instead of throwing `Cannot read properties of undefined (reading 'picked')`
  on every session start.
- Doctor hints name `/adaptive` menu entries (Models, Health, Parked work)
  instead of typed subcommands.

### Shared core

- fix: open /adaptive from the slash menu on Enter (5cafbea)

### Changed

- Doctor hints name `/adaptive` menu entries (Models, Health, Parked work)
  instead of typed subcommands.

## [1.0.1] — 2026-11-10

# pi-adaptive 1.0.0

First stable release of Adaptive for Pi. Goals keep running until they are
finished, regardless of how model availability changes behind the scenes:

- Tier routing through the `auto` / `quick` / `standard` / `advanced` virtual
  models, with in-unit stickiness so a productive model is never pulled away
  mid-unit.
- Subscription-first scheduling: configured models fail over within the
  required tier, and exhaustion is recovered horizontally — capability never
  escalates because a subscription ran out.
- Shared health across processes: one session's 429 steers the next session's
  admission instantly, and the half-open breaker admits exactly one probe.
- Non-stop parking semantics: a wake that finds every model still limited
  re-arms for free and never consumes the resume budget; only a resumed run
  that fails again counts. After five failed deliveries the park gives up
  visibly in the transcript and the chip, and `/adaptive resume` still
  dispatches it manually at any time.

### Shared core

- test: fill behavioral coverage gaps and fix the defects they exposed (d4599b8)
- fix: revive a session-failed goal after owned recovery continues (b10b093)
- fix: keep parked work waiting through multi-hour quota blackouts (b880fc1)
- feat: share health, parked work, doctor and tool-support actions through core (aa864eb)

## [1.0.0] — 2026-11-09

# pi-adaptive 1.0.0

First stable release of Adaptive for Pi. Goals keep running until they are
finished, regardless of how model availability changes behind the scenes:

- Tier routing through the `auto` / `quick` / `standard` / `advanced` virtual
  models, with in-unit stickiness so a productive model is never pulled away
  mid-unit.
- Subscription-first scheduling: configured models fail over within the
  required tier, and exhaustion is recovered horizontally — capability never
  escalates because a subscription ran out.
- Shared health across processes: one session's 429 steers the next session's
  admission instantly, and the half-open breaker admits exactly one probe.
- Non-stop parking semantics: a wake that finds every model still limited
  re-arms for free and never consumes the resume budget; only a resumed run
  that fails again counts. After five failed deliveries the park gives up
  visibly in the transcript and the chip, and `/adaptive resume` still
  dispatches it manually at any time.

### Shared core

- docs: record final acceptance verification and release boundary (5bd58cb)
- pi: park, observe, receipts, commands, host matrix and release-gate wiring (350fba1)
- pi: share resource health and recover within the tier (9545c6e)
- core: share failure events and cross-process probe ids; preflight TUI addon (fc9712a)
- pi: add tier and escalation tools with branch-aware task state (3bf8fdc)

Initial Pi integration; not yet published.

- Add four native virtual models: Auto, quick, standard, and advanced.
- Reuse the shared scheduler with configured tier order and explicit tool-capability declarations.
- Add branch-aware `adaptive_tier` and reason/evidence `adaptive_escalate` tools.
- Share resource health and passive provider capacity through locked local state; recover from provider failures within the same tier, with bounded retries, restarts, and wakes.
- Park work when a tier is exhausted: short waits stay in place with a countdown, longer waits are durable, cross-process safe, and resume once; Esc, a new prompt, or a manual model pick cancels.
- Add observe mode (the default), which runs the same scheduler without changing a manually selected model, plus bounded decision receipts and one-line transcript notes (`quiet`, `changes`, `all`).
- Keep one routing footer visible for normal, recovering, escalated, observing, setup, and degraded states, independently of quiet notes; waits and parks take priority in the same item, and model/session changes clear stale status.
- Preserve full-context compatibility in observation and dispatch, including tool-result images and configured thinking variants; virtual models remain active even when observation is disabled globally.
- Persist initial parked prompts through Pi's normal conversation history, and honor the explicit pinned-tier escalation preference without overriding concrete model pins.
- Add `/adaptive` (status, why, tiers, health, resume, cancel, observe on|off, doctor), a first-run tier proposal that saves only after confirmation, and Ctrl+Alt+A.
- Add deterministic tests, real-Pi SDK faux-provider scenarios, a versioned provider-error corpus, a packed minimum/latest host matrix over SDK, JSON, and real-terminal surfaces, and requirement traceability. See the [test strategy](docs/TEST_STRATEGY.md).

[2.0.0]: https://github.com/coool-labs/adaptive/releases/tag/pi-v2.0.0
[1.8.1]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.8.1
[1.0.5]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.0.5
[1.0.4]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.0.4
[1.0.3]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.0.3
[1.0.2]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.0.2
[1.0.1]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.0.1
[1.0.0]: https://github.com/coool-labs/adaptive/releases/tag/pi-v1.0.0
