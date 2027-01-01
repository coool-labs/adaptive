/**
 * Supervisor wiring types (ADP-029/031). Structural mirrors of the host
 * surfaces the supervisor consumes, so the supervisor never imports
 * `@opencode/plugin` (architecture rule: only the adapters touch the host
 * package) while the real host domains remain directly assignable — method
 * parameters are bivariant, so `ctx.session` satisfies the mirror.
 */
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { SessionOpsSource } from "../adapters/opencode/session-ops.js"
import type { ModelSource } from "../adapters/opencode/inventory.js"
import type { StorageSource } from "../adapters/opencode/storage.js"
import type { ProcessLedger } from "../adapters/opencode/process-ledger.js"
import type { PhoneNotifications } from "../adapters/opencode/push.js"

/** What the supervisor reads from a session listing (structural, host-free). */
export interface SupervisedSessionInfo {
  readonly id: string
  readonly parentID?: string | undefined
  readonly time: {
    readonly updated: number
    readonly archived?: number | undefined
  }
}

/** The host session surface the supervisor actually uses. */
export interface SupervisorSessionSource extends SessionOpsSource {
  get(input: { sessionID: string }): Promise<unknown>
  /** Recent sessions, newest first; the goal watch looks for idle ones. */
  list(input: { limit: number; order: "desc" }): Promise<{
    readonly data: readonly SupervisedSessionInfo[]
  }>
}

/**
 * Structural mirror of the host `retry` hook input. The retry handler OWNS
 * `decision` — a veto assigns `{ retry: false }` (host hooks mutate their
 * inputs; callbacks never return replacements).
 */
export interface RetryHookInput {
  readonly sessionID: string
  readonly model: ModelRef
  readonly error: {
    readonly type: string
    readonly message: string
    readonly status?: number | undefined
    readonly retryAfterMs?: number | undefined
  }
  readonly attempt: number
  decision: { retry: false } | { retry: true; delay: number }
}

/**
 * Structural mirror of the host goal state the supervisor reads to decide
 * whether a paused goal may be brought back. Deliberately brand-free: the
 * adapter converts the host's goal payload.
 */
export interface GoalSnapshot {
  readonly status: string
  readonly reason?: string | undefined
}

/**
 * The host goal surface, as far as the supervisor needs it: read a session's
 * goal, resume a paused one. Optional — hosts without a goal engine simply
 * omit it, and goal continuity degrades to "goal stays paused".
 */
export interface GoalSurface {
  get(sessionID: string): Promise<GoalSnapshot | null>
  resume(sessionID: string): Promise<void>
}

/**
 * Model-facing narration for orchestrators (ADP-031/ADP-052). A parent session
 * learns about a child only through the host's terminal task result, which is
 * delivered before Adaptive's recovery lands; without a word from the
 * environment the parent concludes the child died and re-dispatches it. The
 * supervisor narrates two bounded facts: a standing note that a subagent's
 * report is its final result, and a notice when a child was resumed on another
 * model. Optional — a host without these surfaces omits the port and every
 * call is skipped. Failures are logged and never abort recovery.
 */
export interface ParentNarration {
  /** Install the standing orchestrator note in the parent session's context. */
  instruct(parentID: string): Promise<void>
  /** Announce that a child's availability failure continued on `model`. */
  resumed(parentID: string, model: ModelRef): Promise<void>
}

/**
 * Standing model-set instructions for a session (ADP-055). Optional — a host
 * without this surface omits the port and pays nothing.
 */
export interface AgentInstructions {
  modelSets(sessionID: string): Promise<void>
}

/** Everything the supervisor needs from the host. */
export interface SupervisorOptions {
  readonly session: SupervisorSessionSource
  readonly model: ModelSource
  readonly storage: StorageSource
  /** Epoch-ms clock (injected so tests are deterministic). */
  readonly clock: () => number
  /** One-shot timer for the parked-work wake; returns its cancel. */
  readonly schedule: (callback: () => void, delayMs: number) => () => void
  /** What every plugin instance in the process shares (ADP-056). */
  readonly ledger: ProcessLedger
  /** Host goal surface, when the host has one (goal continuity, ADP-015). */
  readonly goal?: GoalSurface | undefined
  /** Model-facing narration for parent sessions, when the host supports it. */
  readonly parent?: ParentNarration | undefined
  /** Standing model-set instructions, when the host supports them. */
  readonly instructions?: AgentInstructions | undefined
  /**
   * Phone notifications for parked work (ADP-069), when the host has a push
   * channel. Omitted hosts pay nothing; the port is never load-bearing.
   */
  readonly phones?: PhoneNotifications | undefined
}

/** The Codex header sensor watches ChatGPT/Codex-backed resources. */
export const CODEX_PROVIDER_ID = "openai"

/** One usable, agent-selectable model set shown in the agent catalog. */
export interface AgentCatalogSet {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly models: readonly ModelRef[]
  readonly isDefault: boolean
  readonly usable: boolean
}

/** Snapshot of the agent-selectable model sets and whether a pin locks them. */
export interface AgentCatalog {
  readonly mode: OperatingMode
  readonly locked: boolean
  readonly lockReason: string | null
  readonly sets: readonly AgentCatalogSet[]
}

/** Result of recording a one-shot agent model-set selection. */
export interface AgentSelectionResult {
  readonly accepted: boolean
  readonly message: string
}
