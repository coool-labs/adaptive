import { OPERATING_MODES, type OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import { TIERS } from "@coool/adaptive-core/routing/tier-policy/index"
import type { StatusSnapshot } from "../../rpc.js"
import { healthTag, resourceLabel } from "@coool/adaptive-core/flow/tiers"
import { receiptLine } from "@coool/adaptive-core/flow/receipts"
import { waitingLabel } from "@coool/adaptive-core/flow/waiting"
import type { Receipt } from "@coool/adaptive-core/state/receipts/index"
import type { ResourceStatus } from "@coool/adaptive-core/status"

/** One display row of the GUI settings page. `tone` marks rows that need attention. */
export interface GuiRow {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly tone?: "warning"
}

export const DISCONNECTED_ROW_ID = "connection"

/** One route's models as a comma-separated list; `empty` when the route has none. */
function statusValue(resources: readonly ResourceStatus[]): string {
  if (resources.length === 0) return "empty"
  return resources
    .map((resource) => `${resourceLabel(resource.ref)}${healthTag(resource)}`)
    .join(", ")
}

/**
 * Pure view model for the status section. An undefined snapshot means the server is unreachable; the page then
 * shows a single disconnected row (ADP-034 disconnect handling) and no stale data.
 */
export function statusRows(snapshot: StatusSnapshot | undefined): readonly GuiRow[] {
  if (snapshot === undefined) {
    return [{ id: DISCONNECTED_ROW_ID, label: "Server", value: "disconnected", tone: "warning" }]
  }
  const rows: GuiRow[] = [
    { id: "mode", label: "Mode", value: snapshot.mode },
    {
      id: "pin",
      label: "Pin",
      value: snapshot.pin === null ? "none" : resourceLabel(snapshot.pin),
    },
  ]
  for (const tier of TIERS) {
    rows.push({
      id: `tier-${tier}`,
      label: `Tier ${tier}`,
      value: statusValue(snapshot.tiers[tier]),
    })
  }
  // Manual sets are part of the same status surface as the tiers (ADP-066):
  // omitting them would hide the only place a Desktop user can see set health
  // without opening the flow.
  for (const set of snapshot.sets) {
    rows.push({
      id: `set-${set.id}`,
      label: `Set ${set.label}`,
      value: set.exists
        ? statusValue(set.resources)
        : "missing — parked work or a session route references it",
    })
  }
  rows.push({ id: "parked", label: "Parked", value: String(snapshot.parked) })
  rows.push({ id: "receipts", label: "Receipts", value: String(snapshot.receipts) })
  return rows
}

/** One choice of the mode selector; the active mode is marked. */
export interface ModeChoice {
  readonly value: OperatingMode
  readonly title: string
}

export function modeChoices(current: OperatingMode): readonly ModeChoice[] {
  return OPERATING_MODES.map((mode) => ({
    value: mode,
    title: mode === current ? `${mode} (current)` : mode,
  }))
}

/** Validity gate for the mode `<select>` change event: untrusted DOM values never reach RPC. */
export function parseModeValue(value: string): OperatingMode | undefined {
  return OPERATING_MODES.find((mode) => mode === value)
}

/** Display lines for the receipts section, reusing the TUI decision vocabulary. */
export function receiptLines(receipts: readonly Receipt[]): readonly string[] {
  return receipts.map((receipt) => receiptLine(receipt))
}

/** Footer chip tone, mapped onto the host pill tones by the Desktop view builder. */
export type FooterTone = "success" | "warning" | "danger"

/** One status-chip view model, mirroring the TUI footer. */
export interface FooterChip {
  readonly text: string
  readonly tone?: FooterTone
}

export interface FooterInput {
  readonly mode: OperatingMode | null
  readonly override: OperatingMode | null | undefined
  readonly resumeAt: number | null | undefined
  readonly configured: boolean | undefined
  readonly now: number
}

/**
 * Pure view model for the Desktop composer-toolbar chip. Waiting wins over the
 * mode, a closed override follows the global mode, and an unconfigured host
 * invites `/adaptive` setup.
 */
export function footerChip(input: FooterInput): FooterChip | null {
  if (input.resumeAt !== null && input.resumeAt !== undefined) {
    return { text: `Adaptive · ${waitingLabel(input.resumeAt, input.now)}`, tone: "warning" }
  }
  const mode = input.override ?? input.mode
  if (mode === null) return null
  if (input.configured === false) {
    return { text: "Adaptive · run /adaptive to set up", tone: "warning" }
  }
  if (mode === "active") return { text: "Adaptive · active", tone: "success" }
  if (mode === "off") return { text: "Adaptive · off", tone: "danger" }
  return { text: "Adaptive · observe" }
}

/** Parse the untrusted session-mode reply: absent or invalid means follow global. */
export function parseSessionMode(value: unknown): OperatingMode | null {
  return typeof value === "string" ? (parseModeValue(value) ?? null) : null
}
