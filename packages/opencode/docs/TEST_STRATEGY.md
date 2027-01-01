# Test Strategy

Deterministic by construction: injected clocks everywhere; no paid models; unit/integration/property/web/TUI suites use no sleeps — the real-host runtime E2E additionally uses fixed `settle()` pauses where the host's own retry/grind timing cannot be observed conditionally, and the Desktop E2E allows the window's 1 s cache poll to hydrate before opening a flow after an externally written settings change (polling is used wherever a condition exists).

## Layers

1. **Unit** — every module in `packages/core`, `packages/opencode`, and `packages/pi`; 100% statement/branch/function/line coverage gate on first-party code (ADP-037). No blanket excludes; entrypoints (`index.ts`, `tui.tsx`, `src/ui/gui/desktop.ts`) are covered through wiring tests, not excluded. The TUI footer status chip is unit-covered at the wiring level (both slots registered, dispose, settings-changed refetch) plus the pure `chipFor` label/color mapping; the PTY E2E journeys assert the rendered chip too.
2. **Property / state-machine** — `fast-check` (ADP-038): classification totality; health-state legality; scheduler invariants (unavailable/incompatible resources never selected; infrastructure failure never changes model sets or escalates; observe≡active decisions; observe never changes execution; pins always win with global > session > agent > default; model pin never fails over; no cross-set borrowing; broken set pin waits; bounded loops terminate; half-open admits exactly one probe; preferred resources return only at safe boundaries; no impossible health transitions; `defaultSetId` always references an existing `agentSelectable` set or is null; duplicate set ids/labels or exact duplicate models never persist); receipt no-secrets/boundedness.
3. **Integration** — real seams with fake adapters: scheduler→health→state; model-set resolution and default lifecycle; retry hook policy→adapter; rpc validation; settings v0–v2→v3 migration and legacy session route-request migration; restart round-trips; fail-open (throwing dependencies → defer).
4. **Fault injection** — deterministic provider fixture + clock: 429, quota reset, 503, timeout, disconnect, malformed error, context rejection, auth failure, recovery-after-N, concurrent sessions, child-session failure, OpenCode restart, Adaptive internal exception.
5. **Packed-plugin** — `@coool/opencode-plugin-test` packed mode against real isolated OpenCode hosts: targets 2.2.1, current, latest; surfaces server/rpc (the `tui` surface is not declared for packed-plugin harness — interactive TUI is proven in the Termwright E2E layer below); behavioral scenarios (fresh-install v3 settings with starter sets/default Standard/observe/pins off, settings round-trip via rpc including per-field invalid-patch rejection, model-set CRUD and description, session-pin get/set and changed event, status mirror grouped by set, receipts.list, unknown-method rejection, host session API still works) — not just "plugin becomes active" (ADP-040).
6. **Runtime E2E (real host + fake provider)** — runtime scenario list below (ADP-041).
7. **Web E2E (Playwright)** — real OpenCode Web UI + built workspace plugin; Chromium desktop, Chromium narrow 390x844 and WebKit; semantic locators; zero retries; condition waits; retained artifacts; screenshot checks as secondary assertions (ADP-042).
8. **TUI E2E (Termwright)** — real PTY at 80x24, 100x30 and 200x50; global and project-local installs; condition-based waits only; keyboard-only flows; reconnect/restart; failure artifacts (ADP-043).
9. **Desktop E2E (real application)** — real OpenCode Desktop app via Rune's inspection protocol, built plugin loaded through `--plugin-dir`; the release gate (`ADAPTIVE_REQUIRE_DESKTOP_E2E=1`) fails rather than silently skipping when the app/bundle is missing (ADP-034/050/074).
10. **GUI stand-in E2E** — minimal Desktop contract stand-in wired to a real OpenCode server and real RPC/catalog, running the shared flow against both source and built Psychoscript bundle; 100% coverage of `src/ui/gui/**` (ADP-034). The Desktop synchronous cache (`src/ui/gui/cache.ts`) is covered by direct unit tests and a hydrated-cache journey for reads, optimistic writes, session-prefetch branches, doctor/parked actions, and the add-model catalog fallback.
11. **Cross-surface E2E** — real hosts prove server truth in both directions: Desktop↔Web, Desktop↔TUI, Web↔TUI, and Pi two-process file sharing (ADP-044).
12. **Headless** — full active recovery flow with no UI surface loaded (ADP-045).

