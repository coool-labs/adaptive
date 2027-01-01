# Product

## Definition

Adaptive is a host-integrated execution supervisor. Per execution episode it routes work to a user-configured **model set**, keeps work moving through rate limits and outages within that set, and lets preferred models recover naturally — without replacing the host's agent loop.

OpenCode Adaptive (`@coool/opencode-adaptive`, plugin ID `coool.adaptive`) and Pi Adaptive (`@coool/pi-adaptive`) are separate host bindings of the same private scheduling, health, state and recovery library. The package is shared internally; each host bundles it.

**The right configured models for the work, for as long as the work takes.**

## Tenets

1. The host owns sessions, agents, tools, goals, planning, reviewers, and model invocation. Adaptive owns model-set routing, compatibility, preference, health, capacity awareness, failover/recovery, durable waiting, and observability.
2. Explicit user intent outranks every heuristic. A user pin — global or per session — always wins. There is no automatic capability ladder: quality failures surface to the orchestrator or user, who may retry another set.
3. Infrastructure failure means recovery, not escalation: quota, rate limits, timeouts and outages recover horizontally inside the selected model set.
4. User-configured order is policy. Adaptive never reorders a model set for cost and never borrows models from another set.
5. A model set is the single user-facing object: a named, described, ordered list of models with one visibility choice — `Agent can choose` or `Pin only`.
6. Work units are host execution episodes — Adaptive invents no semantic tasks, goal engine, planner, or memory.
7. If Adaptive cannot see trustworthy evidence, it defers to the host. Explicit broken pins wait visibly instead of guessing.
8. Adaptive itself must never be a single point of failure: fail open, except privacy restrictions and explicit broken pinned sets.

## Domain

- **Model set** — stable slug id, editable label, bounded user description (what it is good at / when to choose), ordered models `(provider / model / variant)` in failover order, and `agentSelectable` (`Agent can choose`) versus `Pin only`.
  - `Agent can choose` sets appear in the agent's dynamic catalog and may be selected one-shot for a task; they are also eligible as the default.
  - `Pin only` sets are hidden from the agent; the user may pin them globally or per session.
  - Empty sets are valid, listed and editable, but cannot be routed, selected or pinned until a model is added.
  - No tiers, ranks, capability levels or escalation.
- **Default set** — one optional `agentSelectable` set used when no pin or agent selection applies. It may be empty (setup pending). There is no standalone "unset"; demoting the default requires choosing a replacement or explicitly choosing no default.
- **Pin** — a tri-state user override: `off`, `model` (exact model and variant, no failover) or `set` (stay inside one set, including `Pin only`, with horizontal failover and park/resume). Both global and per-session scopes exist; global pin overrides session pin. A session pin inherits to descendants.
- **Agent selection** — explicit agent tool calls, not an LLM classifier: a read-only dynamic catalog (`adaptive_model_sets`) and a one-shot selection (`adaptive_select_set`, target `self` or, on OpenCode, `nextChild`). Selections are never sticky, never outrank pins and are consumed once at the next safe boundary.
- **Operating modes** — `off`, `observe` (default), `active`, global with optional per-session override. `off` is inert; `observe` computes and records without applying; `active` applies at safe boundaries.

## Routing precedence

1. Global pin
2. Nearest session pin (following the live parent chain)
3. Pending agent one-shot selection for the work unit
4. Default set
5. Defer to the host

A missing or empty pinned set is an explicit broken-pin wait — never silently remapped to another set. A missing or empty default defers to the host. No configured model sets also defers to the host.

## Recovery

- Within a selected set, infrastructure failure (429, quota, timeout, 503, outage) recovers horizontally in configured order: native retry/model switch or owned continuation, compatibility gate, health, capacity, circuit breaker with one half-open probe, durable park/wake/resume.
- No cross-set borrowing and no automatic capability escalation. Quality problems surface to the orchestrator or user; the orchestrator may retry a child on another set via `nextChild`.
- Completed tool side effects are durable; recovery continues from session/workspace state and never replays the original prompt.
- A model pin never fails over or parks; host handles a pinned model error visibly.
- All recovery loops are finite and bounded. User cancellation never triggers failover; permanent config/auth errors never enter retry loops.

