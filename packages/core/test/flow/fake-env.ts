/**
 * Scripted host for the action and subcommand flows: selects answer by option
 * title (action rows carry closures), confirms and text prompts pop a queue,
 * everything shown is recorded.
 */
import type { AdaptiveActions } from "../../src/flow/actions.js"
import type { AdaptiveApi, AdaptiveEnv, AdaptiveView } from "../../src/flow/controller.js"
import type { Pin } from "../../src/routing/set-policy/types.js"
import type { Receipt } from "../../src/state/receipts/index.js"
import type {
  ModelSet,
  PatchResult,
  Settings,
  SettingsPatch,
} from "../../src/state/settings/index.js"
import { SETTINGS_VERSION, STARTER_SETS } from "../../src/state/settings/index.js"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "../../src/status.js"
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
  readonly sessionPinWrites: (Pin | undefined)[]
}

export function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    sets: STARTER_SETS,
    retiredSetIds: [],
    defaultSetId: "standard",
    pin: { kind: "off" },
    inviteDismissed: true,
    ...overrides,
  }
}

export function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: { kind: "off" },
    defaultSetId: "standard",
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

export function setStatus(overrides: Partial<SetStatus> = {}): SetStatus {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    exists: true,
    isDefault: false,
    agentSelectable: true,
    resources: [],
    ...overrides,
  }
}

export function modelSet(overrides: Partial<ModelSet> = {}): ModelSet {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    models: [],
    agentSelectable: true,
    ...overrides,
  }
}

export function scripted(
  options: {
    settings?: Settings
    status?: StatusSnapshot
    receipts?: Receipt[]
    patch?: PatchResult
    actions?: AdaptiveActions
    sessionID?: string
    sessionPin?: Pin
    sessionMode?: "off" | "observe" | "active" | null
    sessionPinResult?: { ok: true } | { ok: false; errors: string[] }
    sessionModeResult?: { ok: true } | { ok: false; errors: string[] }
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
    sessionPinWrites: [] as (Pin | undefined)[],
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
  const currentSettings = options.settings ?? settings()
  const api: AdaptiveApi = {
    settings: () => Promise.resolve(currentSettings),
    setSettings: (patch) => {
      state.patches.push(patch)
      return Promise.resolve(options.patch ?? { ok: true, settings: currentSettings })
    },
    status: () => Promise.resolve(options.status ?? snapshot()),
    receipts: () => Promise.resolve(options.receipts ?? []),
    sessionMode: () => Promise.resolve(options.sessionMode ?? null),
    setSessionMode: () => Promise.resolve(options.sessionModeResult ?? { ok: true }),
    sessionPin: () => Promise.resolve(options.sessionPin ?? { kind: "off" }),
    setSessionPin: (_sessionID, pin) => {
      state.sessionPinWrites.push(pin)
      return Promise.resolve(options.sessionPinResult ?? { ok: true })
    },
  }
  const env: AdaptiveEnv = {
    copy: OPENCODE_COPY,
    api,
    view,
    models: () => [],
    ...(options.clock === false ? {} : { clock: () => 0 }),
    ...(options.actions === undefined ? {} : { actions: options.actions }),
    ...(options.sessionID === undefined ? {} : { sessionID: options.sessionID }),
  }
  return { env, ...state }
}
