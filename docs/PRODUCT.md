# Product

## Definition

Adaptive is a host-integrated execution supervisor. Per execution episode it decides which configured capability tier and resource should run, escalates capability on structured evidence, keeps work moving through rate limits and outages, and lets preferred resources recover naturally — without replacing the host's agent loop.

OpenCode Adaptive (`@coool/opencode-adaptive`, plugin ID `coool.adaptive`) is the
existing OpenCode v2 integration. Pi Adaptive (`@coool/pi-adaptive`) is being
implemented; it is not yet available as a supported release. Both use the same
private scheduling, health, state and recovery library, bundled into each plugin.

**The right model for the work, for as long as the work takes.**

## Tenets

1. The host owns sessions, agents, tools, goals, planning, reviewers, and model invocation. Adaptive owns tier routing, compatibility, preference, health, capacity awareness, failover/recovery, escalation, durable waiting, and observability.
2. Explicit user intent outranks every heuristic; ambiguity defaults to `standard`; the router may `defer`.
3. Infrastructure failure never means "harder work": it recovers horizontally within the tier.
4. User-configured resource order is policy. Adaptive never silently overrides it for cost, and never borrows across tiers.
5. Work units are host execution episodes — Adaptive invents no semantic tasks, goal engine, planner, or memory.
6. If Adaptive cannot see trustworthy evidence, it does not guess.
7. Adaptive itself must never be a single point of failure: fail open, except privacy restrictions.

## v1 scope

- Three capability tiers (`quick`, `standard`, `advanced`) as ordered user-configured resource lists (provider / account / model / variant).
- Manual model sets: user-named, ordered resource lists that a session selects explicitly. A set never auto-routes, never escalates, never borrows, and parks/wakes/resumes on quota like a tier.
- Event-driven work-unit tracking, deterministic routing with priority ladder and `defer`, compatibility gate, hierarchical resource health, error classification, circuit breaker with single half-open probe, draining, durable park/resume, native-retry-aware horizontal recovery, evidence-driven escalation with finite budgets, decision receipts, modes off/observe/active (observe default), typed RPC, `/adaptive` TUI command, GUI SettingsPage.

## Non-goals (v1)

- No agent framework, planner, task manager, memory, goal engine, coding methodology, prompt framework, or provider marketplace.
- No LLM-based routing classifier; no keyword-soup classifiers; no cost-optimizing reordering of user lists.
- No cross-tier or cross-set borrowing, no failback mode, no de-escalation engine, no threshold sliders.
- No set ranking, no automatic selection of a set, no profiles or per-project set switching.
- No self-learning routing (receipts and scheduler interfaces are shaped so it can be added later without a core rewrite).
- No telemetry, ever.

## User experience

- **First install:** observe mode, one dismissible invitation to configure.
- **TUI:** `/adaptive` — mode switch, automatic-tier and manual-set model editors (search real models, variants, reorder, remove, validation), per-session Models entry (Automatic or a named set), status and decision inspection.
- **GUI:** native SettingsPage on OpenCode's experimental GUI surface — the same settings, same server truth. Works on desktop and narrow widths.
- **Copy** is short and human ("Unavailable until 18:42", "Using GLM while Codex is unavailable", "Waiting for Opus only until 18:42").

### Pi integration target

The native model picker is the control surface: choose `adaptive/auto` or a pinned
tier; choose a real model to take over. `/adaptive` provides the same tier editor,
status and decision explanations over Pi's dialogs. A quiet status line, local
transcript notes and an actionable parked-work card explain recovery without
flooding the conversation. The proposed first-run setup is previewed before saving.
See [the implementation plan](plans/pi-plugin.md) for acceptance criteria and
the [spike evidence](../research_notes/Pi%20port%20feasibility/pi_spike_results.md)
for verified versus unresolved host behavior.

## Supported OpenCode versions

Minimum **2.2.1**; tested against 2.2.1, current, and latest (packed-plugin tests). Requires Node ≥ 20.19 per current OpenCode.

## Known upstream limitations (verified, see docs/research/OPEN_CODE_API.md)

- No native capability-tier API — tier names are an ecosystem proposal, isolated behind our tier-policy adapter.
- OpenCode owns retries: the `retry` hook can veto/adjust within the built-in hard attempt limit; after exhaustion only clean continuation is possible.
- `experimental.idle` does not fire after failure/interruption — parking uses its own state plus `execution.failed`.
- WebSocket providers (OpenAI OAuth/Codex) bypass `http.request/response` — header-based capacity sensing is best-effort and never load-bearing.
- `http.response` body is one-shot (clone before reading).
- `session.model.selected` fires for manual and plugin switches — Adaptive tags its own switches.
- GUI plugin surface is experimental — isolated behind a thin adapter; business logic stays server-side.
