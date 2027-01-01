# Requirements

Every requirement is objectively testable. IDs are stable; tests declare `covers: ["ADP-xxx"]` and the traceability gate (`npm run traceability`, part of `npm run verify`) fails if any unknown ID is declared, any requirement lacks a declaring file, or any E2E-applicable requirement — or required surface of it — lacks a real E2E mapping (see TEST_STRATEGY.md §Traceability).

## Host applicability

These scope lists are machine-checked. Every live ID occurs exactly once; the OpenCode and Pi gates enforce their own applicable requirements plus shared ones. ADP-049 remains retired and has no scope.

- [both]: ADP-001 ADP-002 ADP-003 ADP-004 ADP-005 ADP-006 ADP-007 ADP-008 ADP-009 ADP-010 ADP-011 ADP-012 ADP-013 ADP-014 ADP-015 ADP-016 ADP-017 ADP-018 ADP-019 ADP-020 ADP-021 ADP-022 ADP-023 ADP-024 ADP-026 ADP-027 ADP-028 ADP-029 ADP-030 ADP-031 ADP-032 ADP-037 ADP-038 ADP-039 ADP-045 ADP-046 ADP-047 ADP-048 ADP-050 ADP-051 ADP-052 ADP-053 ADP-054 ADP-055 ADP-056 ADP-070 ADP-071 ADP-072 ADP-073 ADP-074
- [opencode]: ADP-025 ADP-033 ADP-034 ADP-035 ADP-036 ADP-040 ADP-041 ADP-042 ADP-043 ADP-044 ADP-066 ADP-067 ADP-068 ADP-069
- [pi]: ADP-057 ADP-058 ADP-059 ADP-060 ADP-061 ADP-062 ADP-063 ADP-064 ADP-065

Host-specific API names below describe each binding, not required APIs in the shared core. OpenCode uses typed RPC and agent tools; Pi uses its extension API and one selected virtual model. Both share the model-set, pin, flow, scheduler and recovery domain.

## Model sets and pins

