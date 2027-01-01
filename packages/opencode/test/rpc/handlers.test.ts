// covers: ["ADP-028", "ADP-036", "ADP-051", "ADP-054", "ADP-055", "ADP-066", "ADP-067", "ADP-069", "ADP-073"]
import { afterEach, describe, expect, it, vi } from "vitest"
import { adaptiveRpcHandlers, type AdaptiveRpcSource } from "../../src/rpc/handlers.js"
import type { PatchResult, SettingsPatch } from "@coool/adaptive-core/state/settings/types"
import type { Settings } from "@coool/adaptive-core/state/settings/index"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import { LOG_ERROR_LENGTH } from "@coool/adaptive-core/log"

function source(overrides: Partial<AdaptiveRpcSource> = {}): AdaptiveRpcSource {
  return {
    resetHealth: () => Promise.resolve(),
    resumeParked: () => Promise.resolve("not-parked"),
    cancelParked: () => Promise.resolve("not-parked"),
    doctor: () => Promise.resolve([]),
    settings: () => Promise.resolve(defaultSettings()),
    updateSettings: (patch: SettingsPatch) =>
      Promise.resolve({
        ok: true,
        settings: {
          ...defaultSettings(),
          mode: (patch as { mode?: Settings["mode"] }).mode ?? defaultSettings().mode,
        },
      }),
    status: () =>
      Promise.resolve({
        mode: "observe",
        pin: { kind: "off" },
        defaultSetId: null,
        sets: [],
        parked: 0,
        waiting: [],
        held: [],
        receipts: 0,
      }),
    receipts: () => Promise.resolve([]),
    models: () => Promise.resolve([]),
    getSessionMode: () => Promise.resolve(null),
    setSessionMode: () => Promise.resolve(),
    getSessionPin: () => Promise.resolve({ kind: "off" }),
    setSessionPin: () => Promise.resolve(),
    ...overrides,
  }
}

/**
 * A handler call context whose error factory returns the plain {type,message}
 * shape. The cast stands in for the branded HandlerError: the brand symbol is
 * not exported by @opencode/schema, so a test cannot construct the real one.
 */
type Handlers = ReturnType<typeof adaptiveRpcHandlers>
type SettingsGetContext = Parameters<Handlers["settings.get"]>[1]
function callContext(): SettingsGetContext {
  const error = ((type: string, message: string) => ({
    type,
    message,
  })) as unknown as SettingsGetContext["error"]
  return { error }
}

function receipt(): Receipt {
  return {
    id: 1,
    at: 100,
    sessionID: "s1",
    decision: { kind: "defer", reason: "routing-defer" },
  }
}

const LIVE_SETS = [
  {
    id: "standard",
    label: "Standard",
    description: "Everyday work",
    models: [{ providerID: "prov", id: "a" }],
    agentSelectable: true,
  },
  {
    id: "opus-only",
    label: "Opus only",
    description: "Pin only set",
    models: [],
    agentSelectable: false,
  },
] as const

