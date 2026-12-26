# Plan: manual model sets (OpenCode)

Written 2026-12-26. Implemented in the working tree for OpenCode; Pi is out of scope for this release (see Status at the end).

## Problem

A user wants one session to run on a single premium model (Opus) and to survive a
quota window: when the quota is exhausted the session should wait and resume
automatically when the window lifts. Adaptive OFF cannot do this (OFF is inert by
contract), and the global pin cannot do it either: admission-time `pin-blocked` is
receipt-only, and terminal-availability recovery parks only a unit that has a tier
(`routingTier` is `undefined` for a pin). A per-session sticky tier request already
parks, wakes and resumes, but the three tiers are global.

The missing object is a **user-named, ordered list of models that is explicitly
selected and never auto-routed**. Structurally it is the same as a tier; semantically
it is not a rung.

## Shape

One user-facing concept: a **model set**. Three sets are built in and form the
automatic capability ladder; every other set is manual.

```
Model sets
  Quick        [ automatic ]
  Standard     [ automatic ]
  Advanced     [ automatic ]
  Opus only
  Cheap
  + New set
```

Per session: `Automatic` (the ladder) or a set. No `auto` flag, no rank, no
per-session allowlist, no profiles. Those are scheduling details the user cannot
observe at session time, and each would be a dead knob until a concrete selection
story exists.

Internally the ladder stays closed: `TIERS` remains `quick | standard | advanced`.
This keeps escalation, the `adaptive_tier` enum, receipts/parked parsing and Pi's
fixed virtual models intact. Manual sets live beside the ladder, not inside it.

## Decisions

| Decision            | Choice                                                       | Why                                                                                    |
| ------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Capability model    | `TIERS` stays a closed union                                 | Escalation, Pi and the agent tool depend on it                                         |
| Manual sets         | New `sets` collection in settings                            | Same shape, different role; no second routing algorithm                                |
| Route vocabulary    | One `RouteRef` union (`tier                                  | set`) in routing, parked, receipts, status, RPC                                        | A discriminator, not two nullable fields |
| Session request     | Generalize the sticky tier request to a sticky route request | One precedence rule, one store, one event                                              |
| Auto participation  | None in v1                                                   | No default/auxiliary role selectors → a flag would be dead                             |
| Rank                | None                                                         | Only meaningful inside the ladder                                                      |
| Allowlist / ceiling | None                                                         | Sticky route already gives exclusivity; a restriction primitive is a different feature |
| Profiles            | Deferred                                                     | A UI preset over existing state, not a mechanism                                       |
| Subagents           | Inherit effective mode + route through the parent chain      | Otherwise "exclusive Opus" leaks to children                                           |
| Deleted set         | Hold parked work, defer admissions, surface it               | Never lose durable work, never silently fall back to another model                     |
| Pi                  | Unchanged                                                    | Sets are OpenCode-first; Pi keeps the fixed virtual models                             |

## Data model

### RouteRef

```ts
type RouteRef =
  { readonly kind: "tier"; readonly tier: TierName } | { readonly kind: "set"; readonly id: string }
```

Persisted, bounded, validated by shape in historical records (receipts, parked
work, route requests) and by existence at admission time (the set must still
exist with resources).

### Settings v2

`packages/core/src/state/settings/types.ts`

```ts
interface ModelSet {
  readonly id: string // 1..64, /^[a-z0-9][a-z0-9-]*$/, stable
  readonly label: string // 1..48, trimmed, non-empty
  readonly resources: readonly ModelRef[] // 0..32, ordered, user policy
}

interface Settings {
  readonly version: 2
  readonly mode: OperatingMode
  readonly tiers: Readonly<Record<TierName, readonly ModelRef[]>>
  readonly sets: readonly ModelSet[]
  readonly pin: ModelRef | null
  readonly agentTiers: Readonly<Record<string, TierName>>
  readonly inviteDismissed: boolean
}
```

