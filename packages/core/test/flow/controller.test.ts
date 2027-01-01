// covers: ["ADP-032", "ADP-033", "ADP-054", "ADP-055", "ADP-069", "ADP-070", "ADP-071", "ADP-072", "ADP-073"]
import { describe, expect, it } from "vitest"
import {
  INVITE_MESSAGE,
  RECEIPTS_PAGE_SIZE,
  runAdaptive,
  type AdaptiveApi,
  type AdaptiveEnv,
  type AdaptiveView,
} from "../../src/flow/controller.js"
import { errorText } from "../../src/flow/options.js"
import type { AdaptiveActions } from "../../src/flow/actions.js"
import { STATUS_EMPTY_MESSAGE } from "../../src/flow/status.js"
import { applyPatch, MAX_SETS, SETTINGS_VERSION } from "../../src/state/settings/index.js"
import type {
  ModelSet,
  PatchResult,
  Settings,
  SettingsPatch,
} from "../../src/state/settings/index.js"
import type { Pin } from "../../src/routing/set-policy/types.js"
import type { OperatingMode } from "../../src/routing/scheduler/types.js"
import type { Receipt } from "../../src/state/receipts/index.js"
import type { ModelSummary } from "../../src/flow/tiers.js"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "../../src/status.js"
import { OPENCODE_COPY } from "../host-copy.js"

const INVITE_TITLE = OPENCODE_COPY.inviteTitle
const EXIT = undefined

interface SelectSpec {
  title: string
  options: readonly { title: string; value: unknown; description?: string }[]
}

interface HarnessOptions {
  settings?: Settings
  status?: StatusSnapshot | ((settings: Settings) => StatusSnapshot)
  receipts?: Receipt[]
  actions?: AdaptiveActions
  sessionID?: string
  sessionMode?: OperatingMode | null
  sessionPin?: Pin
  models?: readonly ModelSummary[]
  patch?: (patch: SettingsPatch, base: Settings) => PatchResult | Promise<PatchResult>
  sessionModeSet?: (
    mode: OperatingMode | null,
  ) =>
    | { ok: true }
    | { ok: false; errors: string[] }
    | Promise<{ ok: true } | { ok: false; errors: string[] }>
  sessionPinSet?: (
    pin: Pin,
  ) =>
    | { ok: true }
    | { ok: false; errors: string[] }
    | Promise<{ ok: true } | { ok: false; errors: string[] }>
  clock?: boolean
  onSelect?: (spec: SelectSpec, host: Harness) => void
}

class Harness {
  settings: Settings
  status: StatusSnapshot | ((settings: Settings) => StatusSnapshot)
  receipts: Receipt[]
  sessionMode: OperatingMode | null
  sessionPin: Pin
  actions: AdaptiveActions | undefined
  readonly picks: unknown[] = []
  readonly pagedPicks: unknown[] = []
  readonly confirms: (boolean | undefined)[] = []
  readonly inputs: (string | undefined)[] = []
  readonly alerts: { title: string; message: string }[] = []
  readonly tables: { title: string; lines: string[]; compactLines?: string[] }[] = []
  readonly toasts: { message: string; variant: string }[] = []
  readonly patches: SettingsPatch[] = []
  readonly sessionPinWrites: Pin[] = []
  readonly sessionModeWrites: (OperatingMode | null)[] = []
  readonly selects: SelectSpec[] = []
  readonly inputSpecs: { title: string; placeholder: string; value?: string }[] = []
  readonly confirmSpecs: { title: string; message: string; confirmLabel?: string }[] = []
  readonly pagedSpecs: {
    title: string
    options: { title: string; value: unknown }[]
    actions: { title: string; value: string; bind: string }[]
  }[] = []
  readonly modelsList: ModelSummary[]
  readonly env: AdaptiveEnv
  readonly options: HarnessOptions

  constructor(options: HarnessOptions = {}) {
    this.options = options
    this.settings = options.settings ?? baseSettings()
    this.status = options.status ?? ((current) => derivedStatus(current))
    this.receipts = options.receipts ?? []
    this.sessionMode = options.sessionMode ?? null
    this.sessionPin = options.sessionPin ?? { kind: "off" }
    this.actions = options.actions
    this.modelsList = [...(options.models ?? defaultModels())]

    const view: AdaptiveView = {
      select: (spec) => {
        const recorded: SelectSpec = {
          title: spec.title,
          options: spec.options.map((option) => ({ ...option })),
        }
        this.selects.push(recorded)
        this.options.onSelect?.(recorded, this)
        const next = this.picks.shift()
        if (typeof next === "string") {
          return Promise.resolve(
            spec.options.find((option) => option.title === next)?.value as never,
          )
        }
        return Promise.resolve(next as never)
      },
      selectPaged: (spec) => {
        this.pagedSpecs.push({
          title: spec.title,
          options: spec.options.map((option) => ({ title: option.title, value: option.value })),
          actions: spec.actions.map((action) => ({ ...action })),
        })
        const next = this.pagedPicks.shift()
        if (next === "next" || next === "prev") {
          return Promise.resolve({ picked: undefined, action: next })
        }
        if (typeof next === "number") {
          const picked = spec.options.find(
            (option) => (option.value as unknown as Receipt).id === next,
          )?.value
          return Promise.resolve({ picked, action: undefined })
        }
        return Promise.resolve({ picked: next as never, action: undefined })
      },
      confirm: (spec) => {
        this.confirmSpecs.push({
          title: spec.title,
          message: spec.message,
          ...(spec.confirmLabel === undefined ? {} : { confirmLabel: spec.confirmLabel }),
        })
        return Promise.resolve(this.confirms.shift())
      },
      input: (spec) => {
        this.inputSpecs.push({
          title: spec.title,
          placeholder: spec.placeholder,
          ...(spec.value === undefined ? {} : { value: spec.value }),
        })
        return Promise.resolve(this.inputs.shift())
      },
      alert: (spec) => {
        this.alerts.push(spec)
        return Promise.resolve()
      },
      table: (spec) => {
        this.tables.push({
          title: spec.title,
          lines: [...spec.lines],
          ...(spec.compactLines === undefined ? {} : { compactLines: [...spec.compactLines] }),
        })
        return Promise.resolve()
      },
      toast: (message, variant) => {
        this.toasts.push({ message, variant })
      },
    }

    const api: AdaptiveApi = {
      settings: () => Promise.resolve(this.settings),
      setSettings: async (patch) => {
        this.patches.push(patch)
        const result = this.options.patch
          ? await this.options.patch(patch, this.settings)
          : applyPatch(this.settings, patch)
        if (result.ok) this.settings = result.settings
        return result
      },
      status: () =>
        Promise.resolve(
          typeof this.status === "function" ? this.status(this.settings) : this.status,
        ),
      receipts: () => Promise.resolve(this.receipts),
      sessionMode: () => Promise.resolve(this.sessionMode),
      setSessionMode: async (_sessionID, mode) => {
        this.sessionModeWrites.push(mode)
        const result = this.options.sessionModeSet
          ? await this.options.sessionModeSet(mode)
          : { ok: true as const }
        if (result.ok) this.sessionMode = mode
        return result
      },
      sessionPin: () => Promise.resolve(this.sessionPin),
      setSessionPin: async (_sessionID, pin) => {
        this.sessionPinWrites.push(pin)
        const result = this.options.sessionPinSet
          ? await this.options.sessionPinSet(pin)
          : { ok: true as const }
        if (result.ok) this.sessionPin = pin
        return result
      },
    }

    this.env = {
      copy: OPENCODE_COPY,
      api,
      view,
      models: () => this.modelsList,
      ...(options.sessionID === undefined ? {} : { sessionID: options.sessionID }),
      ...(options.clock === false ? {} : { clock: () => 0 }),
      ...(options.actions === undefined ? {} : { actions: options.actions }),
    }
  }

  snapshot(): StatusSnapshot {
    return typeof this.status === "function" ? this.status(this.settings) : this.status
  }
}

function baseSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    sets: [],
    retiredSetIds: [],
    defaultSetId: null,
    pin: { kind: "off" },
    inviteDismissed: true,
    ...overrides,
  }
}

function modelSet(overrides: Partial<ModelSet> = {}): ModelSet {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    models: [],
    agentSelectable: true,
    ...overrides,
  }
}

function ref(providerID: string, id: string, variant?: string) {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function resourceStatus(overrides: Partial<ResourceStatus> = {}): ResourceStatus {
  return {
    ref: ref("prov", "a"),
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

function setStatus(overrides: Partial<SetStatus> = {}): SetStatus {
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

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: { kind: "off" },
    defaultSetId: "coding",
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

function derivedStatus(settings: Settings): StatusSnapshot {
  return snapshot({
    mode: settings.mode,
    pin: settings.pin,
    defaultSetId: settings.defaultSetId,
    sets: settings.sets.map((set) =>
      setStatus({
        id: set.id,
        label: set.label,
        description: set.description,
        isDefault: settings.defaultSetId === set.id,
        agentSelectable: set.agentSelectable,
        resources: set.models.map((model) => resourceStatus({ ref: model })),
      }),
    ),
  })
}

function defaultModels(): ModelSummary[] {
  return [
    { providerID: "prov", modelID: "a", name: "Alpha", variants: ["high"] },
    { providerID: "prov", modelID: "b", name: "Beta", variants: [] },
  ]
}

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: 1,
    at: 1_000,
    sessionID: "s1",
    decision: { kind: "defer", reason: "routing-defer" },
    ...overrides,
  }
}

function failing(
  host: Harness,
  key: "settings" | "status" | "receipts" | "sessionMode" | "sessionPin",
) {
  const reject = () => Promise.reject(new Error(`${key} failed`))
  if (key === "settings") host.env.api.settings = reject
  else if (key === "status") host.env.api.status = reject
  else if (key === "receipts") host.env.api.receipts = reject
  else if (key === "sessionMode") host.env.api.sessionMode = reject
  else host.env.api.sessionPin = reject
}

describe("controller: startup and invite", () => {
  it("opens a requested screen before the main menu", async () => {
    const host = new Harness()
    host.picks.push(EXIT)
    await runAdaptive(host.env, "models")
    expect(host.selects.map((spec) => spec.title)).toEqual(["Model sets", "Adaptive (observe)"])
  })

  it("toasts and stops when initial settings fetch fails", async () => {
    const host = new Harness()
    failing(host, "settings")
    await runAdaptive(host.env)
    expect(host.toasts).toEqual([{ message: "settings failed", variant: "error" }])
  })

  it("shows the first-install invite, dismisses it, and opens the menu only on request", async () => {
    const later = new Harness({ settings: baseSettings({ inviteDismissed: false }) })
    later.confirms.push(true)
    later.picks.push("Later")
    await runAdaptive(later.env)
    expect(later.confirmSpecs[0]).toEqual({
      title: INVITE_TITLE,
      message: INVITE_MESSAGE,
      confirmLabel: "Continue",
    })
    expect(later.patches).toEqual([{ inviteDismissed: true }])
    expect(later.selects.map((spec) => spec.title)).toEqual([INVITE_TITLE])

    const open = new Harness({ settings: baseSettings({ inviteDismissed: false }) })
    open.confirms.push(true)
    open.picks.push("Open the menu now", EXIT)
    await runAdaptive(open.env)
    expect(open.selects.map((spec) => spec.title)).toEqual([INVITE_TITLE, "Adaptive (observe)"])
    expect(open.toasts).toEqual([{ message: "Settings saved", variant: "success" }])
  })

  it("continues past a failed invite dismissal and still honors Later", async () => {
    const host = new Harness({
      settings: baseSettings({ inviteDismissed: false }),
      patch: () => ({ ok: false, errors: ["nope"] }),
    })
    host.confirms.push(true)
    host.picks.push("Later")
    await runAdaptive(host.env)
    expect(host.alerts).toEqual([{ title: "Invalid settings", message: "nope" }])

    const thrown = new Harness({ settings: baseSettings({ inviteDismissed: false }) })
    thrown.confirms.push(true)
    thrown.env.api.setSettings = () => Promise.reject(new Error("rpc down"))
    thrown.picks.push("Later")
    await runAdaptive(thrown.env)
    expect(thrown.toasts).toContainEqual({ message: "rpc down", variant: "error" })
  })

  it("toasts a session-mode fetch failure during startup and still opens the menu", async () => {
    const host = new Harness({ sessionID: "s1" })
    host.env.api.sessionMode = () => Promise.reject(new Error("mode down"))
    host.picks.push(EXIT)
    await runAdaptive(host.env)
    expect(host.toasts[0]).toEqual({ message: "mode down", variant: "error" })
  })

  it("tolerates menu refresh failures and falls back to off session pin", async () => {
    const host = new Harness({
      sessionID: "s1",
      sessionPin: { kind: "model", model: ref("p", "m") },
    })
    let calls = 0
    host.env.api.settings = () => {
      calls++
      return calls === 1
        ? Promise.resolve(host.settings)
        : Promise.reject(new Error("settings down"))
    }
    host.env.api.status = () => Promise.reject(new Error("status down"))
    host.env.api.sessionMode = () => Promise.reject(new Error("mode down"))
    host.env.api.sessionPin = () => Promise.reject(new Error("pin down"))
    host.picks.push(EXIT)
    await runAdaptive(host.env)
    expect(host.selects[0]?.title).toBe("Adaptive (observe)")
  })
})

describe("controller: main menu branches", () => {
  it("reflects a session mode override in the menu title and exits on cancel", async () => {
    const host = new Harness({ sessionID: "s1", sessionMode: "active" })
    host.picks.push(EXIT)
    await runAdaptive(host.env)
    expect(host.selects[0]?.title).toBe("Adaptive (active)")
  })

  it("routes the status row: empty message, table, and fetch failure", async () => {
    const empty = new Harness()
    empty.picks.push("Status", EXIT)
    await runAdaptive(empty.env)
    expect(empty.alerts).toEqual([{ title: "Status", message: STATUS_EMPTY_MESSAGE }])

    const populated = new Harness({
      status: snapshot({ sets: [setStatus({ resources: [resourceStatus()] })] }),
    })
    populated.picks.push("Status", EXIT)
    await runAdaptive(populated.env)
    expect(populated.tables[0]?.title).toBe("Status")
    expect(populated.tables[0]?.lines[0]).toContain("MODEL")
    expect(populated.tables[0]?.compactLines?.length).toBeGreaterThan(0)

    const failed = new Harness()
    let statusCalls = 0
    failed.env.api.status = () => {
      statusCalls++
      return statusCalls === 1
        ? Promise.resolve(failed.snapshot())
        : Promise.reject(new Error("status failed"))
    }
    failed.picks.push("Status", EXIT)
    await runAdaptive(failed.env)
    expect(failed.toasts).toContainEqual({ message: "status failed", variant: "error" })
  })

  it("routes model sets and setup attention rows to the models editor", async () => {
    const host = new Harness()
    host.picks.push("Model sets", EXIT, "Setup needed", EXIT)
    await runAdaptive(host.env)
    expect(host.selects.filter((spec) => spec.title === "Model sets")).toHaveLength(2)
  })

  it("routes home pin choices without a session", async () => {
    const host = new Harness()
    host.picks.push("Global pin", EXIT, EXIT)
    await runAdaptive(host.env)
    expect(host.selects[1]?.title).toBe("Global pin")

    const pinRow = new Harness()
    await runAdaptive(pinRow.env, "pin")
    pinRow.picks.push(EXIT)
    await runAdaptive(pinRow.env, "pin")
    expect(pinRow.selects[0]?.title).toBe("Global pin")
  })

  it("routes session pin and attention:pin rows through the Pin screen", async () => {
    const host = new Harness({ sessionID: "s1" })
    host.picks.push("Pin", EXIT, "Pin", EXIT)
    await runAdaptive(host.env)
    expect(host.selects.filter((spec) => spec.title === "Pin")).toHaveLength(2)

    const attention = new Harness({
      sessionID: "s1",
      sessionPin: { kind: "set", setId: "gone" },
    })
    attention.picks.push("Fix session pin", EXIT, "Fix session pin", EXIT)
    await runAdaptive(attention.env)
    expect(attention.selects.filter((spec) => spec.title === "Pin")).toHaveLength(2)

    const homeAttention = new Harness({
      settings: baseSettings({ pin: { kind: "set", setId: "gone" } }),
    })
    homeAttention.picks.push("Fix global pin", EXIT, "Fix global pin", EXIT)
    await runAdaptive(homeAttention.env)
    expect(homeAttention.selects.filter((spec) => spec.title === "Global pin")).toHaveLength(2)
  })

  it("opens parked work from attention and closes when a run resumes", async () => {
    const host = new Harness({
      sessionID: "s1",
      status: snapshot({
        parked: 1,
        waiting: [{ sessionID: "s1", route: { kind: "set", id: "coding" }, resumeAt: null }],
      }),
      actions: { resume: () => Promise.resolve("resumed") },
    })
    host.picks.push("Parked work (1)", "This session", "Resume now")
    await runAdaptive(host.env)

    const stay = new Harness({
      status: snapshot({ parked: 1 }),
    })
    stay.picks.push("Parked work (1)", EXIT)
    await runAdaptive(stay.env)
    expect(stay.alerts[0]?.title).toBe("Parked work")
  })

  it("opens diagnostics and closes when parked work resumes from it", async () => {
    const resumed = new Harness({
      sessionID: "s1",
      status: snapshot({
        parked: 1,
        waiting: [{ sessionID: "s1", route: { kind: "set", id: "coding" }, resumeAt: null }],
      }),
      actions: {
        resume: () => Promise.resolve("resumed"),
        cancel: () => Promise.resolve("cancelled"),
      },
    })
    resumed.picks.push("Diagnostics", "Parked work", "This session", "Resume now")
    await runAdaptive(resumed.env)

    const stay = new Harness({ actions: { tools: () => Promise.resolve() } })
    stay.picks.push("Diagnostics", "Tool support", EXIT)
    await runAdaptive(stay.env)
    expect(stay.selects[0]?.title).toBe("Adaptive (observe)")
  })

  it("opens the receipts view for the receipts row", async () => {
    const host = new Harness()
    host.receipts = []
    host.picks.push("Receipts", EXIT)
    await runAdaptive(host.env)
    expect(host.alerts).toEqual([{ title: "Receipts", message: "No decisions recorded yet." }])
  })
})

describe("controller: pin flows", () => {
  it("handles pin picker cancel, repair, off, model, set, and new-set paths", async () => {
    const repair = new Harness({
      settings: baseSettings({
        sets: [modelSet({ models: [ref("prov", "a")] })],
        pin: { kind: "set", setId: "gone" },
      }),
      sessionID: "s1",
    })
    repair.sessionPin = { kind: "set", setId: "gone" }
    repair.picks.push(
      "Pin",
      "This session's pin",
      'Pinned set "gone" no longer exists',
      "Off — let the agent choose",
    )
    await runAdaptive(repair.env)
    expect(repair.alerts[0]?.message).toContain("missing or empty")
    expect(repair.sessionPinWrites).toEqual([{ kind: "off" }])

    const offNoop = new Harness()
    offNoop.picks.push("Global pin", "Off — let the agent choose (current)", EXIT)
    await runAdaptive(offNoop.env)
    expect(offNoop.patches).toEqual([])

    const noModels = new Harness()
    noModels.picks.push("Global pin", "Pin a model…", EXIT)
    await runAdaptive(noModels.env)
    expect(noModels.alerts).toEqual([
      {
        title: "Pin a model",
        message: "No configured models yet. Add a model to a model set first.",
      },
    ])

    const modelCancel = new Harness({
      settings: baseSettings({ sets: [modelSet({ models: [ref("prov", "a")] })] }),
    })
    modelCancel.picks.push("Global pin", "Pin a model…", EXIT, EXIT)
    await runAdaptive(modelCancel.env)
    expect(modelCancel.patches).toEqual([])

    const modelPick = new Harness({
      settings: baseSettings({ sets: [modelSet({ models: [ref("prov", "a")] })] }),
    })
    modelPick.picks.push("Global pin", "Pin a model…", "prov/a", EXIT)
    await runAdaptive(modelPick.env)
    expect(modelPick.patches[0]).toEqual({
      pin: { kind: "model", model: { providerID: "prov", id: "a" } },
    })

    const sameModel = new Harness({
      settings: baseSettings({
        sets: [modelSet({ models: [ref("prov", "a")] })],
        pin: { kind: "model", model: ref("prov", "a") },
      }),
    })
    sameModel.picks.push("Global pin", "Pin a model…", "prov/a", EXIT)
    await runAdaptive(sameModel.env)
    expect(sameModel.patches).toEqual([])

    const setPick = new Harness({
      settings: baseSettings({ sets: [modelSet({ models: [ref("prov", "a")] })] }),
    })
    setPick.picks.push("Global pin", "Pin a model set…", "Coding · Agent can choose", EXIT)
    await runAdaptive(setPick.env)
    expect(setPick.patches[0]).toEqual({ pin: { kind: "set", setId: "coding" } })

    const sameSet = new Harness({
      settings: baseSettings({
        sets: [modelSet({ models: [ref("prov", "a")] })],
        pin: { kind: "set", setId: "coding" },
      }),
    })
    sameSet.picks.push("Global pin", "Pin a model set…", "Coding · Agent can choose", EXIT)
    await runAdaptive(sameSet.env)
    expect(sameSet.patches).toEqual([])

    const setPickerCancel = new Harness({
      settings: baseSettings({ sets: [modelSet({ models: [ref("prov", "a")] })] }),
    })
    setPickerCancel.picks.push("Global pin", "Pin a model set…", EXIT, EXIT)
    await runAdaptive(setPickerCancel.env)
    expect(setPickerCancel.patches).toEqual([])
  })

  it("creates a set from the pin picker and pins it after adding its first model", async () => {
    const host = new Harness()
    host.inputs.push("My set", "A description")
    host.picks.push(
      "Global pin",
      "Pin a model set…",
      "New model set…",
      "Models (0)",
      "Add model…",
      "prov/a",
      "@high",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(
      host.patches.some(
        (patch) =>
          patch.sets?.some(
            (set) =>
              set.id === "my-set" &&
              set.label === "My set" &&
              set.description === "A description" &&
              set.models.length === 1 &&
              set.models[0]?.variant === "high",
          ) ?? false,
      ),
    ).toBe(true)
    expect(host.patches.some((patch) => patch.pin?.kind === "set")).toBe(true)
    expect(host.sessionPinWrites).toEqual([])
  })

  it("creates a set from the pin picker and returns created when the editor is dismissed", async () => {
    const host = new Harness({
      settings: baseSettings({ sets: [modelSet({ models: [ref("prov", "a")] })] }),
    })
    host.inputs.push("Fresh set", undefined)
    host.picks.push("Global pin", "Pin a model set…", "New model set…", EXIT, EXIT)
    await runAdaptive(host.env)
    expect(host.patches.some((patch) => patch.sets?.some((set) => set.label === "Fresh set"))).toBe(
      true,
    )
  })

  it("reports session pin write failures without a success toast", async () => {
    const host = new Harness({
      sessionID: "s1",
      sessionPinSet: () => ({ ok: false, errors: ["bad pin"] }),
    })
    host.picks.push(
      "Pin",
      "This session's pin",
      "Off — let the agent choose",
      "Off — let the agent choose",
      EXIT,
    )
    host.sessionPin = { kind: "model", model: ref("p", "m") }
    await runAdaptive(host.env)
    expect(host.alerts[0]).toEqual({ title: "Invalid pin", message: "bad pin" })
  })

  it("routes session Pin screen picks to the global pin picker and reports API throws", async () => {
    const host = new Harness({ sessionID: "s1" })
    host.picks.push("Pin", "Global pin", "Pin a model set…", EXIT, EXIT)
    await runAdaptive(host.env)
    expect(host.selects.some((spec) => spec.title === "Global pin")).toBe(true)

    const globalRepair = new Harness({
      settings: baseSettings({ pin: { kind: "set", setId: "gone" } }),
    })
    globalRepair.picks.push(
      "Global pin",
      'Pinned set "gone" no longer exists',
      "Off — let the agent choose",
      EXIT,
    )
    await runAdaptive(globalRepair.env)
    expect(globalRepair.alerts[0]?.title).toBe("Global pin")
    expect(globalRepair.patches).toEqual([{ pin: { kind: "off" } }])

    const sessionThrow = new Harness({
      sessionID: "s1",
      sessionPin: { kind: "model", model: ref("p", "m") },
    })
    sessionThrow.env.api.setSessionPin = () => Promise.reject(new Error("pin write down"))
    sessionThrow.picks.push("Pin", "This session's pin", "Off — let the agent choose", EXIT)
    await runAdaptive(sessionThrow.env)
    expect(sessionThrow.toasts).toContainEqual({ message: "pin write down", variant: "error" })
  })

  it("covers the pin picker's unavailable session scope guard", async () => {
    const host = new Harness({
      sessionID: "s1",
      sessionPin: { kind: "model", model: ref("p", "m") },
    })
    const original = host.env.view.select.bind(host.env.view)
    host.env.view.select = async (spec) => {
      const next = host.picks[0]
      if (spec.title === "This session's pin" && next === "Off — let the agent choose") {
        delete host.env.sessionID
      }
      return original(spec)
    }
    host.picks.push("Pin", "This session's pin", "Off — let the agent choose", EXIT)
    await runAdaptive(host.env)
    expect(host.alerts).toEqual([])
    expect(host.sessionPinWrites).toEqual([])
  })
})

describe("controller: mode flows", () => {
  it("changes the global mode on the home screen and ignores current/cancel", async () => {
    const host = new Harness()
    host.picks.push("Mode", "active", EXIT)
    await runAdaptive(host.env)
    expect(host.patches).toEqual([{ mode: "active" }])
    expect(host.toasts).toEqual([{ message: "Settings saved", variant: "success" }])

    const same = new Harness()
    same.picks.push("Mode", "observe (current)", EXIT)
    await runAdaptive(same.env)
    expect(same.patches).toEqual([])

    const cancelled = new Harness()
    cancelled.picks.push("Mode", EXIT, EXIT)
    await runAdaptive(cancelled.env)
    expect(cancelled.patches).toEqual([])
  })

  it("alerts when a global mode patch is rejected", async () => {
    const host = new Harness({ patch: () => ({ ok: false, errors: ["mode bad"] }) })
    host.picks.push("Mode", "active", EXIT)
    await runAdaptive(host.env)
    expect(host.alerts).toEqual([{ title: "Invalid settings", message: "mode bad" }])
  })

  it("routes a session's mode through target and session menus", async () => {
    const host = new Harness({ sessionID: "s1" })
    host.picks.push("Mode", "This session", "off", EXIT)
    await runAdaptive(host.env)
    expect(host.sessionModeWrites).toEqual(["off"])
    expect(host.toasts).toEqual([{ message: "Settings saved", variant: "success" }])

    const globalTarget = new Harness({ sessionID: "s1" })
    globalTarget.picks.push("Mode", "Global", "active", EXIT)
    await runAdaptive(globalTarget.env)
    expect(globalTarget.patches).toEqual([{ mode: "active" }])

    const targetCancel = new Harness({ sessionID: "s1" })
    targetCancel.picks.push("Mode", EXIT, EXIT)
    await runAdaptive(targetCancel.env)
    expect(targetCancel.sessionModeWrites).toEqual([])

    const sessionCancel = new Harness({ sessionID: "s1" })
    sessionCancel.picks.push("Mode", "This session", EXIT, EXIT)
    await runAdaptive(sessionCancel.env)
    expect(sessionCancel.sessionModeWrites).toEqual([])
  })

  it("toasts only the first successful save within one session-mode dialog", async () => {
    const host = new Harness({ sessionID: "s1" })
    host.picks.push("Mode", "This session", "off", "Mode", "This session", "observe", EXIT)
    await runAdaptive(host.env)
    expect(host.sessionModeWrites).toEqual(["off", "observe"])
    expect(host.toasts).toEqual([{ message: "Settings saved", variant: "success" }])
  })

  it("clears or ignores session overrides and skips the current effective mode", async () => {
    const clear = new Harness({ sessionID: "s1", sessionMode: "active" })
    clear.picks.push("Mode", "This session", "Use global (observe)", EXIT)
    await runAdaptive(clear.env)
    expect(clear.sessionModeWrites).toEqual([null])

    const alreadyGlobal = new Harness({ sessionID: "s1" })
    alreadyGlobal.picks.push("Mode", "This session", "Use global (observe) (current)", EXIT)
    await runAdaptive(alreadyGlobal.env)
    expect(alreadyGlobal.sessionModeWrites).toEqual([])

    const sameMode = new Harness({ sessionID: "s1", sessionMode: "active" })
    sameMode.picks.push("Mode", "This session", "active (override)", EXIT)
    await runAdaptive(sameMode.env)
    expect(sameMode.sessionModeWrites).toEqual([])
  })

  it("alerts when session-mode or clear writes fail", async () => {
    const thrown = new Harness({ sessionID: "s1" })
    thrown.env.api.setSessionMode = () => Promise.reject(new Error("mode write down"))
    thrown.picks.push("Mode", "This session", "off", EXIT)
    await runAdaptive(thrown.env)
    expect(thrown.toasts).toContainEqual({ message: "mode write down", variant: "error" })

    const rejection = { ok: false as const, errors: ["bad mode"] }
    const setFail = new Harness({
      sessionID: "s1",
      sessionModeSet: () => rejection,
    })
    setFail.picks.push("Mode", "This session", "off", EXIT)
    await runAdaptive(setFail.env)
    expect(setFail.alerts).toEqual([{ title: "Invalid settings", message: "bad mode" }])

    const clearFail = new Harness({
      sessionID: "s1",
      sessionMode: "active",
      sessionModeSet: () => rejection,
    })
    clearFail.picks.push("Mode", "This session", "Use global (observe)", EXIT)
    await runAdaptive(clearFail.env)
    expect(clearFail.alerts).toEqual([{ title: "Invalid settings", message: "bad mode" }])
  })
})

describe("controller: model sets list and creation", () => {
  it("cancels the models list and creates a set with validation and slug rules", async () => {
    const cancel = new Harness()
    cancel.picks.push("Model sets", EXIT, EXIT)
    await runAdaptive(cancel.env)

    const tooMany = new Harness({
      settings: baseSettings({
        sets: Array.from({ length: MAX_SETS }, (_, index) =>
          modelSet({ id: `set-${String(index)}`, label: `Set ${String(index)}` }),
        ),
      }),
    })
    tooMany.picks.push("Model sets", "New model set…", EXIT, EXIT)
    await runAdaptive(tooMany.env)
    expect(tooMany.alerts[0]?.title).toBe("New model set")
    expect(tooMany.alerts[0]?.message).toContain(`up to ${String(MAX_SETS)} model sets`)

    const cancelled = new Harness()
    cancelled.picks.push("Model sets", "New model set…", EXIT, EXIT)
    await runAdaptive(cancelled.env)
    expect(cancelled.alerts).toEqual([])

    const empty = new Harness()
    empty.picks.push("Model sets", "New model set…", EXIT, EXIT)
    empty.inputs.push("   ")
    await runAdaptive(empty.env)
    expect(empty.alerts).toEqual([{ title: "New model set", message: "A set needs a name." }])

    const duplicate = new Harness({
      settings: baseSettings({ sets: [modelSet({ id: "coding", label: "Coding" })] }),
    })
    duplicate.picks.push("Model sets", "New model set…", EXIT, EXIT)
    duplicate.inputs.push("Coding")
    await runAdaptive(duplicate.env)
    expect(duplicate.alerts).toEqual([
      { title: "New model set", message: 'A set named "Coding" already exists.' },
    ])
  })

  it("generates slug ids including empty, auto-reserved, and collision suffixes", async () => {
    const host = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "a-b", label: "First" }), modelSet({ id: "a-b-2", label: "Second" })],
      }),
    })
    host.inputs.push("A-B", undefined, "Auto", undefined, "!!!", undefined)
    host.picks.push(
      "Model sets",
      "New model set…",
      EXIT,
      "New model set…",
      EXIT,
      "New model set…",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    const createdIds = host.patches.flatMap((patch) => patch.sets ?? []).map((set) => set.id)
    expect(createdIds).toContain("a-b-3")
    expect(createdIds).toContain("auto-2")
    expect(createdIds).toContain("set")
  })

  it("returns undefined when creating a set patch fails", async () => {
    const host = new Harness({
      patch: () => ({ ok: false, errors: ["bad sets"] }),
    })
    host.inputs.push("New Set", undefined)
    host.picks.push("Model sets", "New model set…", EXIT, EXIT)
    await runAdaptive(host.env)
    expect(host.alerts[0]).toEqual({ title: "Invalid settings", message: "bad sets" })
  })

  it("handles models-list refresh failures and missing sets", async () => {
    const settingsFail = new Harness()
    let calls = 0
    const base = settingsFail.env.api.settings
    settingsFail.env.api.settings = () => {
      calls++
      return calls >= 3 ? Promise.reject(new Error("settings down")) : base()
    }
    settingsFail.picks.push("Model sets", EXIT)
    await runAdaptive(settingsFail.env)
    expect(settingsFail.toasts).toContainEqual({ message: "settings down", variant: "error" })

    const statusFail = new Harness()
    let statusCalls = 0
    const statusBase = statusFail.env.api.status
    statusFail.env.api.status = () => {
      statusCalls++
      return statusCalls >= 2 ? Promise.reject(new Error("status down")) : statusBase()
    }
    statusFail.picks.push("Model sets", EXIT)
    await runAdaptive(statusFail.env)
    expect(statusFail.toasts).toContainEqual({ message: "status down", variant: "error" })

    const missing = new Harness({
      settings: baseSettings({ sets: [modelSet({ id: "coding", label: "Coding" })] }),
      status: snapshot({
        sets: [setStatus({ id: "ghost", label: "Ghost", exists: true })],
      }),
    })
    missing.picks.push("Model sets", "Ghost · Agent can choose · No models", EXIT, EXIT)
    await runAdaptive(missing.env)
    expect(missing.patches).toEqual([])
  })
})

