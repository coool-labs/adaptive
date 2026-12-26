/**
 * Operating-mode wrapper tests (GOAL operating modes; ADP-038 observe/control
 * identity is property-tested too). The wrapper is route-kind agnostic: a
 * manual set's apply decision wraps exactly like a tier's (ADP-066).
 */
// covers: ["ADP-029", "ADP-038", "ADP-066"]
import { describe, expect, it } from "vitest"
import { forMode } from "../../../src/routing/scheduler/index.js"
import type { Decision } from "../../../src/routing/scheduler/index.js"

const apply: Decision = {
  kind: "apply",
  model: { providerID: "p", id: "m" },
  route: { kind: "tier", tier: "standard" },
  reason: "preferred",
  evidence: { skipped: [] },
}

const setApply: Decision = {
  kind: "apply",
  model: { providerID: "p", id: "m" },
  route: { kind: "set", id: "review-depth" },
  reason: "preferred",
  evidence: { skipped: [] },
}

describe("forMode", () => {
  it("returns the identical decision object under control", () => {
    expect(forMode(apply, "active")).toBe(apply)
  })

  it("wraps the identical decision object under observe", () => {
    const wrapped = forMode(apply, "observe")
    expect(wrapped).toEqual({ kind: "observe-only", would: apply })
    expect(wrapped.kind === "observe-only" ? wrapped.would : undefined).toBe(apply)
  })

  it("wraps a set-routed decision identically (observe/active parity is route-agnostic)", () => {
    expect(forMode(setApply, "active")).toBe(setApply)
    const wrapped = forMode(setApply, "observe")
    expect(wrapped).toEqual({ kind: "observe-only", would: setApply })
    expect(wrapped.kind === "observe-only" ? wrapped.would : undefined).toBe(setApply)
  })

  it("defers with adaptive-off when off", () => {
    expect(forMode(apply, "off")).toEqual({ kind: "defer", reason: "adaptive-off" })
  })
})
