/**
 * Persisted per-session route requests (ADP-055, ADP-067): the user's sticky
 * request from the control surface (`/adaptive` → Models, typed RPC). A
 * request names either a capability tier or a manual model set; the agent's
 * `adaptive_tier` declaration is deliberately not stored here — it is a
 * one-shot, in-memory request the next admission consumes, so it can never
 * become a session pin or survive a restart. The host's TUI-mode plugin
 * reconciliation can serve RPC from an instance whose routing hooks live on
 * another instance, so the user's explicit request persists through the
 * storage seam like every other state (mirroring the session-mode overrides,
 * ADP-054).
 */
import type { RouteRef } from "../../routing/tier-policy/types.js"

export type RouteRequestSetResult =
  { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] }

/**
 * The storage key predates the route-request generalization (ADP-067). It is
 * persisted on disk, so it stays `tier-requests`: renaming it would orphan
 * every existing request. The payload version carries the schema change.
 */
export const ROUTE_REQUESTS_KEY = "coool.adaptive/tier-requests"
export const ROUTE_REQUESTS_VERSION = 2
/** Product bound — not a user knob. Keeps the most recently updated records. */
export const MAX_ROUTE_REQUEST_RECORDS = 512
/** A session id beyond this bound is not a real host identifier. */
export const MAX_SESSION_ID_LENGTH = 128

export interface RouteRequestRecord {
  readonly sessionID: string
  readonly route: RouteRef
  readonly updatedAt: number
}

export interface RouteRequestsPayload {
  readonly version: typeof ROUTE_REQUESTS_VERSION
  readonly records: readonly RouteRequestRecord[]
}

/** Storage seam — the adapter binds `ROUTE_REQUESTS_KEY` to `ctx.storage`. */
export interface RouteRequestsStorage {
  read(): Promise<unknown>
  write(payload: RouteRequestsPayload): Promise<void>
}
