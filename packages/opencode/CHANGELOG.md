# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] — 2027-01-01

# opencode-adaptive 2.0.0

Adaptive 2.0 replaces capability tiers with user-owned **model sets** and explicit **pins**. A model set is a named, described, ordered list of models (provider/model/variant) marked either `Agent can choose` or `Pin only`. Global and session pins are tri-state: `off`, an exact model, or a model set. Default set, global pin and nearest session pin resolve in that order; otherwise Adaptive defers to OpenCode. There is no automatic capability escalation, tier ladder or cross-set borrowing; infrastructure failures recover horizontally inside the selected set, and a missing or empty pinned set waits visibly as a broken pin.

### Added

- **Model-set domain and settings v3.** Each set has an editable label and description, ordered failover models, and an `Agent can choose` / `Pin only` policy. Empty sets are valid but not routable or pinnable; ids are stable, never reused, and deleting a set keeps dangling pins and parked work visible without remapping.
- **Explicit default set lifecycle.** One optional default set must be `Agent can choose`. Making a set default is atomic; demoting the default requires choosing a replacement or explicitly no default; deleting it promotes the first usable selectable set, else the first selectable set, else none. Adding models never silently changes the default.
- **Tri-state global and session pins.** Global pin outranks the nearest session pin (parent-inherited), which outranks pending agent selection. Session pins are stored under the historical route-request key and migrated on read. Model pins target an exact variant with no failover or parking; set pins fail over inside that set.
- **Agent catalog and one-shot selection tools.** The read-only `adaptive_model_sets` catalog lists usable `Agent can choose` sets with descriptions and model lists; `adaptive_select_set` selects a set for `self` or, on OpenCode, `nextChild`. Selection is Active-only, one-shot, revalidated at the safe boundary and never sticky. Standing session instructions explain the catalog, pin precedence, horizontal recovery and no capability escalation.
- **Shared menu redesign across surfaces.** Desktop GUI, Web GUI/commands, TUI and Pi expose intent-first menus: attention rows for broken pins/parked work/setup, Pin screen with global and this-session scopes, Model sets list/editor with descriptions/default/agent policy, mode-aware status, receipts and diagnostics. Desktop adds a hydrated synchronous cache so Psychoscript dialogs commit reliably, with optimistic validated writes flushed over typed RPC.
- **Pi model sets.** Pi now uses the same model sets, default, pins, menu flow, settings v3 and `adaptive/auto` virtual model as OpenCode; legacy tier/route state migrates on read. Agent selection supports `self` (no `nextChild` on Pi).

### Changed

- `/web-adaptive` supports `global|session mode` and `global|session pin` commands with validation, plus status/help. `status.get` reports unified sets and the scheduler has no escalation path.
- Settings, receipts, parked work and session pins migrate deterministically from v0–v2 data. Historical receipts keep legacy tier/escalation wording verbatim; new receipts use set/pin/default/recovery vocabulary.
- Agent tooling replaces `adaptive_tier` and `adaptive_escalate`; role hints and legacy `agentTiers` are retired without implicit mapping.

### Tests

- 100% statement/branch/function/line coverage for core, OpenCode and Pi, plus property/state-machine invariants for pins, defaults, broken pins, no cross-set borrowing and bounded loops.
- Real-surface E2E: Desktop app, GUI stand-in, Web (desktop + narrow + WebKit), TUI at multiple sizes, runtime server with fake provider, packed plugin targets, cross-surface sync, migration/restart and Pi SDK/PTY/packed matrix.
- Surface-aware traceability requires every declared requirement surface to be exercised by real E2E files.

### Shared core

- feat: unify model sets and explicit pins across hosts (b0a81d9)

## [1.9.0] — 2026-12-27

# opencode-adaptive 1.9.0

Adaptive now works from the official OpenCode mobile apps: `/web-adaptive`
answers with a native mode picker instead of a wall of text, and a phone that is
paired to your computer tells you when a session parks and when it starts again.

### Added

- **Native mode picker.** `/web-adaptive` posts one `mode` form — `off`,
  `observe` and `active` as tappable rows, the current mode preselected, and the
  mode plus resource summary as the header. The mobile apps and the web UI
  render it as a request dock above the composer; picking a row and sending it
  applies the mode through the same settings patch as every other surface and
  confirms in the session. The form carries metadata, so a reply to an agent's
  own question can never be mistaken for a mode switch.
- **Park and resume notifications.** A parked session finishes no turn, so the
  host's own "session finished" push never fires and the phone just looks
  stalled. Adaptive now sends one notification per parked session — _waiting ·
  resumes 18:42_ — and clears it when the session resumes, when you take it
  over, or when you cancel the wait. The note is keyed by session, so a re-park
  replaces it rather than stacking, and a clear never overtakes the send it
  belongs to.

Both surfaces are feature-detected, because the plugin's supported floor
predates both host domains. A host without forms keeps the text status; a
computer with no paired phone loses only the notification. Neither is
load-bearing: a failed notification or a failed form post never blocks parking,
resuming, takeover, cancellation or the text command.

### Tests

- Unit coverage for the form shape and fallbacks (host without forms, failed
  post, unreadable status), mode application and confirmation, foreign and
  expired forms, and non-mode answers.
- Unit coverage for the push adapter (label, attention, unknown resume time,
  per-session ordering, clear after a failed send) and for every settlement
  path in the supervisor: park, resume, takeover, cancellation, budget
  exhaustion, and a failed resume that parks again.
- A real-host web E2E posts the picker in a browser, selects a row, sends the
  form and asserts the server's mode changed.