describe("controller: set editor", () => {
  function oneSet(overrides: Partial<ModelSet> = {}, settingsOverrides: Partial<Settings> = {}) {
    return new Harness({
      settings: baseSettings({
        sets: [
          modelSet({
            id: "coding",
            label: "Coding",
            description: "old",
            models: [ref("prov", "a")],
            ...overrides,
          }),
        ],
        defaultSetId: "coding",
        ...settingsOverrides,
      }),
    })
  }

  const row = "Coding · Default · Agent can choose"

  it("edits description, including cancel and validation failure", async () => {
    const host = oneSet()
    host.inputs.push(" new ")
    host.picks.push("Model sets", row, "Description", EXIT, EXIT, EXIT)
    await runAdaptive(host.env)
    expect(host.patches[0]).toEqual({
      sets: [
        modelSet({ id: "coding", label: "Coding", description: "new", models: [ref("prov", "a")] }),
      ],
    })

    const cancelled = oneSet()
    cancelled.picks.push("Model sets", row, "Description", EXIT, EXIT, EXIT)
    await runAdaptive(cancelled.env)
    expect(cancelled.patches).toEqual([])

    const failed = oneSet()
    failed.inputs.push("new")
    failed.picks.push("Model sets", row, "Description", EXIT, EXIT, EXIT)
    failed.env.api.setSettings = (patch) => {
      failed.patches.push(patch)
      return Promise.resolve({ ok: false, errors: ["bad desc"] })
    }
    await runAdaptive(failed.env)
    expect(failed.alerts[0]).toEqual({ title: "Invalid settings", message: "bad desc" })
  })

  it("toggles selectable on, off, and off while default with replacement selection", async () => {
    const enable = new Harness({
      settings: baseSettings({
        sets: [
          modelSet({
            id: "coding",
            label: "Coding",
            agentSelectable: false,
            models: [ref("p", "m")],
          }),
        ],
        defaultSetId: null,
      }),
    })
    enable.picks.push(
      "Model sets",
      "Coding · Pin only",
      "Agent can choose: No — Pin only",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(enable.env)
    expect(enable.patches[0]?.sets?.[0]?.agentSelectable).toBe(true)

    const disable = new Harness({
      settings: baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [ref("p", "n")] }),
        ],
        defaultSetId: "other",
      }),
    })
    disable.picks.push(
      "Model sets",
      "Coding · Agent can choose",
      "Agent can choose: Yes",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(disable.env)
    expect(disable.patches[0]?.sets?.[0]?.agentSelectable).toBe(false)
    expect(disable.patches[0]?.defaultSetId).toBeUndefined()
  })

  it("chooses a replacement default when demoting the default (including No default and cancel)", async () => {
    const base = () =>
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "empty", label: "Empty", models: [] }),
          modelSet({ id: "one", label: "One", models: [ref("p", "a")] }),
          modelSet({ id: "many", label: "Many", models: [ref("p", "a"), ref("p", "b")] }),
        ],
        defaultSetId: "coding",
      })
    const promote = new Harness({ settings: base() })
    promote.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Agent can choose: Yes",
      "Many",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(promote.env)
    expect(promote.patches[0]?.defaultSetId).toBe("many")
    expect(
      promote.selects.find((spec) => spec.title === "Choose a replacement default")?.options,
    ).toEqual([
      { title: "Empty", value: "empty", description: "No models yet — setup needed if chosen" },
      { title: "One", value: "one", description: "1 model" },
      { title: "Many", value: "many", description: "2 models" },
      {
        title: "No default",
        value: "__none__",
        description: "Defer to OpenCode when unpinned and the agent has not chosen",
      },
    ])

    const none = new Harness({ settings: base() })
    none.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Agent can choose: Yes",
      "No default",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(none.env)
    expect(none.patches[0]?.defaultSetId).toBeNull()

    const cancel = new Harness({ settings: base() })
    cancel.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Agent can choose: Yes",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(cancel.env)
    expect(cancel.patches).toEqual([])

    const noCandidates = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
    })
    noCandidates.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Agent can choose: Yes",
      "No default",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(noCandidates.env)
    expect(noCandidates.patches[0]?.defaultSetId).toBeNull()
  })

  it("switches or keeps the default marker", async () => {
    const makeDefault = new Harness({
      settings: baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [ref("p", "n")] }),
        ],
        defaultSetId: "other",
      }),
    })
    makeDefault.picks.push(
      "Model sets",
      "Coding · Agent can choose",
      "Make default",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(makeDefault.env)
    expect(makeDefault.patches).toEqual([{ defaultSetId: "coding" }])

    const already = oneSet()
    already.picks.push("Model sets", row, "Default set: Yes", EXIT, EXIT, EXIT)
    await runAdaptive(already.env)
    expect(already.patches).toEqual([])
  })

  it("pins and unpins sets, alerts on empty sets, and handles pin write failures", async () => {
    const pin = oneSet()
    pin.picks.push("Model sets", row, "Pin globally", EXIT, EXIT, EXIT)
    await runAdaptive(pin.env)
    expect(pin.patches).toEqual([{ pin: { kind: "set", setId: "coding" } }])

    const unpin = oneSet({}, { pin: { kind: "set", setId: "coding" } })
    unpin.picks.push("Model sets", `${row} · Pinned globally`, "Unpin globally", EXIT, EXIT, EXIT)
    await runAdaptive(unpin.env)
    expect(unpin.patches).toEqual([{ pin: { kind: "off" } }])

    const empty = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [] })],
        defaultSetId: "coding",
      }),
    })
    empty.picks.push("Model sets", `${row} · No models`, "Pin globally", EXIT, EXIT, EXIT)
    await runAdaptive(empty.env)
    expect(empty.alerts).toEqual([
      { title: "Pin model set", message: "Add a model to this set before pinning it." },
    ])

    const failed = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
      patch: (patch) =>
        patch.pin !== undefined
          ? { ok: false, errors: ["bad pin"] }
          : { ok: true, settings: baseSettings() },
    })
    failed.picks.push("Model sets", row, "Pin globally", EXIT, EXIT, EXIT)
    await runAdaptive(failed.env)
    expect(failed.alerts[0]).toEqual({ title: "Invalid pin", message: "bad pin" })

    const session = new Harness({
      sessionID: "s1",
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
    })
    session.picks.push("Model sets", row, "Pin for this session", EXIT, EXIT, EXIT)
    await runAdaptive(session.env)
    expect(session.sessionPinWrites).toEqual([{ kind: "set", setId: "coding" }])
  })

  it("renames sets with empty, duplicate, unchanged, and updated names", async () => {
    const two = () =>
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [ref("p", "n")] }),
        ],
        defaultSetId: "coding",
      })
    const cases: readonly (readonly [string | undefined, string | undefined])[] = [
      [undefined, undefined],
      ["   ", "A set needs a name."],
      ["Other", 'Another set is already named "Other".'],
      ["Coding", undefined],
      ["  New Name ", undefined],
    ]
    for (const [input, alert] of cases) {
      const host = new Harness({ settings: two() })
      if (input !== undefined) host.inputs.push(input)
      host.picks.push(
        "Model sets",
        "Coding · Default · Agent can choose",
        "Rename set…",
        EXIT,
        EXIT,
        EXIT,
      )
      await runAdaptive(host.env)
      if (alert !== undefined) {
        expect(host.alerts).toEqual([{ title: "Rename set", message: alert }])
      } else {
        expect(host.alerts).toEqual([])
      }
      if (input?.trim() === "New Name") {
        expect(host.patches[0]?.sets?.[0]?.label).toBe("New Name")
      } else {
        expect(host.patches).toEqual([])
      }
    }
  })

  it("suppresses repeat save toasts within one dialog and handles default/rename patch failures", async () => {
    const repeat = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
    })
    repeat.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Agent can choose: Yes",
      "No default",
      "Agent can choose: No — Pin only",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(repeat.env)
    expect(repeat.toasts).toEqual([{ message: "Settings saved", variant: "success" }])
    expect(repeat.patches).toHaveLength(2)

    const defaultFail = new Harness({
      settings: baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [ref("p", "n")] }),
        ],
        defaultSetId: "other",
      }),
      patch: () => ({ ok: false, errors: ["no default"] }),
    })
    defaultFail.picks.push(
      "Model sets",
      "Coding · Agent can choose",
      "Make default",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(defaultFail.env)
    expect(defaultFail.alerts[0]).toEqual({ title: "Invalid settings", message: "no default" })

    const renameFail = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
      patch: () => ({ ok: false, errors: ["no rename"] }),
    })
    renameFail.inputs.push("Renamed")
    renameFail.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Rename set…",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(renameFail.env)
    expect(renameFail.alerts[0]).toEqual({ title: "Invalid settings", message: "no rename" })
  })

  it("handles set-editor fetch failures, session pin fetch fallback, and missing sets", async () => {
    const settingsFail = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
    })
    let calls = 0
    const base = settingsFail.env.api.settings
    settingsFail.env.api.settings = () => {
      calls++
      return calls >= 4 ? Promise.reject(new Error("editor settings down")) : base()
    }
    settingsFail.picks.push("Model sets", "Coding · Default · Agent can choose", EXIT, EXIT)
    await runAdaptive(settingsFail.env)
    expect(settingsFail.toasts).toContainEqual({
      message: "editor settings down",
      variant: "error",
    })

    const statusFail = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
    })
    let statusCalls = 0
    const statusBase = statusFail.env.api.status
    statusFail.env.api.status = () => {
      statusCalls++
      return statusCalls >= 3 ? Promise.reject(new Error("editor status down")) : statusBase()
    }
    statusFail.picks.push("Model sets", "Coding · Default · Agent can choose", EXIT, EXIT)
    await runAdaptive(statusFail.env)
    expect(statusFail.toasts).toContainEqual({ message: "editor status down", variant: "error" })

    const sessionPinFail = new Harness({
      sessionID: "s1",
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
        defaultSetId: "coding",
      }),
    })
    let pinCalls = 0
    sessionPinFail.env.api.sessionPin = () => {
      pinCalls++
      return pinCalls >= 3
        ? Promise.reject(new Error("pin unavailable"))
        : Promise.resolve({ kind: "off" as const })
    }
    sessionPinFail.picks.push("Model sets", "Coding · Default · Agent can choose", EXIT, EXIT, EXIT)
    await runAdaptive(sessionPinFail.env)
    expect(sessionPinFail.patches).toEqual([])
  })
})

