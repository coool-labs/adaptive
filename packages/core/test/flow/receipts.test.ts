// covers: ["ADP-030", "ADP-033", "ADP-069", "ADP-070", "ADP-073"]
import { describe, expect, it } from "vitest"
import {
  outcomeLine,
  receiptDetail as formatReceiptDetail,
  relativeTime,
  receiptLine,
  receiptPage,
  RECEIPTS_PAGE_SIZE,
  summarizeDecision,
  whatHappened as explainReceipt,
} from "../../src/flow/receipts.js"
import type { Decision } from "../../src/routing/scheduler/types.js"
import type { Receipt, ReceiptOutcome } from "../../src/state/receipts/types.js"
import { OPENCODE_COPY } from "../host-copy.js"

const receiptDetail = (value: Receipt, now?: number): string =>
  formatReceiptDetail(value, OPENCODE_COPY, now)
const whatHappened = (value: Receipt): string => explainReceipt(value, OPENCODE_COPY)

function applyDecision(overrides: Partial<Extract<Decision, { kind: "apply" }>> = {}): Decision {
  return {
    kind: "apply",
    model: { providerID: "prov", id: "m1", variant: "high" },
    route: { kind: "set", id: "standard" },
    reason: "preferred",
    evidence: { skipped: [] },
    ...overrides,
  }
}

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: 3,
    at: Date.parse("2026-10-31T00:00:00.000Z"),
    sessionID: "s1",
    decision: applyDecision(),
    ...overrides,
  }
}

describe("summarizeDecision", () => {
  it("renders each decision kind and optional details", () => {
    expect(summarizeDecision(applyDecision())).toBe("apply prov/m1@high [set:standard] (preferred)")
    expect(summarizeDecision(applyDecision({ route: undefined }))).toBe(
      "apply prov/m1@high (preferred)",
    )
    expect(
      summarizeDecision(applyDecision({ route: { kind: "set", id: "opus" }, reason: "fallback" })),
    ).toBe("apply prov/m1@high [set:opus] (fallback)")
    expect(summarizeDecision({ kind: "defer", reason: "routing-defer" })).toBe(
      "defer: routing-defer",
    )
    expect(
      summarizeDecision({ kind: "defer", reason: "routing-defer", detail: "no-default" }),
    ).toBe("defer: routing-defer — no-default")
    expect(summarizeDecision({ kind: "park", reason: "all-blocked" })).toBe("park: all-blocked")
    expect(summarizeDecision({ kind: "park", reason: "all-blocked", detail: "" })).toBe(
      "park: all-blocked — ",
    )
    expect(
      summarizeDecision({
        kind: "escalate",
        target: { providerID: "prov", id: "m2" },
        step: "tier",
        tier: "advanced",
        evidence: [],
        budgetRemaining: 1,
      }),
    ).toBe("escalate tier → prov/m2 [advanced]")
    expect(
      summarizeDecision({
        kind: "observe-only",
        would: { kind: "defer", reason: "routing-defer" },
      }),
    ).toBe("observe: defer: routing-defer")
  })
})

describe("outcomeLine and receiptLine", () => {
  const outcomes: (ReceiptOutcome | undefined)[] = [
    undefined,
    { status: "succeeded" },
    { status: "failed", category: "rate_limited" },
    { status: "interrupted", reason: "user" },
  ]
  const expected = ["pending", "succeeded", "failed (rate_limited)", "interrupted (user)"]

  it("renders pending, succeeded, failed, and interrupted outcomes", () => {
    outcomes.forEach((outcome, i) => {
      expect(outcomeLine(outcome)).toBe(expected[i])
    })
  })

  it("joins id, decision, and outcome", () => {
    expect(receiptLine(receipt())).toBe(
      "#3 apply prov/m1@high [set:standard] (preferred) — pending",
    )
    expect(receiptLine(receipt({ id: 12, outcome: { status: "succeeded" } }))).toBe(
      "#12 apply prov/m1@high [set:standard] (preferred) — succeeded",
    )
  })
})

describe("receiptDetail", () => {
  it("renders every field with dashes for missing optionals", () => {
    const at = Date.parse("2026-10-31T00:00:00.000Z")
    const text = receiptDetail(
      receipt({ outcome: { status: "failed", category: "outage" } }),
      at + 90_000,
    )
    const lines = text.split("\n")
    expect(lines).toEqual([
      "id: 3",
      "when: 1m ago (2026-10-31T00:00:00.000Z)",
      "session: s1",
      "unit: -",
      "route: -",
      "decision: apply prov/m1@high [set:standard] (preferred)",
      "outcome: failed (outage)",
      "",
      expect.stringContaining("What happened: Adaptive chose the first available model"),
    ])
  })

  it("renders unit and set route when present", () => {
    const text = receiptDetail(receipt({ unitID: "s1#1", route: { kind: "set", id: "opus" } }))
    expect(text).toContain("unit: s1#1")
    expect(text).toContain("route: set:opus")
  })

  it("renders a legacy tier route verbatim", () => {
    const text = receiptDetail(receipt({ route: { kind: "tier", tier: "standard" } }))
    expect(text).toContain("route: standard")
  })
})