Bounds: `MAX_SETS = 16`, `MAX_SET_RESOURCES = 32`, `MAX_SET_LABEL = 48`,
`MAX_SET_ID = 64`. Ids must be unique, must not equal a tier name, and must not be
`auto`. A set with zero resources is allowed (editing), but is not "configured":
selecting it defers `set-not-configured`.

Patch semantics: `sets` replaces the whole list (like `tiers`); every entry is
validated, duplicates and reserved ids are rejected with a field error. `version`
stays server-stamped.

Migration: v0/v1/undefined → current fields + `sets: []`. A version newer than 2
returns defaults (existing policy), so a downgrade never guesses.

### Route requests (replaces tier requests)

`packages/core/src/state/tier-requests/` → `route-requests/`:

```ts
interface RouteRequestRecord {
  readonly sessionID: string
  readonly route: RouteRef
  readonly updatedAt: number
}
```

- Key stays `coool.adaptive/tier-requests` (a persisted identifier; renaming it
  would orphan state). A comment records why.
- Payload version 2; parser migrates `{ tier }` → `{ kind: "tier", tier }`.
- Store is bounded at 512, LRU-evicted, write-before-adopt, same as today.
- `RouteRequestStore.get(sessionID): RouteRef | null`, `set(sessionID, route | null)`.

### Parked work v2

`ParkedRecord.tier: TierName` → `route: RouteRef`. Payload version 2; v1 records
migrate to a tier route. `selectResumable` takes `routeConfigured(route)` instead of
`tierConfigured(tier)`; a missing/deleted set is **held**, never dropped.

### Receipts v2

`ReceiptMeta.tier?: TierName` → `route?: RouteRef`. Version 2; v1 records migrate
`tier` → `{kind:"tier",tier}`. A receipt's set id is validated by **shape**, not by
current catalog membership, so deleting a set never erases history. Receipt lines
resolve the label from settings; a missing set renders `set <id> (deleted)`.

### Status

```ts
interface SetStatus {
  readonly id: string
  readonly label: string
  readonly resources: readonly ResourceStatus[]
  readonly configured: boolean
}

interface StatusSnapshot {
  readonly mode: OperatingMode
  readonly pin: ModelRef | null
  readonly tiers: Readonly<Record<TierName, readonly ResourceStatus[]>>
  readonly sets: readonly SetStatus[]
  readonly parked: number
  readonly waiting: readonly { sessionID: string; route: RouteRef; resumeAt: number | null }[]
  readonly receipts: number
}
```

Rename `TierResourceStatus` → `ResourceStatus` (used by both tiers and sets).
Deleted sets are listed with `configured: false` when a route request or parked
record still references them, so status/doctor can explain the wait.

## Routing and scheduling

### Precedence (unchanged shape)

`required route` (recovery/continuation) → user sticky route (own or inherited) →
agent one-shot tier → role hint → auxiliary → default `standard`.

A set request wins over agent hints and auxiliary kinds. A set is never produced
without an explicit route request, is never an escalation source or target, and
never borrows from a tier or another set.

### Routing decisions

```ts
type RoutingDecision =
  | { kind: "pin"; model: ModelRef }
  | { kind: "tier"; tier: TierName; source: RoutingSource }
  | { kind: "set"; id: string; source: "set-request" }
  | { kind: "defer"; route?: RouteRef; reason: DeferReason }
```

Add `set-not-configured` to `DEFER_REASONS`. `RoutingInput` gains
`routeRequest?: { route: RouteRef; via: RouteRequestVia }` and
`configuredSets: readonly string[]`; `tierRequest` is removed.

### Admission

- Rename `SchedulerInput.tierCandidates` → `candidates`; it is the ordered list for
  whichever route was selected.
- `admit` dispatches pin / tier / set to one candidate scan. The scan is unchanged:
  first ready or due-probe wins, draining last, park reasons unchanged.
- `ApplyDecision.tier?: TierName` → `route?: RouteRef` (pin has none).
- Escalation: guard explicitly. A unit running on a set has no current tier, so
  `escalate` is never available; add a test that a capability failure on a set
  produces no escalation and no cross-set move.

