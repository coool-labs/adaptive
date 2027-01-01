import type { Api, Model } from "@earendil-works/pi-ai"
import type { ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent"
import { ResourceHealthRegistry } from "@coool/adaptive-core/health/index"
import { parseHealthPayload } from "@coool/adaptive-core/state/health/parse"
import { planWake, resourceUsableAt } from "@coool/adaptive-core/execution/parking/wake"
import { resourceChain } from "@coool/adaptive-core/health/resource-health/key"
import { checkCompatibility } from "@coool/adaptive-core/routing/compatibility/gate"
import { logFailOpen } from "@coool/adaptive-core/log"
import type { RouteRef } from "@coool/adaptive-core/routing/set-policy/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type {
  AdmissionDecision,
  SchedulerInput,
} from "@coool/adaptive-core/routing/scheduler/types"
import { schedulerHealthKey } from "@coool/adaptive-core/routing/scheduler/types"
import { readCapacity } from "../capacity.js"
import { assessCandidates, releaseUnselected, withHealth } from "../health.js"
import { routeAdmission, routingCandidates, VIRTUAL_IDS, type VirtualID } from "../router.js"
import { effectiveSessionPin } from "../session.js"
import {
  parseTaskState,
  planRoute,
  type BranchEntry,
  type RoutePlan,
  type TaskState,
} from "../task.js"
import { WaitCancelled } from "../parking.js"
import type { AdaptiveSources } from "./extension.js"
import type { RoutingFeedback } from "./status-chip.js"
import {
  availablePhysicalModels,
  modelInventory,
  requestDemand,
  thinkingLevelFor,
} from "./inventory.js"

export interface RouteContext {
  readonly modelRegistry: { getAvailable(): Model<Api>[] }
  readonly sessionManager: {
    getBranch(): readonly BranchEntry[]
    getSessionId?(): string
    buildSessionProjection?: ExtensionContext["sessionManager"]["buildSessionProjection"]
  }
  readonly hasUI?: boolean
  readonly mode?: string
  readonly signal?: AbortSignal | undefined
  readonly ui?: Pick<
    ExtensionContext["ui"],
    "setStatus" | "setWidget" | "setWorkingMessage" | "notify" | "confirm"
  >
}

export function physical(registry: RouteContext["modelRegistry"]): Model<Api>[] {
  return availablePhysicalModels(registry)
}

export interface Admission {
  readonly decision: AdmissionDecision
  readonly due: number
}

export function modelRefOf(model: { readonly provider: string; readonly id: string }): ModelRef {
  return { providerID: model.provider, id: model.id }
}

