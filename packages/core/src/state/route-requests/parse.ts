/**
 * Read-side parsing for persisted route requests. Total like every `state/`
 * parser: it accepts `unknown` and returns typed records, dropping anything
 * invalid — a corrupted file can never take the plugin down (ADP-031). A
 * partially corrupted payload keeps its good entries. v1 payloads stored a
 * bare `tier`; they migrate to a tier route on read (ADP-067).
 */
import { TIERS, isModelSetId } from "../../routing/tier-policy/types.js"
import type { RouteRef, TierName } from "../../routing/tier-policy/types.js"
import { isValidSessionID } from "../session-modes/parse.js"
import { ROUTE_REQUESTS_VERSION, MAX_ROUTE_REQUEST_RECORDS } from "./types.js"
import type { RouteRequestRecord } from "./types.js"

export { isValidSessionID } from "../session-modes/parse.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFiniteNumber(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw)
}

function parseTier(raw: unknown): TierName | undefined {
  if (typeof raw !== "string") return undefined
  return TIERS.find((tier) => tier === raw)
}

/**
 * Accept the current route shape and the legacy bare tier. A set id is
 * validated by shape only: a deleted set must stay parseable so the session
 * keeps deferring (and can resume if the set is restored) instead of silently
 * falling back to the ladder.
 */
function parseRoute(raw: Record<string, unknown>): RouteRef | undefined {
  const routeRaw = raw["route"]
  if (isRecord(routeRaw)) {
    if (routeRaw["kind"] === "tier") {
      const tier = parseTier(routeRaw["tier"])
      return tier === undefined ? undefined : { kind: "tier", tier }
    }
    if (routeRaw["kind"] === "set") {
      const id = routeRaw["id"]
      return typeof id === "string" && isModelSetId(id) ? { kind: "set", id } : undefined
    }
    return undefined
  }
  const tier = parseTier(raw["tier"])
  return tier === undefined ? undefined : { kind: "tier", tier }
}

function parseRecord(raw: unknown): RouteRequestRecord | undefined {
  if (!isRecord(raw)) return undefined
  const sessionID = isValidSessionID(raw["sessionID"]) ? raw["sessionID"] : undefined
  const route = parseRoute(raw)
  const updatedAt = raw["updatedAt"]
  if (sessionID === undefined || route === undefined || !isFiniteNumber(updatedAt)) {
    return undefined
  }
  return { sessionID, route, updatedAt }
}

export function parseRouteRequestsPayload(raw: unknown): RouteRequestRecord[] {
  if (!isRecord(raw)) return []
  const version = raw["version"]
  if (version !== ROUTE_REQUESTS_VERSION && version !== 1) return []
  const list = raw["records"]
  if (!Array.isArray(list)) return []
  // Validate first, then cap: junk ahead of good records must not consume
  // the bound and silently discard valid requests.
  const parsed = list
    .map(parseRecord)
    .filter((record): record is RouteRequestRecord => record !== undefined)
  const bySession = new Map<string, RouteRequestRecord>()
  for (const record of parsed.slice(0, MAX_ROUTE_REQUEST_RECORDS)) {
    const kept = bySession.get(record.sessionID)
    if (kept === undefined || record.updatedAt > kept.updatedAt) {
      bySession.set(record.sessionID, record)
    }
  }
  return [...bySession.values()]
}