## [1.8.1] — 2026-12-27

# opencode-adaptive 1.8.1

A session switched to **off** now keeps the subagents it spawns off as well.

### Fixed

- A subagent whose creation and first turn reached the supervisor at the same
  time could still be routed and switched while its parent session was off.
  The parent link is now resolved before the effective mode is decided, and a
  report that arrives while that link is still being read waits for the read
  instead of falling back to the global mode. An off session stays fully
  inert — no model switch and no receipt — for itself and for everything it
  spawns.

### Tests

- A unit regression reproduces the racing reports that previously switched the
  child, and a real-host E2E has an off parent spawn a subagent through the
  host's own tool and asserts that no turn leaves the host's default model.

## [1.8.0] — 2026-12-26

# opencode-adaptive 1.8.0

Manual, user-named **model sets** join the capability ladder: route a session to
a named list of models and it stays on that list — no escalation, no borrowing —
while staying durable across quota exhaustion, set deletion and restarts.

### Added

- Manual model sets: a named, ordered list of models you pick per session
  (`/adaptive` → **Models** → **New model set…**). A set never enters the
  automatic ladder, never escalates, and never borrows another route's models.
  Quota exhaustion parks the work and resumes it on the set's own models;
  deleting a set while work waits on it holds that work until the set returns.
  Sets appear in Status, Doctor, receipts, and subagent inheritance.
- The TUI gained a custom single-line input dialog for naming and renaming a
  set; the Desktop flow gained the matching input screen.
- Subagent sessions inherit their parent session's effective mode and route
  through the live parent chain (bounded and cycle-safe); a child's own request
  wins, and a cleared parent request returns it to the ladder.

### Changed

- Sticky per-session **tier requests** are generalised to **route requests**
  that name either a capability tier or a manual model set. The TUI entry is
  now **This session**.
- RPC methods `tier-request.get` / `tier-request.set` are now
  `route-request.get` / `route-request.set`, and the `tier-request-changed`
  event is now `route-request-changed`. This is a wire break for third-party
  RPC clients; the TUI and Desktop GUIs ship in the same plugin, and persisted
  state (settings, parked work, receipts, requests) migrates on read with the
  storage keys unchanged.
- Settings, parked work, receipts, and route requests are now version 2
  payloads; version-1 state migrates without loss.

### Shared core

- feat: add manual model sets across core, OpenCode and Pi (07ec1fa)

## [1.7.0] — 2026-12-21

# opencode-adaptive 1.7.0

OpenCode Desktop 2.6.4+ now loads Adaptive's native GUI through the
Psychoscript plugin API. Desktop gets the **OpenCode Adaptive** settings page,
the `/adaptive` dialog flow from the command palette or composer slash menu, a
composer-toolbar chip matching the TUI footer, and the waiting pill for parked
sessions. The legacy CommonJS GUI bundle that OpenCode 2.6.4 no longer loads is
replaced by a packaged `plugin.toml` manifest and window entry.

### Added

- OpenCode Desktop 2.6.4+ support: the package exports a Psychoscript
  `./gui-experimental` manifest (`dist/gui/plugin.toml` + `init.js`) with
  `server-rpc` permission. Desktop shows the native settings page, the
  `/adaptive` command, a footer status chip (`Adaptive · observe`, `active`,
  `off`, waiting, or set-up hint) and the waiting pill for parked sessions.
  Click the footer chip to open the dialog flow.
- Real Desktop end-to-end suite (`npm run e2e:desktop`): launches the actual
  OpenCode Desktop app against an isolated host with the built plugin loaded,
  and drives its native window through Rune's inspect JSON-RPC protocol. It
  verifies opening the modal, content-sized layout and bounded scrolling,
  nested screens and Back/Cancel, Escape dismissal, closing and reopening with
  working handlers, wheel scrolling, and returning from table screens to the
  menu.
- Desktop installation instructions covering plugin enablement
  (Settings → Plugins, `server-rpc`) and restart/update troubleshooting.

### Fixed

- Closing and reopening the Desktop dialog no longer leaves dead menu items.
  The modal now advances its flow version before every open or screen update,
  so Desktop's versioned `view.Memo` cache rebuilds fresh click handlers.
- Status, Doctor and other table screens render inside the same persistent
  flow modal as menus. **Back** returns to the previous screen and **Cancel**
  closes the whole flow; there is no separate Close button or close/reopen
  race.
- The flow modal uses a content-sized tall layout with bounded scroll
  containers for the option list and tables, so every menu item remains
  reachable without overflowing the window.
- Confirmation dialogs name the primary action by intent — **Continue** for
  first-run setup and **Remove** for removing a model — instead of a generic
  button.

### Changed

- The Desktop adapter is a thin Psychoscript window half over the same shared
  `/adaptive` flow controller as the TUI: typed RPC transport, structural host
  mirrors, and pure view models. The server remains the single source of
  truth.
- The browser-served OpenCode 2.6.6 web UI mounts the same **OpenCode
  Adaptive** settings page after the plugin-enable prompt, and
  `/web-adaptive` remains its in-composer control surface. The web E2E
  journeys now drive the OpenCode 2.6.6 Rune canvas through real pointer
  coordinates and keyboard input, handle the plugin-enable prompt, and match
  the host's current settings and empty-state copy.

### Tests

- Simulated GUI E2E stand-in mirrors the persistent signal-driven dialog and
  versioned `view.Memo` cache; a regression journey would fail if reopening
  reused stale menu handlers.
- Unit and GUI coverage updated for persistent modal screens, Back/Cancel
  actions, table scrolling, confirm labels, and prop validation.
