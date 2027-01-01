/**
 * Bounding for receipts (ADP-030). Receipts are built from typed scheduler
 * decisions, but every string they can carry is truncated to
 * `MAX_RECEIPT_TEXT` before persisting — including identifiers. Boundedness is
 * what makes the no-secrets invariant checkable: no field accepts unbounded
 * text, so nothing unbounded can be persisted.
 */
import type {
  ApplyDecision,
  DeferDecision,
  Decision,
  ObserveOnlyDecision,
  ParkDecision,
} from "../../routing/scheduler/types.js"
import type { ModelRef } from "../../routing/work-unit/types.js"
import { MAX_RECEIPT_TEXT } from "./types.js"

/**
 * Agent-written evidence can carry emoji; cutting between the halves of a
 * surrogate pair would persist a lone surrogate that renders as garbage and
 * throws in URI encoders, so the cut backs off to the pair boundary.
 */
export function truncateBounded(raw: string, max: number): string {
  if (raw.length <= max) return raw
  let cut = raw.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

export function boundText(raw: string): string {
  return truncateBounded(raw, MAX_RECEIPT_TEXT)
}

function boundRef(ref: ModelRef): ModelRef {
  return {
    providerID: boundText(ref.providerID),
    id: boundText(ref.id),
    ...(ref.variant !== undefined ? { variant: boundText(ref.variant) } : {}),
  }
}

function boundApply(decision: ApplyDecision): ApplyDecision {
  return {
    kind: "apply",
    model: boundRef(decision.model),
    ...(decision.route !== undefined
      ? { route: { kind: "set" as const, id: boundText(decision.route.id) } }
      : {}),
    reason: decision.reason,
    evidence: {
      skipped: decision.evidence.skipped.map((skip) => ({
        ref: boundRef(skip.ref),
        why: skip.why,
      })),
      ...(decision.evidence.probeId !== undefined
        ? { probeId: boundText(decision.evidence.probeId) }
        : {}),
    },
  }
}

function boundDefer(decision: DeferDecision): DeferDecision {
  return {
    kind: "defer",
    reason: decision.reason,
    ...(decision.detail !== undefined ? { detail: boundText(decision.detail) } : {}),
  }
}

function boundPark(decision: ParkDecision): ParkDecision {
  return {
    kind: "park",
    reason: decision.reason,
    ...(decision.detail !== undefined ? { detail: boundText(decision.detail) } : {}),
  }
}

function boundObserveOnly(decision: ObserveOnlyDecision, depth: number): ObserveOnlyDecision {
  return { kind: "observe-only", would: boundDecision(decision.would, depth + 1) }
}

/**
 * Structural copy of a decision with every string bounded. `depth` guards
 * the `observe-only` recursion (max one nesting level is ever produced).
 */
export function boundDecision(decision: Decision, depth = 0): Decision {
  switch (decision.kind) {
    case "apply":
      return boundApply(decision)
    case "defer":
      return boundDefer(decision)
    case "park":
      return boundPark(decision)
    case "observe-only":
      return depth < 2 ? boundObserveOnly(decision, depth) : decision
  }
}