- **ADP-001** — A work unit is exactly one host execution episode. OpenCode tracks `session.execution.started` through `succeeded`/`failed`/`interrupted`; Pi tracks a user or owned-recovery admission through `agent_settled`. Tool continuations stay in the same unit; a subagent execution is a separate unit; a later goal or owned-recovery continuation is a new unit.
- **ADP-002** — Routing precedence is: global pin → nearest session pin following the live parent chain → pending agent one-shot selection for this work unit → default set → `defer`. Only explicit user controls (global/session pin, or default set) and the agent's own explicit selection tool participate. Role hints and heuristics never outrank the default. There are no capability tiers or automatic escalation steps.
- **ADP-003** — The router may return `defer`: Adaptive gives no reason to override ordinary host behavior. OpenCode keeps its model choice. A selected Pi virtual model has no independent host choice; with no routable set it falls back to compatible configured model-set resources, never an unrelated unconfigured model.
- **ADP-004** — No LLM call and no keyword-list classifier participate in routing or model-set selection.
- **ADP-005** — A model set is the single user-facing object: a stable slug `id` (immutable, never reused, at most 64 chars, lowercase letters/digits/dashes, `auto` disallowed), editable label (1–48 chars, unique), bounded editable description (at most 160 chars), ordered list of configured models `(provider, model, variant)` in failover order, and `agentSelectable` boolean (`Agent can choose` when true, `Pin only` when false). A model list rejects exact duplicates and allows different variants. There are at most 16 sets and 32 models per set. Empty sets are persisted, listed and editable but cannot be routed, selected by the agent or pinned. Set order is creation/settings order; Adaptive never reorders models or sets by cost or heuristic.
- **ADP-006** — A resource is identified by provider / account (when observable) / model / variant (reasoning effort). Similar model names across providers are never treated as equivalent unless the user configures both.
- **ADP-054** — Per-session operating-mode override with the global mode as default: a session's effective mode is its override when set, else the global mode; every session-scoped supervision decision consults the effective mode. Overrides persist, are pruned when the session dies, and are managed through typed RPC and the `/adaptive` menu inside a session. Global Off makes override-less sessions inert — including brand-new sessions before any first prompt.
- **ADP-066** — Model sets are stored in settings and edited through shared flow surfaces, `/web-adaptive` commands and typed RPC. A set is never an automatic escalation source or target and never borrows from another set. Description is edited in the set editor and shown in the list and agent catalog. Deleting a set removes only the definition; pins and parked work referencing it keep that dangling reference visible (never remapped) and ids are never reused. `Pin only` sets are hidden from the agent catalog and selectable only by a user pin.
- **ADP-067** — Pins replace route requests. A pin is tri-state: `off`, `model` (exact provider/model/variant, no failover or Adaptive parking) or `set` (stay in one usable set, including `Pin only`, with horizontal failover/park-resume). Both global pin and per-session pins use this type. Global pin outranks session pin; a global-active session pin remains editable with a dormant `Overridden by global pin` state and applies when global pin is cleared. A missing/invalid global or session pin is a per-field validation error on write if it names an unknown/empty set or malformed model. Session pins are bounded, insertion-order evicted, cleared by `off`, pruned with the session, and shared across plugin instances on the next decision. The typed surface is `session-pin.get`/`session-pin.set` with the `session-pin-changed` event; persisted legacy route-request payloads migrate to set pins on read without changing the storage key.
- **ADP-068** — Subagents inherit their parent's effective operating mode and session pin through the live parent chain in both directions: a child with no override/pin follows the parent, a deleted or cleared parent pin stops applying at the child's next safe boundary, and a parent Off keeps children off. Resolution is bounded (fixed max depth), cycle-safe, and adds no new persisted state; an explicit child override or pin wins. An OpenCode agent `nextChild` selection applies once to the next direct child work unit started or retried by that parent; a child's own selection targets only itself.
- **ADP-070** — Status, attention and copy are unified and mode-aware: never claim `Ready` unless a usable route exists and never say routing "stops" — Adaptive "defers to OpenCode". Attention rows (broken effective pin, parked work count, setup state) appear before ordinary rows but are hidden in Off mode. Setup states cover no sets, empty default, no default with usable sets, only usable Pin-only sets, and only empty non-default sets. Off reports `Adaptive is off — OpenCode handles routing`; Observe says what would happen; Active reports the applied route/wait. Receipts use model-set/pin/default/agent/recovery vocabulary; historical receipts retain legacy tier/escalation labels verbatim without remapping. Diagnostics groups health reset, parked work, tool support, doctor and preferences without dead alerts on home.
- **ADP-071** — Default set lifecycle: `defaultSetId` is one optional `agentSelectable` set; it may be empty pending setup and keeps its marker with a setup warning while admissions defer. Marking a default atomically clears the previous marker. There is no standalone "unset default": demoting the current default to `Pin only` requires choosing another selectable set or explicitly choosing no default (cancelling aborts the whole change). Deleting the default promotes the first remaining usable `Agent can choose` set in list order, else the first remaining `Agent can choose` set (even empty), else no default. Adding models later never auto-assigns a default. Creating a set never makes it default. With no default and usable selectable sets the agent may still choose; a first admission with no selection defers to the host.
- **ADP-072** — Persisted model-set state is versioned with deterministic migration across all surfaces and restart. Settings schema v3 migrates older tier lists to sets `quick`/`standard`/`advanced` with their models and `agentSelectable: true`, old manual sets to `agentSelectable: false` (preserving never-auto-selected semantics), old default to `defaultSetId` when allowed (otherwise the promotion rule), old single-resource global pin to a model pin, old session route requests and parked routes to set references, clears pending legacy agent tier requests, and retires `agentTiers` hints without implicit mapping. Historical receipts stay legacy-labelled. Read paths validate and repair bounded persisted data fail-open; write paths reject malformed payloads naming the field.
- **ADP-073** — Explicit broken-pin behavior: a pinned set that is missing or empty parks/waits visibly with no fallback, remap or cross-set borrowing; existing parked work referencing it is held. The picker/status offers Choose another or Clear pin. A model pin routes exactly that model/variant and never fails over or parks; if it is unavailable or incompatible the scheduler defers rather than choosing another model, and a runtime error stays visible to the host/user. Zero configured sets, zero usable sets or no default never crashes or blocks; Adaptive defers to the host with clear setup copy.