### Failure, park, wake, resume

- `#recoverTerminalAvailability(unit, requiredRoute, …)`.
- Recovery budget is the selected route's resource count
  (`settings.tiers[tier].length` or `set.resources.length`), snapshotted once.
- `#parkUnit(id, sessionID, route, detail)`; parked record carries the route.
- `#wakeable` requires `routeConfigured(route)`; `parkedResumeAt` uses the pin when
  set, else the route's resources.
- `#resumeAttempt` re-admits with `record.route`.
- The retry-veto park guard uses `routingRoute(admission)`, defined for tier and set,
  undefined for pin.

### Subagents

Resolve effective mode and route by walking the parent chain:

1. `#parents` already records `report.parentID`; fall back to the host session
   lookup when the map misses.
2. Walk at most 8 ancestors, cycle-safe. The first ancestor with a session-mode
   override is the child's mode; the first with a route request is the child's route.
3. A child's own override/request wins.
4. Resolve at every admission, not at spawn, so clearing the parent's request takes
   effect at the child's next safe boundary.
5. No new persistence: the first report after restart re-establishes the link.
6. A parent with only the global mode does not "inherit" anything (the child would
   use the global mode anyway), so existing behavior is unchanged unless an override
   exists.

This also makes a parent set to OFF keep its subagents off, which matches the
"this session" intent.

## Work breakdown

### Phase 0 — spec and vocabulary

- `docs/PRODUCT.md`: manual sets in scope; profiles/auto-rank/allowlist as non-goals.
- `docs/REQUIREMENTS.md`:
  - **ADP-066** — Manual model sets: named ordered resource lists, explicitly
    selected, never auto-selected, never escalation targets, no cross-set or
    cross-tier borrowing, bounded, stable ids, deletion holds parked work.
  - **ADP-067** — Route requests: the sticky per-session request is a tier or a set;
    precedence and lifetimes unchanged; `route-request.get/set` +
    `route-request-changed`; unknown set ids are field errors.
  - **ADP-068** — Subagent inheritance of effective mode and route (if confirmed).
  - Amend ADP-055's control-surface clause to the route-request contract.
- `docs/ARCHITECTURE.md`: route vocabulary, store ownership, migration table.
- `packages/opencode/docs/TEST_STRATEGY.md`: new E2E scenarios and any documented
  host limitation (text input).

Gate: review only. `traceability` is a release gate and will stay red until the
tests land.

### Phase 1 — core state

Files:

- `packages/core/src/state/settings/{types,parse,store}.ts`
- `packages/core/src/state/route-requests/*` (renamed from `tier-requests`)
- `packages/core/src/state/parked-work/{types,parse,store}.ts`
- `packages/core/src/state/receipts/{types,parse,store}.ts`
- `packages/core/src/status.ts`
- `packages/core/src/state/*/index.ts` exports

Tests:

- `packages/core/test/state/settings/settings.test.ts` (sets cases): parse/patch/
  migrate, duplicate/reserved/oversize ids, label bounds, empty sets, v1→v2, newer
  version.
- `packages/core/test/state/settings/load-ordering.test.ts`: extend for v2 read
  ordering.
- `packages/core/test/state/route-requests/route-requests.test.ts`: v1 migration,
  tier/set round-trip, eviction, write failure, invalid ids.
- `packages/core/test/state/parked-work/parked.test.ts`: v1 migration, set route,
  malformed route.
- `packages/core/test/state/receipts/receipts.test.ts`: v1 migration, deleted set id
  still parses, route label.
- `packages/core/test/status.test.ts`: sets, deleted-set ghosts, waiting/held
  routes.
- `packages/core/test/state/persisted-fuzz.test.ts`: add the new payloads.

Gate: `npm run check -- --pkg core`, core coverage 100%.

### Phase 2 — routing, admission, parking

Files:

