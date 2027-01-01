// covers: ["ADP-009", "ADP-013", "ADP-015", "ADP-016", "ADP-017", "ADP-055", "ADP-061"]
/**
 * Branch-aware task state for the Pi virtual model. Everything is derived
 * from the session branch Pi hands us — router state, tool results, and the
 * hidden continuation message — so forking or rewinding a session also rewinds
 * set selection, recovery budgets and wake lineage. Pure: no Pi imports.
 */
import { classifyFailure } from "@coool/adaptive-core/health/classifier/classify"
import type { FailureClassification } from "@coool/adaptive-core/health/classifier/types"
import { resolveRouting } from "@coool/adaptive-core/routing/set-policy/resolve"
import {
  isModelSetId,
  type Pin,
  type RoutingDecision,
  type SetRoute,
} from "@coool/adaptive-core/routing/set-policy/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import { failureEvidence, type FailedMessage } from "./evidence.js"
import type { VirtualID } from "./router.js"

export const SELECT_SET_TOOL = "adaptive_select_set"
export const CONTINUATION_TYPE = "adaptive.continuation"
// Pi's own custom entry for router state (`VIRTUAL_MODEL_STATE_ENTRY`); the
// constant is not exported from the package root.
const ROUTER_STATE_ENTRY = "pi.virtual-model-state"
/** Infra restarts after a run ended on a provider failure, per task (ADP-061). */
export const MAX_RESTARTS_PER_TASK = 2

/** The structural subset of Pi's `SessionEntry` this module reads. */
export interface BranchEntry {
  readonly type: string
  readonly customType?: string
  readonly data?: unknown
  readonly details?: unknown
  readonly message?: BranchMessage
}

interface BranchMessage {
  readonly role: string
  readonly toolName?: string
  readonly details?: unknown
  readonly provider?: string
  readonly model?: string
  readonly stopReason?: string
  readonly errorMessage?: string
}

/** Router state stored by Pi on the branch for one virtual model. */
export interface TaskState {
  readonly version: 2
  readonly task: string
  readonly unit: string
  /** Model set the task runs in; absent for exact model pin routing. */
  readonly route?: SetRoute | undefined
  readonly restarts: number
  /** Failed wake deliveries of this task (the give-up budget, ADP-024). */
  readonly wakes?: number
  /** Token of the park this task was resumed from, when it was. */
  readonly wakeToken?: string
  /** Models this unit failed over from; new admissions in the unit avoid them. */
  readonly tried: readonly ModelRef[]
  /** Token of the last owned continuation already turned into a unit. */
  readonly consumed?: string
  /** Failed admissions within the current unit (bounded by the host). */
  readonly hops?: number
}

/** Details of the hidden continuation message that continues a task. */
export interface Recovery {
  readonly task: string
  readonly token: string
  readonly route: SetRoute
  readonly restarts: number
  readonly wakes?: number
  /** Set when this continuation resumes parked work (its park's token). */
  readonly wakeToken?: string
  /** Models the new unit starts out avoiding (the one that just failed). */
  readonly tried: readonly ModelRef[]
}

export interface RoutePlan {
  readonly routing: RoutingDecision
  readonly route: SetRoute | undefined
  /** Keep the previous physical model (in-unit continuation or retry). */
  readonly sticky: boolean
  /** Models a non-sticky admission avoids while the set has alternatives. */
  readonly exclude: readonly ModelRef[]
  readonly state: TaskState | undefined
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined
}

function text(value: unknown, key: string, label: string): string {
  const found = field(value, key)
  if (typeof found !== "string" || found.length === 0)
    throw new Error(`${label}: ${key} must be a non-empty string`)
  return found
}

function count(value: unknown, key: string, label: string): number {
  const found = field(value, key)
  if (typeof found !== "number" || !Number.isSafeInteger(found) || found < 0)
    throw new Error(`${label}: ${key} must be a non-negative integer`)
  return found
}

function optionalCount(value: unknown, key: string, label: string): number | undefined {
  return field(value, key) === undefined ? undefined : count(value, key, label)
}

