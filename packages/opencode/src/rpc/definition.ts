/**
 * Typed RPC definition (ADP-034/036): the only channel between the server
 * plugin and the TUI/GUI surfaces. Surfaces hold no local settings state —
 * they fetch snapshots, patch settings, and re-fetch on the `settings-changed`
 * event (the server is the single source of truth). Session-mode overrides
 * follow the same contract via `session-mode.get/set` and the
 * `session-mode-changed` event (ADP-054); sticky per-session route requests
 * follow it via `route-request.get/set` and `route-request-changed`
 * (ADP-055/067).
 *
 * Schema note: input schemas gate the wire shape (non-object patches are
 * rejected as rpc.invalid_input); deeper validation happens in the handlers
 * via the state parsers (`applyPatch` reports per-field errors instead), and
 * output schemas are passthroughs over trusted server-side data.
 *
 * Every method declares one `internal` error with no data: handler failures
 * are returned through the call context's error factory instead of thrown —
 * a plain throw becomes a server defect and the client sees only the generic
 * `rpc.internal` message (verified on the sibling @coool plugins).
 */
import { Rpc } from "@opencode/schema/rpc"
import type { StandardSchemaV1 } from "@standard-schema/spec"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { SettingsPatch, Settings } from "@coool/adaptive-core/state/settings/index"
import type { PatchResult } from "@coool/adaptive-core/state/settings/types"
import type { SessionModeSetResult } from "@coool/adaptive-core/state/session-modes/index"
import type { RouteRequestSetResult } from "./handlers.js"
import { TIERS, isModelSetId } from "@coool/adaptive-core/routing/tier-policy/types"
import type { RouteRef } from "@coool/adaptive-core/routing/tier-policy/types"
import { MAX_SESSION_ID_LENGTH } from "@coool/adaptive-core/state/session-modes/types"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { ResumeOutcome, CancelOutcome } from "@coool/adaptive-core/flow/actions"
import type { DoctorCheck } from "@coool/adaptive-core/flow/doctor"

export const ADAPTIVE_RPC_ID = "coool.adaptive"
const RPC_VENDOR = "coool.adaptive"

const INTERNAL_ERROR = { internal: voidSchema() }

/**
 * Identity schema: the wire value passes through unchanged; the type
 * parameters carry the transport contract. `gate` optionally rejects values
 * before they reach a handler; the failure message names the expectation so a
 * rejected call is diagnosable from the wire error alone.
 */
function schema<T>(gate: (value: unknown) => boolean, expectation: string): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: RPC_VENDOR,
      validate: (value) =>
        gate(value) ? { value: value as T } : { issues: [{ message: expectation }] },
    },
  }
}

