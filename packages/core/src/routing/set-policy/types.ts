/**
 * Unified routing vocabulary (ADP-069): model sets replace capability tiers.
 * A route always names a set; a pin names off, one exact model, or one set.
 * Every persisted and in-memory consumer uses `RouteRef`/`Pin` from here.
 */
import type { ModelRef } from "../work-unit/types.js"
import type { ModelSet } from "../../state/settings/types.js"

/** Request kinds the host exposes for executing/auxiliary requests (compaction attribution). */
export type RequestKind = "primary" | "compaction" | "title" | "generate"

/** Longest accepted model-set id. Stable ids are persisted in receipts and parked work. */
export const MAX_MODEL_SET_ID = 64

/** Set ids are slug-shaped so they are safe in persisted records, URLs and logs. */
export function isModelSetId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_MODEL_SET_ID &&
    /^[a-z0-9][a-z0-9-]*$/.test(value) &&
    value !== "auto"
  )
}

/** Route to a model set. */
export interface SetRoute {
  readonly kind: "set"
  readonly id: string
}

/** The route a unit runs on. A model pin is not a route (it cannot park). */
export type RouteRef = SetRoute

/** Shape-only route guard (used by persisted parsers). */
export function isRouteRef(raw: unknown): raw is RouteRef {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  return record["kind"] === "set" && typeof record["id"] === "string" && isModelSetId(record["id"])
}

/** Explicit user pin in one scope (global or per-session). */
export type Pin =
  | { readonly kind: "off" }
  | { readonly kind: "model"; readonly model: ModelRef }
  | { readonly kind: "set"; readonly setId: string }

export const PIN_OFF: Pin = { kind: "off" }

/** Shape-only pin guard (used by persisted parsers and RPC validation). */
export function isPin(raw: unknown): raw is Pin {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  if (record["kind"] === "off") return true
  if (record["kind"] === "set") {
    return typeof record["setId"] === "string" && isModelSetId(record["setId"])
  }
  if (record["kind"] === "model") {
    const model = record["model"]
    if (typeof model !== "object" || model === null || Array.isArray(model)) return false
    const ref = model as Record<string, unknown>
    return (
      typeof ref["providerID"] === "string" &&
      ref["providerID"] !== "" &&
      typeof ref["id"] === "string" &&
      ref["id"] !== "" &&
      (ref["variant"] === undefined || typeof ref["variant"] === "string")
    )
  }
  return false
}

export interface RoutingInput {
  readonly globalPin: Pin
  /** Nearest ancestor/session pin, when any non-off pin exists. */
  readonly sessionPin?: Pin | undefined
  /** Validated pending agent selection for the boundary (caller discards invalid). */
  readonly agentSelection?: { readonly setId: string } | undefined
  readonly sets: readonly ModelSet[]
  readonly defaultSetId: string | null
}

export type BrokenPinScope = "global" | "session"
export type BrokenPinReason = "missing" | "empty"

export type RoutingSource = "global-pin" | "session-pin" | "agent-selection" | "default"

export const DEFER_REASONS = [
  "no-default",
  "default-missing",
  "default-empty",
] as const satisfies readonly string[]

export type DeferReason = (typeof DEFER_REASONS)[number]

export type RoutingDecision =
  | { readonly kind: "pin"; readonly model: ModelRef }
  | { readonly kind: "set"; readonly id: string; readonly source: RoutingSource }
  | {
      readonly kind: "broken-pin"
      readonly scope: BrokenPinScope
      readonly setId: string
      readonly reason: BrokenPinReason
    }
  | { readonly kind: "defer"; readonly reason: DeferReason }
