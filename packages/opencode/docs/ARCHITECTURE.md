# Architecture

One server-side plugin process per OpenCode instance. Everything decision-bearing is pure or server-local; TUI/GUI are thin views over typed RPC.

## Module boundaries

```text
packages/core/src/                (shared by OpenCode and Pi; bundled, never published alone)
  routing/
    work-unit/                    episode tracking state machine (pure)
    set-policy/                   model-set vocabulary, tri-state pins, precedence, model-list rules
    compatibility/                context-capacity/tool/modality/availability gate (pure)
    scheduler/                    pure deterministic admission core: candidates → compatibility → health → capacity
  health/
    classifier/                   error → structured classification (metadata > status > headers > bounded text)
    resource-health/              hierarchical health store, draining, half-open circuit breaker
    circuit-breaker/              probe arbitration (exactly one concurrent probe)
    capacity/                     CapacitySensor boundary + registry
  execution/
    retry/                        retry-hook policy: veto for owned recovery, defer to OpenCode otherwise
    continuation/                 safe-boundary continuation, partial-work safety, goal continuation
    parking/                      park/resume lifecycle and wake planning
  flow/                           shared `/adaptive` menu/controller/status/receipts/doctor/actions/command
  state/
    settings/                     version 3 settings, default-set lifecycle, v0–v2 migration
    session-modes/                per-session mode overrides
    session-pins/                 per-session tri-state pins (legacy route-request payload migration)
    receipts/                     bounded decision receipts (legacy labels retained)
    parked-work/                  durable parked units (model-set routes, v1/v2 migration)
    health/ capacity/             persisted mirrors
  sensors/
    codex-capacity/               passive Codex/ChatGPT capacity sensor

packages/opencode/src/
  adapters/opencode/              all @opencode/plugin calls: events, session ops, inventory, storage,
                                  hooks, model-set tools, `/web-adaptive` command, mobile mode forms,
                                  goal surface, phone notifications, process ledger
  supervisor/                     owns stores; glues pure core to host reports; pending agent selections;
                                  inheritance and double-instance coordination
  rpc/                            typed RPC contracts shared by surfaces + handlers
  ui/
    copy.ts                       host copy (defer explanations) shared by TUI and Desktop GUI
    gui/                          Desktop GUI window half: structural host mirrors, typed RPC transport/adapter,
                                  dialog flow adapter, Psychoscript registration and settings-page view
    tui/                          TUI helpers (search matching)
  index.ts                        server plugin wiring
  tui.tsx                         TUI entrypoint (dialog-driven; one JSX exception: footer status chip via
                                  host UI slots and @opentui/solid — the file-level pragma is required)
  rpc.ts                          RPC entrypoint
scripts/
  build-gui.ts                    bundles the Desktop window half to dist/gui/init.js and writes plugin.toml + schema
  gui-entry.ts                    CommonJS entry bundled for the Psychoscript folder (requires host packages)
  gui-manifest.ts                 build-time plugin.toml renderer (contract 1.22)
```

Dependency rules: `core` imports nothing from `adapters`/`ui`/`state` outside core; `scheduler` is pure (clock and inventory injected); `ui/*` never implements routing; only `adapters/opencode` touches `@opencode/plugin` APIs. Pi reuses core and owns its own host bindings in `packages/pi/src`.

## Execution lifecycle

1. **Admission / routing.** A fresh user prompt or `session.execution.started` opens a work unit at a safe boundary. Routing resolves global pin → nearest session pin following the live parent chain → pending agent one-shot selection → default set → `defer`. A model pin targets exactly that model/variant (no failover or parking); a set pin targets that set (including `Pin only`) and may fail over/park inside it; a missing/empty pinned set is an explicit broken-pin wait with no remap. For a set route, candidates are the set's ordered models; the compatibility gate filters them; health/capacity ranking picks the first usable one. In `active` the chosen model is applied (`session.switchModel`) at this safe boundary; in `observe` the identical decision is only recorded as a receipt. `defer`/`off`/internal failure ⇒ OpenCode's own choice stands. There is no capability escalation ladder and no cross-set borrowing.
2. **Supervision.** Tool continuations stay in-unit (`step.*` events do not close the unit). Subagents are separate units sharing health; they inherit effective mode and session pin through the parent chain, and `nextChild` agent selection applies once to the next direct child started or retried by its parent.
3. **Failure.** `classifier` turns the structured error into scope/category/retry-hint/confidence/source. The `retry` hook decides: infrastructure failure with a healthy candidate in the same set → veto native retry (`{retry:false}`) and perform native continuation (`session.wait` → inventory/health re-check → `switchModel` → resume within the session, never a replayed original prompt); otherwise leave OpenCode's native retry decision untouched. A model pin never fails over or parks; the host handles its error visibly. User cancellation and permanent auth/config errors never enter retry loops.
4. **Agent selection.** The dynamic read-only `adaptive_model_sets` tool returns mode, lock state/reason and usable `Agent can choose` sets (id, label, description, actual models, default marker), omitting `Pin only` and empty sets. `adaptive_select_set` records at most one pending in-memory selection for `self` or (OpenCode) `nextChild`, only in Active mode with no active global/session pin; it is one-shot, never sticky, never affects the in-flight unit, and is revalidated/discarded at the target boundary. Observe/Off return a no-op and enqueue nothing.
5. **Termination.** `succeeded`/`failed`/`interrupted` close the unit; receipts are written; parking/recovery evaluate at this safe boundary. `interrupted{reason:'user'}` never triggers failover.