describe("controller: resource editor", () => {
  const row = "Coding · Default · Agent can choose"

  function withModels(models: ReturnType<typeof ref>[]) {
    return new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models })],
        defaultSetId: "coding",
      }),
    })
  }

  it("adds models with variants, model default, and no variants; cancels pickers", async () => {
    const variant = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [] })],
        defaultSetId: "coding",
      }),
    })
    variant.picks.push(
      "Model sets",
      `${row} · No models`,
      "Models (0)",
      "Add model…",
      "prov/a",
      "@high",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(variant.env)
    expect(variant.patches[0]?.sets?.[0]?.models).toEqual([
      { providerID: "prov", id: "a", variant: "high" },
    ])

    const defaultVariant = withModels([])
    defaultVariant.picks.push(
      "Model sets",
      `${row} · No models`,
      "Models (0)",
      "Add model…",
      "prov/a",
      "(model default)",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(defaultVariant.env)
    expect(defaultVariant.patches[0]?.sets?.[0]?.models).toEqual([{ providerID: "prov", id: "a" }])

    const noVariant = withModels([ref("prov", "a")])
    noVariant.picks.push(
      "Model sets",
      row,
      "Models (1)",
      "Add model…",
      "prov/b",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(noVariant.env)
    expect(noVariant.patches[0]?.sets?.[0]?.models).toEqual([
      ref("prov", "a"),
      { providerID: "prov", id: "b" },
    ])

    const cancelModel = withModels([])
    cancelModel.picks.push(
      "Model sets",
      `${row} · No models`,
      "Models (0)",
      "Add model…",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(cancelModel.env)
    expect(cancelModel.patches).toEqual([])

    const cancelVariant = withModels([])
    cancelVariant.picks.push(
      "Model sets",
      `${row} · No models`,
      "Models (0)",
      "Add model…",
      "prov/a",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(cancelVariant.env)
    expect(cancelVariant.patches).toEqual([])
  })

  it("handles add patch failure and leaves saved state alone", async () => {
    const host = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [] })],
        defaultSetId: "coding",
      }),
      patch: (patch) =>
        patch.sets?.some((set) => set.models.length > 0)
          ? { ok: false, errors: ["bad model"] }
          : { ok: true, settings: baseSettings() },
    })
    host.picks.push(
      "Model sets",
      `${row} · No models`,
      "Models (0)",
      "Add model…",
      "prov/b",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(host.alerts[0]).toEqual({ title: "Invalid settings", message: "bad model" })
  })

  it("auto-pins after adding the first model from a session pin picker and handles pin failure", async () => {
    const host = new Harness({ sessionID: "s1" })
    host.inputs.push("Session Set", undefined)
    host.picks.push(
      "Pin",
      "This session's pin",
      "Pin a model set…",
      "New model set…",
      "Models (0)",
      "Add model…",
      "prov/b",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(host.sessionPinWrites).toEqual([{ kind: "set", setId: "session-set" }])

    const failed = new Harness({
      sessionID: "s1",
      sessionPinSet: () => ({ ok: false, errors: ["pin failed"] }),
    })
    failed.inputs.push("Fail Set", undefined)
    failed.picks.push(
      "Pin",
      "This session's pin",
      "Pin a model set…",
      "New model set…",
      "Models (0)",
      "Add model…",
      "prov/b",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(failed.env)
    expect(failed.alerts[0]).toEqual({ title: "Invalid pin", message: "pin failed" })
  })

  it("reorders and removes models through the resource menu", async () => {
    const host = withModels([ref("prov", "a"), ref("prov", "b"), ref("prov", "c")])
    host.picks.push(
      "Model sets",
      row,
      "Models (3)",
      "prov/a",
      "Move to top",
      "prov/b",
      "Move up",
      "prov/c",
      "Move down",
      "Done",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    const modelLists = host.patches.map((patch) =>
      (patch.sets?.[0]?.models ?? []).map((model) => model.id),
    )
    expect(modelLists).toEqual([
      ["a", "b", "c"],
      ["b", "a", "c"],
      ["b", "a", "c"],
    ])

    const cancelMenu = withModels([ref("prov", "a")])
    cancelMenu.picks.push("Model sets", row, "Models (1)", "prov/a", EXIT, EXIT, EXIT, EXIT, EXIT)
    await runAdaptive(cancelMenu.env)
    expect(cancelMenu.patches).toEqual([])

    const remove = withModels([ref("prov", "a"), ref("prov", "b")])
    remove.confirms.push(true)
    remove.picks.push("Model sets", row, "Models (2)", "prov/a", "Remove", EXIT, EXIT, EXIT)
    await runAdaptive(remove.env)
    expect(remove.patches[0]?.sets?.[0]?.models).toEqual([ref("prov", "b")])
    expect(remove.confirmSpecs[0]?.message).toBe("Remove prov/a from Coding?")

    const removeCancel = withModels([ref("prov", "a")])
    removeCancel.confirms.push(false)
    removeCancel.picks.push(
      "Model sets",
      row,
      "Models (1)",
      "prov/a",
      "Remove",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(removeCancel.env)
    expect(removeCancel.patches).toEqual([])

    const removeFetchFail = withModels([ref("prov", "a")])
    removeFetchFail.confirms.push(true)
    let rejectOnce = false
    const baseSettingsApi = removeFetchFail.env.api.settings
    removeFetchFail.env.api.settings = () => {
      if (rejectOnce) {
        rejectOnce = false
        return Promise.reject(new Error("remove settings down"))
      }
      return baseSettingsApi()
    }
    removeFetchFail.env.view.select = (() => {
      const original = removeFetchFail.env.view.select.bind(removeFetchFail.env.view)
      return async (spec) => {
        if (spec.title === "Model: prov/a" && removeFetchFail.picks[0] === "Remove") {
          rejectOnce = true
        }
        return original(spec)
      }
    })()
    removeFetchFail.picks.push(
      "Model sets",
      row,
      "Models (1)",
      "prov/a",
      "Remove",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(removeFetchFail.env)
    expect(removeFetchFail.confirmSpecs[0]?.message).toBe("Remove prov/a from coding?")
  })

  it("returns saved state when the edited set disappears mid-flow", async () => {
    const host = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("prov", "a")] })],
        defaultSetId: "coding",
      }),
    })
    host.options.onSelect = (spec) => {
      if (spec.title === "Add model") {
        host.settings = baseSettings({ sets: [] })
      }
    }
    host.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose",
      "Models (1)",
      "Add model…",
      EXIT,
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(host.patches).toEqual([])
  })

  it("handles resource-editor refresh failures and missing sets", async () => {
    const settingsFail = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("prov", "a")] })],
        defaultSetId: "coding",
      }),
    })
    let calls = 0
    const base = settingsFail.env.api.settings
    settingsFail.env.api.settings = () => {
      calls++
      return calls >= 5 ? Promise.reject(new Error("resource settings down")) : base()
    }
    settingsFail.picks.push("Model sets", row, "Models (1)", EXIT, EXIT, EXIT)
    await runAdaptive(settingsFail.env)
    expect(settingsFail.toasts).toContainEqual({
      message: "resource settings down",
      variant: "error",
    })

    const statusFail = new Harness({
      settings: baseSettings({
        sets: [modelSet({ id: "coding", label: "Coding", models: [ref("prov", "a")] })],
        defaultSetId: "coding",
      }),
    })
    let statusCalls = 0
    const statusBase = statusFail.env.api.status
    statusFail.env.api.status = () => {
      statusCalls++
      return statusCalls >= 4 ? Promise.reject(new Error("resource status down")) : statusBase()
    }
    statusFail.picks.push("Model sets", row, "Models (1)", EXIT, EXIT, EXIT)
    await runAdaptive(statusFail.env)
    expect(statusFail.toasts).toContainEqual({
      message: "resource status down",
      variant: "error",
    })
  })
})