describe("adaptiveRpcHandlers", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("delegates health, parked controls and diagnostics with their explicit outcomes", async () => {
    const resetHealth = vi.fn(() => Promise.resolve())
    const resumeParked = vi.fn(() => Promise.resolve("waiting" as const))
    const cancelParked = vi.fn(() => Promise.resolve("cancelled" as const))
    const handlers = adaptiveRpcHandlers(source({ resetHealth, resumeParked, cancelParked }))
    const model = { providerID: "p", id: "m", variant: "high" }
    expect(await handlers["health.reset"](model, callContext())).toBeUndefined()
    expect(resetHealth).toHaveBeenCalledWith(model)
    expect(await handlers["parked.resume"]({ sessionID: "s" }, callContext())).toBe("waiting")
    expect(resumeParked).toHaveBeenCalledWith("s")
    expect(await handlers["parked.cancel"]({ sessionID: "s" }, callContext())).toBe("cancelled")
    expect(cancelParked).toHaveBeenCalledWith("s")
    expect(await handlers["doctor.run"](undefined, callContext())).toEqual([])
  })

  it("returns declared operation errors instead of RPC defects", async () => {
    const fail = () => Promise.reject(new Error("failure"))
    const handlers = adaptiveRpcHandlers(
      source({ resetHealth: fail, resumeParked: fail, cancelParked: fail, doctor: fail }),
    )
    expect(await handlers["health.reset"]({ providerID: "p", id: "m" }, callContext())).toEqual({
      type: "internal",
      message: "Health could not be reset. Check Adaptive storage.",
    })
    expect(await handlers["parked.resume"]({ sessionID: "s" }, callContext())).toEqual({
      type: "internal",
      message: "Error: failure",
    })
    expect(await handlers["parked.cancel"]({ sessionID: "s" }, callContext())).toEqual({
      type: "internal",
      message: "Parked work could not be cancelled. Check Adaptive storage.",
    })
    expect(await handlers["doctor.run"](undefined, callContext())).toEqual({
      type: "internal",
      message: "Adaptive doctor could not read the setup.",
    })
  })

  it("settings.get delegates to the source", async () => {
    const spy = vi.fn(() => Promise.resolve(defaultSettings()))
    const handlers = adaptiveRpcHandlers(source({ settings: spy }))
    await expect(handlers["settings.get"](undefined, callContext())).resolves.toEqual(
      defaultSettings(),
    )
    expect(spy).toHaveBeenCalledOnce()
  })

  it("declares a failed read through the context error factory, not a throw", async () => {
    // Regression: reads used to propagate the raw rejection, which the host
    // turns into a server defect with the generic rpc.internal message — the
    // real cause never reached the surface.
    const handlers = adaptiveRpcHandlers(
      source({ settings: () => Promise.reject(new Error("storage unavailable")) }),
    )
    await expect(handlers["settings.get"](undefined, callContext())).resolves.toEqual({
      type: "internal",
      message: "Error: storage unavailable",
    })
  })

  it("status.get and receipts.list delegate to the source", async () => {
    const receipts = [receipt()]
    const status: StatusSnapshot = {
      mode: "active",
      pin: { kind: "off" },
      defaultSetId: null,
      sets: [],
      parked: 1,
      waiting: [],
      held: [],
      receipts: 1,
    }
    const models = [{ providerID: "prov", modelID: "a", name: "Model A", variants: ["high"] }]
    const handlers = adaptiveRpcHandlers(
      source({
        status: () => Promise.resolve(status),
        receipts: () => Promise.resolve(receipts),
        models: () => Promise.resolve(models),
      }),
    )
    await expect(handlers["status.get"](undefined, callContext())).resolves.toBe(status)
    await expect(handlers["receipts.list"](undefined, callContext())).resolves.toBe(receipts)
    await expect(handlers["models.list"](undefined, callContext())).resolves.toEqual(models)
  })

  it("declares a failed read through the context error factory", async () => {
    // Each read surface failing storage resolves the declared internal error
    // instead of throwing into the host (a plain throw becomes a generic
    // rpc.internal defect).
    const handlers = adaptiveRpcHandlers(
      source({
        status: () => Promise.reject(new Error("status unavailable")),
        receipts: () => Promise.reject(new Error("receipts unavailable")),
        models: () => Promise.reject(new Error("models unavailable")),
        getSessionMode: () => Promise.reject(new Error("modes unavailable")),
        getSessionPin: () => Promise.reject(new Error("pins unavailable")),
      }),
    )
    await expect(handlers["status.get"](undefined, callContext())).resolves.toEqual({
      type: "internal",
      message: "Error: status unavailable",
    })
    await expect(handlers["receipts.list"](undefined, callContext())).resolves.toEqual({
      type: "internal",
      message: "Error: receipts unavailable",
    })
    await expect(handlers["models.list"](undefined, callContext())).resolves.toEqual({
      type: "internal",
      message: "Error: models unavailable",
    })
    await expect(
      handlers["session-mode.get"]({ sessionID: "ses_1" }, callContext()),
    ).resolves.toEqual({
      type: "internal",
      message: "Error: modes unavailable",
    })
    await expect(
      handlers["session-pin.get"]({ sessionID: "ses_1" }, callContext()),
    ).resolves.toEqual({
      type: "internal",
      message: "Error: pins unavailable",
    })
  })

  it("bounds every surfaced failure message, so a hostile error body never rides the wire (ADP-051)", async () => {
    const huge = () => Promise.reject(new Error(`${"x".repeat(5000)} sk-LEAKED`))
    const handlers = adaptiveRpcHandlers(
      source({
        settings: huge,
        status: huge,
        receipts: huge,
        models: huge,
        resumeParked: huge,
        getSessionMode: huge,
        getSessionPin: huge,
      }),
    )
    const results = [
      await handlers["settings.get"](undefined, callContext()),
      await handlers["status.get"](undefined, callContext()),
      await handlers["receipts.list"](undefined, callContext()),
      await handlers["models.list"](undefined, callContext()),
      await handlers["parked.resume"]({ sessionID: "s" }, callContext()),
      await handlers["session-mode.get"]({ sessionID: "s" }, callContext()),
      await handlers["session-pin.get"]({ sessionID: "s" }, callContext()),
    ]
    for (const result of results) {
      const message = (result as unknown as { message: string }).message
      expect(message.length).toBeLessThanOrEqual(LOG_ERROR_LENGTH)
      expect(message).not.toContain("sk-LEAKED")
    }
  })

  it("settings.set returns the patch result and emits settings-changed on success", async () => {
    const emit = vi.fn(() => Promise.resolve())
    const result: PatchResult = { ok: true, settings: { ...defaultSettings(), mode: "off" } }
    const handlers = adaptiveRpcHandlers(
      source({ updateSettings: () => Promise.resolve(result) }),
      emit,
    )
    await expect(handlers["settings.set"]({ mode: "off" }, callContext())).resolves.toBe(result)
    expect(emit).toHaveBeenCalledWith("settings-changed", { version: result.settings.version })
  })

  it("does not emit when the patch is invalid", async () => {
    const emit = vi.fn()
    const handlers = adaptiveRpcHandlers(
      source({ updateSettings: () => Promise.resolve({ ok: false, errors: ["invalid mode"] }) }),
      emit,
    )
    await expect(
      handlers["settings.set"]({ mode: "bogus" as "off" }, callContext()),
    ).resolves.toEqual({
      ok: false,
      errors: ["invalid mode"],
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it("degrades an internal failure to an error patch result", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const handlers = adaptiveRpcHandlers(
      source({ updateSettings: () => Promise.reject(new Error("boom")) }),
      undefined,
    )
    await expect(handlers["settings.set"]({}, callContext())).resolves.toEqual({
      ok: false,
      errors: ["internal error"],
    })
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-set")
  })

  it("logs emit failures without losing the patch result", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const result: PatchResult = { ok: true, settings: defaultSettings() }
    const handlers = adaptiveRpcHandlers(
      source({ updateSettings: () => Promise.resolve(result) }),
      () => Promise.reject(new Error("emit boom")),
    )
    await expect(handlers["settings.set"]({}, callContext())).resolves.toBe(result)
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-emit")
  })

  it("succeeds without an emitter (emit is optional)", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionMode: set }))
    await expect(
      handlers["session-mode.set"]({ sessionID: "ses_1", mode: "off" }, callContext()),
    ).resolves.toEqual({
      ok: true,
    })
    expect(set).toHaveBeenCalledOnce()
  })

  it("matches the rpc definition method names (handler-binding contract)", () => {
    const handlers = adaptiveRpcHandlers(source())
    expect(Object.keys(handlers).sort()).toEqual([
      "doctor.run",
      "health.reset",
      "models.list",
      "parked.cancel",
      "parked.resume",
      "receipts.list",
      "session-mode.get",
      "session-mode.set",
      "session-pin.get",
      "session-pin.set",
      "settings.get",
      "settings.set",
      "status.get",
    ])
  })
})

