// covers: ["ADP-033", "ADP-054", "ADP-055", "ADP-066", "ADP-067"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  statusSummary,
  mainMenuOptions,
  modeOptions,
  sessionModeOptions,
  sessionRouteOptions,
  MAIN_MENU_ITEMS,
  modelsSummary,
  tierDescription,
} from "../../src/flow/menu.js"
import { OPERATING_MODES } from "../../src/routing/scheduler/types.js"
import type { OperatingMode } from "../../src/routing/scheduler/types.js"
import type { RouteRef, TierName } from "../../src/routing/tier-policy/types.js"
import type { ModelSet, Settings } from "../../src/state/settings/index.js"
import { SETTINGS_VERSION } from "../../src/state/settings/index.js"
import type { ResourceStatus, StatusSnapshot } from "../../src/status.js"

function emptyStatus(): StatusSnapshot {
  return {
    mode: "observe",
    pin: null,
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
  }
}

function emptySettings(): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    pin: null,
    agentTiers: {},
    inviteDismissed: false,
  }
}

function modelSet(
  id: string,
  label: string,
  resources: readonly { providerID: string; id: string }[] = [],
): ModelSet {
  return { id, label, resources }
}

function statusResource(id: string, windowed = false): ResourceStatus {
  return {
    ref: { providerID: "p", id },
    health: windowed ? "rate_limited" : "healthy",
    breaker: "closed",
    windowed,
    windowUntil: windowed ? 0 : null,
    usedPercent: null,
    resetAt: null,
  }
}

describe("main menu", () => {
  it("pins the menu items and puts status first", () => {
    expect([...MAIN_MENU_ITEMS]).toEqual(["status", "models", "mode", "session", "pin", "receipts"])
    const options = mainMenuOptions(emptySettings(), emptyStatus())
    expect(options.map((o) => o.title)).toEqual([
      "Status",
      "Models",
      "Mode",
      "This session",
      "Pin",
      "Receipts",
    ])
    for (const option of options) {
      expect(typeof option.description).toBe("string")
      expect(option.description?.length ?? 0).toBeGreaterThan(0)
    }
  })

  it("summarizes health counts and windowed pressure from the snapshot", () => {
    expect(statusSummary(undefined)).toBe("how every configured model is doing")
    expect(statusSummary(emptyStatus())).toBe("no models configured yet")
    const busy = statusResource("m", true)
    expect(
      statusSummary({
        ...emptyStatus(),
        tiers: { quick: [busy], standard: [], advanced: [busy] },
      }),
    ).toBe("2 resources · 2 windowed")
    // Manual sets count as configured resources too.
    expect(
      statusSummary({
        ...emptyStatus(),
        tiers: { quick: [busy], standard: [], advanced: [] },
        sets: [{ id: "x", label: "X", resources: [busy], exists: true }],
      }),
    ).toBe("2 resources · 2 windowed")
    // A healthy inventory omits the windowed note entirely.
    const healthy = statusResource("m")
    expect(
      statusSummary({ ...emptyStatus(), tiers: { quick: [healthy], standard: [], advanced: [] } }),
    ).toBe("1 resource")
  })

  it("summarizes the configured model lists", () => {
    expect(modelsSummary(emptySettings())).toBe("quick: 0 · standard: 0 · advanced: 0")
    expect(
      modelsSummary({
        ...emptySettings(),
        tiers: {
          quick: [{ providerID: "p", id: "a" }],
          standard: [],
          advanced: [
            { providerID: "p", id: "b" },
            { providerID: "p", id: "c" },
          ],
        },
      }),
    ).toBe("quick: 1 · standard: 0 · advanced: 2")
    expect(modelsSummary({ ...emptySettings(), sets: [modelSet("x", "X")] })).toBe(
      "quick: 0 · standard: 0 · advanced: 0 · 1 model set",
    )
    expect(
      modelsSummary({ ...emptySettings(), sets: [modelSet("x", "X"), modelSet("y", "Y")] }),
    ).toBe("quick: 0 · standard: 0 · advanced: 0 · 2 model sets")
  })

  it("describes mode and pin from current settings", () => {
    const options = mainMenuOptions(
      { ...emptySettings(), mode: "active", pin: { providerID: "p", id: "m" } },
      emptyStatus(),
    )
    expect(options.find((o) => o.value === "mode")?.description).toBe("currently active")
    expect(options.find((o) => o.value === "pin")?.description).toBe("pinned to p/m")
  })

  it("describes the session entry from the session's pinned route", () => {
    const find = (options: ReturnType<typeof mainMenuOptions>) =>
      options.find((o) => o.value === "session")?.description
    const settings = { ...emptySettings(), sets: [modelSet("opus", "Opus only")] }
    expect(find(mainMenuOptions(settings, emptyStatus()))).toBe(
      "automatic routing or a model set for this session",
    )
    expect(find(mainMenuOptions(settings, emptyStatus(), null))).toBe(
      "automatic — the routing ladder decides",
    )
    expect(find(mainMenuOptions(settings, emptyStatus(), { kind: "tier", tier: "advanced" }))).toBe(
      "always advanced — steers this session",
    )
    expect(find(mainMenuOptions(settings, emptyStatus(), { kind: "set", id: "opus" }))).toBe(
      "always Opus only — steers this session",
    )
    // A deleted set still names the id so the request is not silent.
    expect(find(mainMenuOptions(settings, emptyStatus(), { kind: "set", id: "gone" }))).toBe(
      "always gone (missing) — steers this session",
    )
  })

  it("marks the current operating mode and describes each mode", () => {
    const observe = modeOptions("observe")
    expect(observe.map((o) => o.value)).toEqual([...OPERATING_MODES])
    const current = observe.find((o) => o.value === "observe")
    expect(current?.title).toContain("(current)")
    const active = modeOptions("active").find((o) => o.value === "active")
    expect(active?.title).toContain("(current)")
    expect(modeOptions("off").find((o) => o.value === "observe")?.title).not.toContain("(current)")
  })

  it("is deterministic", () => {
    expect(mainMenuOptions(emptySettings(), emptyStatus())).toEqual(
      mainMenuOptions(emptySettings(), emptyStatus()),
    )
    expect(modeOptions("off")).toEqual(modeOptions("off"))
    expect(
      sessionRouteOptions({ pinned: null, settings: emptySettings(), modelSets: true }),
    ).toEqual(sessionRouteOptions({ pinned: null, settings: emptySettings(), modelSets: true }))
  })

  it("covers every operating mode", () => {
    fc.assert(
      fc.property(fc.constantFrom(...OPERATING_MODES), (mode: OperatingMode) => {
        expect(modeOptions(mode)).toHaveLength(OPERATING_MODES.length)
      }),
      { numRuns: 20 },
    )
  })
})

