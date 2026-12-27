/**
 * The supervisor (ADP-025..ADP-032): owns all state stores and glues the pure
 * core to the host reports. It contains no policy of its own — every decision
 * comes from the pure scheduler/retry/tier modules — and it applies the two
 * wiring contracts: fail-open (ADP-031, internal failures log and defer) and
 * Observe ≡ Control (the same admission path, only the mode wrapper differs).
 *
 * Wiring decisions recorded here (see docs/ARCHITECTURE.md):
 * - admission runs only on `execution-started` (a safe boundary); auxiliary
 *   per-request routing is not applied in v1 because switching the model for
 *   an auxiliary request would also move the primary model.
 * - park records arise only from owned-recovery failures and resume
 *   boundaries; admission cannot hold an already-started episode, so an
 *   admission `park` decision is recorded as a receipt without a parked
 *   record (the episode proceeds on OpenCode's own model).
 * - retry-hook veto decisions are not receipts (they are not scheduler
 *   decisions); admission receipts plus outcome attachment cover ADP-030.
 * - interruption reasons outside the known vocabulary leave the unit open
 *   (a later episode supersedes it); no outcome is ever fabricated.
 * - escalation (ADP-015..017) triggers only on capability-classified unit
 *   failures (context overflow, content policy); infrastructure failures
 *   never escalate, and the per-task budget is finite.
 */
import { WorkUnitTracker } from "./tracker.js"
import {
  sameModelRef,
  type ActiveUnit,
  type ApplyResult,
  type ModelRef,
} from "@coool/adaptive-core/routing/work-unit/types"
import { INTERRUPT_REASONS } from "@coool/adaptive-core/routing/work-unit/interruption"
import type { InterruptReason } from "@coool/adaptive-core/routing/work-unit/interruption"
import { resolveRouting } from "@coool/adaptive-core/routing/tier-policy/resolve"
import { isTierName, nextTier } from "@coool/adaptive-core/routing/tier-policy/types"
import type {
  RouteRequest,
  RoutingDecision,
  TierName,
} from "@coool/adaptive-core/routing/tier-policy/types"
import {
  admit,
  forMode as schedulerForMode,
  planEscalation,
  schedulerHealthKey,
} from "@coool/adaptive-core/routing/scheduler/index"
import type {
  ApplyDecision,
  EscalationEvidence,
  OperatingMode,
  SchedulerInput,
} from "@coool/adaptive-core/routing/scheduler/types"
import { MAX_ESCALATION_EVIDENCE } from "@coool/adaptive-core/routing/scheduler/types"
import type { CandidateModel, Demand } from "@coool/adaptive-core/routing/compatibility/types"
import { checkCompatibility } from "@coool/adaptive-core/routing/compatibility/gate"
import { goalResumeTokens, shouldResumeGoal } from "@coool/adaptive-core/execution/index"
import type { GoalResumeBudget } from "@coool/adaptive-core/execution/index"
import {
  classifyFailure,
  CapacityRegistry,
  failureEvent,
  ResourceHealthRegistry,
} from "@coool/adaptive-core/health/index"
import { sweepRecord } from "@coool/adaptive-core/health/resource-health/transitions"
import type { ResourceRecord } from "@coool/adaptive-core/health/resource-health/types"
import {
  HealthRecordStore,
  HEALTH_KEY,
  parseHealthPayload,
} from "@coool/adaptive-core/state/health/index"
import { CapacityReadingStore, CAPACITY_KEY } from "@coool/adaptive-core/state/capacity/index"
import type { PersistedCapacityReading } from "@coool/adaptive-core/state/capacity/index"
import { mergeReadings } from "@coool/adaptive-core/health/capacity/merge"
import { resourceChain, resourceKeyID } from "@coool/adaptive-core/health/resource-health/key"
import type {
  Assessment,
  CapacityReading,
  CapacitySignals,
  FailureCategory,
  FailureClassification,
  HealthEvent,
  ProbeOutcome,
  ProbeTicket,
  ResourceKey,
} from "@coool/adaptive-core/health/index"
import { SettingsStore, SETTINGS_KEY } from "@coool/adaptive-core/state/settings/index"
import type { Settings } from "@coool/adaptive-core/state/settings/index"
import type { PatchResult, SettingsPatch } from "@coool/adaptive-core/state/settings/types"
import { SessionModeStore, SESSION_MODES_KEY } from "@coool/adaptive-core/state/session-modes/index"
import {
  ROUTE_REQUESTS_KEY,
  RouteRequestStore,
} from "@coool/adaptive-core/state/route-requests/index"
import { ReceiptStore, RECEIPTS_KEY } from "@coool/adaptive-core/state/receipts/index"
import type {
  Receipt,
  ReceiptInput,
  ReceiptOutcome,
} from "@coool/adaptive-core/state/receipts/types"
import { buildStatus } from "@coool/adaptive-core/status"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { ResumeOutcome, CancelOutcome } from "@coool/adaptive-core/flow/actions"
import { statusChecks, type DoctorCheck } from "@coool/adaptive-core/flow/doctor"
import { resourceLabel } from "@coool/adaptive-core/flow/tiers"
import { RECEIPTS_VIEW_LIMIT } from "./view.js"
import { ParkedWorkStore, PARKED_KEY } from "@coool/adaptive-core/state/parked-work/index"
import type { ParkedRecord } from "@coool/adaptive-core/state/parked-work/types"
import {
  decideRetry,
  earliestUsable,
  executeContinuation,
  forMode as retryForMode,
  MAX_PARKED_ATTEMPTS,
  MAX_VETOES_PER_UNIT,
  planContinuation,
  planWake,
  resourceUsableAt,
  resumeBackoffMs,
  selectResumable,
} from "@coool/adaptive-core/execution/index"
import {
  CAPABILITY_FAILURE_CATEGORIES,
  escalationDetail,
  MAX_ESCALATIONS_PER_TASK,
} from "@coool/adaptive-core/execution/escalation/index"
import type { RecoveryOption } from "@coool/adaptive-core/execution/index"
import {
  credentialsExpired,
  listCandidates,
  sessionOps,
  storageSeam,
} from "../adapters/opencode/index.js"
import type { EventReport } from "../adapters/opencode/index.js"
import { CodexCapacitySensor } from "@coool/adaptive-core/sensors/codex-capacity/index"
import { logFailOpen } from "@coool/adaptive-core/log"
import type {
  GoalSurface,
  RetryHookInput,
  SupervisedSessionInfo,
  SupervisorOptions,
} from "./types.js"
import { CODEX_PROVIDER_ID } from "./types.js"

import {
  TIERS,
  type RequestKind,
  type RouteRef,
} from "@coool/adaptive-core/routing/tier-policy/types"

/** Which tiers currently have configured resources (ADP-005). */
function configuredTiers(settings: Settings): TierName[] {
  return TIERS.filter((tier) => settings.tiers[tier].length > 0)
}

/** Which manual model sets currently have configured resources (ADP-066). */
function configuredSets(settings: Settings): string[] {
  return settings.sets.filter((set) => set.resources.length > 0).map((set) => set.id)
}

/**
 * The ordered resources a route names. A deleted set yields none — the route
 * then behaves exactly like an unconfigured tier: admission defers and parked
 * work is held, never rerouted to another tier or set (ADP-066/068).
 */
function routeResources(settings: Settings, route: RouteRef): readonly ModelRef[] {
  if (route.kind === "tier") return settings.tiers[route.tier]
  return settings.sets.find((set) => set.id === route.id)?.resources ?? []
}

/** Whether a route still has anything to route to. */
function routeConfigured(settings: Settings, route: RouteRef): boolean {
  return routeResources(settings, route).length > 0
}

function withoutHealth(records: readonly ResourceRecord[], model: ModelRef): ResourceRecord[] {
  const keys = new Set(resourceChain(refKey(model)).map(resourceKeyID))
  return records.filter((record) => !keys.has(resourceKeyID(record.key)))
}

/** Narrow a wire interrupt reason to the known vocabulary. */
function interruptReason(reason: string): InterruptReason | undefined {
  return (INTERRUPT_REASONS as readonly string[]).includes(reason)
    ? (reason as InterruptReason)
    : undefined
}

/** Untrusted host payloads are read field-by-field, never indexed blindly. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The recovery's post-settle guard aborted it (the session went OFF or the
 * user interrupted while the host settle was in flight). Callers use it to
 * skip the ordinary ops-failure degradation (parking) — an aborted recovery
 * is a steering change, not an infrastructure failure.
 */
export class RecoveryAbortedError extends Error {
  constructor(sessionID: string) {
    super(`recovery aborted for session ${sessionID}`)
    this.name = "RecoveryAbortedError"
  }
}

/**
 * A settle→switch→prompt chain completes in seconds; a pending recovery
 * older than this is wedged (its continuation never landed and no outcome
 * will clear it), so a fresh failure's recovery supersedes it instead of
 * vetoing forever. Production stacking bursts were <250 ms wide.
 */
const RECOVERY_SUPERSEDE_MS = 10_000

/**
 * Goal watch cadence (ADP-028): the eventless half of goal continuity. A goal
 * paused by a host restart, a reviewer failure, or an event the host could
 * not deliver produces no report, so the watch reads recent sessions on a
 * timer. Only a session quiet for GOAL_QUIET_MS is read — a running unit
 * owns its own goal state, and a user typing must not race the watch.
 */
export const GOAL_SWEEP_MS = 5 * 60_000
export const GOAL_QUIET_MS = 10 * 60_000
/** Sessions per watch read: goal work is orchestration, near the top of the list. */
export const GOAL_WATCH_LIMIT = 50

export class Supervisor {
  readonly #options: SupervisorOptions
  readonly #settings: SettingsStore
  readonly #receipts: ReceiptStore
  /** Shared receipt revision this instance's ring reflects (-1: not loaded yet). */
  #receiptRevision = -1
  /** Shared steering revision this instance's settings/modes/requests reflect. */
  #steeringRevision = -1
  readonly #parked: ParkedWorkStore
  readonly #tracker = new WorkUnitTracker()
  readonly #health: ResourceHealthRegistry
  readonly #healthRecords: HealthRecordStore
  readonly #capacityStore: CapacityReadingStore
  readonly #sessionModes: SessionModeStore
  readonly #capacity: CapacityRegistry
  readonly #codex: CodexCapacitySensor
  readonly #vetoes = new Map<string, number>()
  /**
   * Escalations spent per session on the current task (one user prompt and
   * the owned continuations it spawns). Keyed by session, not unit: every
   * escalation continues on a NEW unit, so a per-unit count would restart
   * the budget at each step. A fresh user prompt starts a new task.
   */
  readonly #escalations = new Map<string, number>()
  readonly #admissionRoutes = new Map<string, RouteRef>()
  /** Recorded escalation-tool requests per unit (ADP-015 agent self-reports). */
  readonly #escalationEvidence = new Map<string, EscalationEvidence[]>()
  /** Last agent observed per session (role-hint routing evidence, ADP-002). */
  // Bounded like every other per-session map: long-lived hosts meet many
  // short-lived subagent sessions, and agent hints for long-gone sessions
  // are worthless. Insertion order gives the eviction (oldest hint first).
  static readonly MAX_AGENT_HINTS = 1024
  readonly #agents = new Map<string, string>()
  /** Child session → spawning session, bounded like the agent hints. */
  readonly #parents = new Map<string, string>()
  /**
   * Sessions already asked the host for a parent link. A miss is cached too:
   * a root session must not cost one host read per report.
   */
  readonly #parentProbes = new Set<string>()
  /**
   * Parent walks currently in flight, keyed by the reported session. Reports
   * are pumped without serialization (fail-open), so a child's creation and
   * its first start can overlap: the start joins the creation's walk here
   * instead of treating the in-flight probe as a finished miss and resolving
   * the child against the global mode (ADP-068).
   */
  readonly #parentSeeds = new Map<string, Promise<void>>()
  /** Bound on the ancestor walk (ADP-068): a subagent tree is shallow. */
  static readonly MAX_PARENT_DEPTH = 8
  /** Orchestrators that already carry the standing subagent note. */
  readonly #instructedParents = new Set<string>()
  /**
   * The user's sticky per-session route request (control surface): it steers
   * the session's next and following admissions until cleared or the session
   * dies. A request names a capability tier or a manual model set (ADP-067).
   * Persisted like the session-mode overrides: the host's double plugin
   * instance (hooks vs RPC) must not strand a request on the instance that
   * never routes.
   */
  readonly #routeRequests: RouteRequestStore
  /**
   * Agent-declared tier requests (the adaptive_tier tool): one-shot, in
   * memory only. A declaration applies to the session's next new-unit
   * admission and is consumed there — it must never become the pin the agent
   * cannot set. Bounded like the other per-session maps; a restart drops it.
   */
  static readonly MAX_AGENT_TIER_REQUESTS = 256
  readonly #agentTierRequests = new Map<string, TierName>()
  /**
   * Sessions whose last model change was the user's own pick
   * (`selected-external`): prompt admission does not re-route them —
   * switching would undo the user's `/model` choice (ADP-028). Cleared by an
   * adaptive switch, a tier request, or a mode change; a standing settings
   * pin overrides the suppression (the pin is manual intent too).
   */
  static readonly MAX_MANUAL_SELECTIONS = 1024
  readonly #manualSelections = new Map<string, true>()
  /**
   * Sessions with an owned continuation prompt in flight: the prompt hook
   * will fire for it, but that prompt belongs to the active unit — it must
   * not re-admit (prevents an admission ping-pong).
   */
  readonly #continuationPending = new Set<string>()
  /**
   * Depth of continuation prompts whose prompt hook has not run yet (or whose
   * host call is still in flight). While a session is inside this window, a
   * unit close must not clear the ownership mark: the close event of the
   * failed unit is pumped concurrently with the continuation's own
   * beforePrompt → prompt-hook sequence, and clearing the mark there would
   * make the continuation re-admit (admission ping-pong).
   */
  readonly #continuationsInFlight = new Map<string, number>()
  /**
   * Sessions with an owned recovery in flight (between veto/resume and the
   * delivered continuation prompt). The host settle inside it can take
   * unbounded time; an interruption arriving during that window must abort
   * the stale decision instead of acting after it. The value settles when
   * the recovery does (it never rejects).
   */
  readonly #recoveryPending = new Map<string, Promise<void>>()
  /**
   * When each pending recovery started (clock ms). A failure arriving while
   * a recovery is pending folds into it (one chain per session); a chain
   * pending longer than RECOVERY_SUPERSEDE_MS is wedged or abandoned —
   * settle normally completes in seconds — and a fresh failure's recovery
   * supersedes it instead of stalling the session behind it forever.
   */
  readonly #recoveryPendingAt = new Map<string, number>()
  /**
   * Units opened by an owned continuation's prompt. Such a unit can fail
   * before the recovery that started it returns from its prompt call; its
   * terminal failure is its own, not an echo of the superseded unit.
   * Cleared at unit close.
   */
  readonly #continuationUnits = new Set<string>()
  /** Snapshot-sized budget shared by a task's terminal availability continuations. */
  readonly #terminalRecoveriesRemaining = new Map<string, number>()
  /** Interruptions observed while a recovery was pending on the session. */
  readonly #recoveryInterrupted = new Set<string>()
  /**
   * This instance's live recovery lease per session, held until the chain
   * settles or the delivered continuation's own failure supersedes it. The
   * token proves a late release still belongs to the chain that took it (a
   * wedged chain's lease may already have been superseded by a newer one).
   */
  readonly #recoveryClaims = new Map<string, symbol>()
  // Sessions whose last owned continuation delivery may have landed while
  // the host goal was paused by a session failure; consumed once the
  // delivered episode succeeds (see #resumeGoalIfPaused).
  readonly #goalResumePending = new Set<string>()
  /**
   * Half-open probe tickets by session: a probe admitted while computing the
   * recovery for a veto belongs to the continuation episode that follows, so
   * the ticket is parked here until that unit opens and takes it.
   */
  readonly #sessionProbeTickets = new Map<string, ProbeTicket>()
  /**
   * Half-open probe tickets by unit: the unit admitted as (or carrying) the
   * breaker's single probe. Its termination reports the probe outcome — a
   * success closes the breaker, a failure reopens it, an interruption re-arms
   * it — otherwise a lost probe would wedge the resource in half_open.
   */
  readonly #probeTickets = new Map<string, ProbeTicket>()
  /**
   * Per-unit dedup for breaker failure evidence (ADP-019). One failed attempt
   * surfaces through up to three host signals — the pumped `http.response`
   * event, the `retry` hook (the same request), and the terminal
   * `execution-failed` (the last attempt) — and counting each would trip the
   * breaker after ~2 real failures instead of `failureThreshold`. The exact
   * arrival order of a pair is not guaranteed (the retry hook runs in the
   * request lifecycle, the event pump lags), so the dedup is order-symmetric:
   * the first signal of a pair counts and arms, the matching counterpart
   * consumes it, a completed pair closes the attempt, and the terminal
   * repeats only when the last attempt left no live evidence. A same-category
   * observation with nothing armed is a NEW attempt (consecutive http-only
   * failures each count). Cleared at unit close.
   */
  readonly #attemptFailures = new Map<
    string,
    {
      http?: FailureCategory | undefined
      retry?: FailureCategory | undefined
      closed?: FailureCategory | undefined
    }
  >()
  /**
   * Session → tier admitted by the prompt hook for the unit that is about to
   * open. Consumed by execution-started, which then skips re-routing (the
   * model is already applied to the very turn that triggered admission).
   */
  readonly #promptAdmission = new Map<string, { route?: RouteRef; continuation?: true }>()
  /**
   * Route intent for an owned continuation (retry recovery, escalation,
   * parked resume) set before its prompt is delivered. The continuation's
   * prompt hook re-arms the prompt-admission marker from this so the
   * continuation's execution-started skips re-routing — a fresh admission
   * would flip an escalated episode back to the preferred model mid-unit
   * (a switch only lands on the next turn). Cleared when the continuation
   * unit opens, its prompt is rejected, or the session dies.
   */
  readonly #continuationRoutes = new Map<string, RouteRef>()
  /**
   * Parked-work wake (ADP-024): idle only follows successful work, so when a
   * whole tier is blocked one timer stands in for the safe boundary at the
   * earliest moment a candidate resource recovers. `dueAt` may lie past the
   * timer when the delay was capped — an early fire only re-arms.
   */
  #wake: { readonly cancel: () => void; readonly dueAt: number } | undefined
  /** Consecutive wake sweeps that resumed nothing (backs the timer off). */
  #fruitless = 0
  /**
   * When the goal watch next reads supervised sessions (ADP-028). Planned
   * only while nothing is parked: a parked resume re-reads its goal on the
   * delivered episode's success, and the single timer must not race it.
   */
  #goalDueAt: number | undefined
  /**
   * Session → model of its most recent LLM request. An auxiliary compaction
   * request runs on the host's own compaction model, and its failure is
   * reported as the session's execution failure; the routed unit model may
   * not have called the provider at all, so its health must not carry the
   * evidence (observed in the field: OpenAI's quota errors quarantined
   * DeepSeek and GLM, parking a tier whose models were never asked).
   */
  readonly #lastRequests = new Map<string, { kind: RequestKind; model: ModelRef }>()
  /** The due the scheduled timer serves for parked work (status reads it). */
  #parkedDueAt: number | undefined
  /**
   * Whether that parked due was capped (the timer fires before it by
   * design). An uncapped fire is due whenever it fires: timers and wall
   * clocks drift, and a clock stepped back must not skip the sweep.
   */
  #parkedCapped = false
  /** Session → automatic goal resumes left in its current pause spell. */
  readonly #goalBudgets = new Map<string, GoalResumeBudget>()
  #disposed = false
  /**
   * Whether this instance receives host reports. The host's other plugin
   * instance (ADP-056) never does: its in-memory health is only what it
   * hydrated, so it re-reads persisted health before a wake sweep.
   */
  #live = false
  /**
   * Session → resume cycles spent on its current task: a resumed unit that
   * parks again carries the count, so park → wake → fail loops stay bounded
   * by MAX_PARKED_ATTEMPTS. Cleared on success or a fresh user prompt.
   */
  readonly #resumeCycles = new Map<string, number>()
  readonly #ready: Promise<Settings>
  readonly #ops: ReturnType<typeof sessionOps>