## Runtime E2E scenarios (ADP-041)

Real-host coverage (`test/runtime-e2e/` against `opencode serve` + the deterministic fake provider; supervision, routing, lifecycle, rpc, capacity, session-modes, `set-*`, `failure-modes`, `durability-and-modes`, `wake`, `coexistence` and related files, migrated to the unified model-set/pin vocabulary):

- **Install defaults and settings contract** — fresh install is Observe with three empty `Agent can choose` starter sets Quick/Standard/Advanced, default Standard, global pin off, invite pending; v3 persisted settings round-trip; invalid patches fail per field without writes; v0–v2 tier/manual-set settings migrate to unified sets (`quick`/`standard`/`advanced` agent-selectable, old manual sets Pin only, old global pin to a model pin, old default/default promotion, legacy receipts kept verbatim), and migration is idempotent across restart (ADP-029/032/036/070/072).
- **Model-set routing and default lifecycle** — validated routes use the resolved set's configured order only; empty sets, empty default, missing default and no sets defer to OpenCode; marking a default is atomic, demoting the default requires a replacement or explicit no-default (cancel aborts), deleting the default promotes the first remaining usable `Agent can choose` set else the first remaining selectable set else no default, and adding models later never auto-defaults (ADP-002/003/005/071/073).
- **Pin precedence and tri-state pins** — global pin > nearest session pin > pending agent selection > default > defer; model pin selects exactly that model/variant and never fails over or parks (unavailable/incompatible pin defers visibly); set pin stays inside the set including `Pin only`; global pin overrides a session pin while the session pin remains editable and dormant, then applies when global clears; `session-pin.get/set` validates missing/empty sets and malformed models, persists across restart and shares across the host's two plugin instances via `session-pin-changed` (ADP-067/028).
- **Broken set pin and deletion consequences** — a missing or empty pinned set waits visibly with no fallback, remap or cross-set borrowing; deleting a set referenced by pins or parked work leaves the dangling reference visible and held; the picker/status offers Choose another / Clear pin (ADP-070/073/066).
- **Horizontal recovery inside a set** — same-set fallback through 429/quota/timeout/503/outage, Retry-After/rate windows, capacity-aware draining results, single half-open probe, preferred resource returns only at the next safe boundary, no capability escalation and no cross-set borrowing; model pins never fail over (ADP-013–022).
- **Durable parking, wake and continuation** — pre-dispatch/admission park behavior (see documented limitations), owned recovery after failures, restart while parked, wake when quota returns (exactly once with the plugin loaded twice and after host restart), broken-pin wait held until fixed, durable tool side effects continued without replaying the original prompt, bounded attempts, user takeover/cancel ends the wait (ADP-023/024/073).
- **Modes** — Off is inert and hides attention; Observe records the identical decision without switching; Active applies at safe boundaries; global and per-session overrides, clearing returns to global, global Off makes override-less and brand-new sessions inert, off parent keeps children off (ADP-029/054/068).
- **Agent tools** — `adaptive_model_sets` returns only usable `Agent can choose` sets with actual models/default/lock state and omits Pin-only/empty sets; `adaptive_select_set` records one-shot `self` or `nextChild` in Active with no pin, replaces a prior pending choice, is a no-op in Observe/Off, revalidates at the boundary, is discarded if invalid or pinned, and never affects the in-flight unit; `nextChild` applies once to the next direct child started or retried by that parent (ADP-055/068).
- **Subagent inheritance** — children route on their parent's effective mode and session pin through the live parent chain; an explicit child override/pin wins; a cleared or deleted parent pin stops applying at the child's next safe boundary (ADP-068).
- **Sensed capacity and health** — a completed turn with x-codex usage headers surfaces used percent and reset time in `status.get` through the bounded capacity mirror; failed turns mark the narrowest resource window and status shows it across the double-instance host behavior (ADP-056/007).
- **RPC surface** — settings/status mirroring, receipts, session-mode and session-pin validation, event propagation, unknown/malformed inputs rejected without writes (ADP-036/030/051).
- **Failure, safety and lifecycle** — timeout 408, mid-stream disconnect, malformed stream, auth 401 never retries/loops; user cancellation never fails over; manual model pick wins; multiple concurrent sessions; subagent units share health; `/goal` survives transitions; fail-open on corrupted persisted settings; stale-ledger coexistence (`/web-adaptive` still registers and works) (ADP-010/011/025/026/028/031/045).
- **Headless** — every scenario runs on bare `opencode serve` with no UI surface (ADP-045 by construction).