- `packages/core/src/routing/tier-policy/{types,resolve}.ts`
- `packages/core/src/routing/scheduler/{types,admit,escalate}.ts`
- `packages/core/src/execution/parking/{plan,wake}.ts`
- `packages/core/src/flow/*` compile fixes (no UI behavior yet)

Tests:

- `packages/core/test/routing/tier-policy/resolve.test.ts`: set request wins,
  unconfigured set defers, tiers unchanged, no set without a request.
- `packages/core/test/routing/scheduler/admit.test.ts`: same scan semantics, `route`
  on apply, park reasons, no borrowing.
- `packages/core/test/routing/scheduler/property.test.ts`: extend the oracle with
  sets; add "set never auto-selected" and "set never escalates".
- `packages/core/test/routing/scheduler/helpers.ts`: route-aware builders.
- `packages/core/test/execution/parking/plan.test.ts`: deleted set holds;
  configured set attempts; attempts budget.
- `packages/core/test/execution/parking/wake.test.ts`: set candidates drive resume.

Gate: `npm run check -- --pkg core`, core coverage 100%, property suite green.

### Phase 3 — OpenCode wiring and RPC

Files:

- `packages/opencode/src/supervisor/supervisor.ts`: `#effectiveMode`/
  `#effectiveRoute`, `#admit`, `routingRoute`, `#recoverTerminalAvailability`,
  `#parkUnit`, `#wakeable`, `parkedResumeAt`, `#resumeAttempt`, retry park guard.
- `packages/opencode/src/rpc/{definition,handlers}.ts`:
  `route-request.get/set`, `route-request-changed`; remove `tier-request.*`.
- `packages/opencode/src/rpc/handlers.ts`: validate set existence against settings.
- TUI/GUI API adapters: swap to route requests (compile-level in this phase).

Tests:

- `packages/opencode/test/rpc/definition.test.ts`: new schemas, removed methods.
- `packages/opencode/test/rpc/handlers.test.ts`: unknown set error, tier round-trip,
  event emit, fail-open.
- `packages/opencode/test/supervisor/model-sets.test.ts`: set admission, receipt
  route, other session unaffected, observe parity, quota park/wake/resume with no
  original-prompt replay, budget bound, deleted-set hold, set failover.
- `packages/opencode/test/supervisor/terminal-availability.test.ts`: extend.
- `packages/opencode/test/supervisor/persisted-state.test.ts`: restart durability.
- `packages/opencode/test/integration/restart.test.ts`: v1→v2 restart.
- `packages/opencode/test/supervisor/subagents.test.ts`: set inheritance (Phase 4 if
  split).

Gate: `npm run check -- --pkg opencode`.

### Phase 4 — subagents

- Implement the parent-chain resolution and tests in
  `packages/opencode/test/supervisor/model-sets.test.ts` (route, mode, own override
  wins, missing intermediate ancestor, depth bound, cycle, restart re-link, parent
  cleared).
- Runtime E2E: a parent on a set spawns a child; both receipts carry the set route.

Gate: supervisor suite green; runtime E2E green after build.

### Phase 5 — UI

Files:

- `packages/core/src/flow/menu.ts`: "Models" menu (automatic tiers + your sets),
  session route menu with clear labels.
- `packages/core/src/flow/tiers.ts` → general resource editor helpers.
- `packages/core/src/flow/controller.ts`: models menu, set create/rename/delete,
  route request menu, delete warning using `status.waiting`.
- `packages/core/src/flow/{status,waiting,doctor,receipts}.ts`: set labels, missing
  set notes, waiting routes.
- `packages/opencode/src/tui.tsx` + `packages/opencode/src/ui/gui/*`: add a text
  `input` to `AdaptiveView`/`FlowDialog`; TUI custom dialog (the table dialog is the
  precedent), GUI field.

Tests:

- `packages/core/test/flow/menu.test.ts` and `tiers.test.ts`: set rows,
  descriptions, editor options.