describe("controller: deleting sets", () => {
  function deleteHost(settings: Settings, options: Partial<HarnessOptions> = {}) {
    return new Harness({ settings, ...options })
  }

  it("deletes the default and promotes the next usable selectable set with warnings", async () => {
    const host = deleteHost(
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [ref("p", "n")] }),
          modelSet({ id: "pin", label: "Pin", agentSelectable: false, models: [ref("p", "x")] }),
        ],
        defaultSetId: "coding",
        pin: { kind: "set", setId: "coding" },
      }),
      {
        status: snapshot({
          sets: [
            setStatus({
              id: "coding",
              label: "Coding",
              isDefault: true,
              resources: [resourceStatus()],
            }),
          ],
          waiting: [{ sessionID: "s1", route: { kind: "set", id: "coding" }, resumeAt: null }],
        }),
      },
    )
    host.confirms.push(true)
    host.picks.push(
      "Model sets",
      "Coding · Default · Agent can choose · Pinned globally",
      "Delete set…",
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    const message = host.confirmSpecs[0]?.message ?? ""
    expect(message).toContain('The default moves to "Other".')
    expect(message).toContain("A pin references it and becomes broken until you change the pin.")
    expect(message).toContain("Parked work stays held and is never rerouted.")
    expect(host.patches[0]?.defaultSetId).toBe("other")
    expect(host.patches[0]?.sets?.map((set) => set.id)).toEqual(["other", "pin"])
  })

  it("deletes the default when no selectable set remains and reports deferral", async () => {
    const host = deleteHost(
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "pin", label: "Pin", agentSelectable: false, models: [ref("p", "x")] }),
        ],
        defaultSetId: "coding",
      }),
    )
    host.confirms.push(true)
    host.picks.push("Model sets", "Coding · Default · Agent can choose", "Delete set…", EXIT, EXIT)
    await runAdaptive(host.env)
    const message = host.confirmSpecs[0]?.message ?? ""
    expect(message).toContain("No agent-selectable set remains, so no default will be set.")
    expect(message).toContain("Adaptive will defer to OpenCode until a usable set exists.")
    expect(host.patches[0]?.defaultSetId).toBeNull()
  })

  it("deletes a non-default set with session pin and held work, and handles cancelled delete", async () => {
    const host = deleteHost(
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [] }),
        ],
        defaultSetId: "coding",
      }),
      {
        sessionID: "s1",
        sessionPin: { kind: "set", setId: "other" },
        status: snapshot({
          sets: [
            setStatus({
              id: "coding",
              label: "Coding",
              isDefault: true,
              resources: [resourceStatus()],
            }),
            setStatus({ id: "other", label: "Other", resources: [] }),
          ],
          held: [{ sessionID: "s1", route: { kind: "set", id: "other" } }],
        }),
      },
    )
    host.confirms.push(true)
    host.picks.push(
      "Model sets",
      "Other · Agent can choose · Pinned for session · No models",
      "Delete set…",
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    const message = host.confirmSpecs[0]?.message ?? ""
    expect(message).toContain("A pin references it and becomes broken until you change the pin.")
    expect(message).toContain("Parked work stays held and is never rerouted.")
    expect(host.patches[0]).toEqual({
      sets: [modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] })],
    })

    const cancelled = deleteHost(
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [] }),
        ],
        defaultSetId: "coding",
      }),
    )
    cancelled.confirms.push(false)
    cancelled.picks.push(
      "Model sets",
      "Other · Agent can choose · No models",
      "Delete set…",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(cancelled.env)
    expect(cancelled.patches).toEqual([])
  })

  it("uses the set id fallback when the session pin read fails during delete", async () => {
    const host = deleteHost(
      baseSettings({
        sets: [
          modelSet({ id: "coding", label: "Coding", models: [ref("p", "m")] }),
          modelSet({ id: "other", label: "Other", models: [] }),
        ],
        defaultSetId: "coding",
      }),
      {
        sessionID: "s1",
        status: snapshot({
          sets: [
            setStatus({
              id: "coding",
              label: "Coding",
              isDefault: true,
              resources: [resourceStatus()],
            }),
            setStatus({ id: "other", label: "Other", resources: [] }),
          ],
        }),
      },
    )
    host.confirms.push(false)
    host.env.api.sessionPin = () => Promise.reject(new Error("pin down"))
    host.picks.push(
      "Model sets",
      "Other · Agent can choose · No models",
      "Delete set…",
      EXIT,
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(host.alerts).toEqual([])
  })
})