Documented limitations (minimal proofs per GOAL):

- **Draining** is unit-covered only: the drain health event has no runtime emitter in the host wiring (verified by source search); no runtime trigger exists.
- **No automatic capability escalation** exists at all: there is no escalation ladder, budget, variant ladder or escalation decision in the scheduler or receipts. Infrastructure failures recover horizontally inside the selected set; poor output surfaces to the orchestrator/user, who may retry another set via a pin or explicit agent selection (ADP-015). Variant availability/compatibility is exercised at the unit layer (`checkCompatibility` tests); strength is never guessed from variant names (ADP-004).
- **Native `/goal` through a mid-goal model transition** is impossible on host 2.2.5: goal auto-continuation turns run inside one execution unit with no prompt hook and no execution boundary between them; the lifecycle `/goal` test instead proves the GOAL.md flow (goal starts → preferred fails → veto → owned recovery continues the goal on the fallback → completes → preferred again at the next boundary) and records the limitation.
- **Compatibility-gate demand is empty in production**: the host exposes no per-episode demand source (tools/modalities/context tokens) in the v2 wiring, so runtime admission passes `demand: {}` and only the availability dimension can fire live; the remaining gate dimensions (tools, modalities, context capacity, variant availability) are exercised at the unit layer (`checkCompatibility` tests). The `drain`/`reset` health-event kinds are likewise requirement-driven surfaces with no runtime producer; capacity signals flow through `CapacityRegistry` directly.
- **Auxiliary requests defer to the host**: compaction/title/generate/summary-class requests do not consume a separate routing tier and are not routed separately (switching the model for an auxiliary request would also move the primary model); Adaptive observes request kinds so a failed auxiliary request is attributed to the model that actually ran it, never quarantining the routed unit's resource (ADP-027). Covered at the unit/integration layer.
- **Before-dispatch parking on OpenCode**: an admission-time `park` decision for a routed set whose models are all blocked is recorded as a receipt while the already-starting episode proceeds on OpenCode's own model (fail-open; the v2 hook cannot hold an episode before dispatch). Explicit broken set pins wait visibly instead of remapping, and persisted parked records arise from owned-recovery failures and terminal availability exhaustion of every model in the set; they resume at idle boundaries or by the wake timer and are proven in the lifecycle/wake/`set-*` runtime journeys.
- **Prompt overhead**: the plugin sends exactly one fixed continuation prompt and nothing else — `test/execution/continuation/execute.test.ts` property-proves every owned prompt is `CONTINUATION_PROMPT` and a generated original never appears, so receipts and operational metadata cannot reach a prompt; the agent only gets the dynamic read-only catalog tool and a short bounded standing note (ADP-052). Routing CPU overhead is bounded by `test/core/scheduler/perf.test.ts` (ADP-053).
- **Headless (ADP-045)** is covered by construction: every runtime E2E scenario runs against bare `opencode serve` with no UI surface loaded (`supervision.test.ts` declares ADP-045).

### Command startup regression: mixed-release process state

The 1.6.1 command outage escaped because the command journeys started isolated
hosts with only the current release. An older release can leave its process-wide
ledger behind when the host loads a newer copy. Reusing the incompatible shape
crashed server setup (`shared.healthResets.set`), removing `/web-adaptive` and the
RPC needed by `/adaptive`. The versioned ledger key fixes that collision.

`test/fixtures/stale-ledger` now publishes the older shape before Adaptive loads:

- `runtime-e2e/coexistence.test.ts` checks command registration, executes a
  `/web-adaptive` mode/pin command, and verifies both project-located RPC access
  and the resulting server state.
- `e2e-tui/tui.spec.ts` opens the actual invitation from the command palette,
  saves it, then reopens the menu and Status dialog via `/adaptive`, for both
  global and project-local installs beside the stale ledger.