- Real Desktop E2E and the existing GUI E2E remain under the coverage and
  traceability gates.

### Shared core

- feat(core): let dialog flows label their confirm action (00b033d)

## [1.6.11] — 2026-12-18

# opencode-adaptive 1.6.11

Subscription quota limits now fail over reliably, and duplicate plugin
instances no longer re-apply the same switch for one prompt. Both issues
showed up together in the same turn: when a subscription reported a recurring
window the classifier did not recognize, the resource stayed eligible and kept
being chosen; when the host loaded the plugin once per location, every
instance admitted the prompt and wrote its own switch.

### Fixed

- Subscription-limit errors with sized allowance windows — such as Claude's
  "You've hit your 5-hour limit", "7-day limit", or "monthly usage limit" —
  are classified as provider-wide quota exhaustion instead of unknown. A
  provider-declared ISO reset instant is still carried as the health window's
  deadline. Named windows (session, usage, hourly, daily, weekly, monthly) and
  arbitrary duration windows (<N>-hour/day/week/month) share one classifier
  rule, so other subscription windows do not need a hardcoded list.
- Duplicate plugin instances no longer admit and switch the same session once
  per loaded location. The host prompt hook now forwards the prompt's message
  id, the shared process ledger elects one instance to handle that prompt, and
  the winning admission is published so the other instances' event pumps skip
  re-routing the same unit. Units without a prompt hook (slash commands and
  shell runs) elect one routing instance at execution-started as well.
- A plugin instance that loses a duplicate prompt election drops any local
  continuation intent for that prompt, so the next fresh user prompt is not
  mistaken for a continuation.
- The shared process ledger shape version is bumped to `/7` so older plugin
  copies loaded beside this one do not share an incompatible ledger.

### Tests

- Classification coverage for the live 5-hour error, 7-day, 24-hour, monthly
  usage, and hourly subscription windows, plus the non-qualifying named-model
  forms that must stay model-scoped.
- Terminal recovery coverage: a 5-hour subscription limit quarantines the
  provider and continues the work on another provider without another user
  prompt.
- Duplicate-instance admission coverage across five plugin instances: one
  prompt hook switches and records once, the others skip event-pump routing
  (active and observe modes), and a unit with no prompt hook is routed once.
- Ledger coverage for prompt-message election, TTL expiry, unit routing
  election, and read-once prompt admission delivery.

### Shared core

- fix: fail over sized subscription limits and dedupe admissions (ae5c16c)

## [1.6.10] — 2026-12-13

# opencode-adaptive 1.6.10

An agent can still declare the tier of the task it is starting, but the
declaration no longer pins the session. `adaptive_tier` used to persist a
sticky per-session request that outlived the turn: during a long autonomous run
it could hold a session on advanced until someone cleared it, and clearing a
model pin in the UI did not undo it. The declaration now applies to exactly the
next admission and is then spent.

### Fixed

- The agent's `adaptive_tier` request is one-shot and kept in memory only: it
  steers the session's next new-unit admission, then disappears. It is never
  written to the tier-request store, so a restart drops it and it cannot act as
  a pin.
- A pinned model, your own sticky tier request (`/adaptive` → **Tier**), and a
  manual model pick still win: an agent declaration never overrides them.
- Taking the session over, changing its mode, or the session ending clears any
  pending agent declaration.

### Tests

- One-shot coverage: the declaration routes exactly one admission, the next
  admission follows the routing ladder again, and a restart drops it.
- Precedence coverage: a user tier request and a manual model pick outrank the
  agent's declaration, and a live session keeps a pending declaration while a
  dead session's is swept.

### Shared core

- fix: make the agent tier declaration one-shot (2964bac)

## [1.6.9] — 2026-12-13

# opencode-adaptive 1.6.9

Waiting for quota no longer spins the CPU. When every model was out of quota
and the next resumed model could not be routed by the host, Adaptive
re-prompted the session about once per second — park, resume, fail, idle,
resume — until its 96-attempt budget ran out, with every plugin instance
rewriting receipts and health on each pass. Waiting now stays quiet: a resume
that fails backs off before the next attempt, and a model the host cannot
route stops being re-admitted.

### Fixed

- An idle sweep respects the backoff of a resume that just failed. The host
  reports idle for the failed turn immediately after the prompt rejects, and
  the idle sweep used to re-prompt the re-parked record at once. Idle now waits
  out the same exponential backoff the wake timer uses; the first resume after
  a park is still immediate.
- The host's `provider.no-route` failure is classified as an outage of the
  model that could not be routed, so that model degrades and counts toward
  its breaker instead of staying healthy and being selected again. It remains
  an availability fault: horizontal failover, never capability escalation, and
  the breaker admits the model again once the host's catalog recovers.

### Tests

- Idle-after-failed-resume coverage: the idle arriving after a rejected
  continuation prompts nothing until the backoff elapses, then resumes once.
- No-route coverage: the classification maps to a definitive outage, and a
  session whose models keep failing to route trips both breakers and parks
  instead of re-admitting a model the host cannot route.

### Shared core

- fix: bound the host no-route prompt/fail loop (79d22f5)

## [1.6.8] — 2026-12-11

# opencode-adaptive 1.6.8

A background compaction failure no longer quarantines the model the session was
routed to. After the host's compaction hit the OpenAI quota, Adaptive blamed the
models it had routed to next, marked DeepSeek and GLM exhausted in turn, and
parked an advanced tier whose models had never been called. The failure now
lands on the compaction model, so the session keeps a provider that still has
quota and recovers on its own.

