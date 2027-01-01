// covers: ["ADP-057", "ADP-058"]
import { expect, it } from "vitest"
import type { Decision } from "@coool/adaptive-core/routing/scheduler/types"
import { shouldWriteNote, decisionNote, pausedNote } from "../src/ui/notes.js"
import { PI_COPY } from "../src/ui/copy.js"
import { whatHappened } from "@coool/adaptive-core/flow/receipts"

const apply: Decision = {
  kind: "apply",
  model: { providerID: "p", id: "m" },
  reason: "preferred",
  evidence: { skipped: [] },
}
const park: Decision = { kind: "park", reason: "all-blocked" }

it("defaults changes to meaningful transitions, but always explains trouble", () => {
  expect(shouldWriteNote("quiet", park, undefined)).toBe(false)
  expect(shouldWriteNote("all", apply, apply)).toBe(true)
  expect(shouldWriteNote("changes", apply, undefined)).toBe(true)
  expect(shouldWriteNote("changes", apply, apply)).toBe(false)
  expect(shouldWriteNote("changes", park, apply)).toBe(true)
  expect(shouldWriteNote("changes", apply, park)).toBe(true)
  expect(shouldWriteNote("changes", { ...apply, reason: "fallback" }, apply)).toBe(true)
  expect(shouldWriteNote("changes", { ...apply, reason: "probe" }, apply)).toBe(true)
  expect(
    shouldWriteNote("changes", { ...apply, model: { providerID: "p", id: "other" } }, apply),
  ).toBe(true)
  expect(shouldWriteNote("changes", { kind: "observe-only", would: apply }, apply)).toBe(true)
  expect(
    shouldWriteNote(
      "changes",
      { kind: "observe-only", would: apply },
      { kind: "observe-only", would: apply },
    ),
  ).toBe(false)
})

it("formats the finite decision vocabulary without raw errors or evidence prose", () => {
  expect(decisionNote(apply, "standard")).toBe("set standard → p/m")
  expect(decisionNote({ kind: "observe-only", would: apply }, "standard")).toContain(
    "would set standard",
  )
  expect(decisionNote(park, "standard")).toBe("set standard waiting · all models unavailable")
  expect(decisionNote({ ...apply, reason: "fallback" }, "standard")).toBe(
    "set standard → p/m · fallback",
  )
  expect(decisionNote({ ...apply, reason: "probe" }, "standard")).toBe(
    "set standard → p/m · testing recovery",
  )
  for (const reason of [
    "all-blocked",
    "no-candidates",
    "no-compatible-resource",
    "broken-pin",
  ] as const)
    expect(decisionNote({ kind: "park", reason }, "quick")).not.toContain("-pin")
  expect(decisionNote({ kind: "defer", reason: "pin-incompatible" }, "quick")).toBe(
    "Not routing · pin incompatible · /adaptive why",
  )
  expect(decisionNote(apply, "standard", true)).toBe("set standard → p/m · retry")
  expect(decisionNote({ kind: "observe-only", would: apply }, "standard", true)).toBe(
    "Observing · would set standard → p/m · retry",
  )
  expect(pausedNote({ provider: "p", id: "m" })).toBe("Paused · you picked p/m")
})

it("uses Pi copy, including durable park explanations without breaking existing hosts", () => {
  expect(PI_COPY.inviteTitle).toBe("Pi Adaptive")
  expect(PI_COPY.modelSearchPlaceholder).toContain("Pi")
  for (const reason of [
    "routing-defer",
    "adaptive-off",
    "pin-unverifiable",
    "pin-incompatible",
  ] as const)
    expect(PI_COPY.receiptExplanation(reason)).not.toContain("OpenCode")
  for (const reason of [
    "all-blocked",
    "no-candidates",
    "no-compatible-resource",
    "broken-pin",
  ] as const)
    expect(
      whatHappened({ id: 1, at: 0, sessionID: "s", decision: { kind: "park", reason } }, PI_COPY),
    ).toContain("/adaptive")
})