function parkingCounts(
  value: unknown,
  label: string,
): { readonly wakes?: number; readonly hops?: number; readonly wakeToken?: string } {
  const token = field(value, "wakeToken")
  if (token !== undefined && (typeof token !== "string" || token.length === 0))
    throw new Error(`${label}: wakeToken must be a non-empty string`)
  const wakes = optionalCount(value, "wakes", label)
  const hops = optionalCount(value, "hops", label)
  return {
    ...(wakes === undefined ? {} : { wakes }),
    ...(hops === undefined ? {} : { hops }),
    ...(token === undefined ? {} : { wakeToken: token }),
  }
}

function refs(value: unknown, label: string): ModelRef[] {
  const found = field(value, "tried")
  if (!Array.isArray(found)) throw new Error(`${label}: tried must be an array`)
  return found.map((entry: unknown, index) => {
    const refLabel = `${label}: tried[${String(index)}]`
    const variant = field(entry, "variant")
    if (variant !== undefined && (typeof variant !== "string" || variant.length === 0))
      throw new Error(`${refLabel}: variant must be a non-empty string`)
    return {
      providerID: text(entry, "providerID", refLabel),
      id: text(entry, "id", refLabel),
      ...(variant === undefined ? {} : { variant }),
    }
  })
}

function parseSetRoute(raw: unknown, label: string): SetRoute {
  const id = field(raw, "id")
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    field(raw, "kind") !== "set" ||
    typeof id !== "string" ||
    !isModelSetId(id)
  )
    throw new Error(`${label}: route must be a model set route`)
  return { kind: "set", id }
}

function legacyTierRoute(raw: unknown, label: string): SetRoute {
  const tier = field({ tier: raw }, "tier")
  if (tier !== "quick" && tier !== "standard" && tier !== "advanced")
    throw new Error(`${label}: tier must be quick, standard, or advanced`)
  return { kind: "set", id: tier }
}

function parseLegacyTask(value: unknown): TaskState {
  const label = "Adaptive task state"
  const consumed = field(value, "consumed")
  if (consumed !== undefined && (typeof consumed !== "string" || consumed.length === 0))
    throw new Error(`${label}: consumed must be a non-empty string`)
  // Version 1 is migrated, not remapped: its tier becomes the migrated set id.
  const route = legacyTierRoute(field(value, "tier"), label)
  return {
    version: 2,
    task: text(value, "task", label),
    unit: text(value, "unit", label),
    route,
    restarts: count(value, "restarts", label),
    ...parkingCounts(value, label),
    tried: refs(value, label),
    ...(consumed === undefined ? {} : { consumed }),
  }
}

/** Total parser for persisted router state; `undefined` means none yet. */
export function parseTaskState(value: unknown): TaskState | undefined {
  if (value === undefined) return undefined
  const label = "Adaptive task state"
  const version = field(value, "version")
  if (version === 1) return parseLegacyTask(value)
  if (version !== 2) throw new Error(`${label}: version must be 2`)
  const consumed = field(value, "consumed")
  if (consumed !== undefined && (typeof consumed !== "string" || consumed.length === 0))
    throw new Error(`${label}: consumed must be a non-empty string`)
  const rawRoute = field(value, "route")
  return {
    version: 2,
    task: text(value, "task", label),
    unit: text(value, "unit", label),
    ...(rawRoute === undefined ? {} : { route: parseSetRoute(rawRoute, label) }),
    restarts: count(value, "restarts", label),
    ...parkingCounts(value, label),
    tried: refs(value, label),
    ...(consumed === undefined ? {} : { consumed }),
  }
}

function parseRecovery(value: unknown): Recovery {
  const label = "Adaptive continuation"
  const rawRoute = field(value, "route")
  const route =
    rawRoute !== undefined
      ? parseSetRoute(rawRoute, label)
      : legacyTierRoute(field(value, "tier"), label)
  return {
    task: text(value, "task", label),
    token: text(value, "token", label),
    route,
    restarts: count(value, "restarts", label),
    ...parkingCounts(value, label),
    tried: refs(value, label),
  }
}