- `e2e-web/command.spec.ts` runs every real composer journey beside the stale
  ledger on Chromium desktop/narrow and WebKit (menu discovery, status/help,
  global/session mode and pin changes, validation and invalid arguments).

These suites use the built workspace plugin; the separate packed-plugin matrix
checks installed-package behavior. Fresh-host journeys remain covered by the
other runtime, TUI and web specs. Runtime boot failures now include host plugin
load errors, not just the often-empty stderr stream.

The sandbox project path is canonicalized to match the host's cwd. On macOS,
using the `/var` temp-directory alias instead of `/private/var` made located GUI
RPC calls fail despite healthy host-default RPC. The located-RPC assertion also
guards this harness failure.

## Web E2E journeys (ADP-042)

Real-web coverage (`test/e2e-web/web.spec.ts`, `command.spec.ts`, `sync.spec.ts` via `npm run e2e:web`: Playwright against the real OpenCode v2 web app served by `opencode serve` with the built workspace plugin on an isolated host; Chromium desktop, Chromium narrow 390x844, WebKit; zero retries; condition waits; artifacts):

Password connect → home empty state; wrong password → error state; keyboard-operable connect; server disconnect degrades visibly; settings page reachable and renders at every viewport width; documented settings tabs; model catalog search/empty state; Extensions → Plugins lists `coool.adaptive`; enabling the plugin mounts the **OpenCode Adaptive** settings page with live status/default/pin/model-set rows, mode control and receipts at desktop and narrow widths; plugin RPC integration from page context (`settings.get` defaults, `settings.set` persistence across reload, per-field validation rejection, `status.get` mirroring mode/default/pins/sets/receipts). The Rune canvas renders the host UI and its accessibility DOM mirror is `pointer-events: none`, so interactions click real pointer coordinates and type through the keyboard.

Composer command journeys for `/web-adaptive` at desktop, narrow and WebKit: slash-menu discovery; `status` and `help`; `global mode` / `session mode` including `follow`; `global pin off|set <id>|model <provider/model[@variant]>`; `session pin ...`; invalid/malformed inputs rejected without changing state; persisted real effects verified over RPC. The native mobile mode form is feature-detected and proven as a form posting/applying the global mode with current mode preselected; when forms are unavailable the command falls back to text.

Documented limitations (minimal proofs per GOAL):

- **Plugin GUI surfaces in the browser-served web app**: OpenCode 2.6.6 mounts the same Psychoscript **OpenCode Adaptive** settings page in the browser web app after the plugin-enable prompt; the Web E2E journey asserts the page mounts and renders its status/mode/receipts. Native OpenCode Desktop 2.6.4+ loads the plugin's `./gui-experimental` manifest (`dist/gui/plugin.toml` + `init.js`) and is exercised through the GUI E2E stand-in and the real Desktop application suite below. Visual inspection note: on disconnect the host SPA disables actions ("Add project" greyed) without an error banner — host-UI behavior not Adaptive-owned.
- **Web command reply shape**: a `synthetic` message with `resume: false` only reaches the timeline when it has a `description`, and each message renders as one truncated row inside a collapsed "Updates" group, so replies are posted one line per message.
- **Add model / model search / variants / reorder / remove** as host-web settings journeys: the host web settings expose only the model-catalog picker (search + visibility) and OAuth-managed providers; custom providers are "Manage in opencode.json". Model search and its empty state are covered; Adaptive's own model-set editing is proven in TUI/Desktop/Web-command/GUI-stand-in journeys rather than host provider settings.

## TUI E2E journeys (ADP-043)

Real PTY (Termwright) against the real OpenCode TUI + fake-provider sidecar, with the built workspace plugin mounted (`npm run e2e:tui`). The menu follows the shared intent-first tree: title `Adaptive (<mode>)`; root rows are attention rows first (broken pin, parked work, setup), then **Pin** (or **Global pin** on Home) / **Model sets** / **Mode** / **Status** / **Receipts** / **Diagnostics**; home hides session-only rows instead of showing dead alerts. Operating modes are `off | observe | active` (legacy `control` migrates on read), and a footer status chip (`Adaptive · <mode>`, waiting, or setup hint) renders in both footer slots and tracks `settings-changed` live.