/** One scheduler for preview, dispatch, and re-admission after a wait. */
export async function prepareAdmission(
  id: VirtualID,
  request: ModelRouteRequest,
  ctx: RouteContext,
  sources: AdaptiveSources,
  activeTools: () => readonly string[],
  preview = false,
  resumedInput?: TaskState,
  degraded?: () => void,
) {
  const current = await sources.settings()
  const declarations = await sources.capabilities()
  const models = physical(ctx.modelRegistry)
  const state = parseTaskState(request.state)
  const branch = ctx.sessionManager.getBranch()
  const previous =
    request.previous === undefined
      ? undefined
      : {
          providerID: request.previous.model.provider,
          id: request.previous.model.id,
          ...(request.previous.thinkingLevel === undefined
            ? {}
            : { variant: request.previous.thinkingLevel }),
        }
  const plan = planRoute({
    id,
    reason: request.reason,
    state,
    branch,
    settings: current,
    sessionPin: effectiveSessionPin(branch, request.model),
    ...(previous === undefined ? {} : { previous }),
    failed:
      request.failed === undefined
        ? undefined
        : {
            model: modelRefOf(request.failed.model),
            message: request.failed.message,
          },
    resumed: request.reason === "user" ? resumedInput : undefined,
    newId: sources.newId,
  })
  const input = {
    routing: plan.routing,
    settings: current,
    inventory: modelInventory(models, declarations),
    demand: requestDemand(request.messages, activeTools()),
  }
  const candidates = routingCandidates(current, plan.routing)
  const decide = (
    health: SchedulerInput["health"],
    capacity: SchedulerInput["capacity"],
  ): AdmissionDecision => routeAdmission({ ...input, health, capacity, exclude: plan.exclude })
  const choose = async (ignoreHealth = false): Promise<Admission> => {
    const now = sources.health.clock()
    const fallback = () => ({ decision: decide({}, {}), due: now })
    if (ignoreHealth || plan.sticky) return fallback()
    const view = await readCapacity(sources.capacity, candidates)
    // A usage sample describes its old window. Keep it for status, but once
    // its stated reset passes it cannot block admission into the new window.
    const capacity = Object.fromEntries(
      Object.entries(view.capacity).filter(([key]) => {
        const reset = view.readings[key]?.resetAt
        return reset === undefined || reset > now
      }),
    )
    try {
      const assess = (registry: ResourceHealthRegistry) => {
        const { health, tickets } = assessCandidates(registry, candidates)
        const decision = decide(health, capacity)
        releaseUnselected(
          registry,
          tickets,
          !preview && decision.kind === "apply" ? decision.model : undefined,
        )
        const targets = candidates.flatMap((ref) => {
          const entry = input.inventory.find(
            (candidate) =>
              candidate.providerID === ref.providerID &&
              candidate.modelID === ref.id &&
              candidate.variant === ref.variant,
          )
          if (entry === undefined || !checkCompatibility(entry, input.demand).compatible) return []
          const chain = resourceChain({
            providerID: ref.providerID,
            modelID: ref.id,
            variantID: ref.variant,
          }).map((key) => registry.recordFor(key))
          return [resourceUsableAt(chain, view.readings[schedulerHealthKey(ref)] ?? null, now)]
        })
        const wake = planWake(targets, now, 0)
        return { decision, due: wake?.dueAt ?? now + 300_000 }
      }
      if (preview) {
        // Preview may simulate a due probe, but never leases or mutates shared health.
        const registry = new ResourceHealthRegistry(sources.health.clock)
        registry.restore(parseHealthPayload(await sources.health.file.read()))
        return assess(registry)
      }
      return await withHealth(sources.health, assess)
    } catch (error) {
      degraded?.()
      logFailOpen("health", error)
      return fallback()
    }
  }
  const deferFallback = ():
    | { readonly ref: ModelRef; readonly route: { readonly kind: "set"; readonly id: string } }
    | undefined => {
    if (plan.routing.kind !== "defer") return undefined
    for (const set of current.sets) {
      for (const ref of set.models) {
        const entry = input.inventory.find(
          (candidate) =>
            candidate.providerID === ref.providerID &&
            candidate.modelID === ref.id &&
            candidate.variant === ref.variant,
        )
        if (entry !== undefined && checkCompatibility(entry, input.demand).compatible)
          return { ref, route: { kind: "set", id: set.id } }
      }
    }
    return undefined
  }
  return { choose, plan, models, state, deferFallback }
}

export interface RouteParking {
  takeInput(): TaskState | undefined
  blocked(
    plan: RoutePlan,
    admission: Admission,
    request: ModelRouteRequest,
    ctx: RouteContext,
  ): Promise<RoutePlan | undefined>
}