describe("whatHappened", () => {
  it("uses host-specific defer semantics for host defer reasons", () => {
    const copy = {
      ...OPENCODE_COPY,
      receiptExplanation: () => "The same-tier baseline was retained.",
    }
    for (const reason of [
      "routing-defer",
      "adaptive-off",
      "pin-unverifiable",
      "pin-incompatible",
    ] as const) {
      const value = receipt({ decision: { kind: "defer", reason } })
      expect(explainReceipt(value, copy)).toBe("The same-tier baseline was retained.")
      expect(formatReceiptDetail(value, copy, 0)).toContain("The same-tier baseline was retained.")
    }
  })

  it("explains every new defer reason distinctly", () => {
    expect(whatHappened(receipt({ decision: { kind: "defer", reason: "no-default" } }))).toContain(
      "No default set",
    )
    expect(
      whatHappened(receipt({ decision: { kind: "defer", reason: "default-missing" } })),
    ).toContain("no longer exists")
    expect(
      whatHappened(receipt({ decision: { kind: "defer", reason: "default-empty" } })),
    ).toContain("has no models")
  })

  it("explains every legacy escalation defer reason", () => {
    expect(
      whatHappened(receipt({ decision: { kind: "defer", reason: "escalation-ceiling" } })),
    ).toContain("highest capability tier")
    expect(
      whatHappened(receipt({ decision: { kind: "defer", reason: "escalation-budget-exhausted" } })),
    ).toContain("escalation budget")
    expect(
      whatHappened(receipt({ decision: { kind: "defer", reason: "escalation-not-justified" } })),
    ).toContain("structured capability evidence")
    expect(
      whatHappened(receipt({ decision: { kind: "defer", reason: "escalation-no-candidate" } })),
    ).toContain("No stronger resource")
  })

  it("lets durable-parking hosts explain waits without changing legacy host copy", () => {
    const value = receipt({ decision: { kind: "park", reason: "all-blocked" } })
    expect(
      explainReceipt(value, {
        ...OPENCODE_COPY,
        parkExplanation: (reason) => `Waiting: ${reason}`,
      }),
    ).toBe("Waiting: all-blocked")
    expect(explainReceipt(value, OPENCODE_COPY)).toContain("unavailable")
  })

  it("explains legacy pin-blocked and every new park reason", () => {
    expect(whatHappened(receipt({ decision: { kind: "park", reason: "pin-blocked" } }))).toContain(
      "no fallback is allowed while pinned",
    )
    for (const [reason, expected] of [
      ["broken-pin", "missing or has no models"],
      ["no-candidates", "no models configured for this route"],
      ["no-compatible-resource", "fits this turn's requirements"],
    ] as const) {
      expect(whatHappened(receipt({ decision: { kind: "park", reason } }))).toContain(expected)
    }
  })

  it("explains apply, legacy escalate, and observe-only decisions", () => {
    for (const [reason, expected] of [
      ["pin", "exact model you pinned"],
      ["preferred", "first available model"],
      ["fallback", "moved to the next model"],
      ["probe", "recovery probe"],
      ["draining", "draining capacity"],
    ] as const) {
      expect(whatHappened(receipt({ decision: applyDecision({ reason }) }))).toContain(expected)
    }
    expect(
      whatHappened(
        receipt({
          decision: {
            kind: "escalate",
            target: { providerID: "prov", id: "m2" },
            step: "tier",
            tier: "advanced",
            evidence: [],
            budgetRemaining: 1,
          },
        }),
      ),
    ).toContain("stronger capability")
    expect(
      whatHappened(receipt({ decision: { kind: "observe-only", would: applyDecision() } })),
    ).toContain("observing")
  })
})

describe("relativeTime", () => {
  const now = Date.parse("2026-11-01T12:00:00.000Z")
  it("renders each bucket and clamps clock skew", () => {
    expect(relativeTime(now - 5_000, now)).toBe("just now")
    expect(relativeTime(now - 90_000, now)).toBe("1m ago")
    expect(relativeTime(now - 90 * 60_000, now)).toBe("1h ago")
    expect(relativeTime(now - 26 * 3_600_000, now)).toBe("1d ago")
    expect(relativeTime(now + 10_000, now)).toBe("just now")
  })
})

describe("receiptPage", () => {
  it("caps the page at the page size", () => {
    expect(RECEIPTS_PAGE_SIZE).toBe(20)
    const many: Receipt[] = Array.from({ length: 25 }, (_, i) => receipt({ id: i }))
    expect(receiptPage(many)).toHaveLength(20)
    expect(receiptPage(many)[0]).toEqual(receipt({ id: 0 }))
    expect(receiptPage([])).toEqual([])
  })
})
