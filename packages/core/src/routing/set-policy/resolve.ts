/**
 * Unified routing precedence (ADP-069):
 *
 *   global pin → nearest session pin → pending agent selection → default set
 *   → defer to the host
 *
 * Explicit pins never fall back: a pin naming a deleted or empty set yields
 * `broken-pin` (the scheduler parks and waits). An invalid pending agent
 * selection is discarded by the caller before resolution and routing
 * continues with the next level. No LLM or keyword classifier participates.
 */
import type { ModelSet } from "../../state/settings/types.js"
import type { Pin, RoutingDecision, RoutingInput } from "./types.js"

function findSet(sets: readonly ModelSet[], id: string): ModelSet | undefined {
  return sets.find((set) => set.id === id)
}

function decideScope(
  pin: Pin,
  scope: "global" | "session",
  input: RoutingInput,
): RoutingDecision | undefined {
  if (pin.kind === "off") return undefined
  if (pin.kind === "model") return { kind: "pin", model: pin.model }
  const set = findSet(input.sets, pin.setId)
  if (set === undefined) {
    return { kind: "broken-pin", scope, setId: pin.setId, reason: "missing" }
  }
  if (set.models.length === 0) {
    return { kind: "broken-pin", scope, setId: pin.setId, reason: "empty" }
  }
  return { kind: "set", id: pin.setId, source: scope === "global" ? "global-pin" : "session-pin" }
}

export function resolveRouting(input: RoutingInput): RoutingDecision {
  const pinned = decideScope(input.globalPin, "global", input)
  if (pinned !== undefined) return pinned
  if (input.sessionPin !== undefined) {
    const sessionPinned = decideScope(input.sessionPin, "session", input)
    if (sessionPinned !== undefined) return sessionPinned
  }
  const agentId = input.agentSelection?.setId
  if (agentId !== undefined) {
    const set = findSet(input.sets, agentId)
    if (set?.agentSelectable && set.models.length > 0) {
      return { kind: "set", id: agentId, source: "agent-selection" }
    }
  }
  if (input.defaultSetId === null) return { kind: "defer", reason: "no-default" }
  const defaultSet = findSet(input.sets, input.defaultSetId)
  if (defaultSet === undefined) return { kind: "defer", reason: "default-missing" }
  if (defaultSet.models.length === 0) return { kind: "defer", reason: "default-empty" }
  return { kind: "set", id: defaultSet.id, source: "default" }
}