- `packages/core/test/flow/controller.test.ts`: create, rename, delete, warning,
  route set/clear, API failures.
- `packages/core/test/flow/status.test.ts`, `waiting.test.ts`, `receipts.test.ts`:
  set rendering.
- `packages/opencode/test/ui/copy.test.ts`: copy stays short and human.
- `packages/opencode/test/e2e-tui/tui.spec.ts`: create a set, add a model, select
  it for the session, see `(pinned)`, then delete it and see the session's route
  survive as the `(pinned) (missing)` row. Deleting a set that holds waiting work
  is covered by `set-hold` (runtime E2E) plus the controller's warning test;
  the TUI journey keeps the host cheap by not fabricating a parked turn.
- `packages/opencode/test/e2e-gui/gui.spec.ts`: same journey through the GUI.

Gate: `npm run e2e:tui`, `npm run e2e:gui`, `npm run e2e:web` (whichever the
surfaces use); unit suites.

### Phase 6 — verification and release

- `packages/opencode/test/runtime-e2e/` new files:
  - `set-routing.test.ts` — set steers one session, the other follows the ladder.
  - `set-quota-resume.test.ts` — quota → park → status waiting → resume on the set.
  - `set-hold.test.ts` — delete the set while parked; hold, no fallback; restore
    resumes.
  - `set-observe.test.ts` — observe records the same decision, switches nothing.
  - `set-escalation.test.ts` — a capability failure on a set never escalates.
  - `set-restart.test.ts` — park survives a host restart.
- `plugin-test` scenarios: route-request set/get across the packed host versions
  (2.2.1, current, latest).
- Traceability: every new E2E-applicable requirement has a `covers` in an E2E file;
  add exemptions only with a documented reason.
- `npm run traceability`, `npm run verify -- --pkg opencode`, then
  `npm run verify -- --all` before release.

## Test strategy

| Layer        | What it proves                                                                     | Location                                                             |
| ------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Unit         | parse/migrate/patch, stores, status, flow views                                    | `packages/core/test/**`                                              |
| Property     | no auto selection, no escalation, no borrowing, observe parity, migration totality | `routing/scheduler/property.test.ts`, `state/persisted-fuzz.test.ts` |
| Integration  | RPC, supervisor admission/recovery, restart                                        | `packages/opencode/test/{rpc,supervisor,integration}`                |
| Runtime E2E  | real host, fake provider, quota → park → wake → resume                             | `packages/opencode/test/runtime-e2e`                                 |
| Packed       | published-artifact surfaces                                                        | `packages/opencode/test/plugin-test`                                 |
| TUI/GUI E2E  | the journeys a user actually performs                                              | `test/e2e-tui`, `test/e2e-gui`                                       |
| Traceability | every requirement has a declaring test, E2E where applicable                       | `scripts/traceability.ts`                                            |

Coverage stays 100% statements/branches/functions/lines per package. No
`istanbul ignore`, no exclusion blocks, no empty tests. A new branch needs a test
that fails when the branch is removed.

## Invariants to test explicitly

1. A set is never selected without an explicit route request.
2. A set is never an escalation source or target.
3. A set never borrows from a tier or another set.
4. The three-tier ladder is unchanged when no set request exists (property test on
   `resolveRouting` / `nextTier`).
5. Observe and active produce the identical decision for set routes.
6. OFF stays inert: no receipts, no park, no health, no route resolution.
7. A deleted set holds parked work; admissions defer; no silent fallback.
8. Route requests are per-session and bounded; a parent's route reaches its children
   only under the inheritance rule.
9. Pin still outranks a route request; an agent one-shot never outranks a user route.
10. Parked attempts and wake backoff stay bounded.
11. Migration is total and idempotent for settings, route requests, parked work and
    receipts.
12. Historical receipts referencing a deleted set still parse.

## Acceptance

The original scenario, end to end:

1. Create `Opus only` with one resource.
2. In one session, select `Opus only`; leave Adaptive active.
3. Run work. On quota exhaustion the unit parks with the set route; status shows the
   session waiting and `resumeAt`.
