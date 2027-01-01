/**
 * Receipt view models (ADP-030/033): one-line summaries and bounded detail
 * text for the `/adaptive` receipts browser. No secrets — receipt content is
 * already bounded at write time; this layer only formats. Historical
 * pre-model-set receipts keep their tier/escalation wording verbatim.
 */
import type { ApplyReason, ParkReason, SchedulerDeferReason } from "../routing/scheduler/types.js"
import { resourceLabel, routeLabel } from "./tiers.js"
import type { Receipt, ReceiptDecision, ReceiptOutcome } from "../state/receipts/types.js"
import type { HostCopy, HostDeferReason } from "./host-copy.js"

export function summarizeDecision(decision: ReceiptDecision): string {
  switch (decision.kind) {
    case "apply": {
      const route = decision.route === undefined ? "" : ` [${routeLabel(decision.route)}]`
      return `apply ${resourceLabel(decision.model)}${route} (${decision.reason})`
    }
    case "defer": {
      const detail = decision.detail === undefined ? "" : ` — ${decision.detail}`
      return `defer: ${decision.reason}${detail}`
    }
    case "park": {
      const detail = decision.detail === undefined ? "" : ` — ${decision.detail}`
      return `park: ${decision.reason}${detail}`
    }
    case "escalate": {
      return `escalate ${decision.step} → ${resourceLabel(decision.target)} [${decision.tier}]`
    }
    case "observe-only": {
      return `observe: ${summarizeDecision(decision.would)}`
    }
  }
}

export function outcomeLine(outcome: ReceiptOutcome | undefined): string {
  if (outcome === undefined) return "pending"
  if (outcome.status === "succeeded") return "succeeded"
  if (outcome.status === "failed") return `failed (${outcome.category})`
  return `interrupted (${outcome.reason})`
}

export function receiptLine(receipt: Receipt): string {
  return `#${String(receipt.id)} ${summarizeDecision(receipt.decision)} — ${outcomeLine(receipt.outcome)}`
}

export function receiptDetail(receipt: Receipt, copy: HostCopy, now: number = Date.now()): string {
  let route = "-"
  if (receipt.route !== undefined) {
    route = receipt.route.kind === "tier" ? receipt.route.tier : routeLabel(receipt.route)
  }
  return [
    `id: ${String(receipt.id)}`,
    `when: ${relativeTime(receipt.at, now)} (${new Date(receipt.at).toISOString()})`,
    `session: ${receipt.sessionID}`,
    `unit: ${receipt.unitID ?? "-"}`,
    `route: ${route}`,
    `decision: ${summarizeDecision(receipt.decision)}`,
    `outcome: ${outcomeLine(receipt.outcome)}`,
    "",
    `What happened: ${whatHappened(receipt, copy)}`,
  ].join("\n")
}

/** "just now" / "2m ago" / "3h ago" / "5d ago" for a receipt timestamp. */
export function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${String(minutes)}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)}h ago`
  return `${String(Math.floor(hours / 24))}d ago`
}

/**
 * Plain-language explanation for a receipt, keyed on the finite reason
 * vocabulary (the maps are total over it).
 */
export function whatHappened(receipt: Receipt, copy: HostCopy): string {
  const decision = receipt.decision
  switch (decision.kind) {
    case "apply":
      return applyExplanation[decision.reason]
    case "defer":
      return explainDefer(decision.reason, copy)
    case "park":
      if (decision.reason === "pin-blocked") {
        return "The pinned model was unavailable and no fallback is allowed while pinned."
      }
      return copy.parkExplanation?.(decision.reason) ?? parkExplanation[decision.reason]
    case "escalate":
      return `This turn needed stronger capability, so Adaptive moved it to ${resourceLabel(decision.target)}.`
    case "observe-only":
      return "Adaptive is observing: this is what it would have done, without applying it."
  }
}

const applyExplanation: Record<ApplyReason, string> = {
  pin: "Adaptive routed to the exact model you pinned.",
  preferred: "Adaptive chose the first available model in the model set.",
  fallback:
    "The preferred model was unavailable, so Adaptive moved to the next model in the model set.",
  probe:
    "Adaptive sent this turn as a recovery probe after an outage, to check whether the model works again.",
  draining: "Adaptive routed to this model while its provider was draining capacity.",
}

type ReceiptDeferReason = Extract<ReceiptDecision, { kind: "defer" }>["reason"]

function explainDefer(reason: ReceiptDeferReason, copy: HostCopy): string {
  switch (reason) {
    case "routing-defer":
    case "adaptive-off":
    case "pin-unverifiable":
    case "pin-incompatible":
      return copy.receiptExplanation(reason)
    case "no-default":
    case "default-missing":
    case "default-empty":
      return deferExplanation[reason]
    case "escalation-not-justified":
    case "escalation-budget-exhausted":
    case "escalation-ceiling":
    case "escalation-no-candidate":
      return legacyDeferExplanation[reason]
  }
}

const deferExplanation: Record<Exclude<SchedulerDeferReason, HostDeferReason>, string> = {
  "no-default": "No default set is configured, so Adaptive deferred to OpenCode.",
  "default-missing": "The default set no longer exists, so Adaptive deferred to OpenCode.",
  "default-empty": "The default set has no models, so Adaptive deferred to OpenCode.",
}

const legacyDeferExplanation = {
  "escalation-not-justified":
    "No structured capability evidence justified escalation, so Adaptive kept the current capability.",
  "escalation-budget-exhausted":
    "This unit has used its escalation budget; no further escalation is allowed.",
  "escalation-ceiling":
    "Adaptive was already at the highest capability tier; no stronger tier was configured.",
  "escalation-no-candidate":
    "No stronger resource was eligible to escalate to (unavailable, blocked, or not configured).",
} as const

const parkExplanation: Record<ParkReason, string> = {
  "broken-pin":
    "The pinned model set is missing or has no models, so work waits until the pin is fixed or cleared.",
  "all-blocked":
    "Every model in the set is currently unavailable, so work is parked until one recovers.",
  "no-candidates": "There are no models configured for this route, so Adaptive cannot run it.",
  "no-compatible-resource": "No configured model fits this turn's requirements, so work is parked.",
}

/** Receipts shown per dialog page (bounded view). */
export const RECEIPTS_PAGE_SIZE = 20

export function receiptPage(receipts: readonly Receipt[]): Receipt[] {
  return receipts.slice(0, RECEIPTS_PAGE_SIZE)
}
