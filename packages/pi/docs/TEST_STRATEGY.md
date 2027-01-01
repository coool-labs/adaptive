# Pi test strategy

This is the release acceptance contract, not a claim that every gate has passed.
Pi Adaptive remains private and unpublished until M4–M7 of the
[Pi plan](../../../docs/plans/pi-plugin.md) are complete. Requirements are tracked
in [the shared catalogue](../../../docs/REQUIREMENTS.md), including Pi
ADP-057–065 and the shared model-set requirements ADP-070–074.

## Deterministic unit gate

- Require **100% statements, branches, functions, and lines** on first-party
  production code, including entrypoint wiring. Do not weaken thresholds, add
  blanket exclusions, or use coverage-ignore comments to make a gate pass.
- Exercise public interfaces using structural host fakes, in-memory stores,
  injected IDs, clocks, and timers. The normal unit suite uses no real network,
  wall-clock waits, or sleeps and starts no real host.
- Keep confirmed behavioral bugs as failing-before/passing-after regression
  tests. Test effects and observable results, not internal implementation trivia.
- Use `fast-check` properties/state machines for model-set integrity (stable ids,
  duplicate id/label/model rejection, empty sets non-routable), routing
  precedence (global pin > session pin > agent selection > default > defer),
  exact model pins never failing over, no cross-set borrowing or capability
  escalation, OpenCode/Pi Observe≡Active decision identity, non-interfering
  observation, finite budgets, legal health transitions, and a single half-open
  probe.
- Cover settings migration v0–v2 → v3 (tiers → `quick`/`standard`/`advanced`
  agent-selectable sets, old manual sets → Pin only, old single pin → model pin,
  old route requests/parked references → set pins, legacy virtual
  `adaptive/quick|standard|advanced` selections → set pins, legacy receipts
  unchanged, ids never reused), default-set lifecycle, and rejected malformed
  writes naming the field.
- Cover park → wake → cancel → new-message interleavings, at-most-once wake
  claims, restart before/after reset, owned continuation-token consumption, and
  durable tool side effects. Original prompts must never be replayed after
  partial execution.
- Exercise storage concurrency, crash/stale-lock handling, malformed records,
  fail-open behavior, bounded receipts, and absence of secrets or prompt content
  from the shared parked index.

## Real SDK, faux provider

Use the actual `@earendil-works/pi-coding-agent` and `pi-ai` SDKs with Pi's
scripted faux provider, isolated model/auth/settings state, and local tool
fixtures. This proves the extension contract beyond structural fakes without
calling a paid model.

Required scenarios include:

- Single virtual model `adaptive/auto` routing through unified model sets;
  pinned model, set pin and default-set precedence; legacy selected
  `adaptive/quick`, `adaptive/standard`, `adaptive/advanced` migrated to set
  pins on `quick`/`standard`/`advanced` (never auto-routed tiers); same-model
  tool continuation; physical model selection takes over immediately.
- Agent tools (`adaptive_model_sets` catalog and `adaptive_select_set` self-only):
  catalog omits Pin-only and empty sets; selection is Active-only, refuses when
  a user pin owns routing, applies once at the next prompt and is not sticky;
  Observe/Off selections are no-ops; no LLM or keyword classifier; no automatic
  capability escalation on quality failures.
- Native retry after 429/503 redirects within the selected set and records
  health before re-admission; 429 does not trip the circuit breaker; an exact
  model pin never redirects or parks.
- Non-retried quota/billing failures continue through an owned hidden message,
  with at most two terminal infrastructure restarts per task.
- User abort and permanent auth/configuration errors never cause a recovery loop.
- An exhausted set waits/parks rather than silently borrowing from another set;
  a missing or empty pinned set waits visibly as a broken pin with no remap;
  automatic wakes stop at the bounded give-up budget and are claimed once across
  processes.
- Infrastructure failures never escalate capability or change model sets;
  poor output surfaces to the user/orchestrator. Pins and model-set order remain
  authoritative.
- Observe and active use the same scheduler inputs and decisions, but observe
  does not switch, wait, restart, or dispatch a recovery; Off is inert.
- Routing notes/receipts stay out of model context; the one owned continuation
  message is the documented exception for resuming partial work. Model-set/pin
  receipts and legacy receipt labels remain explainable.

The error corpus in `test/fixtures/pi-errors/` is versioned and source-attributed.
Review each supported Pi version's error construction by hand. Assert the label
of every entry and that no infrastructure entry becomes capability evidence
(ADP-065). A corpus fixture is not a claim of live-provider testing.

## Packed artifact and host matrix

Acceptance uses the **`npm pack` artifact**, not only a source import or an
already-built development directory. Pack inspection must check the extension
entrypoint, declarations, license, README, manifest, and bundled shared core.
Private workspaces and a duplicate host must not become runtime dependencies.