## Resource-health model

Hierarchy provider → account → model → variant; each node holds a discriminated state:

```text
healthy ──(429 short)──────────→ rate_limited ──(Retry-After)──→ healthy
healthy ──(quota definitive)───→ quota_exhausted ──(reset)─────→ half_open → probe → healthy | unavailable
healthy ──(capacity sensor)────→ draining ──(exhausted)───────→ exhausted
healthy ──(outage/timeout 503)─→ unavailable ──(cooldown)──────→ half_open → probe → healthy | unavailable
any ────────────────────────────(ambiguous, narrow evidence)──→ degraded (eligible, deprioritized)
```

Rules: quarantine at the narrowest justified scope (a model 429 never takes down the provider; a provider-wide 429 takes down all its models); classifier confidence gates how far up the hierarchy a quarantine propagates; ambiguous evidence degrades, never blacklists (ADP-012); 429s do not count toward breaker trip counts.

**Circuit breaker:** `unavailable` + cooldown expiry → `half_open`; exactly one in-flight probe is admitted (single-flight guard inside `circuit-breaker/`); concurrent callers either join the probe's outcome or stay rejected without new requests. Probe success → `healthy`; failure → `unavailable` with a new cooldown. Verified under real concurrency (ADP-019).

**Draining:** a CapacitySensor with high-confidence near-exhaustion evidence marks `draining`: in-flight work finishes, no new admission when an equivalent healthy configured resource exists; equivalent = same model set, compatible, healthy. No sliders.

## Scheduler

Pure function: `(settings, inventory, health, capacity, request context, clock) → Decision`. Routing resolution is separate pure logic in `set-policy` and produces global/session/model-set/default/defer/broken-pin outcomes. Admission `Decision` is a discriminated union: `{kind:'apply', model, route?, reason, evidence} | {kind:'defer', reason} | {kind:'park', reason} | {kind:'observe-only', would: Decision}`. `observe` and `active` call the same core; `observe` wraps the result without applying. Model pins apply regardless of health/capacity (unless unverifiable/incompatible → defer) and never produce park; routed sets park when no candidate is usable. Breaker state and capacity are inputs, so the core stays deterministic; effects (switches, receipts, park) are applied by the execution layer. There is no escalate kind and no escalation budget.

## Persistence ownership

All durable state goes through `ctx.storage` (OpenCode-owned, survives restart), keyed `coool.adaptive/…`: `settings` (version 3, migration-on-read, default-set lifecycle), `receipts` (bounded ring, oldest evicted, legacy labels retained verbatim), `parked-work` (version 3, durable continuation records with model-set routes), `session-modes` (per-session overrides, pruned when sessions die), `session-pins` (versioned pins under the historical `coool.adaptive/tier-requests` key; legacy route-request payloads migrate to set pins on read without changing the key), plus health and capacity mirrors. No filesystem, no separate store. Nothing secret is persisted (ADP-051). Read paths are total and bounded; settings/session-pin writes validate strictly and name the offending field.

## Server / TUI / GUI / RPC boundaries

Typed RPC (`rpc/`) is the only channel: settings get/set (v3 model sets/default/pin), status snapshot, receipts list, health reset, parked resume/cancel, doctor, and mode/pin actions. Session scopes use `session-mode.get/set` with `session-mode-changed` and `session-pin.get/set` with `session-pin-changed`; settings changes emit `settings-changed`. TUI and Desktop GUI hold no local settings state; they render server snapshots and stream updates. Server restart ⇒ surfaces re-fetch on reconnect; the Desktop adapter handles disconnect gracefully (ADP-034). The Desktop GUI is a Psychoscript window half (`dist/gui/init.js` + `plugin.toml`, contract 1.22): the server exposes the package's `./gui-experimental` manifest descriptor through `/api/plugin/gui`, and the window registers a native Settings page, the `/adaptive` command, a composer waiting pill and a table dialog over the host's structural services (the same `/adaptive` controller as the TUI). The server exposes `/web-adaptive` for the browser composer (`status|help`, global/session mode, global/session pin) and posts the native mobile mode form when the host supports forms; all commands validate before writing. The shared flow is context-aware: home hides session-only rows, attention rows are hidden in Off mode, and pins are tri-state global/session with a dormant-but-editable session pin under a global override. Because the Psychoscript host commits dialog changes synchronously/microtask-only, Desktop uses a thin hydrated cache (`src/ui/gui/cache.ts`): flow reads resolve from cached snapshots, writes validate optimistically and flush typed RPC plus refresh in the background, and before first hydration the flow falls back to live RPC. No routing logic lives in the cache.