describe("adaptiveRpcHandlers: session-mode (ADP-054)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("session-mode.get delegates to the source", async () => {
    const spy = vi.fn((sessionID: string) =>
      Promise.resolve(sessionID === "ses_1" ? ("active" as const) : null),
    )
    const handlers = adaptiveRpcHandlers(source({ getSessionMode: spy }))
    await expect(
      handlers["session-mode.get"]({ sessionID: "ses_1" }, callContext()),
    ).resolves.toEqual({
      mode: "active",
    })
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0]?.[0]).toBe("ses_1")
  })

  it("session-mode.set persists and emits session-mode-changed on success", async () => {
    const set = vi.fn(() => Promise.resolve())
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionMode: set }), emit)
    await expect(
      handlers["session-mode.set"]({ sessionID: "ses_1", mode: "active" }, callContext()),
    ).resolves.toEqual({
      ok: true,
    })
    expect(set).toHaveBeenCalledWith("ses_1", "active")
    expect(emit).toHaveBeenCalledWith("session-mode-changed", { sessionID: "ses_1" })
  })

  it("clearing the override emits the change event too", async () => {
    const set = vi.fn(() => Promise.resolve())
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionMode: set }), emit)
    await expect(
      handlers["session-mode.set"]({ sessionID: "ses_1", mode: null }, callContext()),
    ).resolves.toEqual({
      ok: true,
    })
    expect(set).toHaveBeenCalledWith("ses_1", null)
    expect(emit).toHaveBeenCalledWith("session-mode-changed", { sessionID: "ses_1" })
  })

  it("rejects an out-of-bounds sessionID without calling the source", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionMode: set }))
    for (const sessionID of ["", "x".repeat(129)]) {
      await expect(
        handlers["session-mode.set"]({ sessionID, mode: "off" }, callContext()),
      ).resolves.toEqual({
        ok: false,
        errors: ["sessionID must be a non-empty string of at most 128 characters"],
      })
    }
    expect(set).not.toHaveBeenCalled()
  })

  it("rejects an unknown mode without calling the source", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionMode: set }))
    await expect(
      handlers["session-mode.set"]({ sessionID: "ses_1", mode: "bogus" as "off" }, callContext()),
    ).resolves.toEqual({
      ok: false,
      errors: ["mode must be one of off, observe, active or null"],
    })
    expect(set).not.toHaveBeenCalled()
  })

  it("does not emit when the write fails internally", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(
      source({ setSessionMode: () => Promise.reject(new Error("storage down")) }),
      emit,
    )
    await expect(
      handlers["session-mode.set"]({ sessionID: "ses_1", mode: "off" }, callContext()),
    ).resolves.toEqual({
      ok: false,
      errors: ["internal error"],
    })
    expect(emit).not.toHaveBeenCalled()
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-set")
  })

  it("logs emit failures without losing the set result", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const handlers = adaptiveRpcHandlers(source({ setSessionMode: () => Promise.resolve() }), () =>
      Promise.reject(new Error("emit boom")),
    )
    await expect(
      handlers["session-mode.set"]({ sessionID: "ses_1", mode: "off" }, callContext()),
    ).resolves.toEqual({
      ok: true,
    })
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-emit")
  })
})

