# Requirements

Every requirement is objectively testable. IDs are stable; tests declare `covers: ["ADP-xxx"]` and the traceability gate (`npm run traceability`, part of `verify:release`) fails if any E2E-applicable requirement has no E2E mapping (see TEST_STRATEGY.md §Traceability).

## Host applicability

These scope lists are machine-checked. Every live ID occurs exactly once; the
OpenCode and Pi gates enforce their own applicable requirements plus shared ones.
Pi requirements are implementation targets until its first release, not claims of
existing support. ADP-049 remains retired and has no scope.

- [both]: ADP-001 ADP-002 ADP-003 ADP-004 ADP-005 ADP-006 ADP-007 ADP-008 ADP-009 ADP-010 ADP-011 ADP-012 ADP-013 ADP-014 ADP-015 ADP-016 ADP-017 ADP-018 ADP-019 ADP-020 ADP-021 ADP-022 ADP-023 ADP-024 ADP-026 ADP-027 ADP-028 ADP-029 ADP-030 ADP-031 ADP-032 ADP-037 ADP-038 ADP-039 ADP-045 ADP-046 ADP-047 ADP-048 ADP-050 ADP-051 ADP-052 ADP-053 ADP-054 ADP-055 ADP-056
- [opencode]: ADP-025 ADP-033 ADP-034 ADP-035 ADP-036 ADP-040 ADP-041 ADP-042 ADP-043 ADP-044 ADP-066 ADP-067 ADP-068
- [pi]: ADP-057 ADP-058 ADP-059 ADP-060 ADP-061 ADP-062 ADP-063 ADP-064 ADP-065

Host-specific API names below describe each binding, not required APIs in the
shared core. OpenCode uses typed RPC; Pi uses its extension API and selected
virtual model. A pinned `adaptive/<tier>` is a user pin above the agent's
one-shot `adaptive_tier` request.

## Work units and routing

- **ADP-001** — A work unit is exactly one host execution episode. OpenCode tracks `session.execution.started` through `succeeded`/`failed`/`interrupted`; Pi tracks a user or owned-recovery admission through `agent_settled`. Tool continuations stay in the same unit; a subagent execution is a separate unit; a later goal or owned-recovery continuation is a new unit.
- **ADP-002** — Routing priority is: explicit user/model pin → explicit user route request (a tier or a manual model set) → the agent's one-shot tier declaration for this admission → supported role hint → deterministic local evidence → default `standard`. Ambiguity resolves to `standard`. Only user interaction sets a pin or a sticky route request; the agent's declaration expires at the admission it was recorded for.
- **ADP-003** — The router can return `defer`, meaning Adaptive gives no reason to override ordinary host behavior. OpenCode retains its model choice. A selected Pi virtual model has no independent host choice, so its fallback is a compatible configured resource in the required tier, never an unrelated manual model or a different tier.
- **ADP-004** — No LLM call and no keyword-list classifier participate in routing decisions.
- **ADP-005** — Tiers are `quick`, `standard`, `advanced`, each an ordered list of user-configured resources; list order is user policy and is never reordered by Adaptive heuristics.
- **ADP-006** — A resource is identified by provider / account (when observable) / model / variant (reasoning effort). Similar model names across providers are never treated as equivalent unless the user configures both.

## Health and error classification

