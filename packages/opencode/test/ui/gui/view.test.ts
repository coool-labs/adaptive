// covers: ["ADP-034", "ADP-066", "ADP-070", "ADP-073"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"

import type { Receipt } from "@coool/adaptive-core/state/receipts/index"
import type { ResourceStatus, StatusSnapshot } from "../../../src/rpc.js"
import {
  DISCONNECTED_ROW_ID,
  footerChip,
  modeChoices,
  parseModeValue,
  parseSessionMode,
  receiptLines,
  statusRows,
} from "../../../src/ui/gui/view.js"
import { waitingLabel } from "@coool/adaptive-core/flow/waiting"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"

function ref(providerID: string, id: string): ModelRef {
  return { providerID, id }
}

function setResource(
  providerID: string,
  id: string,
  overrides: Partial<ResourceStatus> = {},
): ResourceStatus {
  return {
    ref: ref(providerID, id),
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

function setStatus(
  id: string,
  label: string,
  resources: readonly ResourceStatus[],
  overrides: Partial<StatusSnapshot["sets"][number]> = {},
): StatusSnapshot["sets"][number] {
  return {
    id,
    label,
    description: "",
    exists: true,
    isDefault: false,
    agentSelectable: true,
    resources,
    ...overrides,
  }
}

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: { kind: "off" },
    defaultSetId: null,
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

function receipt(id: number, overrides: Partial<Receipt> = {}): Receipt {
  return {
    id,
    at: 10,
    sessionID: "s1",
    decision: {
      kind: "apply",
      model: ref("prov", "a"),
      reason: "preferred",
      evidence: { skipped: [] },
    },
    ...overrides,
  }
}

describe("statusRows", () => {
  it("shows a single disconnected row for an undefined snapshot", () => {
    expect(statusRows(undefined)).toEqual([
      { id: DISCONNECTED_ROW_ID, label: "Server", value: "disconnected", tone: "warning" },
    ])
  })

  it("renders mode, pin, default set, sets, parked and receipts", () => {
    const rows = statusRows(
      snapshot({
        mode: "active",
        pin: { kind: "model", model: ref("prov", "p") },
        defaultSetId: "standard",
        sets: [
          setStatus("standard", "Standard", [setResource("prov", "a")], {
            isDefault: true,
            agentSelectable: true,
          }),
        ],
        parked: 2,
        waiting: [],
        held: [],
        receipts: 7,
      }),
    )
    expect(rows.map((row) => row.id)).toEqual([
      "mode",
      "pin",
      "default",
      "set-standard",
      "parked",
      "receipts",
    ])
    expect(rows.find((row) => row.id === "mode")?.value).toBe("active")
    expect(rows.find((row) => row.id === "pin")?.value).toBe("Model: prov/p")
    expect(rows.find((row) => row.id === "default")?.value).toBe("Standard")
    expect(rows.find((row) => row.id === "set-standard")?.value).toBe(
      "default · agent can choose · prov/a",
    )
    expect(rows.find((row) => row.id === "parked")?.value).toBe("2")
    expect(rows.find((row) => row.id === "receipts")?.value).toBe("7")
  })

  it("renders set badges, empty and missing sets, and set pin labels", () => {
    const rows = statusRows(
      snapshot({
        pin: { kind: "set", setId: "opus" },
        sets: [
          setStatus("opus", "Opus only", [], { agentSelectable: false }),
          setStatus("standard", "Standard", [setResource("prov", "a")], { isDefault: true }),
          setStatus("gone", "gone", [], { exists: false }),
        ],
      }),
    )
    expect(rows.find((row) => row.id === "pin")?.value).toBe("Model set: Opus only")
    expect(rows.find((row) => row.id === "set-opus")).toEqual({
      id: "set-opus",
      label: "Set Opus only",
      value: "pin only · no models — add models to use this set",
    })
    expect(rows.find((row) => row.id === "set-standard")?.value).toBe(
      "default · agent can choose · prov/a",
    )
    expect(rows.find((row) => row.id === "set-gone")).toEqual({
      id: "set-gone",
      label: "Missing set gone",
      value: "missing — a pin or parked work references it",
    })
  })

  it("explains the default set when none, missing, or empty", () => {
    expect(statusRows(snapshot()).find((row) => row.id === "default")?.value).toBe(
      "none — agent may choose or OpenCode handles routing",
    )
    expect(
      statusRows(snapshot({ defaultSetId: "deleted" })).find((row) => row.id === "default")?.value,
    ).toBe("deleted (missing) — OpenCode handles routing")
    expect(
      statusRows(
        snapshot({
          defaultSetId: "standard",
          sets: [setStatus("standard", "Standard", [], { isDefault: true })],
        }),
      ).find((row) => row.id === "default")?.value,
    ).toBe("Standard (no models) — setup needed")
    // A set pin naming a deleted set still shows the missing marker.
    expect(
      statusRows(snapshot({ pin: { kind: "set", setId: "deleted" } })).find(
        (row) => row.id === "pin",
      )?.value,
    ).toBe("Model set: deleted (missing)")
  })

  it("keeps the health tag on set resources and lists multiple resources", () => {
    const rows = statusRows(
      snapshot({
        sets: [
          setStatus("standard", "Standard", [
            setResource("prov", "a", { health: "rate_limited", windowed: true }),
            setResource("prov", "b", { breaker: "open" }),
          ]),
        ],
      }),
    )
    expect(rows.find((row) => row.id === "set-standard")?.value).toBe(
      "agent can choose · prov/a [rate_limited, windowed], prov/b [breaker-open]",
    )
  })

  it("shows pin off when unset and an exact model pin label", () => {
    expect(statusRows(snapshot()).find((row) => row.id === "pin")?.value).toBe("Off")
    const pinned = statusRows(
      snapshot({ pin: { kind: "model", model: { providerID: "prov", id: "a", variant: "high" } } }),
    )
    expect(pinned.find((row) => row.id === "pin")?.value).toBe("Model: prov/a@high")
  })
})

describe("modeChoices", () => {
  it("lists every mode and marks the current one", () => {
    expect(modeChoices("observe")).toEqual([
      { value: "off", title: "off" },
      { value: "observe", title: "observe (current)" },
      { value: "active", title: "active" },
    ])
  })
})

describe("parseModeValue", () => {
  it("accepts known modes and rejects unknown values", () => {
    expect(parseModeValue("active")).toBe("active")
    expect(parseModeValue("bogus")).toBeUndefined()
  })
})

describe("receiptLines", () => {
  it("renders each receipt through the shared decision vocabulary", () => {
    const lines = receiptLines([
      receipt(1),
      receipt(2, { decision: { kind: "defer", reason: "routing-defer" } }),
    ])
    expect(lines).toEqual([
      "#1 apply prov/a (preferred) — pending",
      "#2 defer: routing-defer — pending",
    ])
  })
})

describe("properties", () => {
  it("statusRows is total and deterministic over arbitrary snapshots", () => {
    const modeArb = fc.constantFrom(...(["off", "observe", "active"] as const))
    const refArb = fc.record({
      providerID: fc.string({ minLength: 1 }),
      id: fc.string({ minLength: 1 }),
    })
    const resourceArb = fc.record({
      ref: refArb,
      health: fc.constantFrom("healthy", "degraded", "unavailable"),
      breaker: fc.constantFrom("closed", "open", "half_open"),
      windowed: fc.boolean(),
      windowUntil: fc.option(fc.nat(1_000_000), { nil: null }),
      usedPercent: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
      resetAt: fc.option(fc.nat(1_000_000), { nil: null }),
    })
    const setArb = fc.record({
      id: fc.string({ minLength: 1 }),
      label: fc.string({ minLength: 1 }),
      description: fc.constant(""),
      resources: fc.array(resourceArb, { maxLength: 3 }),
      exists: fc.boolean(),
      isDefault: fc.boolean(),
      agentSelectable: fc.boolean(),
    })
    const pinArb = fc.oneof(
      fc.constant({ kind: "off" as const }),
      fc.record({ kind: fc.constant("model" as const), model: refArb }),
      fc.record({ kind: fc.constant("set" as const), setId: fc.string({ minLength: 1 }) }),
    )
    const snapArb = fc.record({
      mode: modeArb,
      pin: pinArb,
      defaultSetId: fc.option(fc.string({ minLength: 1 }), { nil: null }),
      sets: fc.array(setArb, { maxLength: 2 }),
      parked: fc.nat(),
      waiting: fc.constant([]),
      held: fc.constant([]),
      receipts: fc.nat(),
    })
    fc.assert(
      fc.property(fc.option(snapArb, { nil: undefined }), (value) => {
        const first = statusRows(value)
        const second = statusRows(value)
        expect(first).toEqual(second)
        if (value === undefined) {
          expect(first).toHaveLength(1)
        } else {
          expect(first.length).toBeGreaterThanOrEqual(5)
          expect(first.every((row) => row.label.length > 0 && row.value.length > 0)).toBe(true)
        }
      }),
      { numRuns: 200 },
    )
  })

  it("modeChoices always marks exactly one current entry", () => {
    fc.assert(
      fc.property(fc.constantFrom(...(["off", "observe", "active"] as const)), (current) => {
        const marked = modeChoices(current).filter((choice) => choice.title.includes("(current)"))
        expect(marked).toHaveLength(1)
        expect(marked[0]?.value).toBe(current)
      }),
      { numRuns: 20 },
    )
  })
})

describe("footerChip", () => {
  const now = 1_000_000

  it("prefers a waiting wait over the mode and handles null/absent waits", () => {
    const resumeAt = now + 3_600_000
    expect(
      footerChip({
        mode: "active",
        override: "off",
        resumeAt,
        configured: true,
        now,
      }),
    ).toEqual({ text: `Adaptive · ${waitingLabel(resumeAt, now)}`, tone: "warning" })
    expect(
      footerChip({ mode: "active", override: null, resumeAt: null, configured: true, now }),
    ).toEqual({ text: "Adaptive · active", tone: "success" })
    expect(
      footerChip({
        mode: "active",
        override: undefined,
        resumeAt: undefined,
        configured: true,
        now,
      }),
    ).toEqual({ text: "Adaptive · active", tone: "success" })
  })

  it("maps every mode, respects overrides, setup hint and missing status", () => {
    expect(
      footerChip({ mode: "observe", override: null, resumeAt: null, configured: true, now }),
    ).toEqual({ text: "Adaptive · observe" })
    expect(
      footerChip({ mode: "off", override: null, resumeAt: null, configured: true, now }),
    ).toEqual({ text: "Adaptive · off", tone: "danger" })
    expect(
      footerChip({ mode: "active", override: "off", resumeAt: null, configured: true, now }),
    ).toEqual({ text: "Adaptive · off", tone: "danger" })
    expect(
      footerChip({ mode: "active", override: null, resumeAt: null, configured: false, now }),
    ).toEqual({ text: "Adaptive · run /adaptive to set up", tone: "warning" })
    expect(
      footerChip({ mode: null, override: null, resumeAt: null, configured: true, now }),
    ).toBeNull()
  })
})

describe("parseSessionMode", () => {
  it("accepts valid modes and treats absent or bogus replies as following global", () => {
    expect(parseSessionMode("active")).toBe("active")
    expect(parseSessionMode("off")).toBe("off")
    expect(parseSessionMode("bogus")).toBeNull()
    expect(parseSessionMode(null)).toBeNull()
    expect(parseSessionMode(42)).toBeNull()
  })
})
