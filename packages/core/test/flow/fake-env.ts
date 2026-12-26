/**
 * Scripted host for the action and subcommand flows: selects answer by option
 * title (action rows carry closures), confirms and text prompts pop a queue,
 * everything shown is recorded.
 */
import type { AdaptiveActions } from "../../src/flow/actions.js"
import type { AdaptiveApi, AdaptiveEnv, AdaptiveView } from "../../src/flow/controller.js"
import type { RouteRef } from "../../src/routing/tier-policy/types.js"
import type { Receipt } from "../../src/state/receipts/index.js"
import type { PatchResult, Settings, SettingsPatch } from "../../src/state/settings/index.js"
import { SETTINGS_VERSION } from "../../src/state/settings/index.js"
import type { ResourceStatus, StatusSnapshot } from "../../src/status.js"
import { OPENCODE_COPY } from "../host-copy.js"

export interface Scripted {
  readonly env: AdaptiveEnv
  readonly picks: (string | undefined)[]
  readonly confirms: (boolean | undefined)[]
  readonly inputs: (string | undefined)[]
  readonly selects: { title: string; options: { title: string; description?: string }[] }[]
  readonly alerts: { title: string; message: string }[]
  readonly tables: { title: string; lines: string[] }[]
  readonly toasts: { message: string; variant: string }[]
  readonly patches: SettingsPatch[]
  readonly routeWrites: (RouteRef | null)[]
}

export function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    pin: null,
    agentTiers: {},
    inviteDismissed: true,
    ...overrides,
  }
}

export function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: null,
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

export function resource(overrides: Partial<ResourceStatus> = {}): ResourceStatus {
  return {
    ref: { providerID: "prov", id: "a" },
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

export function scripted(
  options: {
    status?: StatusSnapshot
    receipts?: Receipt[]
    patch?: PatchResult
    actions?: AdaptiveActions
    sessionID?: string
    /** The session's current route request (`null` = automatic ladder). */
    route?: RouteRef | null
    /** False models a tier-only host: Models and session-route menus omit sets. */
    modelSets?: boolean
    /** False leaves the host clock unset (views fall back to the wall clock). */
    clock?: boolean
  } = {},
): Scripted {
  const state = {
    picks: [] as (string | undefined)[],
    confirms: [] as (boolean | undefined)[],
    inputs: [] as (string | undefined)[],
    selects: [] as { title: string; options: { title: string; description?: string }[] }[],
    alerts: [] as { title: string; message: string }[],
    tables: [] as { title: string; lines: string[] }[],
    toasts: [] as { message: string; variant: string }[],
    patches: [] as SettingsPatch[],
    routeWrites: [] as (RouteRef | null)[],
  }
  const view: AdaptiveView = {
    select: (spec) => {
      state.selects.push({
        title: spec.title,
        options: spec.options.map(({ title, description }) =>
          description === undefined ? { title } : { title, description },
        ),
      })
      const pick = state.picks.shift()
      return Promise.resolve(spec.options.find((option) => option.title === pick)?.value)
    },
    selectPaged: () => Promise.resolve({ picked: undefined, action: undefined }),
    confirm: () => Promise.resolve(state.confirms.shift()),
    input: () => Promise.resolve(state.inputs.shift()),
    alert: (spec) => {
      state.alerts.push(spec)
      return Promise.resolve()
    },
    table: (spec) => {
      state.tables.push({ title: spec.title, lines: [...spec.lines] })
      return Promise.resolve()
    },
    toast: (message, variant) => {
      state.toasts.push({ message, variant })
    },
  }
  const api: AdaptiveApi = {
    settings: () => Promise.resolve(settings()),
    setSettings: (patch) => {
      state.patches.push(patch)
      return Promise.resolve(options.patch ?? { ok: true, settings: settings() })
    },
    status: () => Promise.resolve(options.status ?? snapshot()),
    receipts: () => Promise.resolve(options.receipts ?? []),
    sessionMode: () => Promise.resolve(null),
    setSessionMode: () => Promise.resolve({ ok: true }),
    routeRequest: () => Promise.resolve(options.route ?? null),
    setRouteRequest: (_sessionID, route) => {
      state.routeWrites.push(route)
      return Promise.resolve({ ok: true })
    },
  }
  const env: AdaptiveEnv = {
    copy: OPENCODE_COPY,
    api,
    view,
    models: () => [],
    modelSets: options.modelSets ?? true,
    ...(options.clock === false ? {} : { clock: () => 0 }),
    ...(options.actions === undefined ? {} : { actions: options.actions }),
    ...(options.sessionID === undefined ? {} : { sessionID: options.sessionID }),
  }
  return { env, ...state }
}