/** Latest router state Pi stored on this branch for `adaptive/<id>`. */
export function branchState(branch: readonly BranchEntry[], id: string): TaskState | undefined {
  const entry = branch.findLast(
    (candidate) =>
      candidate.type === "custom" &&
      candidate.customType === ROUTER_STATE_ENTRY &&
      field(candidate.data, "provider") === "adaptive" &&
      field(candidate.data, "modelId") === id,
  )
  return parseTaskState(field(entry?.data, "state"))
}

/**
 * The agent's pending one-shot set selection, if any. Recorded during the
 * previous task's turn it applies once to the next user prompt; the latest
 * valid call in that window wins. Revalidated at the routing boundary and
 * never persisted as a standing request.
 */
export function pendingAgentSelection(branch: readonly BranchEntry[]): string | undefined {
  const userIndices = branch.flatMap((entry, index) =>
    entry.message?.role === "user" ? [index] : [],
  )
  const boundary = userIndices.at(-2) ?? -1
  let pending: string | undefined
  for (const entry of branch.slice(boundary + 1)) {
    if (entry.type === "custom" && entry.customType === "adaptive.session") {
      pending = undefined
      continue
    }
    if (entry.message?.role !== "toolResult" || entry.message.toolName !== SELECT_SET_TOOL) continue
    const setId = field(entry.message.details, "setId")
    if (typeof setId === "string" && isModelSetId(setId)) pending = setId
  }
  return pending
}

function isUnitStart(entry: BranchEntry): boolean {
  return (
    entry.message?.role === "user" ||
    (entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE)
  )
}

/** Entries of the current unit: everything after the latest unit start. */
function currentUnit(branch: readonly BranchEntry[]): readonly BranchEntry[] {
  return branch.slice(branch.findLastIndex(isUnitStart) + 1)
}

/**
 * The owned continuation that the next `continuation` route must turn into a
 * new unit. Only our hidden message, as the latest conversation entry, for
 * the branch's current task and not yet consumed — any other extension's
 * message or a user prompt in between invalidates it.
 */
export function pendingRecovery(
  branch: readonly BranchEntry[],
  state: TaskState | undefined,
): Recovery | undefined {
  const latest = branch.findLast(
    (entry) => entry.type === "message" || entry.type === "custom_message",
  )
  if (
    state === undefined ||
    latest?.type !== "custom_message" ||
    latest.customType !== CONTINUATION_TYPE
  )
    return undefined
  const recovery = parseRecovery(latest.details)
  return recovery.task === state.task && recovery.token !== state.consumed ? recovery : undefined
}

/** The request Pi is retrying: what failed and on which physical model. */
export interface FailedRequest {
  readonly model: ModelRef
  readonly message: FailedMessage
}

export interface PlanRouteInput {
  readonly id: VirtualID
  readonly reason: "user" | "continuation" | "retry" | "direct"
  readonly state: TaskState | undefined
  readonly branch: readonly BranchEntry[]
  readonly settings: Settings
  readonly sessionPin: Pin
  readonly previous?: ModelRef | undefined
  readonly failed?: FailedRequest | undefined
  /** Parked original input resuming as a user prompt (state already started). */
  readonly resumed?: TaskState | undefined
  readonly newId: () => string
}

function routeOf(routing: RoutingDecision): SetRoute | undefined {
  if (routing.kind === "set") return { kind: "set", id: routing.id }
  if (routing.kind === "broken-pin") return { kind: "set", id: routing.setId }
  return undefined
}

function sameIdentity(left: ModelRef, right: ModelRef): boolean {
  return left.providerID === right.providerID && left.id === right.id
}

export function startTask(route: SetRoute | undefined, newId: () => string): TaskState {
  return {
    version: 2,
    task: newId(),
    unit: newId(),
    ...(route === undefined ? {} : { route }),
    restarts: 0,
    tried: [],
  }
}

