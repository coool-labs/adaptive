// covers: ["ADP-033", "ADP-054", "ADP-055", "ADP-069", "ADP-070", "ADP-071", "ADP-073"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  MAIN_MENU_ITEMS,
  attentionOptions,
  brokenPin,
  defaultLabel,
  describePin,
  describeSessionPin,
  effectivePin,
  findSet,
  modeDescription,
  modeOptions,
  modeTargetOptions,
  pinPickerOptions,
  pinScreenOptions,
  rootMenuOptions,
  sessionModeOptions,
  setPickerOptions,
  setsSummary,
  setupAttention,
  statusSummary,
} from "../../src/flow/menu.js"
import { OPERATING_MODES } from "../../src/routing/scheduler/types.js"
import type { OperatingMode } from "../../src/routing/scheduler/types.js"
import type { Pin } from "../../src/routing/set-policy/types.js"
import type { ModelSet, Settings } from "../../src/state/settings/index.js"
import { SETTINGS_VERSION, STARTER_SETS } from "../../src/state/settings/index.js"
import type { StatusSnapshot } from "../../src/status.js"

const OFF: Pin = { kind: "off" }
const SET_PIN = (setId: string): Pin => ({ kind: "set", setId })
const MODEL_PIN: Pin = { kind: "model", model: { providerID: "p", id: "m" } }

const ref = (providerID: string, id: string, variant?: string) =>
  variant === undefined ? { providerID, id } : { providerID, id, variant }

function modelSet(overrides: Partial<ModelSet> = {}): ModelSet {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    models: [ref("p", "m")],
    agentSelectable: true,
    ...overrides,
  }
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    sets: STARTER_SETS,
    retiredSetIds: [],
    defaultSetId: "standard",
    pin: OFF,
    inviteDismissed: true,
    ...overrides,
  }
}