## Health and error classification

- **ADP-007** — Resource health is hierarchical (provider → account → model → variant) with discriminated states `healthy | draining | degraded | rate_limited | quota_exhausted | unavailable | half_open`; quarantine applies at the narrowest scope the evidence justifies.
- **ADP-008** — Error classification precedence: structured host/provider metadata → HTTP status/code → `Retry-After`/reset headers → documented provider-specific metadata → bounded textual classification as last resort only. Missing structured data (including Pi's free-text error surface) never becomes invented certainty. A provider-declared absolute reset instant in the text bounds the availability window the same way a `Retry-After` delay does; localized prose times are not interpreted.
- **ADP-009** — The classifier distinguishes at least: short rate limiting, fixed-window quota exhaustion, provider outage, temporary overload, timeout, authentication failure, invalid model, context overflow, content/policy rejection, user cancellation, unknown.
- **ADP-010** — User cancellation never triggers failover or retry.
- **ADP-011** — All retry/recovery loops are finite and provably bounded; permanent configuration/authentication errors never enter retry loops.
- **ADP-012** — Ambiguous failures do not blacklist an entire provider when narrower evidence exists.

## Recovery behavior

- **ADP-013** — Infrastructure failure (429, quota, timeout, 503, outage) never escalates capability or changes model set; it triggers horizontal recovery within the selected set in configured order.
- **ADP-014** — Horizontal recovery prefers native host retry/model-switch or virtual-model redirect; Adaptive never aborts and replays the original user request once tool side effects exist; completed side effects are treated as durable.
- **ADP-015** — There is no automatic capability escalation ladder and no escalation budget. Poor work output from a model or set is not infrastructure evidence; it surfaces to the orchestrator or user, who may retry a child or next unit on another model set through an explicit agent selection or user pin. No tier names or escalation steps remain in routing or receipts.
- **ADP-016** — Routing happens fresh at each safe work-unit boundary; there is no de-escalation engine and Adaptive never pulls a productive resource away mid-unit to save cost.
- **ADP-017** — A compatibility gate (context capacity, tool use, modalities, model/variant/provider availability) filters candidates before health/preference ranking; only user-configured models are ever eligible.
- **ADP-018** — Preferred-resource recovery: configured order is unchanged; a recovered preferred resource becomes eligible at the next safe boundary; healthy running work is never interrupted for failback.
- **ADP-019** — Circuit breaker: `unavailable` → recovery time → `half_open` → exactly one probe → `healthy` or back to `unavailable`. Concurrent callers cannot create a thundering herd (verified under real concurrency).
- **ADP-020** — Capacity is observed through a `CapacitySensor` boundary (used/remaining ratio, retry-after, reset time, confidence). Codex/ChatGPT support prefers passive header data; if no trustworthy telemetry exists, no estimate is produced. Provider-specific logic stays out of the scheduler.
- **ADP-021** — Draining: `healthy → draining → exhausted` where `draining` admits no new work when an equivalent healthy configured resource exists; no user-facing threshold sliders.
- **ADP-022** — No hidden cross-set borrowing: if the selected set has no available resource, work parks/waits in that set; only an independently justified user pin, default set or explicit agent selection chooses a different set.
- **ADP-023** — Partial-work safety: after tool side effects, Adaptive prefers native continuation; if the retry lifecycle cannot continue, it starts a clean continuation work unit from existing session/workspace state and never replays the original instruction.
- **ADP-024** — Durable park/resume: work with no compatible healthy resource before dispatch is parked with persisted state that survives restart; resumption is a clean continuation, not resurrection of a failed network call. Parked work resumes without user input as soon as a model in its set becomes usable (wake timer; bounded attempts; at most once across plugin instances), a user prompt or manual model pick ends the wait, and the status surfaces show which sessions wait and until when. An idle boundary never undercuts the backoff of a resume that just failed.

## OpenCode compatibility and control

- **ADP-025** — Native `/goal` keeps working while Adaptive is enabled; Adaptive implements no goal engine and survives model transitions during a goal. A goal the host paused over a session failure or over a detected stall while waiting on background work is resumed after an owned continuation succeeds. A bounded, eventless watch over quiet supervised sessions also brings back goals the host paused on its own (server restart, goal-hook error, unusable reviewer verdict) — including pauses whose failure report never reached Adaptive — with a per-session resume budget that refills over time. User pauses, user stops, round limits, too-large reviewer requests, and reviewer "not making progress" verdicts stay paused.
- **ADP-026** — Subagent executions are routed independently and share health state; Adaptive never restructures execution topology.
- **ADP-027** — Auxiliary requests (compaction/title/generate/summary-class) do not consume a separate routing tier and defer to the host's own model choice. A failed auxiliary request is attributed to the model that actually ran it, never to the routed unit model: a compaction failure must not quarantine a resource whose unit never called the provider.
- **ADP-028** — Users can disable Adaptive, switch global/session modes, pin/unpin a model or model set globally or per session, manage model sets/defaults, and inspect why a decision was made; manual intent always wins and Adaptive never fights manual model changes. A settings, session-mode or session-pin change written through either plugin instance takes effect on the other instance's next decision (the host loads the plugin twice).
- **ADP-029** — Modes `off | observe | active`; observe is the default after install and never changes execution; observe and active run the identical scheduler implementation. Off is inert and config edits apply only to future boundaries. Persisted legacy `control` values migrate to `active` on read.
- **ADP-030** — Decision receipts persist bounded local records (work/session identity, set reference, selected resource, decision type, reason, rejected candidates, health/capacity evidence, outcome, timestamp); no secrets, never injected into prompts; bounded retention; nothing leaves the machine. Receipts record pin/default/agent-selection/recovery/failover/parked/defer decisions and legacy tier/escalation records verbatim for history.
- **ADP-031** — Adaptive fails open: internal failures (sensor, receipts, GUI, unknown metadata, optional adapter) log/notify and defer to ordinary host behavior, except privacy/user restrictions (fail closed) and an explicit broken set pin (waits visibly).
- **ADP-032** — First install defaults to observe with three empty `Agent can choose` starter sets (Quick, Standard, Advanced with starter descriptions), default Standard, pins off, and one concise dismissible configuration invitation; no repeated startup toasts. Skipping leaves a persistent setup attention row until a usable default or explicit routing setup exists.

## Agent selection and surfaces

- **ADP-055** — Agent selection has two explicit typed tools, not a classifier. `adaptive_model_sets` is a read-only dynamic catalog returning current mode, lock state/reason and every usable `Agent can choose` set (id, label, description, actual configured models, default marker), omitting `Pin only` and empty sets. `adaptive_select_set` takes `setId` and optional `target` (`self` default, or `nextChild` on OpenCode; Pi exposes `self` only), validates the set at call time, requires Active mode and no active global/session pin, and records at most one pending selection per target; a later valid call replaces an earlier one. Off/Observe return a no-op and enqueue nothing. Pending selections are in-memory, never sticky, cleared on session end/steering/mode changes, and consumed once at the target's next safe boundary after revalidation (pin wins, invalid/empty/pin-only selection is discarded and recorded). They never affect the current in-flight unit or tool continuation. Standing instructions tell the agent it may choose any available model set unless the user pinned one, and that infrastructure failures recover within the set with no automatic capability escalation.
- **ADP-056** — Sensed capacity is visible in the control surfaces: every configured resource's status row shows the sensed usage window — a rounded used percent and the wall-clock reset time — whenever the passive capacity sensor holds a fresh reading, and nothing extra when it does not. Readings observed from response headers are persisted through a bounded capacity mirror (newest observation per resource wins, write failures fail open), so the instance serving `status.get` reports what any instance observed — the TUI host loads the plugin twice and the event pump and the RPC server can be different instances. Runtime E2E proves a completed turn whose response carries x-codex usage headers surfaces as `used N%` with a reset time in that resource's status row.

## UX

- **ADP-033** — The TUI exposes `/adaptive` with the shared intent-first menu tree: attention rows, Pin/Global pin, Model sets, Mode, Status, Receipts, Diagnostics. Model sets support search over real OpenCode models, variant selection, ordering, removal, descriptions, `Agent can choose`/`Pin only`, default, rename and delete. Pins are tri-state global/session; Mode is global with session override; status is a mode-aware table grouped by set with health/capacity/pin/waiting state; receipts page and label legacy records. Keyboard-only operation, clear unavailable-resource display, and graceful 80x24/100x30/200x50 terminals are required.
- **ADP-034** — The Desktop GUI provides a native OpenCode SettingsPage with mode-aware status/setup/default/pin/model-set rows, receipts, and direct controls opening the shared dialog flow at Pins, Model sets, Mode or All controls; a composer waiting pill; footer status chip; and `/adaptive` command via the Psychoscript GUI plugin manifest (`./gui-experimental` → `plugin.toml`). No separate localhost website. `/adaptive` in Desktop runs the same flow as TUI. The GUI adapter is thin, uses typed RPC and handles server disconnect/restart. The browser web app mounts the same settings page after enabling the plugin, and the server command `/web-adaptive` provides `status`, `help`, global/session mode (`off|observe|active`, session accepts `follow`) and global/session pin (`off`, `set <id>`, `model <provider/model[@variant]>`) with validation and persisted real effects.
- **ADP-035** — The Web UI is usable at desktop and narrow/mobile widths (including 390x844); command replies and settings controls remain readable and keyboard-operable.
- **ADP-036** — The server is the single source of truth: settings/pins changed in one surface are visible in the other; state is versioned with defined migration from empty/new state; live events propagate changes; reconnect/restart preserves persisted effects.
- **ADP-069** — The official mobile apps retain their host-rendered surfaces. `/web-adaptive` status continues to post a native mode form with one `mode` field (`off|observe|active`, current preselected, status summary description) identified by metadata so Adaptive never answers an agent question; answering applies the global mode through the same settings write. Parking and wait end send/clear one push notification per session (keyed by session id, replaced never stacked), feature-detected and non-load-bearing. A failed form/notification falls back silently to text/ordinary behavior.

## Engineering and quality gates

- **ADP-037** — First-party production code reaches 100% statement/branch/function/line coverage with no exclusion gaming; generated/vendor code only if clearly identified. All host bindings (OpenCode server/TUI/GUI adapters and Pi) are in scope.
- **ADP-038** — Property/state-machine tests prove the invariants: unavailable/incompatible resources never selected; overflow/infra never changes sets; observe and active produce identical decisions; observe never changes execution; pins always win with global > session > agent > default; model pin never fails over; no cross-set borrowing; broken set pin waits; bounded loops terminate; half-open admits exactly one probe; preferred resources return only at safe boundaries; no impossible health transitions; defaultSetId always references an existing `agentSelectable` set (or null); duplicate set ids/labels and exact duplicate models never persist.
- **ADP-039** — A deterministic fake OpenAI/OpenCode-compatible provider fixture scripts: success, streaming, tool calls, partial execution, 429, Retry-After, quota/reset headers, 503, timeout, disconnect, malformed response, context rejection, recovery after N calls. No paid models in automated suites.
- **ADP-040** — Packed-plugin tests run the `npm pack` artifact against real isolated OpenCode hosts on 2.2.1, current, and latest, across server and rpc surfaces (interactive TUI runs in Termwright E2E, ADP-043), with behavioral scenarios including new schema, session pins and model-set routing.
- **ADP-041** — Real-host runtime E2E covers the runtime scenario list in TEST_STRATEGY.md §Runtime scenarios, using the fake provider, asserting real effects (persisted state, parked index, provider trace, RPC readback) not only screen text.
- **ADP-042** — Playwright Web E2E against the real OpenCode Web UI with the built/packed plugin: Chromium desktop, Chromium narrow 390x844 and WebKit, semantic locators, zero retries, condition waits and artifacts.
- **ADP-043** — Termwright TUI E2E over a real PTY at 80x24, 100x30 and 200x50, global and project-local installs, asserting semantic state, keyboard-only flows, reconnect/restart and failure artifacts.
- **ADP-044** — Cross-surface sync E2E proves server truth in both directions with real hosts: Web↔TUI, Desktop↔Web and Desktop↔TUI settings/pin/mode changes appear live and survive reload/restart; Pi two-process persistence shares files.
- **ADP-045** — Core scheduling/resilience works headless without TUI/GUI present.
- **ADP-046** — Regression policy: every behavioral bug gets a failing-first regression test; documented in CONTRIBUTING.md and followed for the whole project.
- **ADP-047** — Machine-checkable requirements traceability: tests declare covered requirement IDs; requirements declare required real E2E surfaces; the automated gate fails if any requirement lacks a declaring file or any E2E-applicable requirement (or required surface) lacks a real E2E mapping in the workspace. Unit declarations never satisfy real E2E.
- **ADP-048** — Each published package declares and validates entry points. OpenCode preserves `.`, `./tui`, `./rpc`, `./gui-experimental`; Pi declares its extension entry in its `pi` manifest field. `npm pack` and publish dry-run validation pass; tarballs contain bundled private code without unpublished workspace dependencies, minimal runtime dependencies, and the MIT license.
- ADP-049 — Retired: the project has no CI; the local `npm run verify -- --all` (ADP-050) is the only release gate. The ID is not reused.
- **ADP-050** — `npm run verify -- --all` runs the complete publish-readiness gate in one command; `--pkg opencode` or `--pkg pi` scopes it. It includes format/lint, tooling checks, strict typecheck, tests, 100% coverage, build, pack checks, plugin-test, runtime E2E, GUI, Web, TUI, real Desktop E2E and traceability. Release tooling verifies bumped artifacts before committing, publishing or pushing. A missing required Desktop app/bundle fails the release gate rather than silently skipping; no gate is skipped in final evidence.
- **ADP-051** — Security/privacy: no telemetry, no user content to unconfigured providers, no credentials exposed to TUI/browser, capacity adapters run server-side, no secrets persisted, RPC inputs validated, persisted data bounded, threat model documented.
- **ADP-052** — Prompt overhead: no LLM classification call, no repeated large routing prompts, operational metadata kept out of conversation where current APIs allow. One dynamic read-only catalog tool exposes only usable agent-selectable model sets on demand rather than bloating static schemas; a session that spawns subagents gets one short standing note that a report is a subagent's final result and a short notice when resumed; both bounded and carry no routing metadata.
- **ADP-053** — The pure scheduling path is deterministic and inexpensive; representative-fixture measurements catch pathological overhead, not nanoseconds.

## Real-surface acceptance matrix

- **ADP-074** — Every required surface is exercised with real E2E using the built/packed artifact, runtime fake loopback provider, zero retries, condition waits and retained artifacts: onboarding/setup; model-set CRUD/description/add/reorder/remove/default/pin-only; delete promotion/consequences; pin tri-state precedence/global-over-session/dormant/broken; mode Off/Observe/Active global/session; attention/copy/status/receipts/diagnostics; failover/park/resume/broken pin/no escalation; agent catalog/select/revalidate/Observe no-op/`self`/`nextChild`; migration/restart; keyboard/resize; cross-surface sync (Desktop↔Web, Desktop↔TUI, Web↔TUI, Pi two-process). Required surfaces are declared in the table below; tests carry real `covers:` IDs and paths determine the surface.

## Required E2E surfaces

Machine-checked by `scripts/traceability.ts`. Surface paths for this workspace:

- OpenCode: `desktop` = `test/e2e-desktop/`, `web` = `test/e2e-web/`, `tui` = `test/e2e-tui/`, `gui` = `test/e2e-gui/`, `runtime` = `test/runtime-e2e/` or `test/plugin-test/`.
- Pi: `sdk` = `test/runtime/` or `test/packed/`, `packed` = `test/packed/` or `test/matrix/`, `tui` = `test/tui/`.

- `opencode/ADP-034`: desktop, web, tui
- `opencode/ADP-035`: web
- `opencode/ADP-036`: desktop, web, tui
- `opencode/ADP-041`: runtime
- `opencode/ADP-042`: web
- `opencode/ADP-043`: tui
- `opencode/ADP-044`: desktop, web, tui
- `opencode/ADP-054`: desktop, web, tui
- `opencode/ADP-055`: runtime
- `opencode/ADP-056`: runtime, tui
- `opencode/ADP-066`: desktop, web, tui, runtime
- `opencode/ADP-067`: desktop, web, tui, runtime
- `opencode/ADP-068`: runtime
- `opencode/ADP-069`: web
- `opencode/ADP-070`: desktop, web, tui
- `opencode/ADP-071`: desktop, web, tui, runtime
- `opencode/ADP-072`: desktop, web, tui, runtime
- `opencode/ADP-073`: runtime, tui
- `opencode/ADP-074`: desktop, web, tui, runtime
- `pi/ADP-032`: tui
- `pi/ADP-054`: sdk, tui
- `pi/ADP-055`: sdk
- `pi/ADP-057`: sdk, tui
- `pi/ADP-058`: sdk, tui
- `pi/ADP-059`: sdk, packed
- `pi/ADP-060`: sdk, tui
- `pi/ADP-061`: sdk
- `pi/ADP-062`: tui
- `pi/ADP-063`: tui
- `pi/ADP-064`: sdk, packed, tui
- `pi/ADP-066`: sdk, tui
- `pi/ADP-067`: sdk, tui
- `pi/ADP-070`: tui
- `pi/ADP-071`: sdk, tui
- `pi/ADP-072`: sdk
- `pi/ADP-073`: sdk
- `pi/ADP-074`: sdk, packed, tui

## Pi integration

For shared ADP-054–056, Pi binds per-session mode to model selection and observe state, exposes model-set selection through its shared flow and catalog/select tools instead of RPC, and shows capacity in `/adaptive status` and the status line. OpenCode retains the RPC/event and tool contracts described above. Both hosts preserve the same priority, persistence, validation and fail-open guarantees.

- **ADP-057** — Register one virtual model `adaptive/auto`; selecting a physical model hands control back immediately and notes it. Persisted legacy selections of `adaptive/quick`, `adaptive/standard` or `adaptive/advanced` migrate to session pins on the migrated sets `quick`/`standard`/`advanced` respectively (never auto-routed capability tiers) and route through the same model-set domain.
- **ADP-058** — Routing changes, failover and parking produce transcript notes outside model context; verbosity is `quiet`, `changes`, or `all`, using model-set vocabulary.
- **ADP-059** — Health, capacity, model sets, pins, receipts and parked work are shared across Pi processes with cross-process locking; half-open admits exactly one probe across processes.
- **ADP-060** — Parking supports abortable in-place waits up to two minutes, no duplicate pre-dispatch message, one owned hidden continuation for mid-run resume, a bounded number of automatic wakes per task (only wakes whose run failed again count), and a wake claimed at most once across processes. A broken set pin waits visibly on the pinned set.
- **ADP-061** — Non-retried infrastructure failures restart the same task at most twice; user aborts never restart and no capability escalation occurs.
- **ADP-062** — `/adaptive` uses the shared model-set menu flow (pins, model sets, default, mode, status, receipts, diagnostics); `/adaptive doctor` reports supported versions, credentials, storage, conflicting routers, health and parked work with an actionable remedy for each problem.
- **ADP-063** — First run uses the shared defaults (observe, empty starter sets Quick/Standard/Advanced, default Standard, pins off) with one setup invitation and saves nothing without confirmation; it never guesses model sets from available models. Setup attention remains until a usable set/default is configured.
- **ADP-064** — Packed tests run the npm artifact against minimum supported Pi 1.5.0 and latest, through SDK, JSON CLI and PTY TUI, asserting persisted model-set/pin effects and real routing.
- **ADP-065** — The versioned Pi error corpus classifies every labelled entry as expected for every supported Pi version and no infrastructure entry is capability evidence.