The Status page is a column-aligned table grouped by model set (header row, then one row per configured model with MODEL / SET / HEALTH / STATE columns rendered through a custom full-width dialog; empty sets and missing referenced sets are represented; capacity usage/window/breaker/pin appear in STATE). Journeys cover:

- boot/first-run state: invitation once, starter sets/default Standard, setup attention, chip; keyboard-only command-palette and slash entry with Escape/cancel;
- model sets: list (default, `Agent can choose`/`Pin only`, pinned scope, descriptions, model counts/health, empty sets), create through the text prompt with stable slug id, editor for description/models search+variant/add/order/remove/agent visibility/default/pin/rename(label only)/delete; atomic default switch; demotion requires replacement or no-default with cancel aborting; delete promotion (first usable selectable, else first selectable, else none) and consequences (broken pin notice, parked work held); empty sets not pinnable;
- pin picker tri-state: Off / Pin a model / Pin a model set, usable sets only including `Pin only`, New model set auto-pins after first model; global override visible while session pin remains editable/dormant; broken pin offers repair/Choose another/Clear; clearing restores defaults;
- mode: global and per-session override (follow global), off/observe/active copy, menu title updates across close/reopen;
- status/receipts: health/capacity from a real quota/usage-bearing turn, receipts empty and seeded paging, legacy tier/escalation receipt labels preserved verbatim, plain-language detail;
- diagnostics: Health reset, Parked work resume/cancel, Tool support declaration, Doctor, Preferences; home hides session-only rows;
- model-set routing end to end through a real session turn/provider, deleting a referenced set leaving it visible as missing rather than silently remapped;
- reconnect: background service daemon killed, TUI reports lost transport instead of exiting, a subsequent turn completes through the restarted service; dimension runs at 80x24, 100x30 and 200x50, global and project-local.

Validation errors are not a TUI journey: every TUI flow produces a valid patch by construction; input validation is proven end-to-end by web/GUI invalid-patch journeys and at unit level. Backspace does not navigate host select dialogs — Escape is the only close key (probed on 2.2.5). A synthetic "Back" footer action bound to Backspace was implemented and then removed: the host dispatches bound actions BEFORE the query input, so the binding swallowed the keystroke even when the query had text; a canary journey asserts the menu stays open on Backspace. Host select dialogs always render the Search input — every select shows it; `DialogSelectOptions` exposes no way to hide it. Receipt paging uses footer ACTIONS (`DialogSelectAction`, ctrl+b / ctrl+f), not list items.

Requirements the TUI RPC under test imposes on the sandbox:

- Both global and project-local installs are exercised. RPC calls must carry the TUI location; missing location causes `rpc.unavailable` failures in project-local installs.
- Boot waits for the configured fake model as well as the home prompt; on 2.2.7 the prompt renders first, and submitting before model readiness opens host sign-in.
- The plugin's keymap layer must register with `mode: "global"` (`src/tui.tsx`); the default input-mode scoping keeps the palette from matching the command. Registration is asynchronous after boot, so the suite waits/retries the palette match; the reliable slash path is `/` followed by Enter because typing the full `/adaptive` word races the slash filter.
- `/adaptive` takes no slash arguments, so picking it from the slash menu runs it on that one Enter. A journey launches with a keymap that binds submit differently and asserts the slash pick still opens the invitation.
- The footer chip is unit-covered (slot registration, dispose, live refetch, `chipFor` color mapping); journeys anchor on the same surfaces it reads.

## Desktop E2E journeys (real application, ADP-034/074)

`test/e2e-desktop/desktop.spec.ts` via `npm run e2e:desktop` (builds the plugin, then runs with `ADAPTIVE_REQUIRE_DESKTOP_E2E=1`): launches the real OpenCode Desktop binary on macOS (2.6.4+) against an isolated host and `RUNE_DIRS_ROOT`, loads the built Psychoscript plugin from `--plugin-dir`, and drives the native window through Rune's `--inspect-socket` JSON-RPC input/tree protocol. A host-side CLI version check pins the test server to the app's bundled `opencode-cli` and service registration so Desktop adopts the isolated test service. Journeys cover onboarding/setup; footer chip and composer waiting pill; `/adaptive` modal open/navigate/back/cancel/Escape/reopen with fresh live menu handlers (stale `view.Memo` regression); content-sized modal layout and bounded scroll/wheel; model-sets/model/pin/mode flows including Settings page status rows and direct controls opening the flow at Pins, Model sets, Mode or All controls; table screens back to the menu; live server-backed changes; and settings persistence. Failure artifacts and the real app output are retained.