describe("session mode menu (ADP-054)", () => {
  it("offers Follow global first, then every mode in order", () => {
    const options = sessionModeOptions({ global: "observe", override: null, effective: "observe" })
    expect(options.map((o) => o.value)).toEqual([
      { kind: "global" },
      { kind: "mode", mode: "off" },
      { kind: "mode", mode: "observe" },
      { kind: "mode", mode: "active" },
    ])
    expect(options[0]?.title).toBe("Follow global (observe)")
    expect(options[0]?.description).toBe("clear this session's override")
  })

  it("marks the override distinctly from the current effective mode", () => {
    const find = (options: ReturnType<typeof sessionModeOptions>, mode: OperatingMode) =>
      options.find((o) => o.value.kind === "mode" && o.value.mode === mode)
    const overridden = sessionModeOptions({
      global: "observe",
      override: "active",
      effective: "active",
    })
    expect(find(overridden, "active")?.title).toBe("active (override)")
    expect(find(overridden, "observe")?.title).toBe("observe")
    // With no override, the inherited global mode carries the current marker.
    const inherited = sessionModeOptions({
      global: "observe",
      override: null,
      effective: "observe",
    })
    expect(find(inherited, "observe")?.title).toBe("observe (current)")
    expect(find(inherited, "active")?.title).toBe("active")
  })

  it("describes each mode like the global menu does", () => {
    const options = sessionModeOptions({ global: "off", override: null, effective: "off" })
    const global = modeOptions("off")
    for (const option of options) {
      if (option.value.kind !== "mode") continue
      const modeIndex = OPERATING_MODES.indexOf(option.value.mode)
      expect(option.description).toBe(global[modeIndex]?.description)
    }
  })
})