4. When the window lifts, the wake resumes the work on Opus with a clean
   continuation (no replayed prompt).
5. A second session on `Automatic` is unaffected.
6. Subagents of the Opus session also use the set.
7. Turning Adaptive OFF still costs nothing and changes nothing.

## Risks

- **Text input in the TUI** is the largest unknown: the host has select/confirm/
  alert/table, no input. The custom-dialog precedent (table) makes it feasible, but
  budget for it and keep it behind the core/RPC phases so the feature is usable via
  RPC/JSON before the dialog lands.
- **Route union churn** touches receipts, parked, status, supervisor and many tests.
  It is deliberate: two nullable fields would represent one choice and invite invalid
  states.
- **Subagent inheritance** changes ADP-054 semantics for children of an override
  parent. This is the correct reading of "this session", but it must be documented
  and covered.
- **Deletion ghosts**: a set id referenced by parked work must stay visible and
  cancellable. Do not auto-drop, do not auto-clear.
- **RPC rename** (`tier-request` → `route-request`) is a wire break. Both ends ship
  together; document it in the release notes.

## Open decisions to confirm

1. **Subagents**: inherit mode + route (recommended) or document the limitation.
2. **Auxiliary**: title/compaction follow the set (current precedence → yes) or are
   exempt (leaks to `quick`). Recommended: follow, and note the cost.
3. **RPC**: replace `tier-request.*` (recommended) or keep an alias for one release.
4. **Deletion**: hold + warn (recommended) or cascade-clear requests and parked work.
5. **Pi**: confirm sets are out of scope for this release.
6. **TUI input**: custom dialog in this release, or ship RPC/JSON first and follow
   with the dialog.

## Status (2026-12-26)

Implemented for OpenCode; Pi remains out of scope.

- **Vocabulary**: `RouteRef = {kind:"tier",tier} | {kind:"set",id}` runs through
  admission, route requests, parked work, receipts, status and RPC. `TIERS`
  stayed the closed automatic ladder; no `auto` flag, rank, allowlist or profile
  was added.
- **State**: settings v2 adds `sets`; parked work, receipts and route requests
  are v2. Every v1 payload migrates on read, and the storage keys are unchanged
  (including `coool.adaptive/tier-requests`, deliberately kept to avoid
  orphaning requests).
- **Routing**: user pin > explicit route request (tier or set) > agent hint >
  local evidence > `standard`. An unknown, empty or deleted set defers
  (`set-not-configured`); it never borrows another route. A set route never
  escalates and never pulls in a tier resource.
- **Recovery**: quota, rate-limit and definitive auth failures park a set route
  on the set's own resources and resume it at the next wake, across a host
  restart. Deleting a set while work is parked holds that work (visible in
  Status and Doctor) rather than dropping or rerouting it.
- **Subagents**: a child inherits its parent's effective mode and route through
  the live parent chain (bounded at 8, cycle-safe); its own request wins and a
  cleared parent request returns it to the ladder.
- **Surfaces**: TUI **Models** editor (tiers + sets, custom single-line input
  dialog for create/rename) and **This session** route menu; Desktop flow gained
  the same input screen and model-set journeys; `route-request.get/set` and
  `route-request-changed` replace the tier-only wire names (breaking for
  third-party RPC clients, both built-in surfaces ship in the plugin).
- **Verification**: core 100% coverage; OpenCode unit suites; dedicated
  supervisor `model-sets.test.ts` (admission, set failover, deletion hold,
  inheritance depth and cycle) and runtime `set-*` scenarios (routing, observe
  parity, no escalation, quota park/resume, deletion hold, restart, route
  clearing); GUI and TUI end-to-end journeys (create a set, add and reorder
  models, route a session, delete and see the missing ghost); packed-plugin
  scenario for a stored set and its route round-trip. Release gates (`check`,
  `verify`, `traceability`) remain the authority.
