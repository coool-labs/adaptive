import { OPERATING_MODES, type OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { StatusSnapshot } from "../../rpc.js"
import { healthTag, pinLabel, resourceLabel } from "@coool/adaptive-core/flow/tiers"
import { receiptLine } from "@coool/adaptive-core/flow/receipts"
import { waitingLabel } from "@coool/adaptive-core/flow/waiting"
import type { Receipt } from "@coool/adaptive-core/state/receipts/index"
import type { ResourceStatus, SetStatus } from "@coool/adaptive-core/status"

/** One display row of the GUI settings page. `tone` marks rows that need attention. */
export interface GuiRow {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly tone?: "warning"
}

export const DISCONNECTED_ROW_ID = "connection"

/** One set's models as a comma-separated list (callers handle the empty case). */
function statusValue(resources: readonly ResourceStatus[]): string {
  return resources
    .map((resource) => `${resourceLabel(resource.ref)}${healthTag(resource)}`)
    .join(", ")
}

/**
 * Pure view model for the status section. An undefined snapshot means the server is unreachable; the page then
 * shows a single disconnected row (ADP-034 disconnect handling) and no stale data.
 */
function defaultSetValue(snapshot: StatusSnapshot, defaultSet: SetStatus | undefined): string {
  if (snapshot.defaultSetId === null) return "none — agent may choose or OpenCode handles routing"
  if (defaultSet === undefined)
    return `${snapshot.defaultSetId} (missing) — OpenCode handles routing`
  if (defaultSet.resources.length === 0) return `${defaultSet.label} (no models) — setup needed`
  return defaultSet.label
}

export function statusRows(snapshot: StatusSnapshot | undefined): readonly GuiRow[] {
  if (snapshot === undefined) {
    return [{ id: DISCONNECTED_ROW_ID, label: "Server", value: "disconnected", tone: "warning" }]
  }
  const defaultSet =
    snapshot.defaultSetId === null
      ? undefined
      : snapshot.sets.find((set) => set.id === snapshot.defaultSetId)
  const rows: GuiRow[] = [
    { id: "mode", label: "Mode", value: snapshot.mode },
    {
      id: "pin",
      label: "Global pin",
      value: pinLabel(snapshot.pin, snapshot.sets),
    },
    {
      id: "default",
      label: "Default set",
      value: defaultSetValue(snapshot, defaultSet),
    },
  ]
  for (const set of snapshot.sets) {
    const badges = [
      ...(set.isDefault ? ["default"] : []),
      ...(set.agentSelectable ? ["agent can choose"] : ["pin only"]),
    ]
    rows.push({
      id: `set-${set.id}`,
      label: set.exists ? `Set ${set.label}` : `Missing set ${set.label}`,
      value: set.exists
        ? `${badges.join(" · ")} · ${
            set.resources.length === 0
              ? "no models — add models to use this set"
              : statusValue(set.resources)
          }`
        : "missing — a pin or parked work references it",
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