function status(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: OFF,
    defaultSetId: "standard",
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

describe("menu vocabulary helpers", () => {
  it("pins the main menu items", () => {
    expect([...MAIN_MENU_ITEMS]).toEqual([
      "pin",
      "models",
      "mode",
      "status",
      "receipts",
      "diagnostics",
    ])
  })

  it("findSet resolves existing sets only", () => {
    const s = settings({ sets: [modelSet()] })
    expect(findSet(s, "coding")?.label).toBe("Coding")
    expect(findSet(s, "gone")).toBeUndefined()
  })

  it("brokenPin reports missing/empty set pins and ignores other pins", () => {
    const s = settings({
      sets: [modelSet(), modelSet({ id: "empty", label: "Empty", models: [] })],
    })
    expect(brokenPin("global", OFF, s)).toBeUndefined()
    expect(brokenPin("global", MODEL_PIN, s)).toBeUndefined()
    expect(brokenPin("global", SET_PIN("coding"), s)).toBeUndefined()
    expect(brokenPin("global", SET_PIN("gone"), s)).toEqual({
      scope: "global",
      setId: "gone",
      reason: "missing",
    })
    expect(brokenPin("session", SET_PIN("empty"), s)).toEqual({
      scope: "session",
      setId: "empty",
      reason: "empty",
    })
  })

  it("effectivePin returns global when non-off, else session", () => {
    expect(effectivePin(MODEL_PIN, SET_PIN("coding"))).toEqual(MODEL_PIN)
    expect(effectivePin(OFF, SET_PIN("coding"))).toEqual(SET_PIN("coding"))
  })

  it("defaultLabel resolves null, missing, and existing defaults", () => {
    expect(defaultLabel(settings({ defaultSetId: null }))).toBe("none")
    expect(defaultLabel(settings({ defaultSetId: "gone" }))).toBe("gone (missing)")
    expect(defaultLabel(settings())).toBe("Standard")
  })

  it("describePin covers off, model, and set pins", () => {
    const s = settings({
      sets: [
        modelSet({ id: "coding", label: "Coding" }),
        modelSet({ id: "empty", label: "Empty", models: [] }),
      ],
      defaultSetId: "coding",
    })
    expect(describePin(OFF, s)).toBe("Off — agent chooses · default: Coding")
    expect(describePin(MODEL_PIN, s)).toBe("Model: p/m")
    expect(describePin(SET_PIN("coding"), s)).toBe("Model set: Coding")
    expect(describePin(SET_PIN("empty"), s)).toBe("Model set: Empty (no models)")
    expect(describePin(SET_PIN("gone"), s)).toBe("Model set: gone (missing)")
  })

  it("describeSessionPin notes a global override", () => {
    const s = settings({ sets: [modelSet({ id: "coding", label: "Coding" })] })
    expect(describeSessionPin(MODEL_PIN, SET_PIN("coding"), s)).toBe(
      "Overridden by global pin (Model: p/m)",
    )
    expect(describeSessionPin(OFF, SET_PIN("coding"), s)).toBe("Model set: Coding")
  })

  it("setsSummary counts sets and names the default", () => {
    expect(setsSummary(settings({ sets: [modelSet()], defaultSetId: null }))).toBe(
      "1 set · default: none",
    )
    expect(setsSummary(settings())).toBe("3 sets · default: Standard")
  })
})

describe("setupAttention", () => {
  const attention = (s: Settings) => setupAttention(s)?.description

  it("covers no sets, empty default, ready default, and no default variants", () => {
    expect(attention(settings({ sets: [] }))).toBe(
      "No model sets — Adaptive is using OpenCode's model.",
    )
    expect(
      attention(
        settings({
          sets: [modelSet({ id: "standard", label: "Standard", models: [] })],
          defaultSetId: "standard",
        }),
      ),
    ).toBe("Setup needed — add a model to Standard.")
    expect(attention(settings())).toBe("Setup needed — add a model to Standard.")
    expect(
      attention(
        settings({
          sets: [modelSet({ id: "standard", label: "Standard", models: [ref("p", "m")] })],
          defaultSetId: "standard",
        }),
      ),
    ).toBeUndefined()
    // Deleted/default-missing selectable usable set
    expect(
      attention(
        settings({
          sets: [
            modelSet({ id: "empty", label: "Empty", models: [] }),
            modelSet({ id: "coding", label: "Coding" }),
          ],
          defaultSetId: "gone",
        }),
      ),
    ).toBe("No default set — agent may choose one, or set a default.")
    // Pin-only usable set only
    expect(
      attention(
        settings({
          sets: [
            modelSet({ id: "pin", label: "Pin", agentSelectable: false }),
            modelSet({ id: "empty", label: "Empty", models: [] }),
          ],
          defaultSetId: null,
        }),
      ),
    ).toBe("No set the agent can choose — pin a set to use Adaptive.")
    // Nothing usable at all
    expect(
      attention(
        settings({
          sets: [modelSet({ id: "empty", label: "Empty", models: [] })],
          defaultSetId: null,
        }),
      ),
    ).toBe("Setup needed — add a model to a set the agent can choose.")
  })
})

describe("statusSummary", () => {
  it("is mode-aware, pin-aware, and never claims ready without a usable route", () => {
    expect(statusSummary(undefined, settings({ mode: "off" }), OFF)).toBe(
      "Adaptive is off — OpenCode handles routing",
    )
    expect(statusSummary(undefined, settings({ mode: "observe" }), MODEL_PIN)).toBe(
      "Observing · pinned to p/m",
    )
    expect(statusSummary(undefined, settings({ mode: "active" }), SET_PIN("standard"))).toBe(
      'Active · pinned set "Standard" has no models — waiting',
    )
    const usable = [modelSet({ id: "standard", label: "Standard", models: [ref("p", "m")] })]
    expect(
      statusSummary(undefined, settings({ sets: usable, mode: "active" }), SET_PIN("standard")),
    ).toBe("Active · pinned set Standard")
    expect(statusSummary(undefined, settings({ sets: usable }), SET_PIN("gone"))).toBe(
      'Observing · pinned set "gone" is missing — waiting',
    )
    expect(statusSummary(undefined, settings({ sets: usable, defaultSetId: null }), OFF)).toBe(
      "Observing · no default set — defers to OpenCode",
    )
    expect(statusSummary(undefined, settings({ sets: usable, defaultSetId: "gone" }), OFF)).toBe(
      "Observing · default set missing — defers to OpenCode",
    )
    expect(statusSummary(undefined, settings({ sets: usable }), OFF)).toBe(
      "Observing · default set Standard",
    )
    expect(statusSummary(status(), settings({ sets: usable }), OFF)).toBe(
      "Observing · default set Standard",
    )
  })
})

describe("attentionOptions", () => {
  const usable = [modelSet({ id: "standard", label: "Standard", models: [ref("p", "m")] })]
  const base = {
    settings: settings({ sets: usable }),
    status: status(),
    globalPin: OFF,
    sessionPin: OFF,
    hasSession: true,
  }

  it("is empty when setup is complete", () => {
    expect(attentionOptions(base)).toEqual([])
  })

  it("flags a broken global pin before a broken session pin", () => {
    const options = attentionOptions({
      ...base,
      globalPin: SET_PIN("gone"),
      sessionPin: SET_PIN("empty"),
    })
    expect(options[0]).toEqual({
      title: "Fix global pin",
      value: "attention:pin",
      description: 'Pinned model set "gone" no longer exists',
    })
    const session = attentionOptions({
      ...base,
      sessionPin: SET_PIN("empty"),
      settings: settings({
        sets: [...usable, modelSet({ id: "empty", label: "Empty", models: [] })],
      }),
    })
    expect(session[0]).toEqual({
      title: "Fix session pin",
      value: "attention:pin",
      description: 'Pinned model set "empty" has no models',
    })
    // Home ignores the session pin
    expect(attentionOptions({ ...base, sessionPin: SET_PIN("gone"), hasSession: false })).toEqual(
      [],
    )
  })

  it("includes parked work when present and setup attention with status undefined", () => {
    const options = attentionOptions({
      ...base,
      status: status({ parked: 2 }),
      settings: settings({ sets: usable, defaultSetId: null }),
    })
    expect(options.map((option) => option.value)).toEqual(["attention:parked", "attention:setup"])
    expect(options[0]?.title).toBe("Parked work (2)")
    expect(attentionOptions({ ...base, status: undefined })).toEqual([])
  })
})

describe("rootMenuOptions", () => {
  it("shows the home root and hides attention rows when Off", () => {
    const options = rootMenuOptions({
      settings: settings({ mode: "off", defaultSetId: null }),
      status: status({ parked: 1 }),
      globalPin: OFF,
      sessionPin: OFF,
      override: null,
      hasSession: false,
    })
    expect(options.map((option) => option.title)).toEqual([
      "Global pin",
      "Model sets",
      "Mode",
      "Status",
      "Receipts",
      "Diagnostics",
    ])
    expect(options[0]?.description).toBe("Off — agent chooses · default: none")
    expect(options[2]?.description).toBe("Global default for sessions without an override (off)")
  })

  it("shows the session root with Pin, effective status pin, and override mode copy", () => {
    const options = rootMenuOptions({
      settings: settings({ mode: "observe", defaultSetId: null }),
      status: status({ parked: 1 }),
      globalPin: OFF,
      sessionPin: MODEL_PIN,
      override: null,
      hasSession: true,
    })
    expect(options.map((option) => option.value)).toEqual([
      "attention:parked",
      "attention:setup",
      "pin",
      "models",
      "mode",
      "status",
      "receipts",
      "diagnostics",
    ])
    expect(options.find((option) => option.value === "pin")?.title).toBe("Pin")
    expect(options.find((option) => option.value === "mode")?.description).toBe(
      "Follows global (observe)",
    )
    expect(options.find((option) => option.value === "status")?.description).toContain(
      "pinned to p/m",
    )
    const overridden = rootMenuOptions({
      settings: settings({ mode: "observe" }),
      status: undefined,
      globalPin: MODEL_PIN,
      sessionPin: OFF,
      override: "active",
      hasSession: true,
    })
    expect(overridden.find((option) => option.value === "mode")?.description).toBe(
      "active · this session",
    )
    expect(overridden.find((option) => option.value === "pin")?.description).toBe(
      "Overridden by global pin (Model: p/m)",
    )
  })

  it("uses the global pin when there is no session", () => {
    const options = rootMenuOptions({
      settings: settings(),
      status: status(),
      globalPin: SET_PIN("gone"),
      sessionPin: OFF,
      override: null,
      hasSession: false,
    })
    expect(options.find((option) => option.value === "status")?.description).toContain(
      'pinned set "gone" is missing',
    )
  })
})

describe("pinScreenOptions", () => {
  it("lists global pin always and session pin only in a session", () => {
    const s = settings()
    const home = pinScreenOptions({
      settings: s,
      globalPin: OFF,
      sessionPin: OFF,
      hasSession: false,
    })
    expect(home.map((option) => option.value)).toEqual(["global"])
    const session = pinScreenOptions({
      settings: s,
      globalPin: MODEL_PIN,
      sessionPin: SET_PIN("standard"),
      hasSession: true,
    })
    expect(session.map((option) => option.value)).toEqual(["global", "session"])
    expect(session[1]?.description).toBe("Overridden by global pin (Model: p/m)")
  })
})

describe("pinPickerOptions", () => {
  it("offers the tri-state picker and marks the current off choice", () => {
    const usable = settings({
      sets: [modelSet({ id: "standard", label: "Standard", models: [ref("p", "m")] })],
    })
    const options = pinPickerOptions({ settings: usable, current: OFF, scope: "global" })
    expect(options.map((option) => option.value)).toEqual(["off", "model", "set"])
    expect(options[0]?.title).toBe("Off — let the agent choose (current)")
    expect(options[0]?.description).toBe("default: Standard")
    const emptyDefault = pinPickerOptions({
      settings: settings(),
      current: OFF,
      scope: "global",
    })
    expect(emptyDefault[0]?.description).toBe("default: Standard · no models")
    const notCurrent = pinPickerOptions({
      settings: settings(),
      current: MODEL_PIN,
      scope: "session",
    })
    expect(notCurrent[0]?.title).toBe("Off — let the agent choose")
    expect(notCurrent[2]?.description).toContain("this session")
  })

  it("reports broken set pins as a repair row", () => {
    const missing = pinPickerOptions({
      settings: settings(),
      current: SET_PIN("gone"),
      scope: "global",
    })
    expect(missing[0]).toEqual({
      title: 'Pinned set "gone" no longer exists',
      value: "repair",
      description: "Choose another pin or turn the pin off",
    })
    const empty = pinPickerOptions({
      settings: settings({
        sets: [modelSet({ id: "empty", label: "Empty", models: [] })],
      }),
      current: SET_PIN("empty"),
      scope: "global",
    })
    expect(empty[0]?.title).toBe('Pinned set "Empty" has no models')
  })

  it("describes the default set even when null, missing, or empty", () => {
    const off = (s: Settings) =>
      pinPickerOptions({ settings: s, current: OFF, scope: "global" })[0]?.description
    expect(off(settings({ defaultSetId: null }))).toBe("no default set")
    expect(off(settings({ defaultSetId: "gone" }))).toBe("no default set")
    const empty = settings({
      sets: [modelSet({ id: "empty", label: "Empty", models: [] })],
      defaultSetId: "empty",
    })
    expect(off(empty)).toBe("default: Empty · no models")
  })
})

describe("setPickerOptions", () => {
  it("lists usable sets only, including Pin-only sets, with badges and counts", () => {
    const s = settings({
      sets: [
        modelSet({ id: "standard", label: "Standard", description: "Default work" }),
        modelSet({ id: "empty", label: "Empty", models: [] }),
        modelSet({
          id: "solo",
          label: "Solo",
          description: "",
          models: [ref("p", "a"), ref("p", "b")],
          agentSelectable: false,
        }),
      ],
      defaultSetId: "standard",
    })
    const options = setPickerOptions(s)
    expect(options.map((option) => option.value)).toEqual([
      { kind: "set", id: "standard" },
      { kind: "set", id: "solo" },
      { kind: "new-set" },
    ])
    expect(options[0]).toEqual({
      title: "Standard · Default · Agent can choose",
      value: { kind: "set", id: "standard" },
      description: "1 model · Default work",
    })
    expect(options[1]).toEqual({
      title: "Solo · Pin only",
      value: { kind: "set", id: "solo" },
      description: "2 models",
    })
    expect(options[2]?.description).toBe("Create a set and pin it after adding its first model")
  })
})

describe("mode menus", () => {
  it("marks the current mode and describes every mode for both scopes", () => {
    const observe = modeOptions("observe")
    expect(observe.map((o) => o.value)).toEqual([...OPERATING_MODES])
    expect(observe.find((o) => o.value === "observe")?.title).toBe("observe (current)")
    expect(observe.find((o) => o.value === "active")?.title).toBe("active")
    for (const mode of OPERATING_MODES) {
      expect(modeOptions(mode).find((o) => o.value === mode)?.title).toContain("(current)")
      expect(modeDescription(mode, "global")).toContain("default for sessions without an override")
      expect(modeDescription(mode, "session")).not.toContain("default for sessions")
    }
    expect(modeDescription("off")).toContain("does nothing")
    expect(modeDescription("observe")).toContain("Record decisions")
    expect(modeDescription("active")).toContain("Apply routing")
  })

  it("modeTargetOptions describes session vs global targets", () => {
    expect(modeTargetOptions({ global: "observe", override: null }).map((o) => o.title)).toEqual([
      "This session",
      "Global",
    ])
    expect(modeTargetOptions({ global: "observe", override: null })[0]?.description).toBe(
      "Follows global (observe)",
    )
    expect(modeTargetOptions({ global: "observe", override: "active" })[0]?.description).toBe(
      "active · this session",
    )
  })

  it("sessionModeOptions offers Follow global first, then every mode with markers", () => {
    const options = sessionModeOptions({ global: "observe", override: null, effective: "observe" })
    expect(options.map((o) => o.value)).toEqual([
      { kind: "global" },
      { kind: "mode", mode: "off" },
      { kind: "mode", mode: "observe" },
      { kind: "mode", mode: "active" },
    ])
    expect(options[0]?.title).toBe("Use global (observe) (current)")
    expect(options[0]?.description).toBe("Clear this session's override")
    expect(options[2]?.title).toBe("observe (current)")
    const overridden = sessionModeOptions({
      global: "observe",
      override: "active",
      effective: "active",
    })
    expect(overridden[0]?.title).toBe("Use global (observe)")
    expect(
      overridden.find((o) => o.value.kind === "mode" && o.value.mode === "active")?.title,
    ).toBe("active (override)")
    expect(
      overridden.find((o) => o.value.kind === "mode" && o.value.mode === "observe")?.title,
    ).toBe("observe")
  })

  it("properties: mode menus are deterministic", () => {
    fc.assert(
      fc.property(fc.constantFrom(...OPERATING_MODES), (mode: OperatingMode) => {
        expect(modeOptions(mode)).toEqual(modeOptions(mode))
        expect(modeOptions(mode)).toHaveLength(OPERATING_MODES.length)
      }),
      { numRuns: 20 },
    )
  })
})
