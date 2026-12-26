/**
 * Routing-policy types (ADP-002..006, ADP-066). Tier names are an ecosystem
 * proposal — OpenCode has no native capability-tier API — so every tier
 * semantic lives in this module and nowhere else.
 *
 * Manual model sets reuse the same ordered-resource shape but are not rungs:
 * they are explicitly selected, never auto-routed, and never escalation
 * targets (ADP-066). `RouteRef` is the one vocabulary every persisted and
 * in-memory consumer uses to name either kind of route.
 */
import type { ModelRef } from "../work-unit/types.js"

export const TIERS = ["quick", "standard", "advanced"] as const satisfies readonly string[]

export type TierName = (typeof TIERS)[number]

/** Vocabulary guard without a cast: strict member equality. */
export function isTierName(tier: string): tier is TierName {
  return TIERS.some((name) => name === tier)
}

/** Longest accepted manual-set id. Stable ids are persisted in receipts and parked work. */
export const MAX_MODEL_SET_ID = 64

/**
 * Manual-set ids are slug-shaped so they are safe in persisted records, URLs
 * and log lines. Validated by shape on read; catalog membership is a separate
 * live check (a deleted set must still parse in historical receipts).
 */
export function isModelSetId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_MODEL_SET_ID && /^[a-z0-9][a-z0-9-]*$/.test(value)
}

/** Route to a capability tier (automatic ladder). */
export interface TierRoute {
  readonly kind: "tier"
  readonly tier: TierName
}

/** Route to a user-named manual model set (explicitly selected only). */
export interface SetRoute {
  readonly kind: "set"
  readonly id: string
}

/**
 * The route a unit runs on. A pin is deliberately not a route: a pin names a
 * concrete model and carries no tier or set identity, so a pinned unit cannot
 * park (ADP-024) — that remains a separate, documented limitation.
 */
export type RouteRef = TierRoute | SetRoute

/** Shape-only route guard (used by persisted parsers). */
export function isRouteRef(raw: unknown): raw is RouteRef {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  if (record["kind"] === "tier") {
    return typeof record["tier"] === "string" && isTierName(record["tier"])
  }
  if (record["kind"] === "set") {
    return typeof record["id"] === "string" && isModelSetId(record["id"])
  }
  return false
}

/**
 * Request kinds the OpenCode `context` hook exposes for the executing
 * request. Auxiliary kinds are trivial host-internal requests (title,
 * compaction, generate) that must not consume an unnecessarily expensive
 * tier — this is structured host evidence, not prompt keyword matching
 * (ADP-004).
 */
export const AUXILIARY_KINDS = [
  "compaction",
  "title",
  "generate",
] as const satisfies readonly string[]

export type AuxiliaryKind = (typeof AUXILIARY_KINDS)[number]

export type RequestKind = "primary" | AuxiliaryKind

/** Auxiliary requests route to `quick`. */
export const AUXILIARY_TIER: TierName = "quick"

/** Unambiguous fallback tier (ADP-002). */
export const DEFAULT_TIER: TierName = "standard"

/**
 * How an explicit route request reached the plugin (provenance for receipts).
 * `recovery` marks the routing context a terminal-availability or continuation
 * path re-admits with; it is not a user action.
 */
export const ROUTE_REQUEST_VIAS = [
  "manual-command",
  "session-setting",
  "agent-tool",
  "recovery",
] as const satisfies readonly string[]

export type RouteRequestVia = (typeof ROUTE_REQUEST_VIAS)[number]

export interface RouteRequest {
  readonly route: RouteRef
  readonly via: RouteRequestVia
}

/**
 * Everything the ladder may look at, all optional except the configuration
 * views. Every signal is a structured field supplied by the adapter — never
 * text mined from a prompt.
 */
export interface RoutingInput {
  /** Explicit user/model pin (manual control); always wins (ADP-002). */
  readonly pin?: ModelRef | undefined
  /** Explicit route request (manual command, session setting, recovery). */
  readonly routeRequest?: RouteRequest | undefined
  /** OpenCode agent name of the executing request, when the host supplies one. */
  readonly agent?: string | undefined
  /** Request kind from the `context` hook, when known. */
  readonly requestKind?: RequestKind | undefined
  /** User-configured agent-name → tier mapping (role hints are user policy). */
  readonly agentTiers?: Readonly<Record<string, TierName>> | undefined
  /**
   * Tiers that currently have at least one configured resource (ADP-005).
   * A tier without resources can never be honored — Adaptive does not
   * invent resources and never borrows across tiers (GOAL tenet 4).
   */
  readonly configuredTiers: readonly TierName[]
  /** Manual set ids that currently have at least one configured resource. */
  readonly configuredSets: readonly string[]
}

/** Why the ladder produced a tier decision (receipt provenance). */
export const ROUTING_SOURCES = [
  "pin",
  "tier-request",
  "agent-role",
  "auxiliary-request",
  "ambiguity",
  "default",
  "set-request",
] as const satisfies readonly string[]

export type RoutingSource = (typeof ROUTING_SOURCES)[number]

export const DEFER_REASONS = [
  "tier-not-configured",
  "set-not-configured",
] as const satisfies readonly string[]

export type DeferReason = (typeof DEFER_REASONS)[number]

/**
 * Routing outcome (ADP-002/003):
 * - `pin` — route to the pinned resource.
 * - `tier` — route within the named capability tier.
 * - `set` — route within the explicitly requested manual set.
 * - `defer` — Adaptive has no reason to override ordinary OpenCode behavior;
 *   the unit keeps OpenCode's model choice. `route` records what the ladder
 *   resolved to before the configuration gate blocked it.
 */
export type RoutingDecision =
  | { readonly kind: "pin"; readonly model: ModelRef }
  | { readonly kind: "tier"; readonly tier: TierName; readonly source: RoutingSource }
  | { readonly kind: "set"; readonly id: string; readonly source: "set-request" }
  | { readonly kind: "defer"; readonly route: RouteRef; readonly reason: DeferReason }

/** True only for the trivial auxiliary request kinds. */
export function isAuxiliary(kind: RequestKind): boolean {
  return kind !== "primary"
}

/**
 * Escalation ladder order (GOAL capability escalation): `quick` → `standard`
 * → `advanced`. `advanced` is the last tier — there is no next.
 */
export function nextTier(tier: TierName): TierName | undefined {
  const index = TIERS.indexOf(tier)
  return TIERS[index + 1]
}