describe("controller: diagnostics and preferences", () => {
  const emptyStatus = () => snapshot()

  it("alerts when no diagnostics are wired and cancels the submenu", async () => {
    const none = new Harness()
    none.picks.push("Diagnostics", EXIT, EXIT)
    await runAdaptive(none.env)
    expect(none.alerts).toEqual([
      { title: "Diagnostics", message: "No diagnostics available on this surface." },
    ])

    const cancel = new Harness({ actions: { tools: () => Promise.resolve() } })
    cancel.picks.push("Diagnostics", EXIT, EXIT)
    await runAdaptive(cancel.env)
    expect(cancel.alerts).toEqual([])
  })

  it("runs health, tools, and doctor rows", async () => {
    const calls: string[] = []
    const host = new Harness({
      status: emptyStatus(),
      actions: {
        resetHealth: () => {
          calls.push("reset")
          return Promise.resolve()
        },
        tools: () => {
          calls.push("tools")
          return Promise.resolve()
        },
        doctor: () => {
          calls.push("doctor")
          return Promise.resolve([{ state: "ok", message: "fine" }])
        },
      },
    })
    host.picks.push(
      "Diagnostics",
      "Tool support",
      "Diagnostics",
      "Doctor",
      "Diagnostics",
      "Health",
      EXIT,
    )
    await runAdaptive(host.env)
    expect(calls).toEqual(["tools", "doctor"])
    expect(host.tables).toEqual([
      { title: "Adaptive doctor", lines: ["All 1 checks OK", "OK fine"] },
    ])
    expect(host.alerts).toEqual([{ title: "Health", message: STATUS_EMPTY_MESSAGE }])
  })

  it("runs preferences-only and defaults-only action rows directly", async () => {
    const calls: string[] = []
    const prefs = new Harness({
      actions: {
        preferences: () => {
          calls.push("preferences")
          return Promise.resolve()
        },
      },
    })
    prefs.picks.push("Diagnostics", "Preferences", EXIT)
    await runAdaptive(prefs.env)

    const defaults = new Harness({
      actions: {
        defaults: () => {
          calls.push("defaults")
          return Promise.resolve()
        },
      },
    })
    defaults.picks.push("Diagnostics", "Preferences", EXIT)
    await runAdaptive(defaults.env)
    expect(calls).toEqual(["preferences", "defaults"])
  })

  it("offers a preferences submenu when both hooks are wired and handles cancel", async () => {
    const calls: string[] = []
    const host = new Harness({
      actions: {
        preferences: () => {
          calls.push("preferences")
          return Promise.resolve()
        },
        defaults: () => {
          calls.push("defaults")
          return Promise.resolve()
        },
      },
    })
    host.picks.push(
      "Diagnostics",
      "Preferences",
      "Preferences",
      "Diagnostics",
      "Preferences",
      "New-session defaults",
      "Diagnostics",
      "Preferences",
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(calls).toEqual(["preferences", "defaults"])
  })

  it("ignores action hooks removed after the diagnostics rows are built", async () => {
    const host = new Harness()
    const actions: AdaptiveActions = {
      resetHealth: () => Promise.resolve(),
      tools: () => Promise.resolve(),
      doctor: () => Promise.resolve([]),
      preferences: () => Promise.resolve(),
    }
    host.actions = actions
    host.env.actions = actions
    const choices = ["Health", "Tool support", "Doctor", "Preferences"]
    let index = 0
    host.options.onSelect = (spec) => {
      if (spec.title !== "Diagnostics" || index >= choices.length) return
      const expected = choices[index] ?? ""
      const next = host.picks[0]
      if (next === expected) {
        index += 1
        if (expected === "Health") Reflect.deleteProperty(host.env.actions ?? {}, "resetHealth")
        if (expected === "Tool support") Reflect.deleteProperty(host.env.actions ?? {}, "tools")
        if (expected === "Doctor") Reflect.deleteProperty(host.env.actions ?? {}, "doctor")
        if (expected === "Preferences")
          Reflect.deleteProperty(host.env.actions ?? {}, "preferences")
      }
    }
    host.picks.push(
      "Diagnostics",
      "Health",
      "Diagnostics",
      "Tool support",
      "Diagnostics",
      "Doctor",
      "Diagnostics",
      "Preferences",
      EXIT,
      EXIT,
    )
    await runAdaptive(host.env)
    expect(host.toasts).not.toContainEqual(expect.objectContaining({ variant: "error" }))
  })
})

describe("controller: receipts view", () => {
  it("pages through receipts, opens a receipt detail, and exits", async () => {
    const many = Array.from({ length: RECEIPTS_PAGE_SIZE + 5 }, (_, index) =>
      receipt({ id: index + 1 }),
    )
    const host = new Harness({ sessionID: "s1", receipts: many })
    host.pagedPicks.push("next", "prev", 2, undefined)
    host.picks.push("Receipts", EXIT)
    await runAdaptive(host.env)
    expect(host.pagedSpecs[0]?.title).toBe(`Receipts (${String(many.length)}, newest first)`)
    expect(host.pagedSpecs[0]?.actions.map((action) => action.value)).toEqual(["next"])
    expect(host.pagedSpecs[1]?.actions.map((action) => action.value)).toEqual(["prev"])
    expect(host.pagedSpecs[2]?.actions.map((action) => action.value)).toEqual(["next"])
    expect(host.alerts[0]?.title).toBe("Receipt #2")
    expect(host.alerts[0]?.message).toContain("id: 2")
  })

  it("handles a single page, cancel, and a receipts fetch failure", async () => {
    const single = new Harness({ receipts: [receipt({ id: 3 })] })
    single.pagedPicks.push(undefined)
    single.picks.push("Receipts", EXIT)
    await runAdaptive(single.env)
    expect(single.pagedSpecs[0]?.actions).toEqual([])

    const failed = new Harness()
    failed.env.api.receipts = () => Promise.reject(new Error("receipts down"))
    failed.picks.push("Receipts", EXIT)
    await runAdaptive(failed.env)
    expect(failed.toasts).toContainEqual({ message: "receipts down", variant: "error" })
  })
})

describe("errorText", () => {
  it("renders Error messages, RPC-like objects, BigInt-safe JSON, and primitives", () => {
    expect(errorText(new Error("boom"))).toBe("boom")
    expect(errorText({ message: "rpc failed" })).toBe("rpc failed")
    expect(errorText({ message: "" })).toBe('{"message":""}')
    expect(errorText({ code: 1, value: 10n })).toBe('{"code":1,"value":"10"}')
    expect(errorText("plain")).toBe("plain")
    expect(errorText(7)).toBe("7")
  })
})