**Required gate:** when the configured Desktop app, built GUI bundle or inspector is unavailable, `npm run verify` must fail this gate rather than silently report success (ADP-050/074; `ADAPTIVE_REQUIRE_DESKTOP_E2E=1` is set by the package script; `ADAPTIVE_ALLOW_DESKTOP_SKIP=1` is an explicit local-only escape hatch and its use is a skipped gate, not release evidence). Ordinary development may omit the app only when invoking Vitest directly without the require flag; any final release evidence with a skipped Desktop gate is invalid.

## GUI stand-in E2E (adapter coverage)

`test/e2e-gui/gui.spec.ts` via `npm run e2e:gui`: the OpenCode Desktop window host (contract 1.22) is mirrored by a minimal stand-in (`test/e2e-gui/standin.ts`: structural desktop services, dialogs, toasts, sessions, server/model catalog, UI nodes, signal events over the real typed client) wired to a REAL OpenCode server — the real typed client, the real Adaptive RPC and the real `/api/model` catalog. The stand-in mirrors Desktop's persistent flow dialog and validates UI prop types; every journey runs twice, once against the source window half (`src/ui/gui/desktop.ts`, V8 coverage attribution) and once against the built `dist/gui/init.js` loaded through a `require` shim, so the shipped Psychoscript folder entry is held to the same behavior. Journeys cover first-run invitation; empty/populated status alerts, tables, Back/Cancel/Escape; model-set list/editor (create, description, rename with stable id, add with/without variant, move to top/up/down, remove confirm yes/no, agent-selectable/Pin only, default, pin, delete, empty-set behavior, malformed catalog fallbacks); tri-state pins (global/session, deferred global override, broken repin/clear, no-op); global and per-session mode; receipts from a real turn and seeded history with legacy labels; settings page rows and controls, live `settings-changed`, polling and dispose; composer waiting pill; foreign-session ownership. Fault injection wraps the real client (`interceptRpc`) and RPC envelope to cover rejected writes, failing/malformed reads, degraded health/window/breaker/pin snapshots, malformed catalogs, flow failure, fail-open registration and the settings page disconnected state. `src/ui/gui/**` must reach 100% statements/branches/functions/lines in this suite on its own (`vitest --coverage` thresholds in `test/e2e-gui/vitest.config.ts`).

## Cross-surface sync E2E (ADP-044)

Real hosts prove the server is the single source of truth in both directions, using condition-based waits and no fixed sleeps:

- **Desktop↔Web**: a settings/mode/pin/model-set change made in the real Desktop app (or Web) is visible live in the other surface and survives reload/restart.
- **Desktop↔TUI**: a change made through the Desktop flow/settings page is visible on the TUI surface live and after reopen, and the reverse.
- **Web↔TUI**: a change made in the real web app arrives live on the TUI's typed RPC surface, and a change made through the TUI RPC is visible in the web surface (including `sync.spec.ts` Web↔second-client coverage; the second client binds the exact RPC definition `src/tui.tsx` binds). Subscription liveness is proven before each journey with a same-value probe patch (a valid no-op patch still succeeds and emits).
- **Pi two-process**: two independent Pi processes sharing the same adaptive directory see persisted model sets, pins, health, capacity, receipts and parked work with cross-process locking; a change in one is observed by the other and survives restart.

## Pi E2E and packed matrix (ADP-057–065, 074)

Pi's real SDK/faux-provider scenarios, `pi --mode json`/CLI, PTY TUI and packed minimum (1.5.0) + latest matrix are specified in [the Pi test strategy](../../pi/docs/TEST_STRATEGY.md). Shared requirements are also declared by Pi SDK/packed/TUI tests; the traceability surface table in `docs/REQUIREMENTS.md` is the machine-checked contract.

## Deterministic fake provider (ADP-039)

