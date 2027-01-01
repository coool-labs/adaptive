/**
 * Read-side parsing for persisted parked records (ADP-024, ADP-069). Total:
 * accepts `unknown`, drops invalid entries, never throws. Legacy tier routes
 * map to the migrated set id; unknown set ids stay parseable so held work is
 * visible until reconfigured.
 */
import { PARK_REASONS } from "../../routing/scheduler/types.js"
import type { ParkReason } from "../../routing/scheduler/types.js"
import { isModelSetId } from "../../routing/set-policy/types.js"
import type { RouteRef } from "../../routing/set-policy/types.js"
import { MAX_PARKED, MAX_PARKED_TEXT, PARKED_VERSION } from "./types.js"
import type { ParkedRecord } from "./types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function boundString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  return raw.length > MAX_PARKED_TEXT ? raw.slice(0, MAX_PARKED_TEXT) : raw
}

function parseOptionalBounded(raw: unknown): string | undefined {
  const value = boundString(raw)
  return value === "" ? undefined : value
}

function parseDetailBounded(raw: unknown): string | undefined {
  return boundString(raw) ?? undefined
}

function setRoute(id: unknown): RouteRef | undefined {
  return typeof id === "string" && isModelSetId(id) ? { kind: "set", id } : undefined
}

function parseLegacyTier(raw: unknown): RouteRef | undefined {
  return raw === "quick" || raw === "standard" || raw === "advanced"
    ? { kind: "set", id: raw }
    : undefined
}

function parseRoute(raw: Record<string, unknown>): RouteRef | undefined {
  const routeRaw = raw["route"]
  if (isRecord(routeRaw)) {
    if (routeRaw["kind"] === "set") return setRoute(routeRaw["id"])
    if (routeRaw["kind"] === "tier") return parseLegacyTier(routeRaw["tier"])
    return undefined
  }
  return parseLegacyTier(raw["tier"])
}

function parseReason(raw: unknown): ParkReason | undefined {
  if (raw === "pin-blocked") return "broken-pin"
  if (typeof raw !== "string") return undefined
  return PARK_REASONS.find((entry) => entry === raw)
}

function parseParked(raw: unknown): ParkedRecord | undefined {
  if (!isRecord(raw)) return undefined
  const id = parseOptionalBounded(raw["id"])
  const sessionID = parseOptionalBounded(raw["sessionID"])
  const route = parseRoute(raw)
  const reason = parseReason(raw["reason"])
  const parkedAt = raw["parkedAt"]
  if (
    id === undefined ||
    sessionID === undefined ||
    route === undefined ||
    reason === undefined ||
    typeof parkedAt !== "number" ||
    !Number.isFinite(parkedAt) ||
    parkedAt < 0
  ) {
    return undefined
  }
  const detail = parseDetailBounded(raw["detail"])
  const attemptsRaw = raw["attempts"]
  const attempts =
    typeof attemptsRaw === "number" && Number.isInteger(attemptsRaw) && attemptsRaw >= 0
      ? attemptsRaw
      : undefined
  return {
    id,
    sessionID,
    route,
    reason,
    ...(detail !== undefined ? { detail } : {}),
    parkedAt,
    ...(attempts !== undefined ? { attempts } : {}),
  }
}

export function parseParkedPayload(raw: unknown): ParkedRecord[] {
  let list: unknown
  if (isRecord(raw)) {
    const version = raw["version"]
    if (version !== PARKED_VERSION && version !== 2 && version !== 1 && version !== undefined) {
      return []
    }
    list = raw["parked"]
  } else if (Array.isArray(raw)) {
    list = raw
  }
  if (!Array.isArray(list)) return []
  const parsed = list
    .map(parseParked)
    .filter((record): record is ParkedRecord => record !== undefined)
  return parsed.length > MAX_PARKED ? parsed.slice(-MAX_PARKED) : parsed
}
