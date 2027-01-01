/**
 * Shared v3 model-set fixtures for the TUI tests. Real settings/status shapes
 * (no legacy tier fields) so the TUI is driven through the same wire contract
 * the server produces.
 */
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import type { Settings, ModelSet } from "@coool/adaptive-core/state/settings/index"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "@coool/adaptive-core/status"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"

export const REF: ModelRef = { providerID: "prov", id: "a" }

export function set(
  id: string,
  label: string,
  models: readonly ModelRef[],
  overrides: Partial<ModelSet> = {},
): ModelSet {
  return {
    id,
    label,
    description: `${label} work`,
    models,
    agentSelectable: true,
    ...overrides,
  }
}

export function settings(
  mode: OperatingMode = "observe",
  overrides: Partial<Settings> = {},
): Settings {
  return {
    ...defaultSettings(),
    mode,
    inviteDismissed: true,
    ...overrides,
  }
}

export function resource(
  ref: ModelRef = REF,
  overrides: Partial<ResourceStatus> = {},
): ResourceStatus {
  return {
    ref,
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

export function setStatus(
  id: string,
  label: string,
  resources: readonly ResourceStatus[],
  overrides: Partial<SetStatus> = {},
): SetStatus {
  return {
    id,
    label,
    description: `${label} work`,
    exists: true,
    isDefault: false,
    agentSelectable: true,
    resources,
    ...overrides,
  }
}

export function status(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: { kind: "off" },
    defaultSetId: null,
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

/** A configured standard set: keeps the chip on the mode instead of the setup hint. */
export function configuredStatus(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return status({
    defaultSetId: "standard",
    sets: [setStatus("standard", "Standard", [resource()], { isDefault: true })],
    ...overrides,
  })
}

export const PIN_OFF: Pin = { kind: "off" }