  constructor(options: SupervisorOptions) {
    this.#options = options
    this.#health = new ResourceHealthRegistry(options.clock)
    options.ledger.onHealthReset((model) => {
      this.#health.restore(withoutHealth(this.#health.snapshot(), model))
    })
    options.ledger.onResume((sessionID) => this.#resumeParked(sessionID))
    this.#capacity = new CapacityRegistry(options.clock)
    this.#codex = new CodexCapacitySensor({ providerID: CODEX_PROVIDER_ID })
    this.#capacity.register(this.#codex)
    this.#settings = new SettingsStore(storageSeam(SETTINGS_KEY, options.storage))
    this.#receipts = new ReceiptStore(storageSeam(RECEIPTS_KEY, options.storage))
    this.#parked = new ParkedWorkStore(storageSeam(PARKED_KEY, options.storage))
    this.#healthRecords = new HealthRecordStore(storageSeam(HEALTH_KEY, options.storage))
    this.#capacityStore = new CapacityReadingStore(storageSeam(CAPACITY_KEY, options.storage))
    this.#sessionModes = new SessionModeStore(
      storageSeam(SESSION_MODES_KEY, options.storage),
      options.clock,
    )
    this.#routeRequests = new RouteRequestStore(
      storageSeam(ROUTE_REQUESTS_KEY, options.storage),
      options.clock,
    )
    this.#ops = sessionOps(options.session, {
      beforeSwitch: (sessionID, model) => {
        this.#tracker.noteOwnSwitch(sessionID, model)
        options.ledger.noteSwitch(sessionID, model, options.clock())
      },
      switchFailed: (sessionID) => {
        options.ledger.withdrawSwitch(sessionID)
      },
      beforePrompt: (sessionID) => {
        // The other plugin instance may be the one that hears this prompt:
        // the ledger lets it recognize the continuation as Adaptive's.
        const route = this.#continuationRoutes.get(sessionID)
        const cycles = this.#resumeCycles.get(sessionID)
        options.ledger.noteContinuation(
          sessionID,
          {
            ...(route === undefined ? {} : { route }),
            ...(cycles === undefined ? {} : { cycles }),
          },
          options.clock(),
        )
        this.#continuationPending.add(sessionID)
        this.#continuationsInFlight.set(
          sessionID,
          (this.#continuationsInFlight.get(sessionID) ?? 0) + 1,
        )
      },
      afterPrompt: (sessionID, delivered) => {
        // sessionOps.prompt calls this only after its own beforePrompt, so
        // the entry is always present; the assertion avoids a default branch
        // no caller can reach.
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const depth = this.#continuationsInFlight.get(sessionID)!
        if (depth <= 1) {
          this.#continuationsInFlight.delete(sessionID)
          if (!delivered) {
            // The last in-flight owned prompt never reached the host's hook:
            // its ownership mark would swallow the next user prompt's
            // admission, so it is dropped here (the hook can no longer fire).
            // The continuation's tier intent dies with it — no episode will
            // open to carry it. The other instance's view of it goes too.
            this.#continuationPending.delete(sessionID)
            this.#continuationRoutes.delete(sessionID)
            options.ledger.withdrawContinuation(sessionID)
          }
        } else {
          this.#continuationsInFlight.set(sessionID, depth - 1)
        }
      },
    })
    // Durable state loads before the first report is handled: a later load
    // must never clobber decisions recorded in the meantime.
    const loadState = async (): Promise<Settings> => {
      // Captured before the read: a write landing while this load is in
      // flight leaves the revision newer than the ring and forces a reload.
      const receiptsRevision = options.ledger.receiptRevision()
      await this.#receipts.load()
      this.#receiptRevision = receiptsRevision
      await this.#parked.load()
      // Unit ids are durable keys (`${sessionID}#${episode}`) persisted in
      // receipts and parked work. Seed the tracker's per-session episode
      // counters above every persisted id: after a restart the counters
      // must never re-mint a colliding id, which would replace a parked
      // record (the store parks one record per id) and misattribute
      // receipt outcomes.
      const floors = new Map<string, number>()
      const bump = (unitID: string | undefined): void => {
        if (unitID === undefined) return
        const cut = unitID.lastIndexOf("#")
        if (cut <= 0) return
        const sessionID = unitID.slice(0, cut)
        const episode = Number(unitID.slice(cut + 1))
        if (!Number.isInteger(episode) || episode <= 0) return
        if (episode > (floors.get(sessionID) ?? 0)) floors.set(sessionID, episode)
      }
      for (const receipt of this.#receipts.snapshot()) bump(receipt.unitID)
      for (const record of this.#parked.list()) {
        bump(record.id)
        options.ledger.noteParked(record.sessionID)
      }
      this.#tracker.seedEpisodes(floors)
      // Health records hydrate the registry: the host's TUI-mode plugin
      // reconciliation can serve RPC from an instance whose hooks (event
      // pump) live on another instance — persisted failures are the only
      // health that instance can see, and a fresh instance must also assess
      // persisted failures before routing instead of starting from empty.
      await this.#loadHealth()
      // Session-mode overrides hydrate the same way: a restart (or the
      // host's double-instance reconciliation) must keep steering sessions
      // under the modes the user set for them.
      await this.#sessionModes.load()
      // Tier requests hydrate the same way: a tier request recorded through
      // the host's other plugin instance (or before a restart) must still
      // steer this instance's admissions.
      await this.#routeRequests.load()
      await this.#capacityStore.load()
      const loaded = await this.#settings.load()
      this.#steeringRevision = options.ledger.steeringRevision()
      return loaded
    }
    this.#ready = loadState()
    // Parked work survives restarts; its wake must too.
    void this.#armWake()
  }

  /** Stop the wake timer; a disposed supervisor never re-arms it. */
  dispose(): void {
    this.#disposed = true
    this.#options.ledger.leave()
    this.#wake?.cancel()
    this.#wake = undefined
  }

  /**
   * This instance hears the host. The ledger ignores it from a disposed
   * instance (a late report during teardown), so the survivor still sweeps.
   */
  #markLive(): void {
    this.#live = true
    this.#options.ledger.markLive()
  }

  /** Settings as of the latest load/patch (awaits the constructor load). */
  async #ensureSettings(): Promise<Settings> {
    await this.#ready
    await this.#refreshSteering()
    return this.#settings.get()
  }

  /**
   * Duplicate instances share the durable steering keys but not their
   * in-memory stores: a mode, pin or tier request written through the
   * instance that serves the control surface must steer the instance that
   * routes the session's reports too (ADP-056). Reload only when the shared
   * revision moved; callers have already awaited `#ready`. The captured
   * revision is what this load reflects, so a write racing the reload is
   * picked up by the next one instead of being skipped.
   */
  async #refreshSteering(): Promise<void> {
    // A note is fire-and-forget: its write may still sit in this process's
    // steering queue. Reloading before it lands would serve the old record
    // and let the pending write resurrect an evicted one.
    await this.#options.ledger.steeringFlush()
    const revision = this.#options.ledger.steeringRevision()
    if (revision === this.#steeringRevision) return
    await Promise.all([
      this.#settings.load(),
      this.#sessionModes.load(),
      this.#routeRequests.load(),
    ])
    this.#steeringRevision = revision
  }

  /**
   * The session's effective operating mode (ADP-054, ADP-068): its own
   * per-session override when one is set, else the nearest ancestor's, else
   * the global mode. Every session-scoped supervision decision consults this
   * instead of `settings.mode` directly — a subagent session therefore stays
   * under whatever the orchestrating session chose.
   */
  #modeFor(sessionID: string, settings: Settings): OperatingMode {
    const own = this.#sessionModes.get(sessionID)
    if (own !== null) return own
    for (const parent of this.#parentChain(sessionID)) {
      const inherited = this.#sessionModes.get(parent)
      if (inherited !== null) return inherited
    }
    return settings.mode
  }

  /**
   * The session's effective route request (ADP-067/068): its own sticky
   * request when it has one, else the nearest ancestor's. Resolution happens
   * at each admission, so clearing the parent's request takes effect at the
   * child's next safe boundary.
   */
  #routeRequestFor(sessionID: string): RouteRef | null {
    const own = this.#routeRequests.get(sessionID)
    if (own !== null) return own
    for (const parent of this.#parentChain(sessionID)) {
      const inherited = this.#routeRequests.get(parent)
      if (inherited !== null) return inherited
    }
    return null
  }

  /**
   * The session's ancestors, nearest first. Bounded and cycle-safe: a
   * corrupted or self-referential link can neither loop nor walk a whole
   * session tree.
   */
  #parentChain(sessionID: string): readonly string[] {
    const chain: string[] = []
    let current = this.#parents.get(sessionID)
    while (current !== undefined && chain.length < Supervisor.MAX_PARENT_DEPTH) {
      if (current === sessionID || chain.includes(current)) break
      chain.push(current)
      current = this.#parents.get(current)
    }
    return chain
  }

  /**
   * Learn a session's parent from the host when no live report has told us
   * yet (a child created before this process started). Best effort and
   * bounded: the link cache is a hint, and a failed read only means the child
   * resolves to the global mode and ladder.
   */
  async #seedParent(sessionID: string): Promise<void> {
    // Join the walk already running for this session rather than reading the
    // in-flight probe as a completed miss: a report that raced the probe would
    // otherwise resolve the child's mode before its parent link is known.
    const pending = this.#parentSeeds.get(sessionID)
    if (pending !== undefined) {
      await pending
      return
    }
    const walk = this.#walkParentLinks(sessionID)
    this.#parentSeeds.set(sessionID, walk)
    try {
      await walk
    } finally {
      this.#parentSeeds.delete(sessionID)
    }
  }

  async #walkParentLinks(sessionID: string): Promise<void> {
    // Walk from the reported session toward the root so a grandchild whose
    // intermediate ancestor was never named by a live report still inherits
    // that ancestor's mode and route. Bounded by the same depth as
    // #parentChain and by the shared probe cap.
    const seen = new Set<string>()
    let current = sessionID
    // Seed exactly as many links as #parentChain may follow; `seen` makes a
    // corrupted cyclic link terminate instead of re-probing the same session.
    for (let links = 0; links < Supervisor.MAX_PARENT_DEPTH; links += 1) {
      if (seen.has(current)) return
      seen.add(current)
      const known = this.#parents.get(current)
      if (known !== undefined) {
        current = known
        continue
      }
      if (this.#parentProbes.has(current)) return
      if (this.#parentProbes.size >= Supervisor.MAX_AGENT_HINTS) return
      this.#parentProbes.add(current)
      let parentID: unknown
      try {
        const session: unknown = await this.#options.session.get({ sessionID: current })
        parentID = isRecord(session) ? session["parentID"] : undefined
      } catch (error) {
        logFailOpen("parent-link", error)
        return
      }
      if (typeof parentID !== "string" || parentID === "") return
      this.#parents.set(current, parentID)
      current = parentID
    }
  }

  // ---------- public entry points (never throw — fail-open, ADP-031) ----------

  /** Handle one host report (event pump or session hook). */
  async handleReport(report: EventReport): Promise<void> {
    this.#markLive()
    try {
      const settings = await this.#ensureSettings()
      // Learn the parent link before deciding the effective mode: a child
      // inherits its parent's mode (ADP-068), and reports are pumped without
      // serialization, so the OFF filter must resolve the child's inheritance
      // rather than fall back to the global mode while the creation's probe is
      // still in flight.
      await this.#seedParent(report.sessionID)
      // An OFF session is fully inert — no supervision, no receipts, no
      // health evidence. Idle is the exception: it is the bookkeeping
      // boundary (parked-work sweep, dead-session override pruning) and runs
      // for every report so other sessions' overrides are maintained; the
      // sweep itself gates per parked session below. A prompt still marks
      // the user taking the session over (its parked work is dropped).
      if (
        report.kind !== "idle" &&
        report.kind !== "prompt" &&
        this.#modeFor(report.sessionID, settings) === "off"
      )
        return
      await this.#dispatch(report, settings)
    } catch (error) {
      logFailOpen("report", error)
    }
  }

  /** Marks the session's manual-selection state from an external selection event. */
  #noteManualSelection(sessionID: string): void {
    if (
      !this.#manualSelections.has(sessionID) &&
      this.#manualSelections.size >= Supervisor.MAX_MANUAL_SELECTIONS
    ) {
      // The guard above ensures the map is at its cap (>= 1 entries), so the
      // first key always exists; the assertion avoids a branch the coverage
      // gate would reject as unreachable.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const oldest = this.#manualSelections.keys().next().value!
      this.#manualSelections.delete(oldest)
    }
    this.#manualSelections.set(sessionID, true)
  }

  /**
   * True while the session's last model change was the user's own pick.
   * A standing settings pin is explicit manual intent as well (ADP-002):
   * honoring it does not fight the pick, so suppression is skipped there.
   */
  #manuallySelected(sessionID: string, settings: Settings): boolean {
    return settings.pin === null && this.#manualSelections.has(sessionID)
  }

  /**
   * The manual-pick suppression actually applied at an admission. It yields
   * when the picked model is health-blocked: keeping the session on a
   * quarantined resource does not honor the pick — the configured fallback
   * takes over instead (the pick is re-honored only if the user picks again).
   * Uses the non-mutating evaluation, never a probe admission.
   */
  #manualSuppressionHolds(sessionID: string, settings: Settings): boolean {
    if (!this.#manuallySelected(sessionID, settings)) return false
    const current = this.#tracker.lastModel(sessionID)?.model
    if (current === undefined) return true
    if (this.#health.evaluate(refKey(current)).kind !== "blocked") return true
    this.#manualSelections.delete(sessionID)
    return false
  }

  /**
   * Handle one `retry` hook invocation. On a veto this mutates
   * `input.decision` to `{ retry: false }`; otherwise the decision is left
   * untouched and OpenCode's native retry policy stands.
   */
  async handleRetry(input: RetryHookInput): Promise<void> {
    this.#markLive()
    try {
      const settings = await this.#ensureSettings()
      await this.#seedParent(input.sessionID)
      if (this.#modeFor(input.sessionID, settings) === "off") return
      await this.#handleRetry(input, settings)
    } catch (error) {
      logFailOpen("retry", error)
    }
  }

  /**
   * Record an escalation-tool request (ADP-015 agent self-report) against the
   * session's current work unit. Returns false when no unit is active — the
   * request is then discarded (escalation is a per-unit signal).
   */
  noteEscalationRequest(sessionID: string, reason: string, evidence: string): boolean {
    const unit = this.#tracker.active(sessionID)
    if (unit === undefined) return false
    const recorded = this.#escalationEvidence.get(unit.id) ?? []
    recorded.push({
      kind: "agent-request",
      detail: escalationDetail({ reason, evidence }),
    })
    this.#escalationEvidence.set(unit.id, recorded.slice(-MAX_ESCALATION_EVIDENCE))
    return true
  }

  /**
   * Record an agent-declared tier request for the session (the adaptive_tier
   * tool). ONE-SHOT: it applies to the session's next new-unit admission and
   * is consumed there; it is never persisted, so it cannot act as a pin and a
   * restart drops it. Returns false on an unknown tier (the tool re-validates
   * before calling).
   */
  noteTierRequest(sessionID: string, tier: string): boolean {
    if (!isTierName(tier)) return false
    if (
      !this.#agentTierRequests.has(sessionID) &&
      this.#agentTierRequests.size >= Supervisor.MAX_AGENT_TIER_REQUESTS
    ) {
      // Non-empty by the size check; the assertion avoids a branch the
      // coverage gate would reject as unreachable.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this.#agentTierRequests.delete(this.#agentTierRequests.keys().next().value!)
    }
    this.#agentTierRequests.set(sessionID, tier)
    return true
  }

  /** Consume the session's pending agent tier request, if any. */
  #takeAgentTierRequest(sessionID: string): TierName | undefined {
    const tier = this.#agentTierRequests.get(sessionID)
    this.#agentTierRequests.delete(sessionID)
    return tier
  }

  /** The session's route request, or `null` when it follows the routing ladder. */
  async getRouteRequest(sessionID: string): Promise<RouteRef | null> {
    await this.#ready
    await this.#refreshSteering()
    // A fire-and-forget note may still be in the queue: flush before reading.
    await this.#routeRequests.flush()
    return this.#routeRequests.get(sessionID)
  }

  /**
   * Set or clear the session's sticky route request (the user control
   * surface). A non-null route persists like a session-mode override; `null`
   * clears it. Either way the user's explicit steering clears a pending agent
   * one-shot.
   */
  async setRouteRequest(sessionID: string, route: RouteRef | null): Promise<void> {
    await this.#ready
    await this.#options.ledger.steeringOperation(() => this.#routeRequests.set(sessionID, route))
    this.#options.ledger.noteSteeringWrite()
    this.#agentTierRequests.delete(sessionID)
    // Steering through the control surface is the user asking Adaptive back.
    this.#manualSelections.delete(sessionID)
  }

  // ---------- state API for the control surfaces (ADP-033/034/036) ----------

  /** Current settings (awaits the constructor load). */
  async settings(): Promise<Settings> {
    return this.#ensureSettings()
  }

  /** Reset the selected resource and its inherited limits without switching a model. */
  async resetHealth(model: ModelRef): Promise<void> {
    await this.#ready
    await this.#options.ledger.healthOperation(async () => {
      // Explicit mutations must not treat a failed read as an empty store.
      const records = parseHealthPayload(await this.#options.storage.get(HEALTH_KEY))
      await this.#healthRecords.replace(withoutHealth(records, model))
      this.#options.ledger.resetHealth(model)
    })
    await this.#rearmWake()
  }

  async resumeParked(sessionID: string): Promise<ResumeOutcome> {
    return this.#options.ledger.resumeElsewhere(sessionID) ?? this.#resumeParked(sessionID)
  }

  async #resumeParked(sessionID: string): Promise<ResumeOutcome> {
    const settings = await this.#ensureSettings()
    await this.#parked.refresh()
    const record = this.#parked.list().find((entry) => entry.sessionID === sessionID)
    if (record === undefined) return "not-parked"
    if (this.#modeFor(sessionID, settings) !== "active")
      throw new Error("Set this session to Active before resuming parked work.")
    if (this.#disposed || this.#tracker.active(sessionID) !== undefined)
      throw new Error("Wait for the current run before resuming parked work.")
    // Manual retry grants a fresh bounded wake budget. Admission still checks
    // health, compatibility and the shared continuation claim.
    if (!this.#live) await this.#loadHealth()
    const resumed = await this.#resumeAttempt({ ...record, attempts: 0 }, settings)
    await this.#rearmWake()
    return resumed ? "resumed" : "waiting"
  }

  async cancelParked(sessionID: string): Promise<CancelOutcome> {
    await this.#ready
    // Also cancels a continuation already claimed by another instance but
    // still settling. Unlike automatic cleanup, persistence failures surface.
    this.#options.ledger.noteTakeover(sessionID)
    await this.#parked.refresh()
    const records = this.#parked.list().filter((entry) => entry.sessionID === sessionID)
    if (records.length === 0) return "not-parked"
    for (const record of records) await this.#parked.resume(record.id)
    this.#options.ledger.clearParked(sessionID)
    // The user ended the wait: the phone's note is stale (ADP-069).
    this.#settleParked(sessionID)
    this.#resumeCycles.delete(sessionID)
    await this.#rearmWake()
    return "cancelled"
  }

  async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = []
    try {
      checks.push(...statusChecks(await this.status()))
    } catch {
      checks.push({ state: "error", message: "Settings, health or parked work could not be read" })
    }
    try {
      const settings = await this.#ensureSettings()
      const inventory = await listCandidates(this.#options.model)
      const configured = [
        ...TIERS.flatMap((tier) => settings.tiers[tier].map((ref) => ({ ref, scope: tier }))),
        ...settings.sets.flatMap((set) => set.resources.map((ref) => ({ ref, scope: set.label }))),
      ]
      for (const { ref, scope } of configured) {
        const candidate = inventory.find(
          (model) =>
            model.providerID === ref.providerID &&
            model.modelID === ref.id &&
            model.variant === ref.variant,
        )
        const label = `${resourceLabel(ref)} (${scope})`
        if (candidate === undefined || !candidate.enabled || !candidate.providerEnabled) {
          checks.push({
            state: "error",
            message: `${label}: model unavailable`,
            action: "Connect its provider or replace it in /adaptive → Models.",
          })
        } else if (candidate.capabilities?.tools !== true) {
          checks.push({
            state: "warning",
            message: `${label}: tool calls unsupported`,
            action: "Use a tool-capable model for coding turns.",
          })
        } else {
          checks.push({ state: "ok", message: `${label}: available with tool support` })
        }
      }
    } catch {
      checks.push({ state: "error", message: "Configured models could not be checked" })
    }
    return checks
  }

  /** Validate and persist a settings patch; returns per-field errors. */
  async updateSettings(patch: SettingsPatch): Promise<PatchResult> {
    await this.#ready
    const result = await this.#options.ledger.steeringOperation(() => this.#settings.update(patch))
    if (result.ok) this.#options.ledger.noteSteeringWrite()
    if (result.ok && patch.mode !== undefined) {
      // A global mode change is the user steering Adaptive explicitly
      // (ADP-028): manual-selection suppression and pending agent one-shots
      // lift for every session.
      this.#manualSelections.clear()
      this.#agentTierRequests.clear()
    }
    // Mode and tier changes move which parked work is due and when.
    if (result.ok) await this.#rearmWake()
    return result
  }

  /** The session's mode override, or `null` when it follows the global mode. */
  async getSessionMode(sessionID: string): Promise<OperatingMode | null> {
    await this.#ready
    await this.#refreshSteering()
    return this.#sessionModes.get(sessionID)
  }

  /**
   * Persist one session's mode override (`null` clears it). Throws on write
   * failure — the RPC handler degrades that to an error patch result
   * (fail-open, ADP-031), while the routing path never calls this.
   */
  async setSessionMode(sessionID: string, mode: OperatingMode | null): Promise<void> {
    await this.#ready
    await this.#options.ledger.steeringOperation(() => this.#sessionModes.set(sessionID, mode))
    this.#options.ledger.noteSteeringWrite()
    // A mode change is the user steering Adaptive explicitly (ADP-028).
    this.#manualSelections.delete(sessionID)
    this.#agentTierRequests.delete(sessionID)
    await this.#rearmWake()
  }

  /**
   * Bounded status snapshot for the status view (ADP-033). Health is read
   * from the persisted record set (not the in-memory registry): the serving
   * instance's registry can be empty when the host's plugin reconciliation
   * placed the event-pump hooks on another instance, while the persisted
   * mirror is shared by every instance.
   */
  async status(): Promise<StatusSnapshot> {
    const settings = await this.#ensureSettings()
    // Parked work too: the other instance may have parked or resumed it.
    await this.#parked.refresh()
    const now = this.#options.clock()
    await this.#refreshReceipts()
    const { records, capacity, usableAt } = await this.#persistedView(settings, now)
    // The wake that will actually resume the session may come later than the
    // reset (backoff after fruitless wakes). It is this instance's own when
    // it sweeps, else the one the live instance published.
    const { ledger } = this.#options
    const wakeAt = this.#live || !ledger.liveElsewhere() ? this.#wake?.dueAt : ledger.liveWake()
    const parked = this.#parked.list()
    const waiting = parked
      .filter((record) => this.#wakeable(record, settings))
      .map((record) => {
        const usable = parkedResumeAt(record, settings, usableAt)
        return {
          sessionID: record.sessionID,
          route: record.route,
          resumeAt: usable === undefined ? null : Math.max(usable, wakeAt ?? usable),
        }
      })
    return buildStatus({
      settings,
      health: records,
      capacity,
      parked: this.#parked.count(),
      waiting,
      // Held work (deleted set, override, spent attempts) stays visible even
      // though the wake cannot resume it (ADP-066).
      held: parked
        .filter((record) => !this.#wakeable(record, settings))
        .map((record) => ({ sessionID: record.sessionID, route: record.route })),
      // A request naming a deleted set keeps steering its session, so the
      // status table and doctor must show the set as missing too.
      requestedRoutes: this.#routeRequests.snapshot().map((record) => record.route),
      receipts: this.#receipts.snapshot().length,
    })
  }

  /**
   * Health and capacity as persisted by every instance, with when each ref
   * becomes usable. The status surface reads this (its instance's registry
   * can be empty when the host placed the event pump on another instance),
   * and so does the wake of an instance that hears no host reports.
   */
  async #persistedView(
    settings: Settings,
    now: number,
  ): Promise<{
    records: ResourceRecord[]
    capacity: Record<string, CapacityReading | null>
    usableAt: (ref: ModelRef) => number | undefined
  }> {
    await this.#healthRecords.load()
    await this.#capacityStore.load()
    const records = this.#healthRecords.snapshot().map((record) => sweepRecord(record, now))
    const recordsByID = new Map(records.map((record) => [resourceKeyID(record.key), record]))
    // Capacity readings are gathered per configured ref (mirroring the health
    // input shape) so buildStatus stays a pure function of its inputs. Manual
    // sets are configured routes too: without their readings a parked set
    // could not show `resumeAt` or used percentage (ADP-066).
    const capacity: Record<string, CapacityReading | null> = {}
    const configuredRefs = [
      ...TIERS.flatMap((tier) => settings.tiers[tier]),
      ...settings.sets.flatMap((set) => set.resources),
    ]
    for (const ref of configuredRefs) {
      const chainIDs = new Set(resourceChain(refKey(ref)).map(resourceKeyID))
      const candidates = this.#capacityStore
        .snapshot()
        .filter((entry) => chainIDs.has(resourceKeyID(entry.key)))
        .map((entry) => entry.reading)
      capacity[schedulerHealthKey(ref)] = mergeReadings(candidates, now)
    }
    const usableAt = (ref: ModelRef): number | undefined =>
      resourceUsableAt(
        resourceChain(refKey(ref)).map((key) => recordsByID.get(resourceKeyID(key))),
        capacity[schedulerHealthKey(ref)] ?? null,
        now,
      )
    return { records, capacity, usableAt }
  }

  /** Newest-first bounded receipt view (ADP-030). */
  async receipts(): Promise<Receipt[]> {
    await this.#ready
    // The host's other instance may have written since this one loaded.
    await this.#refreshReceipts()
    return this.#receipts.snapshot().slice(-RECEIPTS_VIEW_LIMIT).reverse()
  }

  // ---------- dispatch ----------

  /**
   * Records the agent a session runs under (ADP-002 role-hint routing). A
   * child session's agent is selected before its first unit starts, so the
   * `agent-selected` report must land ahead of the execution-started
   * admission — otherwise the child's first unit is admitted on the default
   * tier instead of its role's tier.
   */
  #noteAgent(sessionID: string, agent: string): void {
    if (!this.#agents.has(sessionID) && this.#agents.size >= Supervisor.MAX_AGENT_HINTS) {
      // The guard above ensures the map is at its cap (>= 1 entries),
      // so the first key always exists; the assertion avoids a branch
      // the coverage gate would reject as unreachable.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const oldest = this.#agents.keys().next().value!
      this.#agents.delete(oldest)
    }
    this.#agents.set(sessionID, agent)
  }

  /**
   * Remember which orchestrator owns a child session, and install the standing
   * note in that orchestrator once. The note exists because the host reports a
   * child's failure to its parent before any recovery lands (the terminal task
   * result is generated from the failed attempt), so the parent otherwise reads
   * "subagent failed" as "subagent is gone" and re-dispatches it.
   */
  #noteParent(childID: string, parentID: string | undefined): void {
    if (parentID === undefined) {
      return
    }
    if (!this.#parents.has(childID) && this.#parents.size >= Supervisor.MAX_AGENT_HINTS) {
      // The guard above ensures the map is at its cap (>= 1 entries), so the
      // first key always exists; the assertion avoids a branch the coverage
      // gate would reject as unreachable.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const oldest = this.#parents.keys().next().value!
      this.#parents.delete(oldest)
    }
    this.#parents.set(childID, parentID)
    if (this.#instructedParents.has(parentID)) {
      return
    }
    if (this.#instructedParents.size >= Supervisor.MAX_AGENT_HINTS) {
      return
    }
    this.#instructedParents.add(parentID)
    const narration = this.#options.parent
    if (narration === undefined) {
      return
    }
    void narration.instruct(parentID).catch((error: unknown) => {
      logFailOpen("parent-narration", error)
    })
  }

  /**
   * Tell an orchestrator that its child continued on another model. Called only
   * after the switch and continuation prompt landed, so the notice never
   * announces a recovery that did not happen; a parked ladder stays silent.
   */
  #announceResume(sessionID: string, model: ModelRef): void {
    const parentID = this.#parents.get(sessionID)
    if (parentID === undefined) {
      return
    }
    const narration = this.#options.parent
    if (narration === undefined) {
      return
    }
    void narration.resumed(parentID, model).catch((error: unknown) => {
      logFailOpen("parent-narration", error)
    })
  }

  /**
   * Tell the phone why the session stopped (ADP-069). Parked work produces no
   * finished turn, so the host's own notification never fires; the resume time
   * comes from the same persisted view the status view reads. Failures are
   * logged — a missing phone must never affect parking.
   */
  #notifyParked(record: ParkedRecord): void {
    const phones = this.#options.phones
    if (phones === undefined) return
    void (async () => {
      const settings = await this.#ensureSettings()
      const { usableAt } = await this.#persistedView(settings, this.#options.clock())
      const usable = parkedResumeAt(record, settings, usableAt)
      await phones.waiting({ sessionID: record.sessionID, resumeAt: usable })
    })().catch((error: unknown) => {
      logFailOpen("push", error)
    })
  }

  /** The wait ended (resumed, taken over, or given up): drop the phone's note. */
  #settleParked(sessionID: string): void {
    const phones = this.#options.phones
    if (phones === undefined) return
    void phones.settled(sessionID).catch((error: unknown) => {
      logFailOpen("push", error)
    })
  }

  async #dispatch(report: EventReport, settings: Settings): Promise<void> {
    switch (report.kind) {
      case "agent-selected":
        this.#noteParent(report.sessionID, report.parentID)
        this.#noteAgent(report.sessionID, report.agent)
        return
      case "execution-started":
        await this.#onExecutionStarted(report, settings)
        return
      case "execution-succeeded":
        await this.#onExecutionSucceeded(report)
        return
      case "execution-failed":
        await this.#onExecutionFailed(report, settings)
        return
      case "execution-interrupted":
        await this.#onExecutionInterrupted(report)
        return
      case "model-selected": {
        const result = this.#tracker.apply({
          kind: "model-selected",
          sessionID: report.sessionID,
          at: report.at,
          model: report.model,
        })
        // Whether the change was the user's pick or Adaptive's own switch
        // decides who controls the session's model (ADP-028); the result
        // carries the attribution the tracker resolved. Only the two
        // selection sources reach this event kind.
        const { source } = result.transition
        if (
          source === "selected-adaptive" ||
          // The host's other plugin instance (ADP-056) may have switched it.
          this.#options.ledger.takeSwitch(report.sessionID, report.model, this.#options.clock())
        ) {
          this.#manualSelections.delete(report.sessionID)
          return
        }
        this.#noteManualSelection(report.sessionID)
        await this.#takeOver(report.sessionID)
        return
      }
      case "model-request":
        if (report.agent !== undefined) {
          this.#noteAgent(report.sessionID, report.agent)
        }
        // Every request kind is kept: a compaction failure must be laid at
        // the compaction model's door, not the routed unit's (see
        // #failedModel).
        this.#lastRequests.set(report.sessionID, {
          kind: report.requestKind,
          model: report.model,
        })
        // Only the agent loop's own request reports the model actually
        // executing the unit's work. An auxiliary request (title, compaction,
        // generate — ADP-027) carries the host's own cheap pick for that side
        // request; adopting it as the session's model would misattribute the
        // primary unit's health evidence and leave the next admission
        // believing the unit runs on the wrong resource.
        if (report.requestKind === "primary") {
          this.#tracker.apply({
            kind: "model-request",
            sessionID: report.sessionID,
            at: this.#options.clock(),
            model: report.model,
          })
        }
        return
      case "http-response":
        await this.#onHttpResponse(report)
        return
      case "idle":
        await this.#onIdle(settings)
        return
      case "prompt":
        await this.#onPrompt(report.sessionID, report.messageID, settings)
        return
    }
  }

  // ---------- admission ----------

  /**
   * CONTROL-mode admission in the awaited prompt hook. The hook runs before
   * the turn's model resolution, so the applied model governs the very turn
   * that triggered admission (the event-pump execution-started report is
   * asynchronous and would only affect the next turn — verified on host
   * 2.2.5). OBSERVE never switches, so it needs no prompt-time decision and
   * stays on the pump entirely.
   */
  async #onPrompt(
    sessionID: string,
    messageID: string | undefined,
    settings: Settings,
  ): Promise<void> {
    // The host loads the plugin once per location and invokes every instance's
    // prompt hook, so without a process-wide claim all five instances admit
    // and switch the same session for the same prompt.
    if (
      messageID !== undefined &&
      !this.#options.ledger.claimPrompt(sessionID, messageID, this.#options.clock())
    ) {
      // The winning instance handles the host prompt; this instance's own
      // continuation intent must not survive as a phantom owner for the next
      // fresh user prompt.
      this.#continuationPending.delete(sessionID)
      this.#continuationRoutes.delete(sessionID)
      return
    }
    const mode = this.#modeFor(sessionID, settings)
    const own = this.#continuationPending.delete(sessionID)
    // The host's other plugin instance (ADP-056) may have sent it.
    const foreign = own
      ? undefined
      : this.#options.ledger.takeContinuation(sessionID, this.#options.clock())
    if (mode !== "active") {
      // An OFF or OBSERVE session is not routed, but the user's own turn
      // there still supersedes its parked work: turning Adaptive back on
      // must not replay a continuation the user has moved past.
      if (!own && foreign === undefined) await this.#takeOver(sessionID)
      this.#options.ledger.notePromptAdmission(sessionID, {}, this.#options.clock())
      return
    }
    if (own || foreign !== undefined) {
      // An owned continuation (retry recovery, escalation, parked resume)
      // already owns this unit's routing: re-arm the admission marker from
      // the continuation's route intent so execution-started skips a fresh
      // (continuation-unaware) admission.
      const route = own ? this.#continuationRoutes.get(sessionID) : foreign?.route
      if (foreign?.cycles !== undefined) this.#resumeCycles.set(sessionID, foreign.cycles)
      const admission = {
        ...(route !== undefined ? { route } : {}),
        continuation: true as const,
      }
      this.#promptAdmission.set(sessionID, admission)
      this.#options.ledger.notePromptAdmission(sessionID, admission, this.#options.clock())
      return
    }
    // Prompt hooks also admit steering messages into an active episode. They
    // are not routing boundaries: switching here interrupts productive work
    // and resets its recovery budget before the host consumes the steering.
    if (this.#tracker.active(sessionID) !== undefined) return
    // A fresh user prompt cancels any stale continuation intent and marker:
    // this admission re-routes from scratch.
    this.#continuationRoutes.delete(sessionID)
    this.#promptAdmission.delete(sessionID)
    this.#escalations.delete(sessionID)
    this.#terminalRecoveriesRemaining.delete(sessionID)
    // Consume the agent's one-shot declaration before takeover clears it: this
    // fresh prompt is the boundary it was recorded for.
    const agentTier = this.#takeAgentTierRequest(sessionID)
    await this.#takeOver(sessionID)
    // A pending probe ticket from an earlier prompt admission (or a failed
    // recovery) can only be carried by the unit the ORIGINAL prompt opens;
    // a fresh admission means that episode never ran, so the ticket is
    // released here instead of being adopted by whichever unit opens next.
    const stale = this.#sessionProbeTickets.get(sessionID)
    if (stale !== undefined) {
      this.#sessionProbeTickets.delete(sessionID)
      this.#health.releaseProbe(stale)
    }
    if (this.#manualSuppressionHolds(sessionID, settings)) {
      // ADP-028: the user's own model pick stands (yielded to health if the
      // picked resource is quarantined). Recording the defer (no switch, no
      // marker) leaves OpenCode's choice — the picked model — in place;
      // execution-started will skip routing the same way.
      await this.#recordReceipt({
        sessionID,
        decision: { kind: "defer", reason: "routing-defer", detail: "manual-selection" },
      })
      this.#options.ledger.notePromptAdmission(sessionID, {}, this.#options.clock())
      return
    }
    let probeTicket: ProbeTicket | undefined
    try {
      const admission = await this.#admit(settings, sessionID, undefined, agentTier)
      probeTicket = admission.probeTicket
      const wrapped = schedulerForMode(admission.decision, mode)
      if (wrapped.kind === "apply") {
        await this.#ops.switchModel(sessionID, wrapped.model)
      }
      // A pin is not a route — receipts only carry a route for routed work.
      const route = routingRoute(admission.routing)
      await this.#recordReceipt({
        sessionID,
        ...(route !== undefined ? { route } : {}),
        decision: wrapped,
      })
      const marker = { ...(route !== undefined ? { route } : {}) }
      this.#promptAdmission.set(sessionID, marker)
      this.#options.ledger.notePromptAdmission(sessionID, marker, this.#options.clock())
      // The prompt-admitted probe episode is the turn that follows.
      if (wrapped.kind === "apply" && probeTicket !== undefined) {
        this.#sessionProbeTickets.set(sessionID, probeTicket)
      }
    } catch (error) {
      // A probe admitted for this turn is lost when the admission fails (the
      // switch threw): no unit will ever carry the ticket, so release it.
      if (probeTicket !== undefined) {
        this.#health.releaseProbe(probeTicket)
      }
      // Fail-open: no local marker → execution-started re-routes the unit
      // itself. The shared marker still keeps the other instances from
      // routing the same unit beside it.
      logFailOpen("admission", error)
      await this.#recordReceipt({
        sessionID,
        decision: { kind: "defer", reason: "routing-defer", detail: "internal error" },
      })
      this.#options.ledger.notePromptAdmission(sessionID, {}, this.#options.clock())
    }
  }

  async #onExecutionStarted(
    report: EventReport & { kind: "execution-started" },
    settings: Settings,
  ): Promise<void> {
    const opened = this.#tracker.apply({
      kind: "execution-started",
      sessionID: report.sessionID,
      at: report.at,
    })
    const unit = opened.unit
    // The prompt-hook marker belongs to the unit this report OPENS, so read
    // it before the close cleanup: a superseding start would otherwise
    // discard it and re-route an already-admitted turn.
    const localAdmission = this.#promptAdmission.get(report.sessionID)
    // Another instance already admitted this unit in its prompt hook: skip
    // routing here while still keeping this instance's tracker aligned.
    const foreignAdmission =
      localAdmission === undefined
        ? this.#options.ledger.takePromptAdmission(report.sessionID, this.#options.clock())
        : undefined
    const admitted = localAdmission ?? foreignAdmission
    // A run Adaptive did not continue — the user's shell or slash command
    // skips the prompt hook — moves the session past any resume waiting to
    // settle on it.
    if (admitted?.continuation !== true) this.#options.ledger.noteTakeover(report.sessionID)
    // A superseding start closes the previous episode — release its
    // per-unit bookkeeping (veto budget) too.
    this.#afterUnitClose(opened)
    // The prompt hook already admitted and applied for this unit — carry the
    // route into escalation context and skip re-routing.
    if (localAdmission !== undefined) {
      this.#promptAdmission.delete(report.sessionID)
      this.#continuationRoutes.delete(report.sessionID)
      if (localAdmission.route !== undefined)
        this.#admissionRoutes.set(unit.id, localAdmission.route)
      if (localAdmission.continuation === true) this.#continuationUnits.add(unit.id)
      // The prompt-time admission receipt was recorded before this unit
      // existed; adopt it so outcomes attach to it like any unit receipt.
      try {
        await this.#mutateReceipts(() => this.#receipts.adoptUnit(report.sessionID, unit.id))
      } catch (error) {
        logFailOpen("receipts", error)
      }
      const sessionTicket = this.#sessionProbeTickets.get(report.sessionID)
      if (sessionTicket !== undefined) {
        this.#sessionProbeTickets.delete(report.sessionID)
        this.#probeTickets.set(unit.id, sessionTicket)
      }
      return
    }
    if (foreignAdmission !== undefined) {
      this.#continuationRoutes.delete(report.sessionID)
      if (foreignAdmission.route !== undefined)
        this.#admissionRoutes.set(unit.id, foreignAdmission.route)
      if (foreignAdmission.continuation === true) this.#continuationUnits.add(unit.id)
      return
    }
    // A probe admitted while computing a veto's recovery belongs to the
    // continuation episode that follows — the first start on the session
    // after the veto.
    const carriedTicket = this.#sessionProbeTickets.get(report.sessionID)
    if (carriedTicket !== undefined) {
      this.#sessionProbeTickets.delete(report.sessionID)
      this.#probeTickets.set(unit.id, carriedTicket)
    }
    try {
      await this.#routeAdmission(unit, settings, this.#modeFor(unit.sessionID, settings))
    } catch (error) {
      logFailOpen("admission", error)
      await this.#recordReceipt({
        sessionID: unit.sessionID,
        unitID: unit.id,
        decision: { kind: "defer", reason: "routing-defer", detail: "internal error" },
      })
    }
  }

  /** Fresh admission: routing ladder → scheduler, raw (unwrapped). */
  async #admit(
    settings: Settings,
    sessionID: string,
    requiredRoute?: RouteRef,
    agentTier?: TierName,
  ): Promise<{
    routing: RoutingDecision
    decision: ReturnType<typeof admit>
    probeTicket?: ProbeTicket
  }> {
    // The user's sticky route request outranks the agent's one-shot request
    // and the role hints but stays below the pin (ADP-002 ladder). A recovery
    // or continuation outranks both: it re-admits the route it was parked on.
    await this.#routeRequests.flush()
    let request: RouteRequest | undefined
    if (requiredRoute !== undefined) {
      request = { route: requiredRoute, via: "recovery" }
    } else {
      const sticky = this.#routeRequestFor(sessionID)
      if (sticky !== null) {
        request = { route: sticky, via: "session-setting" }
      } else if (agentTier !== undefined) {
        request = { route: { kind: "tier", tier: agentTier }, via: "agent-tool" }
      }
    }
    const routing = resolveRouting({
      ...(settings.pin !== null ? { pin: settings.pin } : {}),
      ...(request !== undefined ? { routeRequest: request } : {}),
      // The agent-role hint is the session's last observed agent — the host
      // reports it on every model request (ADP-002 level 3).
      ...(this.#agents.has(sessionID) ? { agent: this.#agents.get(sessionID) } : {}),
      agentTiers: settings.agentTiers,
      configuredTiers: configuredTiers(settings),
      configuredSets: configuredSets(settings),
    })
    // Only a routed decision has resources to walk; a defer keeps OpenCode's
    // choice and assesses nothing.
    const candidates =
      routing.kind === "tier" || routing.kind === "set" ? routeResources(settings, routing) : []
    const inventory = await listCandidates(this.#options.model)
    // Capacity sensors are pull-based: refresh before assessing so the
    // admission decision sees current readings.
    await this.#capacity.refresh()
    const health: Record<string, Assessment> = {}
    const capacity: Record<string, CapacitySignals> = {}
    // Tickets issued by this assessment sweep (see the release below).
    const issued: ProbeTicket[] = []
    // Only the routed candidates are assessed: assess flips a due breaker to
    // half_open, and admitting a quick unit has no business touching an
    // advanced-tier resource's breaker.
    const routed = routing.kind === "pin" ? [routing.model] : candidates
    for (const ref of routed) {
      const mapKey = schedulerHealthKey(ref)
      const assessment = this.#health.assess(refKey(ref))
      health[mapKey] = assessment
      if (assessment.kind === "probe") issued.push(assessment.ticket)
      const capacityAssessment = this.#capacity.assessment(refKey(ref))
      if (capacityAssessment.kind === "estimate") capacity[mapKey] = capacityAssessment.signals
    }
    const input: SchedulerInput = {
      routing,
      // The host exposes no per-episode demand source in the v2 wiring
      // (no tool/modality/context requirement reaches the plugin), so the
      // compatibility gate runs on availability metadata only. Documented
      // limitation — see TEST_STRATEGY "Compatibility gate demand".
      demand: {} satisfies Demand,
      inventory,
      candidates,
      health,
      capacity,
    }
    const decision = admit(input)
    // Assess admits a half-open probe for every due breaker it touches —
    // including candidates this decision passed over (an earlier ready
    // candidate wins) or dispatched nothing for (defer/park). An
    // issued-but-undispatched probe would wedge its resource in half_open:
    // no unit ever carries the ticket. Release each unselected ticket — it
    // stays due, because a probe that never ran is no health evidence and
    // restarting its backoff would push it back on every admission.
    const selectedId = decision.kind === "apply" ? decision.evidence.probeId : undefined
    let probeTicket: ProbeTicket | undefined
    for (const ticket of issued) {
      if (selectedId !== undefined && ticket.id === selectedId) {
        probeTicket = ticket
      } else {
        this.#health.releaseProbe(ticket)
      }
    }
    return { routing, decision, ...(probeTicket !== undefined ? { probeTicket } : {}) }
  }

  async #routeAdmission(unit: ActiveUnit, settings: Settings, mode: OperatingMode): Promise<void> {
    // Every loaded instance pumps the same execution-started event. Elect one
    // router before any admission work (prompt-admitted units already skip
    // this path through the shared admission marker).
    if (!this.#options.ledger.claimUnitAdmission(unit.sessionID, unit.id, this.#options.clock())) {
      return
    }
    // A pending agent request belongs to this boundary even when the user's
    // own steering suppresses the re-route: consume it either way so it cannot
    // surface later against an unrelated unit.
    const agentTier = this.#takeAgentTierRequest(unit.sessionID)
    if (this.#manualSuppressionHolds(unit.sessionID, settings)) {
      // ADP-028: the session runs on the user's own pick (yielded to health
      // if the picked resource is quarantined) — no re-route.
      await this.#recordReceipt({
        sessionID: unit.sessionID,
        unitID: unit.id,
        decision: { kind: "defer", reason: "routing-defer", detail: "manual-selection" },
      })
      return
    }
    const { routing, decision, probeTicket } = await this.#admit(
      settings,
      unit.sessionID,
      undefined,
      agentTier,
    )
    // The route the unit was admitted under is escalation context (ADP-015);
    // recorded for every routed outcome (including a defer, which still names
    // the route it could not honor).
    const admittedRoute = routingRoute(routing)
    if (admittedRoute !== undefined) this.#admissionRoutes.set(unit.id, admittedRoute)
    const wrapped = schedulerForMode(decision, mode)
    if (wrapped.kind === "apply") {
      try {
        await this.#applyModel(unit, wrapped)
      } catch (error) {
        // The episode cannot carry the probe when the switch itself failed —
        // release the ticket instead of wedging the resource half-open.
        if (probeTicket !== undefined) {
          this.#health.releaseProbe(probeTicket)
        }
        throw error
      }
      if (probeTicket !== undefined) this.#probeTickets.set(unit.id, probeTicket)
      return
    }
    if (probeTicket !== undefined) {
      // OBSERVE wraps an apply — including a probe admission — without
      // running it: no episode will ever report the ticket, so release it.
      this.#health.releaseProbe(probeTicket)
    }
    // Observe-only records the identical decision; defer and park leave the
    // episode on OpenCode's own model (admission cannot hold an episode).
    const route = routingRoute(routing)
    await this.#recordReceipt({
      sessionID: unit.sessionID,
      unitID: unit.id,
      ...(route !== undefined ? { route } : {}),
      decision: wrapped,
    })
  }

  /** CONTROL-mode application at the admission boundary; OBSERVE never reaches here. */
  async #applyModel(unit: ActiveUnit, decision: ApplyDecision): Promise<void> {
    await this.#ops.switchModel(unit.sessionID, decision.model)
    await this.#recordReceipt({
      sessionID: unit.sessionID,
      unitID: unit.id,
      ...(decision.route !== undefined ? { route: decision.route } : {}),
      decision,
    })
  }

  // ---------- unit termination ----------

  async #onExecutionSucceeded(
    report: EventReport & { kind: "execution-succeeded" },
  ): Promise<void> {
    const unit = this.#tracker.active(report.sessionID)
    const model = unit?.model ?? this.#tracker.lastModel(report.sessionID)?.model
    const probeTicket = this.#takeProbeTicket(unit?.id)
    const closed = this.#tracker.apply({
      kind: "execution-succeeded",
      sessionID: report.sessionID,
      at: report.at,
    })
    this.#afterUnitClose(closed)
    this.#resumeCycles.delete(report.sessionID)
    if (model !== undefined) {
      this.#observeHealth({ kind: "success", key: refKey(model) })
    }
    if (unit !== undefined) {
      if (probeTicket !== undefined) {
        this.#reportProbeOutcome(probeTicket, { success: true })
      }
      await this.#attachOutcome(unit, { status: "succeeded" })
    }
    // A paused goal comes back only at the delivered continuation episode's
    // success: the host's resume sends exactly one synthetic continuation,
    // so resuming while another unit already runs would double-prompt. When
    // a unit is open, the next success consumes the mark instead.
    if (
      this.#goalResumePending.has(report.sessionID) &&
      this.#tracker.active(report.sessionID) === undefined
    ) {
      this.#goalResumePending.delete(report.sessionID)
      await this.#resumeGoalIfPaused(report.sessionID)
    }
  }

  /**
   * Brings a goal back that the host paused over a session failure (ADP-015,
   * ADP-028): the limit hit paused it, this session's owned continuation
   * landed and succeeded, so the goal's loop continues on the recovered
   * model. Deliberate pauses stay paused; goal-surface failures are
   * fail-open.
   */
  async #resumeGoalIfPaused(sessionID: string): Promise<void> {
    const goal = this.#options.goal
    if (goal === undefined) return
    try {
      if (shouldResumeGoal(await goal.get(sessionID))) await goal.resume(sessionID)
    } catch (error) {
      logFailOpen("goal", error)
    }
  }

  async #onExecutionFailed(
    report: EventReport & { kind: "execution-failed" },
    settings: Settings,
  ): Promise<void> {
    const unit = this.#tracker.active(report.sessionID)
    const model = unit?.model ?? this.#tracker.lastModel(report.sessionID)?.model
    // A compaction request the host reports as the session's failure must be
    // attributed to the model that actually ran it.
    const failedModel = this.#failedModel(report.sessionID, model)
    const unitID = unit?.id
    // The route is read before the close clears the per-unit maps.
    const admissionRoute = unitID !== undefined ? this.#admissionRoutes.get(unitID) : undefined
    // Escalation is a capability ladder move; a manual set has no rung, so a
    // unit admitted on a set never escalates (ADP-066).
    const admissionTier = admissionRoute?.kind === "tier" ? admissionRoute.tier : undefined
    const escalationUsed = this.#escalations.get(report.sessionID) ?? 0
    // Tool evidence is captured pre-close like the other per-unit maps.
    const toolEvidence = unitID !== undefined ? (this.#escalationEvidence.get(unitID) ?? []) : []
    const probeTicket = this.#takeProbeTicket(unitID)
    // A vetoed continuation unit's failure is an echo: its own veto owns the
    // next continuation.
    const continuation =
      unitID !== undefined && this.#continuationUnits.has(unitID) && !this.#vetoes.has(unitID)
    // The terminal classifies and dedups BEFORE the close: the close clears
    // the unit's attempt-failure entry, and the terminal must consult it —
    // it repeats the episode's last attempt, which an attempt signal
    // (http-response or retry hook) already counted.
    const classification = classifyFailure({
      structured: {
        type: report.error.type,
        ...(report.error.retryAfterMs !== undefined
          ? { retryAfterMs: report.error.retryAfterMs }
          : {}),
      },
      status: report.error.status,
      // Terminal classification may use the bounded textual last resort
      // (content-policy rejections arrive as free text, not error types).
      // The retry hook passes text only to refine a 429's window.
      text: report.error.message,
      // A lapsed OAuth session arrives as status-less text; the adapter
      // normalizes it so the credential, not a free-text guess, is quarantined.
      ...(credentialsExpired(report.error.message)
        ? { providerMetadata: { credentialsExpired: true } }
        : {}),
    })
    const countTerminal = this.#countTerminalFailure(unitID, classification.category)
    const closed = this.#tracker.apply({
      kind: "execution-failed",
      sessionID: report.sessionID,
      at: report.at,
      error: report.error,
    })
    this.#afterUnitClose(closed)
    // The delivered continuation's episode failed: work did not continue, so
    // a paused goal stays paused. A further recovery re-marks on its own
    // delivery. A failure that lands while a NEWER continuation is delivered
    // but not yet started is the previous episode's delayed terminal echo
    // (the retry veto's recovery can prompt the next rung before the host
    // emits it): deleting here would eat the mark the fresh delivery owns.
    const newerContinuationQueued =
      this.#continuationPending.has(report.sessionID) ||
      this.#promptAdmission.get(report.sessionID)?.continuation === true
    if (unit === undefined || !newerContinuationQueued) {
      this.#goalResumePending.delete(report.sessionID)
    }
    if (failedModel !== undefined && countTerminal) {
      this.#observeHealth(failureEvent(refKey(failedModel), classification))
    }
    if (unit !== undefined) {
      await this.#attachOutcome(unit, { status: "failed", category: classification.category })
      if (probeTicket !== undefined) {
        this.#reportProbeOutcome(probeTicket, { success: false, category: classification.category })
      }
    }
    // Quota, rate-limit and definitive auth evidence quarantines the failing
    // resource, so a terminal failure the host will not retry (billing limits
    // and expired credentials never are) can continue on another rung of the
    // same tier. Transient failures stay with the host's native retry: they do
    // not quarantine the resource, so admission could hand back the model that
    // just failed. Non-definitive auth text only feeds the breaker, which does
    // not exclude the resource either.
    if (
      unit !== undefined &&
      model !== undefined &&
      (classification.category === "quota_exhausted" ||
        classification.category === "rate_limited" ||
        (classification.category === "auth_failure" && classification.definitive))
    ) {
      await this.#recoverTerminalAvailability(unit, admissionRoute, continuation, settings)
      return
    }
    await this.#escalateOnFailure(
      report,
      unitID,
      model,
      classification,
      admissionRoute,
      admissionTier,
      escalationUsed,
      toolEvidence,
      continuation,
      settings,
    )
  }

  /**
   * Continue a unit whose resource was quarantined by availability evidence
   * the host does not retry itself (ADP-061 parity with the Pi host): admit
   * the next usable rung of the SAME tier, then continue from durable session
   * state. OBSERVE computes the identical admission; the per-task budget is
   * finite so a quarantined ladder cannot loop.
   */
  async #recoverTerminalAvailability(
    unit: ActiveUnit,
    requiredRoute: RouteRef | undefined,
    continuation: boolean,
    settings: Settings,
  ): Promise<void> {
    const sessionID = unit.sessionID
    // The continuation unit itself can fail on availability before the
    // recovery that started it returns from its prompt call. Its failure is
    // its own: wait for that recovery to settle, then recover (or park) like
    // any unit.
    if (continuation) await this.#recoveryPending.get(sessionID)
    // Otherwise a pending continuation owns the session (a retry veto's
    // terminal echo must not start another). OBSERVE computes the same
    // admission without applying it.
    const mode = this.#modeFor(sessionID, settings)
    if (
      mode === "off" ||
      this.#recoveryPending.has(sessionID) ||
      this.#continuationRoutes.has(sessionID) ||
      this.#continuationPending.has(sessionID)
    )
      return
    // OBSERVE computes the same admission without applying it, so it needs no
    // claim.
    if (mode === "observe") {
      const { routing, decision, probeTicket } = await this.#admit(
        settings,
        sessionID,
        requiredRoute,
      )
      const route = routingRoute(routing)
      if (probeTicket !== undefined) this.#health.releaseProbe(probeTicket)
      await this.#recordReceipt({ sessionID, route, decision: schedulerForMode(decision, mode) })
      return
    }
    this.#manualSuppressionHolds(sessionID, settings)
    // Serialize the session's recovery before the admission await: a retry
    // veto, the terminal availability echo it produces, and another plugin
    // instance can all reach this point before any pending marker exists.
    const claim = this.#claimRecovery(sessionID, continuation)
    if (claim === undefined) return
    let handedOff = false
    try {
      const { routing, decision, probeTicket } = await this.#admit(
        settings,
        sessionID,
        requiredRoute,
      )
      const route = routingRoute(routing)
      // Availability windows can expire while session.wait is pending.
      // Snapshot the configured ladder length once so even those recoveries
      // cannot loop.
      const remaining =
        this.#terminalRecoveriesRemaining.get(sessionID) ??
        (route === undefined ? 0 : routeResources(settings, route).length)
      if (decision.kind === "apply" && remaining === 0) {
        if (probeTicket !== undefined) this.#health.releaseProbe(probeTicket)
        // The ladder is spent but the work is not done: park it so the wake
        // resumes it with a fresh budget instead of leaving the session stuck.
        if (route !== undefined) {
          await this.#recordReceipt({
            sessionID,
            route,
            decision: {
              kind: "park",
              reason: "all-blocked",
              detail: "availability recovery budget spent",
            },
          })
          await this.#parkUnit(unit.id, sessionID, route, "availability exhausted")
        }
        return
      }
      await this.#recordReceipt({ sessionID, route, decision })
      if (decision.kind !== "apply") {
        // A set that was deleted while its unit was still active resolves to
        // defer, not park. The unit's work is still durable, so hold it on the
        // old route like any deleted set instead of dropping the continuation
        // (ADP-066: never lose durable work).
        const missingSet = decision.kind === "defer" && route?.kind === "set"
        if ((decision.kind === "park" || missingSet) && route !== undefined) {
          await this.#parkUnit(unit.id, sessionID, route, "availability exhausted")
        }
        return
      }
      this.#terminalRecoveriesRemaining.set(sessionID, remaining - 1)
      if (probeTicket !== undefined) this.#sessionProbeTickets.set(sessionID, probeTicket)
      handedOff = true
      // The host rejected this attempt without invoking its retry hook.
      // Continue from durable session state rather than waiting for another
      // user message.
      void this.#ownRecovery(
        sessionID,
        decision.model,
        route,
        () => this.#modeFor(sessionID, this.#settings.get()) === "active",
        claim,
      )
        .then(() => {
          this.#announceResume(sessionID, decision.model)
        })
        .catch((error: unknown) => {
          if (
            probeTicket !== undefined &&
            this.#sessionProbeTickets.get(sessionID) === probeTicket
          ) {
            this.#sessionProbeTickets.delete(sessionID)
            this.#health.releaseProbe(probeTicket)
          }
          if (!(error instanceof RecoveryAbortedError)) logFailOpen("availability-recovery", error)
        })
    } finally {
      if (!handedOff) this.#releaseRecovery(sessionID, claim)
    }
  }

  /**
   * Escalation targets must be usable: the scheduler contract hands
   * planEscalation "already gated" resources, so the wiring filters the next
   * tier's configured refs to candidates that exist in the inventory, pass
   * the compatibility gate, are not health-blocked, and differ from the
   * model that just failed. Evaluated WITHOUT probe admission (evaluate,
   * not assess) — gating an escalation must never flip a breaker or strand
   * an unowned ticket.
   */
  async #eligibleEscalationTargets(
    refs: readonly ModelRef[],
    failed: ModelRef,
  ): Promise<ModelRef[]> {
    let inventory: readonly CandidateModel[]
    try {
      inventory = await listCandidates(this.#options.model)
    } catch (error) {
      // No inventory means no verifiable target: escalating would switch
      // blind, so the budget is kept instead of burned.
      logFailOpen("escalation", error)
      return []
    }
    const eligible: ModelRef[] = []
    // Compared by resource key: the host reports base-model calls as variant
    // "default", which is the same resource as the bare tier entry.
    const failedID = resourceKeyID(refKey(failed))
    for (const ref of refs) {
      if (resourceKeyID(refKey(ref)) === failedID) continue
      const candidate = inventory.find((entry) => sameModelRef(candidateRef(entry), ref))
      if (candidate === undefined) continue
      if (!checkCompatibility(candidate, {} satisfies Demand).compatible) continue
      if (this.#health.evaluate(refKey(ref)).kind !== "available") continue
      eligible.push(ref)
    }
    return eligible
  }

  /**
   * Escalation on a terminally failed unit (ADP-015..017): structured
   * capability evidence only, same-model variant first then next tier,
   * finite budget. Control continues the interrupted work on the escalated
   * resource; Observe records the identical decision; defer receipts stand.
   */
  async #escalateOnFailure(
    report: EventReport & { kind: "execution-failed" },
    unitID: string | undefined,
    model: ModelRef | undefined,
    classification: FailureClassification,
    admissionRoute: RouteRef | undefined,
    admissionTier: TierName | undefined,
    escalationUsed: number,
    toolEvidence: readonly EscalationEvidence[],
    continuation: boolean,
    settings: Settings,
  ): Promise<void> {
    if (
      unitID === undefined ||
      model === undefined ||
      admissionTier === undefined ||
      !CAPABILITY_FAILURE_CATEGORIES.includes(classification.category)
    ) {
      return
    }
    const mode = this.#modeFor(report.sessionID, settings)
    if (mode === "active") {
      // Claim before the target scan awaits, for the same reason the retry
      // path does: a concurrent veto/quota recovery or another plugin instance
      // could otherwise start its own continuation before the pending marker
      // exists. A pending chain owns the session: record nothing and start
      // nothing. The continuation carries the next outcome, and a persistent
      // capability failure re-escalates at the next safe boundary within
      // budget — the budget must not be spent on a skipped escalation.
      const claim = this.#claimRecovery(report.sessionID, continuation)
      if (claim === undefined) return
      let handedOff = false
      try {
        const { wrapped } = await this.#planEscalationFailure(
          model,
          classification,
          admissionTier,
          escalationUsed,
          toolEvidence,
          settings,
          mode,
        )
        if (wrapped.kind === "escalate") {
          this.#escalations.set(report.sessionID, escalationUsed + 1)
          // Recorded unit-less on purpose: the receipt describes the
          // CONTINUATION decision, so the continuation unit adopts it and its
          // outcome attaches here (the failed unit's own outcome attaches to
          // its apply receipt).
          // Escalation always lands on a capability tier (a set has no rung),
          // so the receipt and the continuation carry a tier route.
          const escalated: RouteRef = { kind: "tier", tier: wrapped.tier }
          await this.#recordReceipt({
            sessionID: report.sessionID,
            route: escalated,
            decision: wrapped,
          })
          handedOff = true
          // Continue the interrupted work on the escalated resource; the unit
          // is terminally failed, so an ops failure is only logged (never
          // parked).
          try {
            await this.#ownRecovery(
              report.sessionID,
              wrapped.target,
              escalated,
              () => this.#modeFor(report.sessionID, settings) !== "off",
              claim,
            )
          } catch (error) {
            if (!(error instanceof RecoveryAbortedError)) logFailOpen("escalation-ops", error)
          }
          return
        }
        await this.#recordReceipt({
          sessionID: report.sessionID,
          route: admissionRoute,
          decision: wrapped,
        })
      } finally {
        if (!handedOff) this.#releaseRecovery(report.sessionID, claim)
      }
      return
    }
    // OBSERVE records the identical decision; OFF records its defer. Neither
    // may continue the work.
    const { plan, wrapped } = await this.#planEscalationFailure(
      model,
      classification,
      admissionTier,
      escalationUsed,
      toolEvidence,
      settings,
      mode,
    )
    await this.#recordReceipt({
      sessionID: report.sessionID,
      route: plan.kind === "escalate" ? { kind: "tier", tier: plan.tier } : admissionRoute,
      decision: wrapped,
    })
  }

  async #planEscalationFailure(
    model: ModelRef,
    classification: FailureClassification,
    admissionTier: TierName,
    escalationUsed: number,
    toolEvidence: readonly EscalationEvidence[],
    settings: Settings,
    mode: OperatingMode,
  ) {
    const next = nextTier(admissionTier)
    const evidence: EscalationEvidence[] = [
      ...toolEvidence,
      { kind: "repeated-failure", detail: classification.category },
    ]
    const nextResources = next !== undefined ? settings.tiers[next] : []
    const eligible = await this.#eligibleEscalationTargets(nextResources, model)
    const plan = planEscalation({
      currentModel: model,
      currentTier: admissionTier,
      nextTierResources: eligible,
      evidence,
      budget: { used: escalationUsed, max: MAX_ESCALATIONS_PER_TASK },
    })
    return { plan, wrapped: schedulerForMode(plan, mode) }
  }

  async #onExecutionInterrupted(
    report: EventReport & { kind: "execution-interrupted" },
  ): Promise<void> {
    const reason = interruptReason(report.reason)
    if (reason === undefined) {
      logFailOpen(
        "interrupt",
        new Error(`unknown interruption reason: ${report.reason.slice(0, 32)}`),
      )
      return
    }
    const unit = this.#tracker.active(report.sessionID)
    const probeTicket = this.#takeProbeTicket(unit?.id)
    // The user cancelling is the user steering: a resume waiting on this
    // session (on either instance) drops its work instead of re-parking it.
    if (reason === "user") this.#options.ledger.noteTakeover(report.sessionID)
    // An interruption while a recovery is pending on this session aborts it
    // at its post-settle guard (the pending recovery's decision predates the
    // interruption and must not act after it).
    if (this.#recoveryPending.has(report.sessionID)) {
      this.#recoveryInterrupted.add(report.sessionID)
    }
    const closed = this.#tracker.apply({
      kind: "execution-interrupted",
      sessionID: report.sessionID,
      at: report.at,
      reason,
    })
    this.#afterUnitClose(closed)
    // The user steering ends any pending goal resume along with the recovery
    // the interruption aborted.
    this.#goalResumePending.delete(report.sessionID)
    // User and host interruptions never produce health evidence (the
    // classifier maps them outside the infrastructure vocabulary).
    if (unit !== undefined) {
      // An interrupted probe is no evidence about resource health: re-arm the
      // breaker's same window rather than doubling it.
      if (probeTicket !== undefined) {
        this.#reportProbeOutcome(probeTicket, { success: false, category: "user_cancelled" })
      }
      await this.#attachOutcome(unit, { status: "interrupted", reason })
    }
  }

  /**
   * One probe ticket's resolution at its episode's termination. A probe that
   * ends without a reported outcome (superseded, lost) would wedge the
   * resource in half_open, so the close cleanup reports those as
   * interruptions — re-arming the same backoff window, never doubling it.
   */
  #reportProbeOutcome(ticket: ProbeTicket, outcome: ProbeOutcome): void {
    // reportProbe is total and synchronous; validation failures (stale or
    // unknown ticket) are reported by its boolean return, not by throwing.
    this.#health.reportProbe(ticket, outcome)
  }

  /**
   * One attempt's failure evidence (http-response event or retry hook):
   * returns whether THIS observation is the attempt's first count.
   */
  #countAttemptFailure(
    unitID: string | undefined,
    source: "http" | "retry",
    category: FailureCategory,
  ): boolean {
    if (unitID === undefined) return true
    const ev = this.#attemptFailures.get(unitID) ?? {}
    if (source === "http" ? ev.retry === category : ev.http === category) {
      // The other host signal already counted this attempt: consume it.
      const closed = { ...ev, http: undefined, retry: undefined, closed: category }
      this.#attemptFailures.set(unitID, closed)
      return false
    }
    this.#attemptFailures.set(
      unitID,
      source === "http" ? { ...ev, http: category } : { ...ev, retry: category },
    )
    return true
  }

  /**
   * The terminal `execution-failed` repeats the episode's last attempt: it
   * counts only when the last attempt left no live evidence (e.g. a
   * capability failure that never produced an HTTP response or retry hook).
   */
  #countTerminalFailure(unitID: string | undefined, category: FailureCategory): boolean {
    if (unitID === undefined) return true
    const ev = this.#attemptFailures.get(unitID) ?? {}
    if (ev.http === category) {
      this.#attemptFailures.set(unitID, { ...ev, http: undefined })
      return false
    }
    if (ev.retry === category) {
      this.#attemptFailures.set(unitID, { ...ev, retry: undefined })
      return false
    }
    if (ev.closed === category) {
      this.#attemptFailures.set(unitID, { ...ev, closed: undefined })
      return false
    }
    this.#attemptFailures.set(unitID, { ...ev, closed: category })
    return true
  }

  /**
   * Hands a closing unit's probe ticket to its explicit outcome reporter.
   * Taken BEFORE the close: #afterUnitClose treats any ticket still held as
   * lost and re-opens the breaker, which would turn a probe's real outcome
   * into a stale report.
   */
  #takeProbeTicket(unitID: string | undefined): ProbeTicket | undefined {
    if (unitID === undefined) return undefined
    const ticket = this.#probeTickets.get(unitID)
    this.#probeTickets.delete(unitID)
    return ticket
  }

  /** Bounded per-unit bookkeeping once the tracker closed the unit. */
  #afterUnitClose(closed: ApplyResult): void {
    const unitID = closedUnitID(closed)
    if (unitID !== undefined) {
      this.#vetoes.delete(unitID)
      this.#continuationUnits.delete(unitID)
      this.#admissionRoutes.delete(unitID)
      this.#escalationEvidence.delete(unitID)
      const leftover = this.#probeTickets.get(unitID)
      if (leftover !== undefined) {
        // The explicit outcome reporters take their ticket before this
        // cleanup; reaching here means the unit ended without one
        // (superseded or lost).
        this.#reportProbeOutcome(leftover, { success: false, category: "user_cancelled" })
        this.#probeTickets.delete(unitID)
      }
    }
    if (closed.kind === "opened" || closed.kind === "closed") {
      const unitID = closedUnitID(closed)
      if (unitID !== undefined) {
        this.#attemptFailures.delete(unitID)
      }
      // Per-session flags for a unit that will never open again must not
      // leak: a stale continuation mark would swallow a real user prompt's
      // admission; a stale admission marker would skip routing. The guard
      // keeps the wipe out of an in-flight continuation's mark window (its
      // own close events are pumped concurrently with the mark).
      const sid = closed.unit.sessionID
      // A continuation tier intent pins the marker: the failed unit's close
      // event can arrive after the continuation's prompt hook set it, and
      // wiping then would re-route the continuation unit.
      if ((this.#continuationsInFlight.get(sid) ?? 0) === 0 && !this.#continuationRoutes.has(sid)) {
        this.#continuationPending.delete(sid)
        this.#promptAdmission.delete(sid)
      }
    }
  }

  // ---------- http evidence ----------

  async #onHttpResponse(report: EventReport & { kind: "http-response" }): Promise<void> {
    if (report.capturedHeaders !== undefined) {
      this.#codex.observe(report.capturedHeaders, this.#options.clock())
      await this.#syncCapacityMirror()
    }
    if (report.status < 400) return
    const unit = this.#tracker.active(report.sessionID)
    const model = unit?.model ?? this.#tracker.lastModel(report.sessionID)?.model
    const failedModel = this.#failedModel(report.sessionID, model)
    if (failedModel === undefined) return
    const classification = classifyFailure({
      status: report.status,
      ...(report.retryAfterHeader !== undefined
        ? { headers: { "retry-after": report.retryAfterHeader } }
        : {}),
    })
    // The retry hook classifies the same request for the host's retry
    // decision; counting both would double every attempt (ADP-019).
    if (this.#countAttemptFailure(unit?.id, "http", classification.category)) {
      this.#observeHealth(failureEvent(refKey(failedModel), classification))
    }
  }

  // ---------- retry hook ----------

  async #handleRetry(input: RetryHookInput, settings: Settings): Promise<void> {
    const classification = classifyFailure({
      structured: {
        type: input.error.type,
        ...(input.error.retryAfterMs !== undefined
          ? { retryAfterMs: input.error.retryAfterMs }
          : {}),
      },
      status: input.error.status,
      // Text only refines a definitive 429's window (rate limit vs spent
      // quota); every other retry classification stays structural.
      ...(input.error.status === 429 ? { text: input.error.message } : {}),
    })
    const unitID = this.#tracker.active(input.sessionID)?.id
    // A compaction retry belongs to the compaction model the hook resolved,
    // unless the newest request was a compaction Adaptive observed itself.
    const failedModel = this.#failedModel(input.sessionID, input.model)
    // The pumped http-response event describes the same failed request;
    // counting both would double every attempt (ADP-019).
    if (
      failedModel !== undefined &&
      this.#countAttemptFailure(unitID, "retry", classification.category)
    ) {
      this.#observeHealth(failureEvent(refKey(failedModel), classification))
    }

    // A pending owned recovery already continues this session's work. Veto
    // the host retry (it would race the pending settle→switch→prompt) but
    // start nothing: a fresh admission here could also replace the session's
    // pending probe slot while the in-flight chain still owns it. The
    // stacked-continuation burst (nine same-model applies in 85 ms in the
    // receipt ring) came through this unguarded path — unit-less vetoes
    // never consume the per-unit veto budget, so only this guard bounds
    // them. The exception is the pending chain's own continuation unit: its
    // failure echo legitimately starts the next nested recovery (its mark
    // lifecycle is what lets the chain hand work to the next resource). A
    // chain pending longer than RECOVERY_SUPERSEDE_MS is wedged — a fresh
    // failure supersedes it instead of vetoing forever.
    const continuationEcho = unitID !== undefined && this.#continuationUnits.has(unitID)
    const pendingAt = this.#recoveryPendingAt.get(input.sessionID)
    const superseded =
      pendingAt !== undefined && this.#options.clock() - pendingAt >= RECOVERY_SUPERSEDE_MS
    if (this.#recoveryPending.has(input.sessionID) && !continuationEcho && !superseded) {
      input.decision = { retry: false }
      return
    }

    const mode = this.#modeFor(input.sessionID, settings)
    const vetoesUsed = unitID !== undefined ? (this.#vetoes.get(unitID) ?? 0) : 0
    // Only a conclusive, failover-eligible failure the host still wants to
    // retry can start a recovery. Claim the session's one recovery slot
    // synchronously, before the admission await: the pending marker above is
    // set only after that await and a receipt write, so a concurrent burst
    // would otherwise pass it and each deliver the same continuation.
    const mayRecover =
      mode === "active" &&
      classification.failoverEligible &&
      classification.definitive &&
      input.decision.retry &&
      vetoesUsed < MAX_VETOES_PER_UNIT
    // The continuation unit's own failure supersedes the lease its delivery
    // still holds: that episode now owns the next recovery.
    const claim = mayRecover ? this.#claimRecovery(input.sessionID, continuationEcho) : undefined
    if (mayRecover && claim === undefined) {
      // Another hook (or plugin instance) owns the session's recovery. Veto
      // exactly like the pending guard, and record nothing: this failure is
      // the echo of work that chain is already continuing.
      input.decision = { retry: false }
      return
    }
    let handedOff = false
    try {
      // Recovery = fresh admission; the failed resource is already health-blocked.
      let recovery: RecoveryOption = { kind: "none" }
      let recoveryRoute: RouteRef | undefined
      let probeTicket: ProbeTicket | undefined
      let admission: ReturnType<typeof admit> | undefined
      try {
        const {
          routing,
          decision,
          probeTicket: ticket,
        } = await this.#admit(settings, input.sessionID)
        recoveryRoute = routingRoute(routing)
        if (decision.kind === "apply") {
          admission = decision
          recovery = {
            kind: "switch",
            model: decision.model,
            ...(decision.evidence.probeId !== undefined
              ? { probeId: decision.evidence.probeId }
              : {}),
          }
          probeTicket = ticket
        }
      } catch (error) {
        logFailOpen("recovery", error)
      }

      const core = decideRetry({
        classification,
        failingModel: input.model,
        native: input.decision,
        recovery,
        vetoesUsed,
      })
      const wrapped = retryForMode(core, mode)
      if (wrapped.kind !== "veto") {
        // OBSERVE (and a declined veto) never runs the recovery episode, so an
        // admitted probe has no continuation to report it — release it here or
        // the resource wedges half-open.
        if (probeTicket !== undefined) {
          this.#health.releaseProbe(probeTicket)
        }
        return
      }
      input.decision = { retry: false }
      if (unitID !== undefined) {
        this.#vetoes.set(unitID, vetoesUsed + 1)
      }
      // A probe admitted by this recovery belongs to the continuation episode
      // that ownRecovery is about to start; its termination reports the probe.
      if (probeTicket !== undefined) {
        // The session holds one pending probe slot. A still-pending older
        // ticket belongs to a recovery whose continuation has not started (its
        // episode can no longer claim this slot) — release it before replacing.
        const stale = this.#sessionProbeTickets.get(input.sessionID)
        if (stale !== undefined && stale !== probeTicket) {
          this.#health.releaseProbe(stale)
        }
        this.#sessionProbeTickets.set(input.sessionID, probeTicket)
      }
      // The continuation episode is not re-admitted — its prompt hook is
      // consumed as an owned continuation — so the recovery admission is
      // recorded here, unit-less; the unit that opens next adopts this receipt
      // and carries the outcome.
      // A veto implies the admission was an apply: the recovery option exists
      // only when the fresh admission selected a resource, so the assertion
      // cannot be undefined on this path.
      await this.#recordReceipt({
        sessionID: input.sessionID,
        route: recoveryRoute,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- a veto implies the admission was an apply (the recovery exists only then)
        decision: admission!,
      })
      handedOff = true
      // ownRecovery releases the claim when its chain settles (or aborts).
      void this.#ownRecovery(
        input.sessionID,
        wrapped.model,
        recoveryRoute,
        () => this.#modeFor(input.sessionID, settings) !== "off",
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- a veto implies mayRecover, so the claim exists
        claim!,
      )
        .then(() => {
          this.#announceResume(input.sessionID, wrapped.model)
        })
        .catch(async (error: unknown) => {
          if (error instanceof RecoveryAbortedError) {
            // The user steered away (interruption / OFF) during the settle: the
            // veto stands, but no continuation episode will ever carry the
            // probe it admitted — release it instead of wedging half-open.
            if (
              probeTicket !== undefined &&
              this.#sessionProbeTickets.get(input.sessionID) === probeTicket
            ) {
              this.#sessionProbeTickets.delete(input.sessionID)
              this.#health.releaseProbe(probeTicket)
            }
            return
          }
          logFailOpen("recovery-ops", error)
          // The recovery rejected before (or while) delivering its continuation
          // prompt, so no unit will ever carry the probe it admitted — release
          // it instead of wedging the resource half-open.
          if (
            probeTicket !== undefined &&
            this.#sessionProbeTickets.get(input.sessionID) === probeTicket
          ) {
            this.#sessionProbeTickets.delete(input.sessionID)
            this.#health.releaseProbe(probeTicket)
          }
          if (unitID === undefined || recoveryRoute === undefined) return
          await this.#parkUnit(unitID, input.sessionID, recoveryRoute, "continuation failed")
        })
    } finally {
      if (claim !== undefined && !handedOff) this.#releaseRecovery(input.sessionID, claim)
    }
  }

  /**
   * Owned horizontal recovery: settle → switch → continue from session
   * state. `route` is the continuation unit's route — recorded so the
   * continuation's prompt hook re-arms the admission marker (the unit must
   * not be re-routed: that would discard the recovery/escalation decision).
   */
  #ownRecovery(
    sessionID: string,
    model: ModelRef,
    route: RouteRef | undefined,
    stillValid: () => boolean,
    claim: symbol,
  ): Promise<void> {
    const run = this.#continueSession(sessionID, model, route, stillValid)
    // The guard window opens in the same tick the recovery starts (before
    // its first await completes) so an interrupt pumped during the admission
    // race is still seen.
    const pending = run.catch(() => undefined)
    this.#recoveryPending.set(sessionID, pending)
    this.#recoveryPendingAt.set(sessionID, this.#options.clock())
    return run.finally(() => {
      // A later recovery on the session owns the entry now.
      if (this.#recoveryPending.get(sessionID) === pending) {
        this.#recoveryPending.delete(sessionID)
        this.#recoveryPendingAt.delete(sessionID)
        // A steering signal raised for this chain dies with it: when the
        // settle failed before the guard consumed it, it must not abort the
        // session's next, unrelated recovery.
        this.#recoveryInterrupted.delete(sessionID)
      }
      // The chain has delivered its prompt (or aborted). Only now may a later
      // failure sequence the next continuation. The token proves the release
      // belongs to this chain: a superseded chain cannot drop a newer lease.
      this.#releaseRecovery(sessionID, claim)
    })
  }

  /**
   * One owned recovery chain per session, process-wide. The claim is taken
   * synchronously, before any admission await: the per-instance
   * #recoveryPending marker is set only after admission and the receipt
   * write, so concurrent retry hooks (parallel model calls in one turn, event
   * replay, or the host's duplicate plugin instances) would all pass that
   * marker and each deliver the same continuation (ADP-023, ADP-056). Parked
   * resume shares this claim, so a recovery and a resume cannot overlap.
   */
  #claimRecovery(sessionID: string, supersede = false): symbol | undefined {
    const token = this.#options.ledger.claim(
      sessionID,
      this.#options.clock(),
      RECOVERY_SUPERSEDE_MS,
      supersede,
    )
    if (token !== undefined) this.#recoveryClaims.set(sessionID, token)
    return token
  }

  #releaseRecovery(sessionID: string, token: symbol): void {
    // A superseded chain's late release must not drop the newer owner's lease.
    if (this.#recoveryClaims.get(sessionID) === token) this.#recoveryClaims.delete(sessionID)
    this.#options.ledger.release(sessionID, token)
  }

  async #continueSession(
    sessionID: string,
    model: ModelRef,
    route: RouteRef | undefined,
    stillValid: () => boolean,
  ): Promise<void> {
    if (route !== undefined) this.#continuationRoutes.set(sessionID, route)
    try {
      const alive = await this.#isSessionAlive(sessionID)
      const recovery: RecoveryOption = { kind: "switch", model }
      const action = planContinuation({
        recovery,
        continuationPossible: alive,
      })
      // executeContinuation settles first; the supervisor settles here so the
      // post-settle guard (mode OFF, user interruption) can abort before any
      // switch or prompt — the settle is the only step that can take
      // unbounded time, and a decision made before it may be stale after it.
      await this.#ops.settle(sessionID)
      if (!stillValid() || this.#recoveryInterrupted.delete(sessionID)) {
        throw new RecoveryAbortedError(sessionID)
      }
      // Already settled above; the action's own settle is a no-op.
      await executeContinuation({
        sessionID,
        action,
        ops: { ...this.#ops, settle: () => Promise.resolve() },
      })
      // The continuation is out. If the host paused its goal over the
      // failure this recovery answers, the pause write landed before the
      // settle completed — the delivered episode's success decides whether
      // the goal comes back (see #resumeGoalIfPaused).
      this.#goalResumePending.add(sessionID)
    } catch (error) {
      // The continuation prompt never reached the host, so no unit will open
      // to consume the route intent — drop it or it would pin the marker
      // wipes and mislabel a later user prompt's admission.
      if (route !== undefined) this.#continuationRoutes.delete(sessionID)
      this.#goalResumePending.delete(sessionID)
      throw error
    }
  }

  // ---------- parked-work resume (safe boundaries: idle, wake) ----------

  async #onIdle(settings: Settings): Promise<void> {
    // Idle is a safe boundary, but the host also reports it right after a
    // failed continuation prompt. A record that already failed to resume
    // must wait out its backoff first, or the sweep restarts the same
    // continuation immediately (a prompt/fail loop when the model cannot be
    // routed; ADP-011).
    await this.#sweepParked(settings, true)
    await this.#armWake()
  }

  /**
   * The wake timer's safe boundary. It serves the earlier of the parked-work
   * resume (ADP-024) and the goal watch (ADP-028); each leg runs only when
   * its own due has passed. An early fire (capped delay) only re-plans: no
   * sweep, no receipts while a long window is still open.
   */
  async #onWake(): Promise<void> {
    const parkedDueAt = this.#parkedDueAt
    const parkedCapped = this.#parkedCapped
    const goalDueAt = this.#goalDueAt
    this.#parkedDueAt = undefined
    this.#parkedCapped = false
    this.#goalDueAt = undefined
    this.#setWake(undefined)
    try {
      const settings = await this.#ensureSettings()
      if (this.#disposed) return
      const now = this.#options.clock()
      if (parkedDueAt !== undefined && (!parkedCapped || now >= parkedDueAt)) {
        if (!this.#live && this.#options.ledger.liveElsewhere()) {
          // The instance that hears the host has current health and sees
          // the resumed unit's reports: it resumes, this one backs off.
          this.#fruitless += 1
        } else {
          if (!this.#live) {
            // No instance hears the host yet (fresh start): persisted health
            // is the only current evidence.
            await this.#loadHealth()
          }
          // A taken record's delivery settles the backoff itself.
          if (!(await this.#sweepParked(settings))) this.#fruitless += 1
        }
      }
      const goal = this.#options.goal
      if (goal !== undefined && goalDueAt !== undefined) await this.#goalSweep(settings, goal)
    } catch (error) {
      logFailOpen("wake", error)
    }
    await this.#armWake()
  }

  /**
   * Plans the one wake timer from the parked work due for resume (ADP-024)
   * or, while nothing is parked, the next goal watch (ADP-028). Never
   * throws: a failed plan leaves both to the idle boundary.
   */
  async #armWake(): Promise<void> {
    try {
      const settings = await this.#ensureSettings()
      const now = this.#options.clock()
      // An instance that hears no host has no current health or capacity of
      // its own: it plans from what the live one persisted, as status does.
      const usableAt = this.#live
        ? (ref: ModelRef): number | undefined =>
            resourceUsableAt(
              resourceChain(refKey(ref)).map((key) => this.#health.recordFor(key)),
              this.#capacity.reading(refKey(ref)),
              now,
            )
        : (await this.#persistedView(settings, now)).usableAt
      // Disposal may land during either read above.
      if (this.#disposed) return
      const targets = this.#parked
        .list()
        .filter((record) => this.#wakeable(record, settings))
        .map((record) => parkedResumeAt(record, settings, usableAt))
      const plan = planWake(targets, now, this.#fruitless)
      if (plan === undefined && this.#options.goal !== undefined) {
        this.#goalDueAt ??= now + GOAL_SWEEP_MS
      } else {
        // Parked work owns the session (and its goal) until it resolves; a
        // second timer could deliver a continuation onto the same boundary.
        this.#goalDueAt = undefined
      }
      const dueAt = plan?.dueAt ?? this.#goalDueAt
      // The legs describe what the scheduled callback will serve; they must
      // move with the plan even when the timer itself is already right.
      this.#parkedDueAt = plan?.dueAt
      this.#parkedCapped = plan?.capped ?? false
      if (dueAt !== undefined && dueAt === this.#wake?.dueAt) return
      this.#wake?.cancel()
      this.#setWake(undefined)
      if (dueAt === undefined) return
      const delayMs = plan?.delayMs ?? Math.max(0, dueAt - now)
      this.#setWake({
        dueAt,
        cancel: this.#options.schedule(() => void this.#onWake(), delayMs),
      })
    } catch (error) {
      logFailOpen("wake", error)
    }
  }

  /** Keeps the published wake (what status shows elsewhere) in step. */
  #setWake(wake: { readonly cancel: () => void; readonly dueAt: number } | undefined): void {
    this.#wake = wake
    this.#options.ledger.noteWake(wake?.dueAt)
  }

  /**
   * The eventless half of goal continuity (ADP-028). A goal paused by a host
   * restart, by a reviewer whose own provider call failed, or while an event
   * was lost (host storage failing) produces no report Adaptive can react
   * to — nothing would ever bring it back. The watch reads recent top-level
   * sessions, never prompts one, and resumes only the machine-written pauses
   * `shouldResumeGoal` recognizes. It spends a per-session token budget so a
   * goal that keeps pausing for an unchanged reason cannot loop; a goal that
   * is no longer paused resets the budget for its next spell.
   */
  async #goalSweep(settings: Settings, goal: GoalSurface): Promise<void> {
    // The instance that hears the host sees current steering and goals: this
    // one defers instead of acting on a stale read (same rule as the wake).
    if (!this.#live && this.#options.ledger.liveElsewhere()) return
    let sessions: readonly SupervisedSessionInfo[]
    try {
      const listing = await this.#options.session.list({
        limit: GOAL_WATCH_LIMIT,
        order: "desc",
      })
      sessions = listing.data
    } catch (error) {
      logFailOpen("goal-watch", error)
      return
    }
    const now = this.#options.clock()
    const parked = new Set(this.#parked.list().map((record) => record.sessionID))
    for (const session of sessions) {
      if (this.#disposed) return
      // A subagent's goal is not adaptive work (children report to a parent
      // that owns the task), and an archived session is no longer supervised.
      if (session.parentID !== undefined || session.time.archived !== undefined) continue
      // A session still producing work is not at a safe boundary, and an
      // active, pending, or parked unit owns its own recovery path.
      if (now - session.time.updated < GOAL_QUIET_MS) continue
      if (this.#modeFor(session.id, settings) !== "active") continue
      if (this.#tracker.active(session.id) !== undefined) continue
      if (this.#recoveryPending.has(session.id)) continue
      if (this.#goalResumePending.has(session.id)) continue
      if (parked.has(session.id)) continue
      try {
        if (!shouldResumeGoal(await goal.get(session.id))) {
          this.#goalBudgets.delete(session.id)
          continue
        }
        const budget = goalResumeTokens(this.#goalBudgets.get(session.id), now)
        if (budget.tokens === 0) {
          this.#goalBudgets.set(session.id, budget)
          continue
        }
        this.#goalBudgets.set(session.id, { tokens: budget.tokens - 1, at: budget.at })
        await goal.resume(session.id)
      } catch (error) {
        logFailOpen("goal-watch", error)
      }
    }
  }

  /** A change the user or a new park made: re-plan without backoff. */
  async #rearmWake(): Promise<void> {
    this.#fruitless = 0
    await this.#armWake()
  }

  /**
   * Parked work the wake serves: an ACTIVE session (observe never resumes,
   * off is inert), a still-configured route (else it is held — a deleted set
   * is never rerouted), attempts left.
   */
  #wakeable(record: ParkedRecord, settings: Settings): boolean {
    return (
      this.#modeFor(record.sessionID, settings) === "active" &&
      routeConfigured(settings, record.route) &&
      (record.attempts ?? 0) < MAX_PARKED_ATTEMPTS
    )
  }

  /**
   * Resumes due parked work once per session; true when any record was
   * taken for resume. Reloads parked work first: the host's other plugin
   * instance may have parked or resumed records since this one last looked.
   */
  async #sweepParked(settings: Settings, respectBackoff = false): Promise<boolean> {
    await this.#parked.refresh()
    const records = this.#parked.list()
    for (const record of records) this.#options.ledger.noteParked(record.sessionID)
    // Override holders join the alive sweep: a dead session's override is
    // pruned here (its per-session steering is worthless once the session is
    // gone), in the same sweep that clears the other per-session maps.
    const overrideIDs = this.#sessionModes.snapshot().map((record) => record.sessionID)
    const routeRequestIDs = this.#routeRequests.snapshot().map((record) => record.sessionID)
    const agentTierIDs = [...this.#agentTierRequests.keys()]
    if (
      records.length === 0 &&
      overrideIDs.length === 0 &&
      routeRequestIDs.length === 0 &&
      agentTierIDs.length === 0
    ) {
      return false
    }
    // OFF sessions are not supervised: their parked records are neither
    // dropped nor resumed, and no alive probe runs for them.
    const supervised = new Set(
      records
        .map((record) => record.sessionID)
        .filter((sessionID) => this.#modeFor(sessionID, settings) !== "off"),
    )
    const alive = new Map<string, boolean>()
    for (const sessionID of new Set([...supervised, ...overrideIDs, ...agentTierIDs])) {
      alive.set(sessionID, await this.#isSessionAlive(sessionID))
    }
    // Tier-request holders join the alive sweep too: a dead session's sticky
    // tier request dies with its session, like the other per-session maps.
    for (const sessionID of routeRequestIDs) {
      if (!alive.has(sessionID)) alive.set(sessionID, await this.#isSessionAlive(sessionID))
    }
    const plan = selectResumable(records, {
      routeConfigured: (route) => routeResources(settings, route).length > 0,
      sessionAlive: (sessionID) => alive.get(sessionID) === true,
    })
    for (const dropped of plan.drop) {
      if (this.#modeFor(dropped.sessionID, settings) === "off") continue
      await this.#dropParked(dropped)
    }
    // Tier requests die with their session, like the other per-session maps.
    // The fire-and-forget note means the queue may still hold writes; the
    // serialized set applies after them. A write failure just leaves the
    // record (fail-open — it will die with the session on the next sweep).
    for (const sessionID of routeRequestIDs) {
      if (alive.get(sessionID) === false) {
        try {
          await this.#options.ledger.steeringOperation(() =>
            this.#routeRequests.set(sessionID, null),
          )
          this.#options.ledger.noteSteeringWrite()
        } catch (error) {
          logFailOpen("route-requests", error)
        }
      }
    }
    // Pending agent one-shots are in-memory only; a dead session's request is
    // simply dropped here.
    for (const sessionID of agentTierIDs) {
      if (alive.get(sessionID) === false) this.#agentTierRequests.delete(sessionID)
    }
    // At most ONE continuation per session per sweep: prompting a session
    // with an active unit would supersede the user's in-flight episode (not
    // a safe boundary), and several back-to-back continuation prompts could
    // redo work an earlier one already completed (ADP-023).
    const attempted = new Set<string>()
    const now = this.#options.clock()
    let resumed = false
    for (const record of plan.attempt) {
      if (this.#disposed) break
      if (this.#modeFor(record.sessionID, settings) === "off") continue
      if (this.#tracker.active(record.sessionID) !== undefined) continue
      if (attempted.has(record.sessionID)) continue
      // A wake that failed to continue already re-parked the record with the
      // next backoff. Idle is a safe boundary too, but it must not undercut
      // that delay: the host reports idle right after the failed prompt, and a
      // model the host cannot route fails in milliseconds — sweeping here
      // would restart the continuation immediately (a prompt/fail loop).
      if (respectBackoff && now < record.parkedAt + resumeBackoffMs(record.attempts)) continue
      attempted.add(record.sessionID)
      if (await this.#resumeAttempt(record, settings)) resumed = true
    }
    for (const [sessionID, isAlive] of alive) {
      if (!isAlive) {
        this.#continuationRoutes.delete(sessionID)
        this.#promptAdmission.delete(sessionID)
        this.#lastRequests.delete(sessionID)
        this.#continuationPending.delete(sessionID)
        this.#escalations.delete(sessionID)
        this.#terminalRecoveriesRemaining.delete(sessionID)
        this.#resumeCycles.delete(sessionID)
        this.#options.ledger.clearParked(sessionID)
        if (this.#sessionModes.get(sessionID) !== null) {
          try {
            await this.#options.ledger.steeringOperation(() =>
              this.#sessionModes.set(sessionID, null),
            )
            this.#options.ledger.noteSteeringWrite()
          } catch (error) {
            logFailOpen("session-modes", error)
          }
        }
      }
    }
    return resumed
  }

  async #dropParked(record: ParkedRecord): Promise<void> {
    try {
      await this.#parked.resume(record.id)
      this.#settleParked(record.sessionID)
    } catch (error) {
      logFailOpen("parked", error)
    }
  }

  /**
   * The user took the session over (own prompt or model pick): a resume in
   * flight on either plugin instance aborts after its settle, and parked
   * work is dropped — resuming it would replay a continuation the user has
   * already moved past.
   */
  async #takeOver(sessionID: string): Promise<void> {
    const { ledger } = this.#options
    ledger.noteTakeover(sessionID)
    // A pending owned recovery predates this steering: its continuation
    // would land on top of the user's own turn (or override their model
    // pick), so it aborts at its post-settle guard like an interruption.
    if (this.#recoveryPending.has(sessionID)) this.#recoveryInterrupted.add(sessionID)
    this.#resumeCycles.delete(sessionID)
    this.#goalResumePending.delete(sessionID)
    this.#lastRequests.delete(sessionID)
    this.#agentTierRequests.delete(sessionID)
    const parkedHere = (): ParkedRecord[] =>
      this.#parked.list().filter((record) => record.sessionID === sessionID)
    // A session that never parked costs no storage read (OFF stays free).
    if (parkedHere().length === 0 && !ledger.mayBeParked(sessionID)) return
    await this.#parked.refresh()
    const records = parkedHere()
    ledger.clearParked(sessionID)
    if (records.length === 0) return
    for (const record of records) await this.#dropParked(record)
    await this.#rearmWake()
  }

  /**
   * Parks a unit whose tier has no usable resource. A unit that was itself
   * a resume carries the session's resume cycles, so repeated park → wake →
   * fail rounds exhaust MAX_PARKED_ATTEMPTS instead of looping.
   */
  async #parkUnit(id: string, sessionID: string, route: RouteRef, detail: string): Promise<void> {
    const attempts = this.#resumeCycles.get(sessionID)
    if (
      await this.#storeParked({
        id,
        sessionID,
        route,
        reason: "all-blocked",
        detail,
        parkedAt: this.#options.clock(),
        ...(attempts !== undefined ? { attempts } : {}),
      })
    ) {
      await this.#rearmWake()
    }
  }

  /**
   * Persists parked work; false when nothing waits. Work out of resume
   * attempts is not kept: it gets a receipt saying so instead of lingering
   * unresumable behind a waiting chip.
   */
  async #storeParked(record: ParkedRecord): Promise<boolean> {
    if ((record.attempts ?? 0) >= MAX_PARKED_ATTEMPTS) {
      await this.#recordReceipt({
        sessionID: record.sessionID,
        unitID: record.id,
        route: record.route,
        decision: {
          kind: "park",
          reason: "all-blocked",
          detail: `gave up after ${String(MAX_PARKED_ATTEMPTS)} resume attempts`,
        },
      })
      this.#settleParked(record.sessionID)
      return false
    }
    this.#options.ledger.noteParked(record.sessionID)
    try {
      await this.#parked.park(record)
    } catch (error) {
      logFailOpen("parked", error)
      return false
    }
    this.#notifyParked(record)
    return true
  }

  /**
   * One parked record's fresh routing attempt at a safe boundary; true when
   * the record was taken for resume. Its continuation is delivered in the
   * background: the prompt call stays open while the continued unit runs,
   * and the sweep must not hold every other due session behind it.
   */
  async #resumeAttempt(record: ParkedRecord, settings: Settings): Promise<boolean> {
    // The parked session resumes under ITS effective mode, not the idle
    // report's session's mode.
    const mode = this.#modeFor(record.sessionID, settings)
    let decision: ReturnType<typeof admit>
    let probeTicket: ProbeTicket | undefined
    try {
      const admission = await this.#admit(settings, record.sessionID, record.route)
      decision = admission.decision
      probeTicket = admission.probeTicket
    } catch (error) {
      logFailOpen("resume", error)
      return false
    }
    if (mode === "observe" || decision.kind !== "apply") {
      // Observed, or still no usable resource (or the routing deferred) —
      // stay parked. A non-apply admission held no probe ticket: #admit keeps
      // a ticket only for apply decisions and releases every other one.
      if (probeTicket !== undefined) this.#health.releaseProbe(probeTicket)
      await this.#noteStillParked(
        record,
        mode === "observe" ? { kind: "observe-only", would: decision } : decision,
      )
      return false
    }
    // The takeover baseline is read before the claim, synchronously with it:
    // a user prompt landing while the record is popped still counts. The
    // claim spans the pop and the continuation's delivery: the host's other
    // plugin instance sweeping the same record backs off, then finds it gone
    // once it re-reads the parked store.
    const { ledger } = this.#options
    const takeovers = ledger.takeovers(record.sessionID)
    const claim = this.#claimRecovery(record.sessionID)
    if (claim === undefined) {
      if (probeTicket !== undefined) this.#health.releaseProbe(probeTicket)
      return false
    }
    let delivering = false
    try {
      const popped = await this.#popParked(record)
      if (popped === undefined) {
        if (probeTicket !== undefined) this.#health.releaseProbe(probeTicket)
        return false
      }
      // The resumed unit is a new round of the same task: a fresh availability
      // ladder, and one more spent resume cycle should it park again.
      this.#resumeCycles.set(record.sessionID, (record.attempts ?? 0) + 1)
      this.#terminalRecoveriesRemaining.delete(record.sessionID)
      if (probeTicket !== undefined) this.#sessionProbeTickets.set(record.sessionID, probeTicket)
      // The resume continuation is not re-admitted (owned continuation), so
      // the freshly routed admission is recorded here, unit-less; the unit
      // that opens next adopts it and carries the outcome.
      await this.#recordReceipt({ sessionID: record.sessionID, route: record.route, decision })
      // The wait is over from here on: if this delivery fails the record is
      // re-parked and the note is sent again (ADP-069).
      this.#settleParked(record.sessionID)
      delivering = true
      const takenOver = (): boolean => ledger.takeovers(record.sessionID) !== takeovers
      void this.#deliverResume(
        record,
        decision.model,
        settings,
        probeTicket,
        takenOver,
        claim,
      ).finally(() => {
        this.#releaseRecovery(record.sessionID, claim)
      })
      return true
    } finally {
      if (!delivering) this.#releaseRecovery(record.sessionID, claim)
    }
  }

  /**
   * Records why parked work stays parked. A wake that finds nothing changed
   * adds no receipt: a tier with no stated recovery would otherwise log the
   * same decision every few minutes.
   */
  async #noteStillParked(record: ParkedRecord, decision: Receipt["decision"]): Promise<void> {
    // Read and write under the same process-wide lock: the duplicate-instance
    // copy is what the last sweep's "already recorded" check must see.
    await this.#mutateReceipts(async () => {
      const last = this.#receipts.snapshot().findLast((receipt) => receipt.unitID === record.id)
      if (last !== undefined && JSON.stringify(last.decision) === JSON.stringify(decision)) return
      await this.#receipts.record({
        at: this.#options.clock(),
        sessionID: record.sessionID,
        unitID: record.id,
        route: record.route,
        decision,
      })
    }).catch((error: unknown) => {
      logFailOpen("receipts", error)
    })
  }

  /**
   * The resume continuation is an owned recovery: settle first, apply the
   * freshly routed model, then prompt — the episode's first LLM call must
   * not hit the model the work was parked away from. Never rejects.
   */
  async #deliverResume(
    record: ParkedRecord,
    model: ModelRef,
    settings: Settings,
    probeTicket: ProbeTicket | undefined,
    takenOver: () => boolean,
    claim: symbol,
  ): Promise<void> {
    try {
      await this.#ownRecovery(
        record.sessionID,
        model,
        record.route,
        // The parked session's own effective mode and its still-open unit
        // window are re-checked after the settle; a session that gained an
        // active unit must not be prompted (not a safe boundary), and one the
        // user took over (on either instance) has moved past the work.
        () =>
          !(takenOver() || this.#disposed) &&
          this.#modeFor(record.sessionID, settings) !== "off" &&
          this.#tracker.active(record.sessionID) === undefined,
        claim,
      )
      this.#fruitless = 0
    } catch (error) {
      if (
        probeTicket !== undefined &&
        this.#sessionProbeTickets.get(record.sessionID) === probeTicket
      ) {
        this.#sessionProbeTickets.delete(record.sessionID)
        this.#health.releaseProbe(probeTicket)
      }
      if (!(error instanceof RecoveryAbortedError)) logFailOpen("resume", error)
      this.#resumeCycles.delete(record.sessionID)
      // Work the user took over is gone for good; anything else waits again,
      // and a failed resume backs off like a fruitless wake rather than
      // retrying a second later.
      if (takenOver()) return
      this.#fruitless += 1
      await this.#rePark(record)
      await this.#armWake()
    }
  }

  async #popParked(record: ParkedRecord): Promise<ParkedRecord | undefined> {
    try {
      return await this.#parked.resume(record.id)
    } catch (error) {
      logFailOpen("parked", error)
      return undefined
    }
  }

  async #rePark(record: ParkedRecord): Promise<void> {
    await this.#storeParked({
      ...record,
      attempts: (record.attempts ?? 0) + 1,
      parkedAt: this.#options.clock(),
    })
  }

  // ---------- shared helpers ----------

  async #isSessionAlive(sessionID: string): Promise<boolean> {
    try {
      await this.#options.session.get({ sessionID })
      return true
    } catch (error) {
      // The host rejects `session.get` for a missing session with a plain
      // error and exposes no typed status; only a definitive not-found
      // counts as dead. Anything else is treated as alive (fail open toward
      // keeping durable user state, ADP-031): a transient storage or host
      // error must never prune parked work, mode overrides, or tier
      // requests — the next sweep re-probes instead.
      return !/not found/i.test(String(error))
    }
  }

  /**
   * Receipts are read-modify-write on one key shared by every plugin
   * instance. Reload inside the shared lock or this instance's stale ring
   * replaces a receipt the other instance just wrote (the 400 ms burst left
   * 14 prompts but one surviving receipt).
   */
  #refreshReceipts(): Promise<void> {
    return this.#options.ledger.receiptOperation(async () => {
      const revision = this.#options.ledger.receiptRevision()
      if (this.#receiptRevision === revision) return
      await this.#receipts.load()
      this.#receiptRevision = revision
    })
  }

  #mutateReceipts<T>(operation: () => Promise<T>): Promise<T> {
    return this.#options.ledger.receiptOperation(async () => {
      const revision = this.#options.ledger.receiptRevision()
      if (this.#receiptRevision !== revision) {
        await this.#receipts.load()
        this.#receiptRevision = revision
      }
      const result = await operation()
      // Published inside the lock: the next operation in either instance
      // sees the write before it decides whether its ring is current.
      this.#options.ledger.noteReceiptWrite()
      this.#receiptRevision = this.#options.ledger.receiptRevision()
      return result
    })
  }

  async #recordReceipt(input: Omit<ReceiptInput, "at">): Promise<void> {
    try {
      await this.#mutateReceipts(() =>
        this.#receipts.record({ at: this.#options.clock(), ...input }),
      )
    } catch (error) {
      logFailOpen("receipts", error)
    }
  }

  async #attachOutcome(unit: ActiveUnit, outcome: ReceiptOutcome): Promise<void> {
    try {
      await this.#mutateReceipts(() =>
        this.#receipts.attachOutcome({ sessionID: unit.sessionID, unitID: unit.id }, outcome),
      )
    } catch (error) {
      logFailOpen("receipts", error)
    }
  }

  /**
   * The model a failure belongs to: an observed compaction request ran on the
   * host's own compaction model (not the routed unit's), and its failure
   * surfaces as the session's execution failure. Other request kinds keep the
   * unit/last-model attribution.
   */
  #failedModel(sessionID: string, fallback: ModelRef | undefined): ModelRef | undefined {
    const last = this.#lastRequests.get(sessionID)
    return last?.kind === "compaction" ? last.model : fallback
  }

  #observeHealth(event: HealthEvent): void {
    this.#health.observe(event)
    // Persist the record mirror fire-and-forget: the status surface reads
    // persisted records so a serving instance without the event-pump hooks
    // still reports true health. Failures are fail-open (ADP-031).
    // Capture inside the shared queue: a reset ahead of this write must remove
    // the same blockers from this instance before its snapshot is persisted.
    void this.#options.ledger
      .healthOperation(async () => {
        if (!this.#disposed) await this.#healthRecords.replace(this.#health.snapshot())
      })
      .catch((error: unknown) => {
        logFailOpen("health", error)
      })
  }

  async #loadHealth(): Promise<void> {
    await this.#options.ledger.healthOperation(async () => {
      await this.#healthRecords.load()
      this.#health.hydrate(this.#healthRecords.snapshot())
    })
  }

  /**
   * Persist the capacity mirror after a passive observation (same instance
   * split rationale as the health mirror): the status surface reads persisted
   * readings so a serving instance without the event-pump hooks still reports
   * sensed capacity. Failures are fail-open (ADP-031).
   */
  async #syncCapacityMirror(): Promise<void> {
    try {
      await this.#capacity.refresh()
      const entries: PersistedCapacityReading[] = []
      for (const sensor of this.#capacity.snapshot()) {
        if (sensor.latest !== null) {
          entries.push({ key: sensor.resource, reading: sensor.latest })
        }
      }
      await this.#capacityStore.replace(entries)
    } catch (error) {
      logFailOpen("capacity", error)
    }
  }
}