## Capacity sensor boundary

```ts
interface CapacitySensor {
  resource: ResourceRef
  read(): CapacityReading | null // { usedRatio?, remainingRatio?, retryAfterMs?, resetAt?, confidence, evidence }
}
```

`adapters/codex-capacity` implements it from passive response headers (x-codex-* / Retry-After) observed via `http.response` (body cloned once) and, where available, `experimental.ws.*`; a direct quota endpoint is optional, isolated, documented as unstable, and never load-bearing (ADP-020). `null` ⇒ no estimate; the scheduler never guesses.

## Fail-open strategy

Every external interaction in `adapters/` and optional sensors is wrapped: internal exception → log + notify (toast/receipt, throttled) → decision becomes `defer` and native OpenCode behavior proceeds. Zero sets, no default, or an empty default also defers with clear setup copy. Privacy/user restrictions (configured-provider allow-list) and an explicit broken set pin fail closed/visibly instead of guessing. The wrapper is itself tested with injected throwing dependencies (ADP-031).

## Concurrency strategy

Single-threaded plugin host; shared mutable health/settings/session modes/session pins live in one server-owned store guarded by sequential event handling. When the host loads the plugin twice in one process, a process-wide ledger and shared storage revisions coordinate prompt admission, steering writes (settings/mode/session pin) and parked-work ownership so both instances converge on the next decision. Async session operations are serialized per session via an operation queue so failed-execution settling is never raced (`session.wait` before any switch; timestamps compared). Breaker probe admission is a synchronous single-flight check.

## Restart behavior

Stateless in memory: health, capacity, parked work, settings, session modes, session pins and receipts are rebuilt from storage on setup. A unit interrupted by shutdown is marked interrupted; parked units resume when their resource probes healthy after restart. Parked work resumes at a safe boundary: the `idle` hook, or a wake timer armed for the earliest time a resource in the parked model set becomes usable (quota/rate-limit window end, breaker reopen, capacity reset; unknown → periodic probe with backoff); an active global pin wins when computing the resume target. `idle` never fires after a failure, so the wake is what un-sticks a session whose whole set ran out of quota. The timer is re-armed from persisted parked records on setup; when the host loads the plugin twice in one process, the process-wide ledger (`src/adapters/opencode/process-ledger.ts`) and a re-read of the parked store before every mutation keep each record resumed at most once. The ledger holds per-session resume claims, user-takeover counts, and short-lived marks of Adaptive's own switches and continuation prompts, so the instance that hears the host reads the other's resume as owned rather than as a manual pick or user prompt; an instance that hears no host leaves resumes to one that does, and the live instance publishes its wake time so status served by the other shows it. A user prompt, model pick, cancel, or prompt-less run in the session counts as a takeover and drops the parked work, even mid-resume. Each resume is delivered in the background under its claim, so sessions resume independently; resume cycles are bounded by `MAX_PARKED_ATTEMPTS` (96 — a day of probes on the fixed 15-minute quota window, since quota errors rarely state their reset), after which a give-up receipt is recorded. A broken set pin's parked record stays held until the set is restored or the pin changes. Parked records carry session/prompt references sufficient for clean continuation — never a promise of resurrecting a dead HTTP call (ADP-024).

## Experimental API isolation

All experimental surfaces (`experimental.idle`, `experimental.ws.*`, Desktop GUI host surface, mobile forms/push notifications) are reachable only from `adapters/opencode` and `ui/gui`, each behind a narrow structural interface documented as experimental in code; core modules compile and test without them.

## Privacy and threat model

Adaptive is a local supervisor: it makes no outbound network calls of its own and sends no telemetry. The threats it defends against are all local:

- **Secrets never enter durable state or prompts.** Receipt and parked-work free text is vocabulary-checked and truncated (`MAX_RECEIPT_TEXT`); provider header capture uses a fixed allowlist that can never match `authorization` or credential-bearing headers; the only prompt the plugin ever sends is the fixed continuation prompt, so receipts, decisions, and metadata cannot reach a model call.
- **Untrusted inputs are narrowed, not trusted.** Provider data (status lines, `Retry-After`, bodies) is parsed defensively and bounded (24 h Retry-After cap, 512-byte body excerpt); persisted plugin state is validated on load — corrupt settings degrade to defaults, invalid receipts/parked records are dropped, never coerced.
- **RPC is the only remote-control surface** (settings/status/receipts, session mode/pin, health/parked actions), schema-gated on the wire, and exposes no credentials or host capabilities; surfaces hold no state and cannot act beyond validated server actions.
- **Failure policy is direction-aware:** internal Adaptive failures fail open (log, defer to ordinary OpenCode behavior) so the plugin can never wedge a session; privacy and configured-provider restrictions fail closed (only user-configured resources are ever eligible), and an explicit broken set pin waits visibly instead of silently falling back.