- **ADP-007** — Resource health is hierarchical (provider → account → model → variant) with discriminated states `healthy | draining | degraded | rate_limited | quota_exhausted | unavailable | half_open`; quarantine applies at the narrowest scope the evidence justifies.
- **ADP-008** — Error classification precedence: structured host/provider metadata → HTTP status/code → `Retry-After`/reset headers → documented provider-specific metadata → bounded textual classification as last resort only. Missing structured data (including Pi's free-text error surface) never becomes invented certainty. A provider-declared absolute reset instant in the text bounds the availability window the same way a `Retry-After` delay does; localized prose times are not interpreted.
- **ADP-009** — The classifier distinguishes at least: short rate limiting, fixed-window quota exhaustion, provider outage, temporary overload, timeout, authentication failure, invalid model, context overflow, content/policy rejection, user cancellation, unknown.
- **ADP-010** — User cancellation never triggers failover or retry.
- **ADP-011** — All retry/escalation loops are finite and provably bounded; permanent configuration/authentication errors never enter retry loops.
- **ADP-012** — Ambiguous failures do not blacklist an entire provider when narrower evidence exists.

## Recovery behavior

- **ADP-013** — Infrastructure failure (429, quota, timeout, 503, outage) never escalates capability tier; it triggers horizontal recovery within the required tier.
- **ADP-014** — Horizontal recovery prefers native host retry/model-switch or virtual-model redirect; Adaptive never aborts and replays the original user request once tool side effects exist; completed side effects are treated as durable.
- **ADP-015** — Capability escalation happens only on structured evidence and uses a finite per-task budget (one user prompt and the continuations it spawns) with no escalation loops. v1 escalates to the next tier only: a same-model stronger-variant rung would need an ordered variant ladder the host does not expose, and strength is never guessed from variant names (ADP-004).
- **ADP-016** — Routing happens fresh at each safe work-unit boundary; there is no de-escalation engine and Adaptive never pulls a healthy resource away mid-work to save cost.
- **ADP-017** — A compatibility gate (context capacity, tool use, modalities, model/variant/provider availability) filters candidates before health/preference ranking; only user-configured resources are ever eligible.
- **ADP-018** — Preferred-resource recovery: configured order is unchanged; a recovered preferred resource becomes eligible at the next safe boundary; healthy running work is never interrupted for failback.
- **ADP-019** — Circuit breaker: `unavailable` → recovery time → `half_open` → exactly one probe → `healthy` or back to `unavailable`. Concurrent callers cannot create a thundering herd (verified under real concurrency).
- **ADP-020** — Capacity is observed through a `CapacitySensor` boundary (used/remaining ratio, retry-after, reset time, confidence). Codex/ChatGPT support prefers passive header data; if no trustworthy telemetry exists, no estimate is produced. Provider-specific logic stays out of the scheduler.
- **ADP-021** — Draining: `healthy → draining → exhausted` where `draining` admits no new work when an equivalent healthy configured resource exists; no user-facing threshold sliders.
- **ADP-022** — No hidden cross-tier borrowing: if a tier has no available resource, work parks/waits unless escalation was independently justified.
- **ADP-023** — Partial-work safety: after tool side effects, Adaptive prefers native continuation; if the retry lifecycle cannot continue, it starts a clean continuation work unit from existing session/workspace state and never replays the original instruction.
- **ADP-024** — Durable park/resume: work with no compatible healthy resource before dispatch is parked with persisted state that survives restart; resumption is a clean continuation, not resurrection of a failed network call. Parked work resumes without user input as soon as a resource in its tier becomes usable (wake timer; bounded attempts; at most once across plugin instances), a user prompt or manual model pick ends the wait, and the status surfaces show which sessions wait and until when. An idle boundary never undercuts the backoff of a resume that just failed: the host reports idle for the failed turn immediately after the prompt rejects.

## OpenCode compatibility and control

- **ADP-025** — Native `/goal` keeps working while Adaptive is enabled; Adaptive implements no goal engine and survives model transitions during a goal. A goal the host paused over a session failure or over a detected stall while waiting on background work is resumed after an owned continuation succeeds. A bounded, eventless watch over quiet supervised sessions also brings back goals the host paused on its own (server restart, goal-hook error, unusable reviewer verdict) — including pauses whose failure report never reached Adaptive — with a per-session resume budget that refills over time. User pauses, user stops, round limits, too-large reviewer requests, and reviewer "not making progress" verdicts stay paused.
- **ADP-026** — Subagent executions are routed independently and share health state; Adaptive never restructures execution topology.
- **ADP-027** — Auxiliary requests (compaction/title/generate/summary-class) do not consume an unnecessarily expensive tier. A failed auxiliary request is attributed to the model that actually ran it, never to the routed unit model: a compaction failure must not quarantine a resource whose unit never called the provider.
- **ADP-028** — Users can disable Adaptive, switch modes, explicitly request a tier, pin the current resource, and inspect why a decision was made; manual intent always wins and Adaptive never fights manual model changes. A settings, session-mode or route-request change written through either plugin instance takes effect on the other instance's next decision (the host loads the plugin twice).
- **ADP-029** — Modes `off | observe | active`; observe is the default after install and never changes execution; observe and active run the identical scheduler implementation. Persisted legacy `control` values migrate to `active` on read.
- **ADP-030** — Decision receipts persist bounded local records (work/session identity, required tier, selected resource, decision type, reason, rejected candidates, health/capacity evidence, escalation evidence, outcome, timestamp); no secrets, never injected into prompts; bounded retention; nothing leaves the machine.
- **ADP-031** — Adaptive fails open: internal failures (sensor, receipts, GUI, unknown metadata, optional adapter) log/notify and defer to ordinary host behavior, except privacy/user restrictions which fail closed. A Pi virtual-model fallback must still satisfy ADP-003 and ADP-017.
- **ADP-032** — First install defaults to observe with one concise dismissible configuration invitation; no repeated startup toasts.

## UX

- **ADP-033** — The TUI exposes `/adaptive` with tiered model lists supporting search over real OpenCode models, variant selection, reorder, remove, immediate validation, clear unavailable-resource display, keyboard-only operation, and graceful narrow terminals.
- **ADP-034** — The Desktop GUI provides a native OpenCode SettingsPage, composer waiting pill and `/adaptive` command via the Psychoscript GUI plugin manifest (`./gui-experimental` → `plugin.toml`); no separate localhost website; `/adaptive` in the GUI runs the same dialog flow as the TUI (shared `ui/flow` controller over host dialogs); the GUI adapter is thin, uses typed RPC, and handles server disconnect/restart. The browser web app (verified on 2.6.6) also mounts that settings page after enabling the plugin, and a server command `/web-adaptive` (status, and `on|off|observe|active`) remains the web UI's in-composer control surface.
- **ADP-035** — The Web UI is usable at desktop and narrow/mobile widths.
- **ADP-036** — The server is the single source of truth: settings changed in one surface are visible in the other; state is versioned with defined migration from empty/new state.

## Engineering and quality gates

- **ADP-037** — First-party production code reaches 100% statement/branch/function/line coverage with no exclusion gaming; generated/vendor code only if clearly identified.
- **ADP-038** — Property/state-machine tests prove the invariants: unavailable/incompatible resources never selected; availability failures never escalate capability; observe and active produce identical decisions; observe never changes execution; user pin wins; no silent downward capability shift; finite budgets cannot loop; half-open admits exactly one probe; preferred resources return only at safe boundaries; no impossible health transitions.
- **ADP-039** — A deterministic fake OpenAI/OpenCode-compatible provider fixture scripts: success, streaming, tool calls, partial execution, 429, Retry-After, quota/reset headers, 503, timeout, disconnect, malformed response, context rejection, recovery after N calls. No paid models in automated suites.
- **ADP-040** — Packed-plugin tests run the `npm pack` artifact against real isolated OpenCode hosts on 2.2.1, current, and latest, across the server and rpc surfaces (the interactive `tui` surface is not declared in the packed-plugin harness; TUI journeys run in the Termwright E2E layer, ADP-043), with behavioral scenarios.
- **ADP-041** — Real-host E2E covers the runtime scenario list in TEST_STRATEGY.md §Runtime scenarios (including native `/goal` through a model transition), using the fake provider.
- **ADP-042** — Playwright Web E2E against the real OpenCode Web UI with the packed plugin: Chromium + WebKit, desktop + narrow viewports, semantic locators, zero retries.
- **ADP-043** — Termwright TUI E2E over a real PTY at 80x24, narrow, and wide sizes, asserting semantic state, keyboard-only flows, and capturing failure artifacts.
- **ADP-044** — Cross-surface sync E2E proves settings changed in Web are visible in TUI and vice versa.
- **ADP-045** — Core scheduling/resilience works headless without TUI/GUI present.
- **ADP-046** — Regression policy: every behavioral bug gets a failing-first regression test; documented in CONTRIBUTING.md and followed for the whole project.
- **ADP-047** — Machine-checkable requirements traceability: tests declare covered requirement IDs; an automated gate fails if any E2E-applicable requirement lacks E2E coverage.
- **ADP-048** — Each published package declares and validates its entry points. OpenCode preserves `.`, `./tui`, `./rpc`, `./gui-experimental`; Pi declares its extension entry in its `pi` manifest field. `npm pack` and publish dry-run validation pass; tarballs contain bundled private code without unpublished workspace dependencies, minimal runtime dependencies, and the MIT license.
- ADP-049 — Retired: the project has no CI; the local `npm run verify:release` (ADP-050) is the only release gate. The ID is not reused.
- **ADP-050** — `npm run verify -- --all` runs the complete publish-readiness gate in one command; `--pkg opencode` or `--pkg pi` scopes it. `npm run verify:release` remains an alias. Release tooling verifies bumped artifacts before committing, publishing or pushing.
- **ADP-051** — Security/privacy: no telemetry, no user content to unconfigured providers, no credentials exposed to TUI/browser, capacity adapters run server-side, no secrets persisted, RPC inputs validated, persisted data bounded, threat model documented.
- **ADP-052** — Prompt overhead: no LLM classification call, no repeated large routing prompts, operational metadata kept out of the conversation where current APIs allow. A session that spawns subagents gets one short standing note that a report is a subagent's final result, and a short notice when a subagent was resumed; both are bounded and carry no routing metadata.
- **ADP-053** — The pure scheduling path is deterministic and inexpensive; representative-fixture measurements catch pathological overhead, not nanoseconds.
- **ADP-054** — Per-session operating-mode override with the global mode as default: a session's effective mode is its override when one is set, else the global mode; every session-scoped supervision decision (prompt admission, execution-started fallback, retry gating, escalation wrapping, idle resume, observe wrapping) consults the effective mode. Overrides persist, are pruned when the session dies, and are managed through typed RPC and the `/adaptive` menu inside a session.
- **ADP-055** — Tier requests have two sources with different lifetimes. An agent declares the tier of the task it is starting through the `adaptive_tier` tool; that declaration applies to the session's next new-unit admission only and is consumed there (OpenCode holds it in memory and a restart drops it; Pi derives it from the branch for exactly the next task) — it can never act as a pin, never outranks a user model pin or the user's sticky route request, and never becomes standing session state. The user's request (typed RPC, or the `/adaptive` menu) is sticky per-session (bounded, insertion-order evicted, pruned when the session dies), persists like a session-mode override, and is cleared by passing a null route; the request may name a tier or a manual model set (ADP-067). Both sources participate in admission between the user pin and the role hints and defer with a `tier-not-configured` reason when the requested tier has no configured resources. The control surface mirrors the session-mode contract: `route-request.get`/`route-request.set` methods with the `route-request-changed` event (ADP-067), per-field validation errors for an unknown tier, an unknown or non-slug set id, or a bad sessionID, and fail-open degradation on internal write failures. Inside a session the `/adaptive` menu has a Models entry that reads and sets the session's sticky route over those methods. Runtime E2E proves a live agent-driven tier request reroutes the session's next admission, that an unconfigured tier request defers without touching routing, and that an RPC-pinned tier steers only its own session while a second session keeps the ordinary ladder until the request is cleared.
- **ADP-056** — Sensed capacity is visible in the control surfaces: every configured resource's status row shows the sensed usage window — a rounded used percent and the wall-clock reset time — whenever the passive capacity sensor holds a fresh reading, and nothing extra when it does not. Readings observed from response headers are persisted through a bounded capacity mirror (newest observation per resource wins, write failures fail open), so the instance serving `status.get` reports what any instance observed — the TUI host loads the plugin twice and the event pump and the RPC server can be different instances. Runtime E2E proves a completed turn whose response carries x-codex usage headers surfaces as `used N%` with a reset time in that resource's status row.

- **ADP-066** — Manual model sets are user-named, ordered resource lists stored in settings (`sets`), explicitly selected per session and never auto-selected. A set is bounded and addressable by a stable lowercase slug id (at most 64 characters, 16 sets, 32 resources each, labels 1–48 characters); tier names and `auto` are reserved. The patch path rejects duplicate, reserved or malformed ids and out-of-bound labels with per-field errors, while the read path repairs persisted data by dropping invalid entries. A set is never an escalation source or target and never borrows from a tier or another set; compatibility gates (configured, available, capacity, tools, modalities) still apply, observe and active produce the identical decision, and OFF stays inert. Deleting a set that parked work references holds that work visible (no silent drop or fallback to a tier) until the set is restored or the user ends the wait. A set route with no configured resource defers rather than guessing.
- **ADP-067** — Route requests generalize the sticky per-session user request to a discriminant route: a capability tier or a manual model set id. Precedence, lifetime and bounds are unchanged from ADP-055: a pin still outranks it, the agent's one-shot tier declaration never outranks it, it is sticky per session, insertion-order evicted, pruned with the session, and cleared by a null route. A set route is validated against current settings, so an unknown set id is a per-field error on write rather than a deferred admission. The control surface is `route-request.get`/`route-request.set` with the `route-request-changed` event, replacing `tier-request.*`; both ends ship together, and persisted payloads migrate on read without changing storage keys. A second instance sharing the storage sees the request on its next decision.
- **ADP-068** — Subagents inherit their parent's effective operating mode and route through the live parent chain in both directions: a child with no override of its own follows the parent's mode and route, a deleted or cleared parent route stops applying at the child's next safe boundary, and a parent set to OFF keeps its subagents off. Resolution is bounded (a fixed maximum parent depth), cycle-safe, and adds no new persisted state; an explicit child override still wins over inheritance.

## Pi integration

For shared ADP-054–056, Pi binds per-session mode to model selection and observe
state, exposes tier requests through its tool and dialogs instead of RPC, and
shows capacity in `/adaptive status` and the status line. OpenCode retains the
RPC/event contracts described above. Both hosts preserve the same priority,
persistence, validation and fail-open guarantees.

- **ADP-057** — Register `adaptive/auto`, `adaptive/quick`, `adaptive/standard`, and `adaptive/advanced`; selecting a non-virtual model hands control back immediately and notes it.
- **ADP-058** — Routing changes and parking produce transcript notes outside model context; verbosity is `quiet`, `changes`, or `all`.
- **ADP-059** — Health, capacity, receipts and parked work are shared across Pi processes with cross-process locking; half-open admits exactly one probe across processes.
- **ADP-060** — Parking supports abortable in-place waits up to two minutes, no duplicate pre-dispatch message, one owned hidden continuation for mid-run resume, a bounded number of automatic wakes per task (only wakes whose run failed again count), and a wake claimed at most once across processes.
- **ADP-061** — Non-retried infrastructure failures restart the same task at most twice; user aborts never restart.
- **ADP-062** — `/adaptive` uses the shared flow; `/adaptive doctor` reports supported versions, credentials, storage, conflicting routers, health and parked work with an actionable remedy for each problem.
- **ADP-063** — First run proposes tiers deterministically from available configured models, saves nothing without confirmation, and defaults to observe.
- **ADP-064** — Packed tests run the npm artifact against the minimum supported Pi version and latest, through the SDK, JSON CLI and PTY TUI.
- **ADP-065** — The versioned Pi error corpus classifies every labelled entry as expected for every supported Pi version.
