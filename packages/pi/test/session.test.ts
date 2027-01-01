// covers: ["ADP-028", "ADP-029", "ADP-054", "ADP-055", "ADP-057"]
import { expect, it } from "vitest"
import {
  effectiveMode,
  effectiveSessionPin,
  legacyVirtualPin,
  selectedVirtualId,
  SESSION_ENTRY,
  sessionModeOverride,
  sessionPin,
  sessionPinState,
  parseSessionPatch,
} from "../src/session.js"
import type { BranchEntry } from "../src/task.js"

const entry = (data: unknown): BranchEntry => ({ type: "custom", customType: SESSION_ENTRY, data })
const physical = { provider: "p", id: "m" }

it("activates Adaptive selections but never takes a manually chosen model", () => {
  for (const global of ["off", "observe", "active"] as const) {
    expect(effectiveMode({ provider: "adaptive", id: "auto" }, global, [])).toBe("active")
    expect(effectiveMode(physical, global, [])).toBe(global === "off" ? "off" : "observe")
    expect(effectiveMode({ provider: "adaptive", id: "standard" }, global, [])).toBe("active")
  }
  expect(effectiveMode(undefined, "observe", [])).toBe("observe")
  expect(effectiveMode({ provider: "adaptive", id: "unknown" }, "off", [])).toBe("off")
  expect(effectiveMode(physical, "off", [entry({ version: 2, mode: "observe" })])).toBe("observe")
  expect(effectiveMode(physical, "observe", [entry({ version: 2, mode: "off" })])).toBe("off")
  expect(
    sessionModeOverride([
      { type: "custom", customType: "other" },
      entry({ version: 2, mode: "active" }),
      entry({ version: 2, mode: null }),
    ]),
  ).toBeNull()
  expect(sessionModeOverride([entry({ version: 1, mode: "observe", tier: "quick" })])).toBe(
    "observe",
  )
})

it("reads v2 session pins and migrates v1 tier patches to set pins", () => {
  expect(sessionPin([])).toEqual({ kind: "off" })
  expect(sessionPinState([entry({ version: 1, tier: "advanced" })])).toEqual({
    pin: { kind: "set", setId: "advanced" },
    explicit: true,
  })
  // A v1 entry keeps its mode and becomes a v2 set pin patch.
  expect(parseSessionPatch({ version: 1, mode: "observe", tier: "quick" })).toEqual({
    version: 2,
    mode: "observe",
    pin: { kind: "set", setId: "quick" },
  })
  expect(parseSessionPatch({ version: 1, tier: null })).toEqual({
    version: 2,
    pin: { kind: "off" },
  })
  expect(parseSessionPatch({ version: 1, mode: "observe" })).toEqual({
    version: 2,
    mode: "observe",
  })
  expect(parseSessionPatch({ version: 2, mode: null, pin: null })).toEqual({
    version: 2,
    mode: null,
    pin: { kind: "off" },
  })
  expect(
    sessionPin([
      entry({ version: 2, pin: { kind: "set", setId: "quick" } }),
      entry({ version: 2, mode: "active" }),
      entry({ version: 2, pin: { kind: "off" } }),
    ]),
  ).toEqual({ kind: "off" })
  expect(
    sessionPin([
      entry({
        version: 2,
        pin: { kind: "model", model: { providerID: "p", id: "m", variant: "high" } },
      }),
    ]),
  ).toEqual({ kind: "model", model: { providerID: "p", id: "m", variant: "high" } })
})

it("maps old tier virtual selections to migrated set pins compatibly", () => {
  for (const id of ["quick", "standard", "advanced"] as const) {
    expect(legacyVirtualPin({ provider: "adaptive", id })).toEqual({ kind: "set", setId: id })
    expect(selectedVirtualId({ provider: "adaptive", id })).toBe("auto")
    expect(effectiveSessionPin([], { provider: "adaptive", id })).toEqual({
      kind: "set",
      setId: id,
    })
  }
  expect(legacyVirtualPin({ provider: "adaptive", id: "auto" })).toBeUndefined()
  expect(legacyVirtualPin({ provider: "other", id: "quick" })).toBeUndefined()
  expect(legacyVirtualPin(undefined)).toBeUndefined()
  expect(selectedVirtualId({ provider: "adaptive", id: "auto" })).toBe("auto")
  expect(selectedVirtualId({ provider: "adaptive", id: "other" })).toBeUndefined()
  expect(selectedVirtualId(undefined)).toBeUndefined()
  expect(
    effectiveSessionPin([entry({ version: 2, pin: { kind: "off" } })], {
      provider: "adaptive",
      id: "quick",
    }),
  ).toEqual({ kind: "off" })
  expect(
    effectiveSessionPin([entry({ version: 2, pin: { kind: "set", setId: "custom" } })], {
      provider: "adaptive",
      id: "quick",
    }),
  ).toEqual({ kind: "set", setId: "custom" })
})

it("rejects malformed owned session metadata instead of inventing a policy", () => {
  for (const data of [
    null,
    {},
    { version: 3 },
    { version: 2, mode: 1 },
    { version: 2, mode: "sometimes" },
    { version: 2, pin: { kind: "set", setId: "bad id" } },
    { version: 2, pin: "off" },
    { version: 2, pin: null, extra: true },
    { version: 1, tier: "bad" },
    { version: 1, tier: 1 },
    { version: 1, extra: true },
  ])
    expect(() => sessionModeOverride([entry(data)])).toThrow("Adaptive session")
})
