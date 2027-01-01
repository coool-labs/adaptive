/**
 * Status-view helpers (ADP-033): flatten the status snapshot into one page
 * showing every configured model with its state, grouped by model set. Pure
 * and deterministic; local wall-clock rendering is derived from the
 * snapshot's own timestamps.
 */
import type { RouteRef } from "../routing/set-policy/types.js"
import type { ResourceStatus, StatusSnapshot } from "../status.js"
import { resourceLabel } from "./tiers.js"

/** One configured resource and the route it belongs to. */
export interface HealthEntry {
  readonly route: RouteRef
  /** Set label, with a missing marker for deleted sets, for the SET column. */
  readonly label: string
  readonly status: ResourceStatus
}

/** Configured resources in model-set order. */
export function healthEntries(snapshot: StatusSnapshot): HealthEntry[] {
  const entries: HealthEntry[] = []
  for (const set of snapshot.sets) {
    const label = set.exists ? set.label : `${set.id} (missing)`
    for (const status of set.resources) {
      entries.push({ route: { kind: "set", id: set.id }, label, status })
    }
  }
  return entries
}

/** Local date and time: quota windows may reset days or weeks from now. */
export function clockTime(until: number): string {
  const at = new Date(until)
  const hours = String(at.getHours()).padStart(2, "0")
  const minutes = String(at.getMinutes()).padStart(2, "0")
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return `${String(at.getFullYear())}-${month}-${day} ${hours}:${minutes}`
}

function pinnedTo(ref: ResourceStatus["ref"], pin: StatusSnapshot["pin"]): boolean {
  return (
    pin.kind === "model" &&
    pin.model.providerID === ref.providerID &&
    pin.model.id === ref.id &&
    pin.model.variant === ref.variant
  )
}

/** Everything after the health state: capacity usage, window, breaker, pin. */
function stateSuffix(status: ResourceStatus, pin: StatusSnapshot["pin"]): string {
  let suffix = ""
  if (status.windowed) {
    suffix +=
      status.windowUntil === null
        ? ", windowed (deadline unknown)"
        : `, windowed until ${clockTime(status.windowUntil)}`
  }
  if (status.usedPercent !== null) {
    suffix += `, used ${String(status.usedPercent)}%`
    if (status.resetAt !== null) suffix += `, resets ${clockTime(status.resetAt)}`
  }
  if (status.breaker === "open") suffix += ", breaker open"
  else if (status.breaker === "half_open") suffix += ", probing"
  if (pinnedTo(status.ref, pin)) suffix += " (pinned)"
  return suffix
}

/** The STATE column of the status table: window, breaker, pin markers. */
export function stateCell(status: ResourceStatus, pin: StatusSnapshot["pin"]): string {
  return stateSuffix(status, pin).replace(/^[, ]+/, "") || "-"
}

/**
 * The whole inventory as a column-aligned table (header row first): models
 * grouped by model set, one row per model, columns padded to the widest cell
 * so the grid reads at a glance. There is no per-resource selection step: the
 * table IS the view.
 */
export function statusTable(snapshot: StatusSnapshot): string[] {
  const header = ["MODEL", "SET", "HEALTH", "STATE"]
  const rows = healthEntries(snapshot).map(({ label, status }) => [
    resourceLabel(status.ref),
    label,
    status.health,
    stateCell(status, snapshot.pin),
  ])
  const widths = header.map((cell, column) =>
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    Math.max(cell.length, ...rows.map((row) => row[column]!.length)),
  )
  const render = (cells: string[]): string =>
    cells
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join("  ")
      .trimEnd()
  return [render(header), ...rows.map(render)]
}

/** Narrow hosts keep health and capacity visible instead of clipping wide model columns. */
export function compactStatus(snapshot: StatusSnapshot): string[] {
  return healthEntries(snapshot).flatMap(({ label, status }) => [
    resourceLabel(status.ref),
    `${label} · ${status.health}`,
    ...stateCell(status, snapshot.pin)
      .split(", ")
      .map((part) => `  ${part}`),
    "",
  ])
}

/** Empty-state copy for the status view when nothing is configured. */
export const STATUS_EMPTY_MESSAGE = "No models configured yet — open Model sets to add some."