function voidSchema(): StandardSchemaV1<undefined, undefined> {
  return {
    "~standard": {
      version: 1,
      vendor: RPC_VENDOR,
      validate: (value) =>
        value === undefined
          ? { value: undefined }
          : { issues: [{ message: "unexpected input: no input expected" }] },
    },
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === "string"

const modelIdentifier = (value: unknown): boolean =>
  isString(value) && value.trim().length > 0 && value.length <= 1024
const isModelRef = (value: unknown): boolean =>
  isRecord(value) &&
  modelIdentifier(value["providerID"]) &&
  modelIdentifier(value["id"]) &&
  (value["variant"] === undefined || modelIdentifier(value["variant"]))

/**
 * `{ sessionID: string }` wire shape. Bounds checked here too: a session id
 * beyond the bound cannot be a real host identifier and an empty string is
 * never one, so neither reaches a handler or a store lookup.
 */
const hasSessionID = (value: unknown): boolean => {
  if (!(isRecord(value) && isString(value["sessionID"]))) return false
  const sessionID = value["sessionID"]
  // A session id beyond the bound cannot be a real host identifier and an
  // empty string is never one; neither reaches a handler or a store lookup.
  return sessionID.length > 0 && sessionID.length <= MAX_SESSION_ID_LENGTH
}

/** `{ sessionID: string, mode: OperatingMode | null }` wire shape. */
const isSessionModeSet = (value: unknown): boolean =>
  isRecord(value) &&
  isString(value["sessionID"]) &&
  (value["mode"] === null || isString(value["mode"]))

/**
 * `{ sessionID: string, route: RouteRef | null }` wire shape. A route names a
 * capability tier or a manual model set (ADP-067); a set id is checked by shape
 * here, and the handler additionally requires a live set so a typo or deleted
 * set is a per-field error on write. Persisted requests stay shape-only so a
 * request naming a set deleted later still parses and defers.
 */
const isRouteRequestSet = (value: unknown): boolean => {
  if (!(isRecord(value) && isString(value["sessionID"]))) return false
  const route = value["route"]
  if (route === null) return true
  if (!isRecord(route)) return false
  return route["kind"] === "tier"
    ? TIERS.some((tier) => tier === route["tier"])
    : route["kind"] === "set" && isString(route["id"]) && isModelSetId(route["id"])
}

export const adaptiveRpc = Rpc.define({
  id: ADAPTIVE_RPC_ID,
  methods: {
    "health.reset": {
      errors: INTERNAL_ERROR,
      input: schema<ModelRef>(
        isModelRef,
        "providerID, id and optional variant must be non-empty strings of at most 1024 characters",
      ),
      output: voidSchema(),
    },
    "parked.resume": {
      errors: INTERNAL_ERROR,
      input: schema<{ sessionID: string }>(
        hasSessionID,
        "sessionID must be a non-empty string of at most 128 characters",
      ),
      output: schema<ResumeOutcome>(isString, "output must be a resume outcome"),
    },
    "parked.cancel": {
      errors: INTERNAL_ERROR,
      input: schema<{ sessionID: string }>(
        hasSessionID,
        "sessionID must be a non-empty string of at most 128 characters",
      ),
      output: schema<CancelOutcome>(isString, "output must be a cancel outcome"),
    },
    "doctor.run": {
      errors: INTERNAL_ERROR,
      input: voidSchema(),
      output: schema<DoctorCheck[]>(Array.isArray, "output must be an array"),
    },
    "settings.get": {
      errors: INTERNAL_ERROR,
      input: voidSchema(),
      output: schema<Settings>(isRecord, "output must be an object"),
    },
    "settings.set": {
      errors: INTERNAL_ERROR,
      input: schema<SettingsPatch>(isRecord, "input must be an object"),
      output: schema<PatchResult>(isRecord, "output must be an object"),
    },
    "status.get": {
      errors: INTERNAL_ERROR,
      input: voidSchema(),
      output: schema<StatusSnapshot>(isRecord, "output must be an object"),
    },
    "receipts.list": {
      errors: INTERNAL_ERROR,
      input: voidSchema(),
      output: schema<Receipt[]>(Array.isArray, "output must be an array"),
    },
    "session-mode.get": {
      errors: INTERNAL_ERROR,
      input: schema<{ sessionID: string }>(
        hasSessionID,
        "input must be an object with a sessionID string",
      ),
      output: schema<{ mode: OperatingMode | null }>(isRecord, "output must be an object"),
    },
    "session-mode.set": {
      errors: INTERNAL_ERROR,
      input: schema<{ sessionID: string; mode: OperatingMode | null }>(
        isSessionModeSet,
        "input must be an object with a sessionID string and a mode string or null",
      ),
      output: schema<SessionModeSetResult>(isRecord, "output must be an object"),
    },
    "route-request.get": {
      errors: INTERNAL_ERROR,
      input: schema<{ sessionID: string }>(
        hasSessionID,
        "input must be an object with a sessionID string",
      ),
      output: schema<{ route: RouteRef | null }>(isRecord, "output must be an object"),
    },
    "route-request.set": {
      errors: INTERNAL_ERROR,
      input: schema<{ sessionID: string; route: RouteRef | null }>(
        isRouteRequestSet,
        'input must be an object with a sessionID string and a route {kind:"tier",tier} | {kind:"set",id} | null',
      ),
      output: schema<RouteRequestSetResult>(isRecord, "output must be an object"),
    },
  },
  events: {
    "settings-changed": {
      schema: schema<{ version: number }>(isRecord, "event data must be an object"),
    },
    "session-mode-changed": {
      schema: schema<{ sessionID: string }>(
        hasSessionID,
        "event data must be an object with a sessionID string",
      ),
    },
    "route-request-changed": {
      schema: schema<{ sessionID: string }>(
        hasSessionID,
        "event data must be an object with a sessionID string",
      ),
    },
  },
})

export type AdaptiveRpc = typeof adaptiveRpc
