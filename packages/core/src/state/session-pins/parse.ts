/**
 * Read-side parsing for persisted session pins. Total: invalid entries are
 * dropped, never thrown. Legacy route-request payloads (v1/v2) migrate to
 * set pins using the migrated tier set ids.
 */
import { isModelSetId, isPin } from "../../routing/set-policy/types.js"
import type { Pin } from "../../routing/set-policy/types.js"
import { isValidSessionID } from "../session-modes/parse.js"
import { MAX_SESSION_PIN_RECORDS, SESSION_PINS_VERSION } from "./types.js"
import type { SessionPinRecord } from "./types.js"

export { isValidSessionID } from "../session-modes/parse.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFiniteNumber(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw)
}

function legacyRoutePin(raw: Record<string, unknown>): Pin | undefined {
  const routeRaw = raw["route"]
  if (isRecord(routeRaw)) {
    if (routeRaw["kind"] === "set") {
      const id = routeRaw["id"]
      return typeof id === "string" && isModelSetId(id) ? { kind: "set", setId: id } : undefined
    }
    if (routeRaw["kind"] === "tier") {
      const tier = routeRaw["tier"]
      if (tier === "quick" || tier === "standard" || tier === "advanced") {
        return { kind: "set", setId: tier }
      }
    }
    return undefined
  }
  const tier = raw["tier"]
  if (tier === "quick" || tier === "standard" || tier === "advanced") {
    return { kind: "set", setId: tier }
  }
  return undefined
}

function parseRecord(raw: unknown): SessionPinRecord | undefined {
  if (!isRecord(raw)) return undefined
  const sessionID = isValidSessionID(raw["sessionID"]) ? raw["sessionID"] : undefined
  const updatedAt = raw["updatedAt"]
  if (sessionID === undefined || !isFiniteNumber(updatedAt)) return undefined
  const currentPin = raw["pin"]
  const pin = isPin(currentPin) ? currentPin : legacyRoutePin(raw)
  if (pin === undefined || pin.kind === "off") return undefined
  return { sessionID, pin, updatedAt }
}

export function parseSessionPinsPayload(raw: unknown): SessionPinRecord[] {
  if (!isRecord(raw)) return []
  const version = raw["version"]
  if (version !== SESSION_PINS_VERSION && version !== 2 && version !== 1) return []
  const list = raw["records"]
  if (!Array.isArray(list)) return []
  const parsed = list
    .map(parseRecord)
    .filter((record): record is SessionPinRecord => record !== undefined)
  const bySession = new Map<string, SessionPinRecord>()
  for (const record of parsed.slice(0, MAX_SESSION_PIN_RECORDS)) {
    const kept = bySession.get(record.sessionID)
    if (kept === undefined || record.updatedAt > kept.updatedAt)
      bySession.set(record.sessionID, record)
  }
  return [...bySession.values()]
}