describe("adaptiveRpcHandlers: session-pin (ADP-055/069)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("session-pin.get delegates to the source", async () => {
    const spy = vi.fn((sessionID: string) =>
      Promise.resolve<Pin>(
        sessionID === "ses_1" ? { kind: "set", setId: "opus-only" } : { kind: "off" },
      ),
    )
    const handlers = adaptiveRpcHandlers(source({ getSessionPin: spy }))
    await expect(
      handlers["session-pin.get"]({ sessionID: "ses_1" }, callContext()),
    ).resolves.toEqual({
      pin: { kind: "set", setId: "opus-only" },
    })
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0]?.[0]).toBe("ses_1")
  })

  it("stores a set pin that names a live set and emits session-pin-changed", async () => {
    const set = vi.fn(() => Promise.resolve())
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(
      source({
        settings: () => Promise.resolve({ ...defaultSettings(), sets: LIVE_SETS }),
        setSessionPin: set,
      }),
      emit,
    )
    await expect(
      handlers["session-pin.set"](
        { sessionID: "ses_1", pin: { kind: "set", setId: "standard" } },
        callContext(),
      ),
    ).resolves.toEqual({ ok: true })
    expect(set).toHaveBeenCalledWith("ses_1", { kind: "set", setId: "standard" })
    expect(emit).toHaveBeenCalledWith("session-pin-changed", { sessionID: "ses_1" })
  })

  it("rejects a set pin to an existing empty set and writes nothing", async () => {
    const set = vi.fn(() => Promise.resolve())
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(
      source({
        settings: () => Promise.resolve({ ...defaultSettings(), sets: LIVE_SETS }),
        setSessionPin: set,
      }),
      emit,
    )
    await expect(
      handlers["session-pin.set"](
        { sessionID: "ses_1", pin: { kind: "set", setId: "opus-only" } },
        callContext(),
      ),
    ).resolves.toEqual({
      ok: false,
      errors: ['pin.setId: model set "Opus only" has no models — add a model first'],
    })
    expect(set).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  it("stores an exact model pin and re-normalizes the wire shape", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: set }))
    const pin = { kind: "model" as const, model: { providerID: "prov", id: "a", variant: "high" } }
    await expect(
      handlers["session-pin.set"]({ sessionID: "ses_1", pin }, callContext()),
    ).resolves.toEqual({ ok: true })
    expect(set).toHaveBeenCalledWith("ses_1", pin)
  })

  it("clearing the pin (off) delegates to setSessionPin and emits", async () => {
    const set = vi.fn(() => Promise.resolve())
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: set }), emit)
    await expect(
      handlers["session-pin.set"]({ sessionID: "ses_1", pin: { kind: "off" } }, callContext()),
    ).resolves.toEqual({ ok: true })
    expect(set).toHaveBeenCalledWith("ses_1", { kind: "off" })
    expect(emit).toHaveBeenCalledWith("session-pin-changed", { sessionID: "ses_1" })
  })

  it("rejects an out-of-bounds sessionID without calling the source", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: set }))
    for (const sessionID of ["", "x".repeat(129)]) {
      await expect(
        handlers["session-pin.set"]({ sessionID, pin: { kind: "off" } }, callContext()),
      ).resolves.toEqual({
        ok: false,
        errors: ["sessionID must be a non-empty string of at most 128 characters"],
      })
    }
    expect(set).not.toHaveBeenCalled()
  })

  it("rejects a malformed pin without calling the source", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: set }))
    for (const pin of [
      null,
      "off",
      { kind: "other" },
      { kind: "set", setId: "Not A Slug" },
      { kind: "set", setId: "auto" },
      { kind: "model", model: { providerID: "", id: "a" } },
    ]) {
      await expect(
        handlers["session-pin.set"]({ sessionID: "ses_1", pin: pin as Pin }, callContext()),
      ).resolves.toEqual({
        ok: false,
        errors: ["pin must be off, a model pin, or a set pin"],
      })
    }
    expect(set).not.toHaveBeenCalled()
  })

  it("rejects a set pin that names no live set and writes nothing", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: set }))
    await expect(
      handlers["session-pin.set"](
        { sessionID: "ses_1", pin: { kind: "set", setId: "missing" } },
        callContext(),
      ),
    ).resolves.toEqual({ ok: false, errors: ['pin.setId: no model set "missing"'] })
    expect(set).not.toHaveBeenCalled()
  })

  it("fails open when the live-set check cannot read settings", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(
      source({
        settings: () => Promise.reject(new Error("unreadable")),
        setSessionPin: set,
      }),
    )
    await expect(
      handlers["session-pin.set"](
        { sessionID: "ses_1", pin: { kind: "set", setId: "opus-only" } },
        callContext(),
      ),
    ).resolves.toEqual({ ok: false, errors: ["internal error"] })
    expect(set).not.toHaveBeenCalled()
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-settings")
  })

  it("degrades a failed set to an error result", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const emit = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(
      source({ setSessionPin: () => Promise.reject(new Error("storage down")) }),
      emit,
    )
    await expect(
      handlers["session-pin.set"]({ sessionID: "ses_1", pin: { kind: "off" } }, callContext()),
    ).resolves.toEqual({ ok: false, errors: ["internal error"] })
    expect(emit).not.toHaveBeenCalled()
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-set")
  })

  it("logs emit failures without losing the set result", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: () => Promise.resolve() }), () =>
      Promise.reject(new Error("emit boom")),
    )
    await expect(
      handlers["session-pin.set"]({ sessionID: "ses_1", pin: { kind: "off" } }, callContext()),
    ).resolves.toEqual({ ok: true })
    expect(spy.mock.calls[0]?.[0]).toContain("[coool.adaptive] rpc-emit")
  })

  it("succeeds without an emitter (emit is optional)", async () => {
    const set = vi.fn(() => Promise.resolve())
    const handlers = adaptiveRpcHandlers(source({ setSessionPin: set }))
    await expect(
      handlers["session-pin.set"]({ sessionID: "ses_1", pin: { kind: "off" } }, callContext()),
    ).resolves.toEqual({ ok: true })
    expect(set).toHaveBeenCalledOnce()
  })
})