/** Infra failures that another resource of the same set may absorb. */
export function infraFailure(message: FailedMessage): FailureClassification | undefined {
  const classification = classifyFailure(failureEvidence(message))
  return classification.failoverEligible ? classification : undefined
}

/**
 * Pins win over a task's stored set route; without a pin the task's set stays
 * authoritative across retries/recoveries. A deleted or empty stored set is a
 * broken pin (held), never a silent reroute.
 */
function resolveTaskRouting(
  input: PlanRouteInput,
  taskRoute: SetRoute | undefined,
  pending: string | undefined,
): RoutingDecision {
  const pinned = input.settings.pin.kind !== "off" || input.sessionPin.kind !== "off"
  if (!pinned && taskRoute !== undefined) {
    const set = input.settings.sets.find((entry) => entry.id === taskRoute.id)
    if (set === undefined)
      return { kind: "broken-pin", scope: "session", setId: taskRoute.id, reason: "missing" }
    if (set.models.length === 0)
      return { kind: "broken-pin", scope: "session", setId: taskRoute.id, reason: "empty" }
    return { kind: "set", id: taskRoute.id, source: "session-pin" }
  }
  return resolveRouting({
    globalPin: input.settings.pin,
    sessionPin: input.sessionPin,
    ...(pending === undefined ? {} : { agentSelection: { setId: pending } }),
    sets: input.settings.sets,
    defaultSetId: input.settings.defaultSetId,
  })
}

/**
 * Which route admits this request and how task state moves. New user prompts
 * resolve precedence and start a task; a pinned model never owns recovery or
 * parking; only infrastructure failures fail over within the task's set.
 */
export function planRoute(input: PlanRouteInput): RoutePlan {
  const state = input.state
  const reasoning = input.reason
  if (reasoning === "direct") {
    const routing = resolveTaskRouting(input, undefined, undefined)
    return {
      routing,
      route: routeOf(routing),
      sticky: false,
      exclude: [],
      state: input.state,
    }
  }
  if (reasoning === "user") {
    if (input.resumed !== undefined) {
      const resumed = input.resumed
      const routing = resolveTaskRouting(input, resumed.route, undefined)
      const route = routeOf(routing)
      const nextState: TaskState = {
        ...resumed,
        ...(route === undefined ? { route: undefined } : { route }),
      }
      return { routing, route, sticky: false, exclude: resumed.tried, state: nextState }
    }
    const pending = pendingAgentSelection(input.branch)
    const routing = resolveTaskRouting(input, undefined, pending)
    const route = routeOf(routing)
    return {
      routing,
      route,
      sticky: false,
      exclude: [],
      state: startTask(route, input.newId),
    }
  }
  if (reasoning === "retry") {
    const failure =
      state === undefined || input.failed === undefined || state.route === undefined
        ? undefined
        : infraFailure(input.failed.message)
    const failed = input.failed
    if (failure !== undefined && state?.route !== undefined && failed !== undefined) {
      const tried = state.tried.some((ref) => sameIdentity(ref, failed.model))
        ? state.tried
        : [...state.tried, failed.model]
      const routing = resolveTaskRouting(input, state.route, undefined)
      const route = routeOf(routing)
      return {
        routing,
        route,
        sticky: false,
        exclude: tried,
        state: {
          ...state,
          ...(route === undefined ? { route: undefined } : { route }),
          tried,
          hops: (state.hops ?? 0) + 1,
        },
      }
    }
  }
  const recovery =
    reasoning === "continuation" && state !== undefined
      ? pendingRecovery(input.branch, state)
      : undefined
  if (recovery !== undefined) {
    const routing = resolveTaskRouting(input, recovery.route, undefined)
    const route = routeOf(routing)
    return {
      routing,
      route,
      sticky: false,
      exclude: recovery.tried,
      state: {
        version: 2,
        task: recovery.task,
        unit: input.newId(),
        ...(route === undefined ? {} : { route }),
        restarts: recovery.restarts,
        ...(recovery.wakes === undefined ? {} : { wakes: recovery.wakes }),
        ...(recovery.wakeToken === undefined ? {} : { wakeToken: recovery.wakeToken }),
        tried: recovery.tried,
        consumed: recovery.token,
      },
    }
  }
  if (input.previous !== undefined) {
    return {
      routing: { kind: "pin", model: input.previous },
      route: state?.route,
      sticky: true,
      exclude: [],
      state: input.state,
    }
  }
  const routing = resolveTaskRouting(input, state?.route, undefined)
  return {
    routing,
    route: routeOf(routing),
    sticky: true,
    exclude: [],
    state: input.state,
  }
}

