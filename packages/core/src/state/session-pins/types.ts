/**
 * Persisted per-session pins (ADP-055, ADP-069): the user's sticky pin from
 * any control surface. A pin is off, one exact model, or one model set.
 * Agent one-shot selections are deliberately not stored here.
 */
import type { Pin } from "../../routing/set-policy/types.js"

export type SessionPinSetResult =
  { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] }

/** Legacy storage key; renamed payload stays under the original key for migration. */
export const SESSION_PINS_KEY = "coool.adaptive/tier-requests"
export const SESSION_PINS_VERSION = 3
export const MAX_SESSION_PIN_RECORDS = 512
export const MAX_SESSION_ID_LENGTH = 128

export interface SessionPinRecord {
  readonly sessionID: string
  readonly pin: Pin
  readonly updatedAt: number
}

export interface SessionPinsPayload {
  readonly version: typeof SESSION_PINS_VERSION
  readonly records: readonly SessionPinRecord[]
}

export interface SessionPinsStorage {
  read(): Promise<unknown>
  write(payload: SessionPinsPayload): Promise<void>
}