### Fixed

- A failed auxiliary request is attributed to the model that actually ran it,
  not to the session's routed unit model. The host reports a background
  compaction failure as the session's execution failure without naming a
  model; Adaptive reads the model from the `model.request` hook's `compaction`
  request instead.
- HTTP-response and retry-hook evidence follows the same attribution, so a
  compaction rate limit quarantines only the compaction model. Primary-request
  failures still quarantine and fail over the routed unit as before.

### Tests

- Compaction-attribution coverage: a compaction failing on another model
  leaves the routed model healthy and the session on its provider, repeated
  rounds never park the tier, primary failures still switch, and a 429 on the
  compaction request marks only that model rate-limited.

### Shared core

- fix: resume machine-paused goals without an event (a2c2817)

## [1.6.7] — 2026-12-10

# opencode-adaptive 1.6.7

Goals and their subagents now come back on their own after the host restarts,
after the host's own goal hook fails, and after a failure whose report never
reached Adaptive. The long stall this fixes was a full host disk: the host
could not publish execution events and Adaptive could not persist receipts or
parked work, so nothing existed to retry.

### Fixed

- A goal the host paused over a machine-written reason is resumed even when no
  execution report arrives: server restart (`The server restarted while the
goal was active`), a throwing goal hook (`The goal stopped after an error`),
  and a reviewer reply outside its verdict grammar (`The goal reviewer gave no
usable verdict`). A bounded watch checks quiet top-level sessions every five
  minutes and resumes those goals, so a lost event or a plugin reload no longer
  leaves the orchestrator and its subagents idle until someone checks.
- The watch never overrides human decisions: user pauses, user stops, round
  limits, oversized reviewer requests and "not making progress" pauses stay
  paused. Each goal spends at most three automatic resumes, refilling one per
  thirty quiet minutes.
- Parked work still owns the wake timer; the goal watch only runs when nothing
  is parked, defers to the instance that hears the host, and skips sessions
  with an active unit, a pending recovery, or recent activity.

### Tests

- Goal-watch coverage for machine pauses, deliberate pauses, quiet-window and
  mode filtering, budget exhaustion and refill, parked suppression, live
  instance deferral, disposal, and fail-open reads and resumes.
- Core tests for the extended pause policy and the resume budget.

### Shared core

- fix: resume machine-paused goals without an event (a2c2817)

### Fixed