export interface AfterRunInput {
  readonly id: VirtualID
  /** The host resolves virtual selection and branch overrides before settling. */
  readonly settings: Settings
  readonly branch: readonly BranchEntry[]
  readonly newId: () => string
}

interface FailedRun {
  readonly state: TaskState
  readonly model: ModelRef
  readonly classification: FailureClassification
}

/**
 * The failure the settled run ended on, for a set-routed task in active mode.
 * Exact model pins have no stored set route and never recover on the user's
 * behalf.
 */
function failedRun(input: AfterRunInput): FailedRun | undefined {
  if (input.settings.mode !== "active") return undefined
  const state = branchState(input.branch, input.id)
  if (state?.route === undefined) return undefined
  const last = currentUnit(input.branch).findLast((entry) => entry.message?.role === "assistant")
  const message = last?.message
  if (message?.stopReason !== "error" || message.provider === "adaptive") return undefined
  return {
    state,
    model: { providerID: message.provider ?? "", id: message.model ?? "" },
    classification: classifyFailure(
      failureEvidence({ stopReason: message.stopReason, errorMessage: message.errorMessage }),
    ),
  }
}

/**
 * Decide, after a run settles on an infra failure Pi did not (or could no
 * longer) retry — quota and billing errors are never retried natively —
 * whether the task continues on another model of the SAME set (ADP-061).
 * Bounded per task; the failed model is avoided while the set has another.
 */
export function restartAfterRun(input: AfterRunInput): Recovery | undefined {
  const run = failedRun(input)
  if (!run?.classification.failoverEligible) return undefined
  const { state } = run
  if (state.restarts >= MAX_RESTARTS_PER_TASK || state.route === undefined) return undefined
  return {
    task: state.task,
    token: input.newId(),
    route: state.route,
    restarts: state.restarts + 1,
    ...(state.wakes === undefined ? {} : { wakes: state.wakes }),
    ...(state.wakeToken === undefined ? {} : { wakeToken: state.wakeToken }),
    // A failure without provider metadata names no model to avoid; an empty
    // reference would make the continuation unparseable.
    tried: [run.model].filter((ref) => ref.providerID !== "" && ref.id !== ""),
  }
}

/**
 * A spent immediate-restart budget may still wait for an actual reset. A
 * task that was resumed from a park (wakeToken) and failed again has consumed
 * one wake of the give-up budget; a task that never woke has not.
 */
export function parkingAfterRun(input: AfterRunInput): Recovery | undefined {
  const run = failedRun(input)
  if (
    !run?.classification.failoverEligible ||
    run.state.restarts < MAX_RESTARTS_PER_TASK ||
    run.state.route === undefined
  )
    return undefined
  const { wakes, wakeToken } = run.state
  return {
    task: run.state.task,
    token: input.newId(),
    route: run.state.route,
    restarts: run.state.restarts,
    wakes: (wakes ?? 0) + (wakeToken === undefined ? 0 : 1),
    ...(wakeToken === undefined ? {} : { wakeToken }),
    tried: [],
  }
}

/**
 * The task whose wake lineage a successful settle concludes. A provider success
 * is the only outcome that closes a park: the record it parked stands for work
 * that just finished, and keeping it would promise work that no longer exists.
 * A failed settle never serves — the recovery chain owns the lineage then.
 */
export function servedTask(input: AfterRunInput): string | undefined {
  const last = currentUnit(input.branch).findLast((entry) => entry.message?.role === "assistant")
  if (last?.message?.stopReason !== "stop") return undefined
  return branchState(input.branch, input.id)?.task
}