Local OpenAI/OpenCode-compatible HTTP+SSE server scripting: success, streaming, tool calls, partial execution, 429 (+Retry-After), quota/reset headers, 503, timeout, disconnect, malformed response, context rejection, recovery after N calls. Real OpenCode talks to it in E2E; unit/integration layers use in-process fakes typed against the same shapes.

## Traceability (ADP-047)

- Test files, plugin-test scenarios, `vitest.config.ts`, `CONTRIBUTING.md`, and release/tooling scripts declare coverage with a `covers: ["ADP-xxx"]` literal (above the first import).
- `npm run traceability` (`scripts/traceability.ts`) parses `docs/REQUIREMENTS.md` requirement definitions, host applicability scopes and the machine-checked **`## Required E2E surfaces`** table. It fails on: an unknown ADP id (typo gate), a requirement with no declaring files, or an E2E-applicable requirement that no real E2E file declares, or a required surface missing a real E2E mapping for that host. Paths determine real surfaces, not comments: OpenCode `desktop` = `test/e2e-desktop/`, `web` = `test/e2e-web/`, `tui` = `test/e2e-tui/`, `gui` = `test/e2e-gui/`, `runtime` = `test/runtime-e2e/` or `test/plugin-test/`; Pi `sdk` = `test/runtime/` or `test/packed/`, `packed` = `test/packed/` or `test/matrix/`, `tui` = `test/tui/`. Unit declarations never satisfy real E2E. Requirements that are inherently unit-level carry an explicit `NOT_E2E_APPLICABLE` exemption with a why-comment inside the script (safe default: applicable). The report lands in `test-artifacts/traceability.json`.

## Coverage (ADP-037)

Vitest + V8 coverage, thresholds 100/100/100/100 on first-party `src/**`. Only genuinely generated/vendor code may be excluded, clearly identified. No `istanbul ignore`, no empty tests, no implementation-trivia assertions. `npm run coverage` runs the `unit` project only: real-host runtime E2E under V8 instrumentation is pathologically slow and timing-flaky (receipt polling against an instrumented host), and `src/**` coverage is complete from the deterministic suite alone; runtime E2E still runs in every `npm test` and in `npm run verify`.

## Packaging and release gate (ADP-048/050)

- `npm run pack:check` (`scripts/pack-check.ts`): builds a real tarball with `npm pack`, inspects it — required entrypoints (`dist/index.js`, `dist/tui.js`, `dist/rpc.js`, `dist/gui/plugin.toml`, `dist/gui/init.js`, the runtime `.d.ts` files, `LICENSE`, `README.md`, `package.json`), forbidden content (`src/`, `test/`, `docs/`, `scripts/`, `node_modules`, `GOAL.md`, `coverage/`), manifest fields (name / semver version / MIT) — then runs `npm publish --dry-run`. Report artifact: `test-artifacts/pack-check.json`. The static publish contract is additionally asserted in `test/package.test.ts` (exact exports key set, MIT, minimal runtime dependencies).
- `npm run verify -- --all` (`scripts/run.ts` + `scripts/check-plan.ts`) runs the complete gate in one command, aborting at the first failure: root `format:check` → `lint` → `lint:biome` → `typecheck:tooling` → `coverage:tooling`; per selected workspace `typecheck` → `coverage` → `build` → `pack:check` → `plugin-test` → `e2e:runtime` → `e2e:gui` → `e2e:web` → `e2e:tui` (Node 22/24 PATH prefix on newer runtimes, macOS-only PTY) → `e2e:desktop` (required real Desktop gate) → `traceability`. `--pkg opencode` / `--pkg pi` scopes to one workspace. `--skip <step>` is reflected in the verdict as `skipped: ...`; no skipped gate counts as final release evidence. Release tooling (`npm run release`) verifies bumped artifacts before committing/publishing/pushing.

## Regression policy (ADP-046)

Every behavioral bug: failing-first test → fix → wider suite → keep test forever. Enforced in CONTRIBUTING.md and applied throughout the project including the final adversarial review.

## Flakiness rules

Zero retries in E2E; a flaky test is a bug (regression-test it or fix the nondeterminism); all waits are condition-based (`session.wait`, Termwright `wait_for_idle`, Playwright auto-waiting). No silently skipped gates in final evidence (ADP-050); required artifacts and logs are retained under `test-artifacts/`.