export function virtualModels(
  sources: AdaptiveSources,
  activeTools: () => readonly string[],
  parking?: RouteParking,
  dispatched?: (
    model: Model<Api>,
    info: {
      decision: AdmissionDecision
      unit: string | undefined
      route: RouteRef | undefined
      session: string | undefined
      retry: boolean
      state: TaskState | undefined
    },
  ) => void,
  feedback?: (ctx: RouteContext) => RoutingFeedback & { readonly context: RouteContext },
) {
  return VIRTUAL_IDS.map((id) => ({
    provider: "adaptive",
    id,
    name: "Adaptive Auto",
    async route(request: ModelRouteRequest, ctx: RouteContext) {
      const report = feedback?.(ctx)
      const prepared = await prepareAdmission(
        id,
        request,
        ctx,
        sources,
        activeTools,
        false,
        request.reason === "user" ? parking?.takeInput() : undefined,
        () => report?.show({ kind: "degraded" }),
      ).catch((error: unknown) => {
        report?.show({ kind: "degraded" })
        throw error
      })
      let plan = prepared.plan
      let admission: Admission =
        (plan.state?.hops ?? 0) >= 3 && request.reason === "retry"
          ? {
              decision: { kind: "park", reason: "all-blocked", detail: "retry budget spent" },
              due: sources.health.clock() + 300_000,
            }
          : await prepared.choose()
      if (admission.decision.kind === "park" && admission.decision.reason === "no-candidates") {
        report?.show({ kind: "setup" })
        throw new Error("Adaptive unavailable: no-candidates. Check your model sets in /adaptive.")
      }
      for (
        let attempt = 0;
        admission.decision.kind === "park" && parking !== undefined && attempt < 4;
        attempt += 1
      ) {
        try {
          const resumed = await parking.blocked(plan, admission, request, report?.context ?? ctx)
          if (resumed === undefined) break
          plan = resumed
          admission = await prepared.choose()
        } catch (error) {
          if (error instanceof WaitCancelled) throw error
          report?.show({ kind: "degraded" })
          logFailOpen("parking", error)
          admission = await prepared.choose(true)
          break
        }
      }
      const { decision } = admission
      let selectedRef: ModelRef
      let selectedRoute = plan.route
      if (decision.kind === "defer") {
        const fallback = prepared.deferFallback()
        if (fallback === undefined) {
          report?.show({ kind: "setup" })
          throw new Error(
            `Adaptive is not set up: ${decision.detail ?? decision.reason}. Run /adaptive to configure model sets.`,
          )
        }
        selectedRef = fallback.ref
        selectedRoute = fallback.route
        if (plan.state !== undefined) {
          plan = { ...plan, route: selectedRoute, state: { ...plan.state, route: selectedRoute } }
        }
      } else if (decision.kind === "apply") {
        selectedRef = decision.model
      } else {
        // Pi's catalog does not declare tool support, so a tool turn can fail
        // the gate on every configured model: point at the declaration flow.
        const undeclared =
          decision.reason === "no-compatible-resource" &&
          decision.detail?.includes("tool-use-unsupported") === true
        const broken = decision.reason === "broken-pin"
        if (decision.reason === "no-candidates" || broken) report?.show({ kind: "setup" })
        let message = `Adaptive unavailable: ${decision.reason}. Check your model sets in /adaptive.`
        if (undeclared) {
          message = `Adaptive unavailable: ${decision.reason}. Run /adaptive tools to declare which of your models call tools.`
        } else if (broken) {
          message = `Adaptive unavailable: broken-pin. ${decision.detail ?? "Pinned set unavailable"}. Fix the pin or model set in /adaptive.`
        }
        throw new Error(message)
      }
      const selected = prepared.models.find(
        (model) => model.provider === selectedRef.providerID && model.id === selectedRef.id,
      )
      if (selected === undefined) {
        report?.show({ kind: "degraded" })
        throw new Error("Adaptive inventory changed. Try again.")
      }
      report?.dispatched(selected, {
        set: selectedRoute?.id ?? "pinned",
        retry: request.reason === "retry",
        state: plan.state,
      })
      dispatched?.(selected, {
        decision,
        unit: plan.state?.unit,
        route: selectedRoute,
        session: ctx.sessionManager.getSessionId?.(),
        retry: request.reason === "retry",
        state: plan.state,
      })
      return {
        model: selected,
        thinkingLevel: thinkingLevelFor(selected, selectedRef, request.thinkingLevel),
        state: plan.state === prepared.state ? request.state : plan.state,
      }
    },
  }))
}