Run isolated real hosts at **Pi 1.5.0 (minimum)** and the resolved **latest**
version. Record the exact resolved versions, package artifact, scenario results,
and `testedUpTo` evidence; never substitute the declared `>=1.5.0 <2` peer range
for a passed matrix. Install through a loopback registry to exercise Pi's package
installer and optional-peer behavior without publishing a package.

The matrix must exercise SDK loading and routed turns, `pi --mode json`/print
execution, and the real interactive TUI in a PTY. Use only a faux provider or
the testkit's deterministic provider on an ephemeral loopback port. Script
success, streaming/tool calls, 429/reset, quota, 503, auth, cancellation, and
recovery rather than relying on a real provider outage.

The matrix journeys cover model-set routing via `adaptive/auto`, persisted
model-set/pin effects, native retry within the set, shared cross-process health,
intake of migrated legacy settings/selection without id reuse, and physical
takeover. Real `npm pack` archives install through the loopback registry.

Headless tests must establish process lifetime explicitly: immediate owned
post-settle recovery can be awaited; a detached delayed callback may encounter a
stale extension context. Long parks must not report success while silently
abandoning the task, prompt for input without a UI, or claim an external wake
daemon exists.

## PTY and UX acceptance

Use Termwright with **Node 24** and its native PTY dependency installed. Run
against the real Pi TUI and packed plugin with an isolated agent directory.
Missing runtime/native prerequisites are a failure or an explicit skip, never
successful UI verification. See [contributor setup](../../../CONTRIBUTING.md).

Required journeys: first-run defaults invitation (observe, empty Quick/Standard/
Advanced starter sets, default Standard, nothing saved without confirmation,
no guessing from configured models, setup attention until a usable default),
routed turn and note, 429 recovery, all-down parked card and wake, Esc during
an in-place wait, manual model takeover, model-set editor persistence
(create/description/models/order/`Agent can choose` or `Pin only`/default/
delete/rename and default promotion), pin tri-state global/session and
broken-pin wait, legacy settings migration, `/adaptive doctor` with a missing
credential, and two processes seeing shared health. Verify `quiet`, `changes`,
and `all` note behavior and that status remains useful without transcript
notes.

Review status, notes, dialogs, and parked cards at **60×24** (narrow),
**80×24**, and **120×40**. Assert content and width, use condition-based waits,
and retain failure artifacts. Fix flaky tests rather than hiding them with
retries. Screenshots/GIFs for the README must come from the completed M6 PTY
review and link to actual retained files; placeholders are not release evidence.

## Safety and privacy

No normal test or release-verification scenario uses paid models or external
telemetry. Unit tests use no network; runtime fixtures bind loopback only.
Fetching host packages for the matrix is test setup, not model traffic. Keep
credentials, prompt content, and raw headers out of logs and shared metadata;
synthetic fixture credentials are local test data only.

## Root verification and publish boundary

Run from the repository root:

```sh
npm test
npm run check -- --pkg pi
npm run verify -- --pkg pi
npm run verify -- --all
```

The completed Pi verification must include formatting, lint, strict typecheck,
100% unit coverage, build, pack checks, real-SDK tests, the packed minimum/latest
matrix, PTY E2E, and requirement traceability. Root verification also protects
OpenCode and shared-core behavior, including the required real Desktop gate on
macOS; a missing required Desktop app/bundle fails the release gate rather than
silently skipping. Traceability must include Pi requirements and real-host
coverage where applicable, following the machine-checked surface table in
`docs/REQUIREMENTS.md` (`sdk`, `packed`, `tui` paths); declaration comments alone
are not proof that scenarios passed.

Retain the exact command, revision/worktree state, resolved host versions,
exit code, and logs under `test-artifacts/run/<workspace>/<step>.log`, plus matrix
and PTY artifacts. Acceptance requires a final root verdict
**`verify: ok (...; skipped: none)`** on the completed release candidate. The
historical M3 verify result does not certify subsequent M4–M8 changes. A scoped
run, dry-run release preview, missing gate, explicit skip, or locally skipped
Desktop gate is not full release evidence.

Documentation preparation does not authorize commits, tags, manifest changes,
or publishing. Keep `private: true` and the README's unpublished warning until
all Pi release gates pass. After evidence review, the separate release workflow
may remove the private flag in its own commit. **Stop for user approval before
`npm run release -- --pi minor`.** Only the release CLI may prepare/verify the
bumped artifacts, commit/tag, publish, and push. After an approved publication,
verify a clean npm install with one routed turn and `/adaptive doctor`.

The release CLI includes other pending publishable packages by default. If only
Pi is approved, explicitly select `--opencode skip --pi minor`; do not bundle an
unapproved OpenCode publication into the first Pi release.