/** The route a routing decision settled on; a pin names no route. */
function routingRoute(routing: RoutingDecision): RouteRef | undefined {
  switch (routing.kind) {
    case "pin":
      return undefined
    case "tier":
      return { kind: "tier", tier: routing.tier }
    case "set":
      return { kind: "set", id: routing.id }
    case "defer":
      return routing.route
  }
}

/** The unit a tracker result closed or superseded, if any. */
function closedUnitID(result: ApplyResult): string | undefined {
  switch (result.kind) {
    case "closed":
      return result.unit.id
    case "opened":
      return result.superseded?.id
    default:
      return undefined
  }
}

/** ModelRef for a normalized candidate. */
function candidateRef(candidate: {
  providerID: string
  modelID: string
  variant?: string | undefined
}): ModelRef {
  return {
    providerID: candidate.providerID,
    id: candidate.modelID,
    ...(candidate.variant !== undefined ? { variant: candidate.variant } : {}),
  }
}

/**
 * When a parked record can resume: the earliest usable candidate its
 * resume admission would route to (a standing pin wins over the route).
 */
function parkedResumeAt(
  record: ParkedRecord,
  settings: Settings,
  usableAt: (ref: ModelRef) => number | undefined,
): number | undefined {
  const candidates = settings.pin !== null ? [settings.pin] : routeResources(settings, record.route)
  return earliestUsable(candidates.map(usableAt))
}

/** ResourceKey for a model ref (no account level is observable in v1). */
function refKey(ref: ModelRef): ResourceKey {
  // The host reports base-model calls with variant "default" (verified on
  // 2.2.5), while the inventory enumerates the bare model plus its named
  // variants. Taken literally, a "default" key would orphan every
  // unvarianted failure record on a key no admission ever assesses — health
  // and breaker state would be invisible to routing.
  const variant = ref.variant === "default" ? undefined : ref.variant
  return {
    providerID: ref.providerID,
    modelID: ref.id,
    ...(variant !== undefined ? { variantID: variant } : {}),
  }
}