## Surfaces

- **Shared flow** (`/adaptive`): intent-first, context-aware root. Home hides session-only rows instead of showing dead alerts. Attention rows appear first unless mode is Off: broken effective pin, parked work, setup needed. Root rows: Pin/Global pin (state in row), Model sets, Mode, Status, Receipts, Diagnostics. Model sets list shows default, `Agent can choose`/`Pin only`, pinned scope, descriptions, model counts/health and empty sets; editor handles description, models (search real models/variants, order, remove), agent visibility, default, contextual pin/unpin, rename (label only), delete with consequences. Pin picker is tri-state; global overrides session visibly while both remain editable; set picker shows only usable sets including `Pin only`, plus New model set; new set from pin picker auto-pins after first model.
- **Desktop GUI**: Psychoscript settings page with live status/setup/default/pin/model-set rows, receipts and direct controls that open the shared flow at Pins, Model sets or Mode; `/adaptive` command and footer chip/pill. Works server-disconnected.
- **Web GUI**: same browser-mounted settings page and composer command `/web-adaptive` with `status|help`, `global mode|session mode`, `global pin|session pin` (`off|set <id>|model <provider/model[@variant]>`). Responsive at desktop and narrow widths; native mobile mode form remains feature-detected.
- **TUI**: shared `/adaptive` flow, full-width status table by model set with health/state/capacity/pin, receipts browser, waiting chip, keyboard-only operation at 80x24, 100x30 and 200x50.
- **Pi**: shared `/adaptive` flow and dialogs; one virtual model `adaptive/auto` routes through the same model-set domain; legacy `adaptive/quick|standard|advanced` selections migrate to pins on migrated sets; physical model selection takes over immediately.

## First install and edge copy

- Defaults: observer mode, three empty `Agent can choose` starter sets Quick / Standard / Advanced, default Standard, pins off, one dismissible setup invitation. Skipping leaves a persistent setup attention row.
- Copy is short and human. Never claims "Ready" when no usable route exists and never says "routing stops" — Adaptive defers to OpenCode.
- No sets: `No model sets — Adaptive is using OpenCode's model.` + Create.
- Empty default: `Setup needed — add a model to <name>.`
- No default with usable sets: `No default set — agent may choose one, or set a default.`
- Only usable `Pin only` sets: `No set the agent can choose — pin a set to use Adaptive.`
- Broken set pin: `Pinned set '<id>' no longer exists.` / empty variant, with Choose another / Clear pin.
- Deleting the default promotes the first remaining usable `Agent can choose` set, else the first remaining selectable set (even empty, pending setup), else no default. Adding models later never auto-assigns a default.
- Deleting a set referenced by pins or parked work leaves those references visible and held; ids are never reused.

## Non-goals

- No agent framework, planner, task manager, memory, goal engine, coding methodology, prompt framework, or provider marketplace.
- No LLM router/keyword classifier; no cost-optimizing reorder; no fallback-mode heuristic.
- No capability tiers, ranking, automatic escalation or benchmark scoring of model sets.
- No telemetry, ever.

## Supported versions

OpenCode minimum **2.2.1**; tested against 2.2.1, current and latest packed. Pi **>= 1.5.0 < 2**; tested against minimum and latest packed.

## Known upstream limitations

- No native capability-tier API or host per-episode demand source; Adaptive uses its own model-set domain and compatibility gate.
- OpenCode owns retries; the retry hook can veto/adjust within the host's hard attempt limit.
- `experimental.idle` does not fire after failure/interruption; parking uses its own state plus execution failure events.
- WebSocket providers bypass HTTP response hooks — capacity sensing is best-effort and never load-bearing.
- `http.response` body is one-shot.
- `session.model.selected` fires for manual and plugin switches — Adaptive tags its own switches.
- GUI plugin surface is experimental, isolated behind a thin adapter; business logic stays server-side.