- A goal paused while no report could reach Adaptive now comes back on its
  own. The host pauses goals by itself on a server restart, on a goal-hook
  error (the reviewer's own provider call failing), and on an unusable
  reviewer verdict; when the host's storage was failing (ENOSPC), even the
  session-failure pause never surfaced as an event, so the goal stayed paused
  until a human looked — which, for a goal that orchestrates subagents, also
  left every subagent idle. An eventless goal watch reads quiet top-level
  sessions on the existing wake timer and resumes only the pauses the host
  writes on its own, spending a per-session burst of three resumes that
  refills one per 30 quiet minutes. User pauses, user stops, round limits,
  too-large reviewer requests, and "not making progress" verdicts stay
  paused. While wakeable parked work exists it still owns the timer, so the
  two resume paths never land continuations on the same boundary.

## [1.6.6] — 2026-12-05

# opencode-adaptive 1.6.6

A provider whose OAuth session expired no longer strands the session: Adaptive
quarantines that credential and continues the work on the next resource of the
same tier.

### Fixed

- "Failed to authenticate: OAuth session expired and could not be refreshed"
  now counts as a definitive authentication failure. The host reports it as a
  status-less `provider.unknown` error, which Adaptive classified as unknown,
  so the dead provider stayed eligible and the session stopped. The OpenCode
  adapter now recognizes the narrow expired-credential wording, the resource is
  quarantined, and the unit continues from session state on the next usable
  rung of the same tier. Capability is never escalated, OBSERVE records the
  same admission without applying it, and the per-task recovery budget still
  bounds the ladder. Generic text such as "Unauthorized" still cannot
  quarantine a resource.
- The textual last resort now also reads "authenticate" as an authentication
  failure, so receipts and the status view name the cause instead of showing
  `unknown`.

### Shared core

- fix: continue on a sibling when an OAuth session expires (7103e6c)

## [1.6.5] — 2026-11-24

# opencode-adaptive 1.6.5

Rate limits and quota closures now recover the way the field needed: a
terminal rate limit fails over within its tier, a provider's stated reset time
bounds the quarantine, a topped-up account is usable again on the next
request, and duplicate plugin instances agree on every steering choice.
Orchestrators also learn that a failed subagent attempt is not a lost one.

### Fixed

- A terminal rate limit now fails over within the unit's tier, the same way
  terminal quota exhaustion already did. When the host gives up with a
  free-text rate-limit reply (no HTTP status, so its retry hook is never
  invoked), Adaptive quarantines the model and continues from session state
  on the next usable rung of the same tier instead of leaving the session
  failed. Capability is never escalated, OBSERVE records the same admission
  without applying it, and the per-task recovery budget still bounds the
  ladder.
- A provider-declared reset instant ("Resets at 2026-11-23T16:00:00.000Z")
  now bounds the health window instead of the default burst-sized one. An
  account closed for hours is no longer re-probed every few minutes, and the
  receipts and status view show the real deadline. The instant is clamped to
  the same one-day bound as `Retry-After` and ignored when it already passed;
  localized prose times are still not interpreted.
- A successful request now lifts the quota forecast recorded for its model and
  provider scopes. An account topped up after a quota failure becomes usable
  on the next admission instead of staying quarantined until the old window
  expires; `draining` still requires the operator to lift it.
- A goal the host paused because the session waited on background work
  ("Nothing ran for N minutes while the goal waited on background work") is
  resumed once an owned continuation succeeds. The pause is machine-generated
  like the session-failure one; user pauses, reviewer stalls, round limits,
  and server restarts still stay paused.
- A session that spawns subagents now gets one short standing note that a
  subagent's report is its final result, and one notice when a subagent was
  resumed on another model after an availability failure. The host reports a
  child's failed attempt to its parent before the recovery lands, so an
  orchestrator could read the failure as "the worker died", re-dispatch it, and
  race two workers over the same files.
- A mode, pin or tier request set through one plugin instance now steers the
  other instance that routes the session. The host can load the plugin twice;
  each copy kept its own settings, session modes and tier requests, so the same
  unit could be routed at two different tiers (advanced and standard ladders
  interleaved in production) and manual steering was honored only by the
  instance that received it.
- A disposed plugin instance's owned switch or continuation mark no longer
  steers the surviving instance, so a stale mark cannot absorb the next real
  prompt.

### Tests

- Terminal availability recovery covers quota and rate-limit replies, OBSERVE
  parity, the bounded ladder, and fail-open logging.
- Classifier, health-transition and registry coverage for declared reset
  instants (offsets, clamping, past deadlines, localized prose) and for
  success evidence lifting ancestor quota forecasts without inventing state.
- Goal-resume coverage for the stall-while-waiting pause, with deliberate
  pauses still left alone.
- Parent narration coverage: one standing note per parent, a notice per child
  recovery, silence for top-level sessions, fail-open host errors, and the
  bounded parent map.
- Two-instance steering convergence and departed-instance mark coverage.

### Shared core

- fix: lift quota forecasts on success and narrate subagent recovery (b74cbed)
- fix: recover terminal rate limits and resume stalled goals (51e743d)

## [1.6.4] — 2026-11-22

# opencode-adaptive 1.6.4

Subagents now start on the tier their role asks for, and an interrupted
episode produces exactly one continuation prompt — even when several failures
or duplicate plugin instances report at once.

### Fixed

- Subagent sessions route their first request by the agent's role tier.
  Agent selection is read when the session is created or its agent changes,
  instead of waiting for the first execution report. A subagent that used to
  start on `standard` and only move to its role tier after one request now
  starts on the right resource.
- A failed turn no longer delivers the same "Continue the interrupted work…"
  prompt several times. Concurrent retry hooks, terminal quota reports, and
  escalation paths could all pass the per-instance pending check before its
  marker existed, and the host's duplicate plugin instance kept a separate
  marker. A synchronous, process-wide, token-scoped recovery lease now admits
  one recovery per session; the lease is shared with parked-work resume,
  expires after ten seconds, and is released when the continuation reaches
  the host. The continuation unit's own failure may still supersede the lease,
  so nested recovery keeps working.
- Receipts written by two plugin instances no longer overwrite each other.
  Receipt load-mutate-persist cycles are serialized across instances, and an
  instance reloads the ring when another instance has written since its last
  read, so an admission receipt from each instance survives.
- OpenAI replies saying no credits remain or are left are classified as
  quota exhaustion, so Adaptive fails over to the next configured resource
  instead of retrying the depleted account. This covers both the shared-quota
  message and the textual `no credits remaining` / `no credits left` forms.

### Tests

- Real-subagent lifecycle coverage for rate limiting, shared-quota fallback,
  and an exhausted tier that parks, including the absence of escalation.
- Regression coverage for concurrent retry hooks on one session, duplicate
  plugin instances delivering one continuation, stale-lease takeover, and
  duplicate-instance receipt survival.
- Classifier and subscription-recovery fixtures for OpenAI no-credits replies.

### Shared core

- fix: route subagent first units and dedupe recovery (3347790)

## [1.6.3] — 2026-11-11

# opencode-adaptive 1.6.3

Fixes `/adaptive` doing nothing when picked from the slash menu. The command
was registered as taking arguments, and OpenCode only inserts such commands
into the prompt — running them on the prompt-submit key. With keybinds that
send messages on another key (for example submit on Ctrl+Return and Enter for
a newline), picking `/adaptive` never opened the menu. The command now takes
no arguments: picking it from the slash menu opens the menu immediately, like
the GUI.

Typed `/adaptive <subcommand>` forms are gone from the OpenCode TUI; every
action lives in the `/adaptive` menu (Status, Models, Mode, Tier, Pin,
Receipts, Health, Parked work, Doctor). Doctor hints name menu entries
instead of typed subcommands.

The fix is locked in with a real-PTY journey that launches with a custom
keymap (submit on Ctrl+Return, Enter inserting a newline) and asserts the
slash pick opens the menu.

### Shared core

- fix: open /adaptive from the slash menu on Enter (5cafbea)

### Fixed

- Picking `/adaptive` from the slash menu opens the menu on Enter, even when
  Enter inserts a newline and messages are sent with another key.

### Changed

- Typed `/adaptive <subcommand>` forms are gone from the OpenCode TUI; every
  action lives in the `/adaptive` menu (Status, Health, Parked work, Doctor…).
  Doctor hints name menu entries instead of typed subcommands.

### Tests

- Real-PTY journey with a custom keymap (submit on Ctrl+Return, Enter =
  newline) proves the slash pick opens the menu.

## [1.6.2] — 2026-11-10

# opencode-adaptive 1.6.2

Fixes the `/adaptive` and `/web-adaptive` command outage. When an older
Adaptive release had already run in the same long-lived OpenCode process,
the newer release reused its incompatible process ledger and died during
setup, so neither command existed. The shared ledger key is now versioned.

The outage is locked in with real E2E coverage: runtime, browser and
real-PTY TUI journeys all run beside a stale ledger, runtime boot failures
now surface plugin-load errors, and TUI turn tests wait for the configured
model instead of submitting into the startup window.

### Fixed

- Keep command setup working when an older Adaptive release has left an
  incompatible process ledger in the host. Version the shared ledger key.

### Tests

- Cover stale-ledger coexistence through real TUI `/adaptive` dialogs (global
  and project installs), browser `/web-adaptive` commands, and runtime RPC.
- Include plugin-load failures in runtime E2E startup diagnostics.
- Match sandbox RPC locations to the host's canonical project path on macOS.
- Wait for the configured model before submitting TUI turns, preventing a
  startup race into the host's sign-in flow.

## [1.6.1] — 2026-11-10

# opencode-adaptive 1.6.0

No behavioral changes. This release locks in the multi-provider subscription
experience with a new end-to-end regression suite: a goal configured across
ClaudeAgent / OpenAI subscriptions plus a paid OpenRouter fallback is proven to
walk the ladder in priority order, park and wake through quota resets, resume
across multiple limit changes, route sub-agents on their own tiers, and finish
unattended — including a regression test proving idle wake cycles never burn
the resume budget.

### Shared core

- test: fill behavioral coverage gaps and fix the defects they exposed (d4599b8)
- fix: revive a session-failed goal after owned recovery continues (b10b093)
- fix: keep parked work waiting through multi-hour quota blackouts (b880fc1)
- feat: share health, parked work, doctor and tool-support actions through core (aa864eb)

## [1.6.0] — 2026-11-09

# opencode-adaptive 1.6.0

No behavioral changes. This release locks in the multi-provider subscription
experience with a new end-to-end regression suite: a goal configured across
ClaudeAgent / OpenAI subscriptions plus a paid OpenRouter fallback is proven to
walk the ladder in priority order, park and wake through quota resets, resume
across multiple limit changes, route sub-agents on their own tiers, and finish
unattended — including a regression test proving idle wake cycles never burn
the resume budget.

### Shared core

- docs: record final acceptance verification and release boundary (5bd58cb)
- pi: park, observe, receipts, commands, host matrix and release-gate wiring (350fba1)
- pi: share resource health and recover within the tier (9545c6e)
- core: share failure events and cross-process probe ids; preflight TUI addon (fc9712a)
- pi: add tier and escalation tools with branch-aware task state (3bf8fdc)
- repo: extract shared core and testkit workspaces (c4b8c72)

## [1.5.0] — 2026-11-07

### Added

- Parked work resumes by itself. When every model in a session's tier is out of quota, the session waits and continues on the first model whose quota resets, without a new prompt. Before, parked work only resumed when some other turn finished in that session, which never happens after a failure, so the session stayed stuck. The wake time comes from the quota or rate-limit window, breaker cooldown, or sensed reset time; when nothing says when, Adaptive checks again after 5 minutes, backing off to every 30 minutes. The wait survives an OpenCode restart, and a session is resumed once even when the host loads the plugin twice. Waiting sessions resume independently: one long continued run does not hold up the others. A resume that fails backs off like a wake that found nothing, and a wait that keeps finding no usable model records its receipt once rather than on every check. After 5 resume cycles that each ran out of quota again, Adaptive gives up on that work and records a receipt saying so.
- The waiting session shows it: the TUI footer chip reads `Adaptive · waiting · resumes 18:42` (with a weekday or date when the reset is not today), the GUI composer shows a warning pill, and `status.get` returns `waiting` entries with the session, tier and the time the wake is due.

### Fixed

- A continuation that ran out of quota before the call that started it returned was mistaken for the earlier failure and ignored, leaving the session stuck. It now waits or moves on like any other quota failure.
- When the quota recovery budget for a task was used up, the task stopped silently. It now waits for a reset.
- Sending your own prompt or picking a model yourself in a session with saved work ends the wait, so that work no longer resumes on top of yours. The same goes for cancelling a run or starting one without a prompt (a shell or slash command). This holds in a session Adaptive is not driving (OFF or OBSERVE), and while a resume is still settling. A prompt in a session that never waited costs no extra storage read, so OFF still costs nothing.
- When the host loads the plugin twice, the two instances now share one process-wide record of Adaptive's own model switches and continuations. Before, the instance that heard the host could take a switch or continuation the other one made for a manual pick or a new user prompt, re-routing the unit and suppressing routing for the session. A switch the host rejects or a continuation it never delivers is withdrawn from that record, so the user's next prompt is not mistaken for one. A disposed instance can no longer pose as the one hearing the host, and the status the TUI and GUI read shows the wake time of the instance that will resume.

## [1.4.1] — 2026-11-06

### Fixed

- HTTP 402 (Payment Required) is classified as quota exhaustion for the whole provider. Gateways such as OpenRouter and Ofox, and providers such as Anthropic and DeepSeek, return 402 when the account balance runs out. Adaptive used to treat it as an unknown error, so it was never failed over. Now every model under that provider ID is skipped and work moves to another configured provider. A failure limited to one model still leaves its sibling models under the same provider eligible.

## [1.4.0] — 2026-11-05

### Added

- `/web-adaptive`: a server command for the web UI, including on mobile. The browser app never mounts plugin GUI bundles, but it lists server commands in the composer's slash menu. `/web-adaptive` shows the mode (off, observe, active) and every configured model with its tier and health, followed by help lines for switching. `/web-adaptive on` (same as `active`), `off` and `observe` switch the mode through the same settings write as the RPC, so an open TUI refreshes. Any other argument replies with the usage and changes nothing.
- Playwright web E2E for the command (`test/e2e-web/command.spec.ts`): the real composer's slash menu, status, switching with the server state verified, and the usage reply, at desktop, narrow and WebKit.

### Changed

- The settings write behind the `settings.set` RPC is one shared function (`patchSettings`), used by the RPC and the web command.

## [1.3.0] — 2026-11-04

### Added

- `/adaptive` in the GUI runs the same dialog flow as the TUI (status, models and tiers, mode, tier request, pin, receipts), over the same typed RPC. The settings page stays.
- GUI end-to-end suite (`npm run e2e:gui`): the built GUI bundle runs against a stand-in host wired to a real OpenCode server, with a 100% coverage gate on the GUI and shared-flow sources.

### Changed

- The `/adaptive` flow moved from `src/ui/tui/` to `src/ui/flow/` and is shared by both surfaces.
- The TUI model picker search is a case-insensitive substring match over the model's provider/model id and name.
- The TUI status table renders from the same code path whether or not models are configured.

### Fixed

- The `/adaptive` slash command is registered in the GUI.
- The GUI settings page now calls the Adaptive RPC with the open session's location, as the `/adaptive` flow does. Without it, a project-local install was unreachable whenever the host server's default location was not that project.

### Removed

- Unused code and options in the shared flow (`statusLine`, `validationMessage`, stale-index guards, unused select/confirm options).

## [1.2.3] — 2026-11-03

### Fixed

- A 429 whose message says the quota is spent (for example OpenAI's "You exceeded your current quota, please check your plan and billing details.") now quarantines the resource for the quota window and continues on the next usable resource, instead of being treated as a 30-second rate limit and retried every 30 seconds. 429s that name a rate limit or a per-minute ceiling keep the short window.

## [1.2.2] — 2026-11-03

### Fixed

- Package metadata and release links point at the correct repository (coool-labs/opencode-adaptive).

## [1.2.1] — 2026-11-03

### Fixed

- Terminal quota failures now automatically continue on the next usable resource in the same tier, including failures on a manually selected model. Recovery uses current session state, requires no second user prompt, and has a finite per-task budget.
- Explicit shared subscription/session limits and depleted credit balances quarantine the configured provider; model-specific quota stays model-scoped across variants. Other providers remain independent, even when they offer the same model.
- A blocked manual selection stops suppressing routing after fallback, allowing the preferred resource to return at a later safe boundary when its quota window expires.
- Steering messages during active work no longer re-admit the episode, change its model, or reset recovery budgets. Tier changes apply at the next fresh episode.

### Added

- Real-host regressions for automatic recovery through two exhausted models to a third, manual-pick quota recovery with model/provider scope, and steering that completes without switching models mid-work.
- Deterministic recovery-edge tests for cancellation, OFF/OBSERVE, exhausted tiers, duplicate retry/terminal signals, bounded continuation, and probe release.

## [1.2.0] — 2026-11-03

Fallback correctness for real provider failures, plus real-host end-to-end coverage.

### Fixed

- The classifier recognizes subscription limits as quota exhaustion (ADP-009): "You've hit your session limit · resets …", "usage limit reached", "out of credits", and similar provider phrasings now quarantine the resource with a bounded window instead of reading as an unknown failure, so the next admission falls back to the tier's next resource (verified against the real ChatGPT and Claude session-limit messages).
- A health-blocked manual model pick yields to the configured fallback: the pick suppresses Adaptive's admission only while the picked resource stays usable (ADP-028).
- The tier editor stays on the tier page after each add/move/remove instead of bouncing back to the tier list.

### Added

- Real-host end-to-end coverage (runtime-e2e): provider failure modes (timeout, mid-stream disconnect, malformed response, 401 auth without retry loops), restart durability (settings, modes, tier requests, receipts), manual-selection semantics, once-only breaker counting, and the per-task escalation budget (45 runtime-e2e tests total).

## [1.0.1] — 2026-11-03

Post-release review fixes: correctness, durability, and honest behavior — no new features.

### Fixed

- Tier requests persist through a bounded store (ADP-055): a request recorded through the TUI's RPC instance now reaches the routing instance without a restart (the TUI host loads the plugin twice).
- A preferred resource whose breaker is due for its half-open probe is probed at its preferred position instead of being passed over for a ready sibling — it can actually fail back; probes that never dispatch are released still-due instead of restarting their backoff, and a probe's real outcome reaches the breaker instead of being swallowed by unit cleanup.
- Escalation budget is finite per task (one user prompt and its continuations), not per unit (ADP-015); escalation never targets the resource that failed when the host reports it as variant `default`.
- Quota exhaustion without a reset time is bounded by a default window instead of blocking the resource permanently (ADP-012); persisted parsers reject — rather than rewrite — malformed keys, windows, and usage above 100% (a Codex window reporting >100% voids the snapshot instead of leaving the other window to speak for it).
- Manual model selections are honored (ADP-028): a user pick suppresses Adaptive's prompt admission for the session until a tier request, mode change, or settings pin steers back; auxiliary requests (titles, compaction) no longer overwrite primary model attribution; one failed attempt counts once toward the breaker instead of up to three times.
- Persistent stores (receipts, parked work, session modes, tier requests, capacity, health, settings) serialize their mutations, so concurrent reports can no longer lose updates or duplicate receipt IDs.
- A failed plugin setup rolls back its registrations instead of leaking hooks and subscriptions; cleanup awaits every disposal; hook registration failures roll back already-acquired hooks.
- RPC: the schema gate rejects empty and oversized session identifiers, read failures reach the client through a declared internal error (with their message) instead of a generic defect, and internal failures are logged rather than thrown.
- Interrupted recoveries re-check the session before continuing (user interruption or mode `off` during the settle aborts the recovery); a session-read failure no longer prunes durable state except when the session is truly gone; tracker maps are bounded.
- The TUI carries the host location on every RPC call, so project-local installs reach the handlers; rejected dialogs settle instead of leaving the menu hanging.
- The tier editor refetches settings every pass (no stale rows); the status table renders window/reset times as full dates; receipt reasons are explained honestly (including `pin-incompatible`, `escalation-not-justified`, `escalation-budget-exhausted`); the GUI rolls back an unsaved dropdown after a failed save.
- Packaging: `dist` is cleaned at build (no stale files ship), the Darwin-only PTY is no longer a required devDependency (works on any platform via `npm ci`), and source maps carry their sources.

## [1.0.0] — 2026-11-03

Initial release.

### Added

- Capability-tier routing (`quick` / `standard` / `advanced`) over user-configured ordered resource lists, resolved by a deterministic priority ladder (user pin → session tier request or agent tier hint → default `standard`) with `defer` fallback — no LLM classifier in the routing path.
- Tier requests (ADP-055): the agent declares the current task's tier through the `adaptive_tier` tool (a typed sibling of `adaptive_escalate`, plain JSON Schema, code-mode bundled); the declaration is sticky per session (bounded at 1024, insertion-order evicted, pruned when the session dies), steers admissions between the user pin and default hints, defers with `tier-not-configured` when the requested tier has no configured resources, and is cleared with a null tier.
- Tier menu in the `/adaptive` TUI (ADP-055): inside a session, `Tier` requests a tier for that session (or returns to the routing ladder) over `tier-request.get`/`tier-request.set` with the `tier-request-changed` event.
- Sensed subscription capacity in the Status table (ADP-056): a resource whose provider reports usage headers shows `used N%, resets HH:MM` in its STATE column. Readings persist through a bounded capacity mirror so the instance serving status sees what the observing instance saw (the TUI host loads the plugin twice).
- Biome lint gate (`npm run lint:biome`, config in `biome.json`) alongside ESLint and Prettier: catches style anti-patterns (nested ternaries, parameter reassignment, string concatenation, collapsible ifs); wired into CI and `verify:release`.
- Operating modes `off` / `observe` (default after install, with a one-time dismissible invitation) / `active`; observe and active share one scheduler, so observed decisions are exactly the applied ones.
- Settings persisted under the old `control` mode name migrate to `active` on read; patches must use the current vocabulary.
- Horizontal failure recovery within the required tier: native-retry-aware veto with owned continuation, per-resource circuit breaker with a single half-open probe, recovery of preferred resources at safe boundaries, and durable park/resume of blocked work with clean continuation (never a replayed prompt).
- Capability escalation only on structured evidence (context overflow, content policy, or an explicit agent request through the `adaptive_escalate` tool) with a finite per-episode budget, recorded with reason and evidence.
- Error classification (rate limit, quota exhaustion, outage, timeout, auth, invalid model, context overflow, content policy, user cancellation) with definitive vs. inferred evidence levels.
- Decision receipts: a bounded ring (newest 200) recording admissions, escalations, parks, and recoveries with reasons, visible via TUI/GUI/RPC.
- Typed RPC surface (`settings.get`, `settings.set`, `status.get`, `receipts.list`) with a `settings-changed` event; the server plugin is the single source of truth for TUI and GUI surfaces.
- Per-session operating-mode override (ADP-054): every session can run under a different mode than the global default, managed through the `/adaptive` menu inside a session and the typed RPC surface (`session-mode.get`/`session-mode.set`, `session-mode-changed` event); overrides persist and are pruned when the session dies.
- `/adaptive` TUI command (mode switch, tier editor with model search / reorder / remove / validation, status and receipt inspection) and an experimental GUI settings page.
- Hierarchical resource health (provider → account → model → variant) with narrowest-scope quarantine.
- Capacity awareness from provider response headers (best-effort, never load-bearing).
- Fail-open on internal plugin failure; privacy and configured-provider restrictions fail closed.

[2.0.0]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v2.0.0
[1.9.0]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.9.0
[1.8.1]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.8.1
[1.8.0]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.8.0
[1.7.0]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.7.0
[1.6.11]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.11
[1.6.10]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.10
[1.6.9]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.9
[1.6.8]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.8
[1.6.7]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.7
[1.6.6]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.6
[1.6.5]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.5
[1.6.4]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.4
[1.6.3]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.3
[1.6.2]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.2
[1.6.1]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.1
[1.6.0]: https://github.com/coool-labs/adaptive/releases/tag/opencode-v1.6.0
[1.2.3]: https://github.com/coool-labs/adaptive/releases/tag/v1.2.3
[1.2.2]: https://github.com/coool-labs/adaptive/releases/tag/v1.2.2
[1.2.1]: https://github.com/coool-labs/adaptive/releases/tag/v1.2.1
[1.2.0]: https://github.com/coool-labs/adaptive/releases/tag/v1.2.0
[1.0.1]: https://github.com/coool-labs/adaptive/releases/tag/v1.0.1
[1.0.0]: https://github.com/coool-labs/adaptive/releases/tag/v1.0.0
