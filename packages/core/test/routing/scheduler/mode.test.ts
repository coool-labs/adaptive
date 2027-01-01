/**
 * Operating-mode wrapper tests (GOAL operating modes; ADP-038 observe/control
 * identity is property-tested too). The wrapper is route-kind agnostic.
 */
// covers: ["ADP-029", "ADP-038", "ADP-066"]
import { describe, expect, it } from "vitest"
import { forMode } from "../../../src/routing/scheduler/index.js"
import type { Decision } from "../../../src/routing/scheduler/index.js"

const setApply: Decision = {
  kind: "apply",
  model: { providerID: "p", id: "m" },
  route: { kind: "set", id: "review-depth" },
  reason: "preferred",
  evidence: { skipped: [] },
}

describe("forMode", () => {
  it("returns the identical decision object under active", () => {
    expect(forMode(setApply, "active")).toBe(setApply)
  })

  it("wraps the identical decision object under observe", () => {
    const wrapped = forMode(setApply, "observe")
    expect(wrapped).toEqual({ kind: "observe-only", would: setApply })
    expect(wrapped.kind === "observe-only" ? wrapped.would : undefined).toBe(setApply)
  })

  it("wraps a set-routed decision identically (observe/active parity)", () => {
    const wrapped = forMode(setApply, "observe")
    expect(wrapped).toEqual({ kind: "observe-only", would: setApply })
    expect(wrapped.kind === "observe-only" ? wrapped.would : undefined).toBe(setApply)
  })

  it("defers with adaptive-off when off", () => {
    expect(forMode(setApply, "off")).toEqual({ kind: "defer", reason: "adaptive-off" })
  })
})