describe("session route menu (ADP-055, ADP-067)", () => {
  const findRoute = (options: ReturnType<typeof sessionRouteOptions>, route: RouteRef) =>
    options.find(
      (o) => o.value.kind === "route" && JSON.stringify(o.value.route) === JSON.stringify(route),
    )

  it("offers Automatic first, then every tier in order", () => {
    const options = sessionRouteOptions({
      pinned: null,
      settings: emptySettings(),
      modelSets: true,
    })
    expect(options.map((o) => o.value)).toEqual([
      { kind: "ladder" },
      { kind: "route", route: { kind: "tier", tier: "quick" } },
      { kind: "route", route: { kind: "tier", tier: "standard" } },
      { kind: "route", route: { kind: "tier", tier: "advanced" } },
    ])
    expect(options.map((o) => o.title)).toEqual([
      "Automatic (recommended)",
      "Always quick",
      "Always standard",
      "Always advanced",
    ])
    expect(options[0]?.description).toBe("Adaptive picks the capability tier per task")
  })

  it("lists every manual set after the tiers, in display order", () => {
    const settings = {
      ...emptySettings(),
      sets: [
        modelSet("opus", "Opus only", [{ providerID: "p", id: "a" }]),
        modelSet("cheap", "Cheap", []),
      ],
    }
    const options = sessionRouteOptions({ pinned: null, settings, modelSets: true })
    expect(options.map((o) => o.title)).toEqual([
      "Automatic (recommended)",
      "Always quick",
      "Always standard",
      "Always advanced",
      "Opus only",
      "Cheap",
    ])
    expect(findRoute(options, { kind: "set", id: "opus" })?.value).toEqual({
      kind: "route",
      route: { kind: "set", id: "opus" },
    })
    expect(findRoute(options, { kind: "set", id: "opus" })?.description).toBe(
      "your model set · p/a",
    )
    expect(findRoute(options, { kind: "set", id: "cheap" })?.description).toBe(
      "your model set · no models yet",
    )
  })

  it("omits set rows on a tier-only host", () => {
    const settings = {
      ...emptySettings(),
      sets: [modelSet("opus", "Opus only"), modelSet("cheap", "Cheap")],
    }
    const options = sessionRouteOptions({
      pinned: { kind: "set", id: "opus" },
      settings,
      modelSets: false,
    })
    expect(options.map((o) => o.title)).toEqual([
      "Automatic (recommended)",
      "Always quick",
      "Always standard",
      "Always advanced",
    ])
  })

  it("marks the pinned tier without disturbing the other rows", () => {
    const options = sessionRouteOptions({
      pinned: { kind: "tier", tier: "standard" },
      settings: emptySettings(),
      modelSets: true,
    })
    const titles = options.map((o) => o.title)
    expect(titles).toContain("Always standard (pinned)")
    expect(titles).toContain("Always quick")
    expect(titles).toContain("Always advanced")
    // Pin identity is exact: quick is not marked by a standard pin.
    expect(titles).not.toContain("Always quick (pinned)")
  })

  it("keeps a pinned deleted set visible as a missing row", () => {
    const options = sessionRouteOptions({
      pinned: { kind: "set", id: "gone" },
      settings: { ...emptySettings(), sets: [modelSet("opus", "Opus only")] },
      modelSets: true,
    })
    expect(options.map((o) => o.title)).toContain("gone (pinned) (missing)")
    expect(findRoute(options, { kind: "set", id: "gone" })?.description).toBe(
      "this set was deleted — choose another route or Automatic",
    )
  })

  it("marks only the pinned set, and only when kind and id both match", () => {
    const settings = {
      ...emptySettings(),
      sets: [modelSet("opus", "Opus only"), modelSet("cheap", "Cheap")],
    }
    const options = sessionRouteOptions({
      pinned: { kind: "set", id: "opus" },
      settings,
      modelSets: true,
    })
    expect(options.map((o) => o.title)).toContain("Opus only (pinned)")
    expect(options.map((o) => o.title)).toContain("Cheap")
    expect(options.map((o) => o.title)).toContain("Always quick")
  })

  it("describes each tier in plain language", () => {
    const options = sessionRouteOptions({
      pinned: null,
      settings: emptySettings(),
      modelSets: true,
    })
    const tierOption = (tier: TierName) =>
      options.find(
        (o) =>
          o.value.kind === "route" && o.value.route.kind === "tier" && o.value.route.tier === tier,
      )
    expect(tierOption("quick")?.description).toBe(tierDescription("quick"))
    expect(tierOption("quick")?.description).toBe("routine edits, mechanical steps")
    expect(tierOption("standard")?.description).toBe("the default")
    expect(tierOption("advanced")?.description).toBe("multi-step design, broad refactors")
  })
})
