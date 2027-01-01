/**
 * Doctor report (ADP-062): host checks plus the checks every host can derive
 * from the status snapshot, rendered problems-first so the first screen
 * answers "is anything wrong, and what do I do".
 */
import type { StatusSnapshot } from "../status.js"
import { healthEntries } from "./status.js"
import { resourceLabel } from "./tiers.js"

export interface DoctorCheck {
  readonly state: "ok" | "warning" | "error"
  readonly message: string
  /** Absent (never undefined): checks cross the RPC boundary as JSON. */
  readonly action?: string
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`
}

/** Empty sets, missing defaults, deleted sets, limited models and parked work, from one status snapshot. */
export function statusChecks(snapshot: StatusSnapshot): DoctorCheck[] {
  const existing = snapshot.sets.filter((set) => set.exists)
  const checks: DoctorCheck[] = []

  if (existing.length === 0) {
    checks.push({
      state: "warning",
      message: "No model sets: Adaptive defers to OpenCode",
      action: "Create a set in /adaptive → Model sets.",
    })
  }

  const defaultSet = snapshot.sets.find((set) => set.isDefault)
  if (defaultSet === undefined) {
    if (existing.some((set) => set.agentSelectable && set.resources.length > 0)) {
      checks.push({
        state: "warning",
        message: "No default set: the agent may choose one, or set a default",
        action: "Make a model set the default in /adaptive → Model sets.",
      })
    }
  } else if (defaultSet.resources.length === 0) {
    checks.push({
      state: "warning",
      message: `default set "${defaultSet.label}": no configured models`,
      action: "Add a model in /adaptive → Model sets.",
    })
  }

  const emptySets = existing
    .filter((set) => set.resources.length === 0 && set.id !== defaultSet?.id && set.agentSelectable)
    .map((set) => ({
      state: "warning" as const,
      message: `set "${set.label}": no configured models`,
      action: "Add a model in /adaptive → Model sets.",
    }))
  checks.push(...emptySets)

  const usableSelectable = existing.some((set) => set.agentSelectable && set.resources.length > 0)
  const usablePinOnly = existing.some((set) => !set.agentSelectable && set.resources.length > 0)
  if (!usableSelectable && usablePinOnly) {
    checks.push({
      state: "warning",
      message: "No set the agent can choose: pin a set to use Adaptive",
      action: "Pin a set or let the agent choose after adding a selectable set.",
    })
  }

  // A waiting record or pin whose set was deleted is broken, never rerouted.
  // It stays visible until the set returns or the user repins/cancels.
  const missingSets: DoctorCheck[] = snapshot.sets
    .filter((set) => !set.exists)
    .map((set) => ({
      state: "error",
      message: `set "${set.id}": deleted but still referenced by a pin or parked work`,
      action: "Choose another pin, clear the pin, or cancel the parked work.",
    }))
  checks.push(...missingSets)

  // A model listed in two sets is one resource with one health state.
  const limited = new Set(
    healthEntries(snapshot)
      .filter(({ status }) => status.health !== "healthy")
      .map(({ status }) => resourceLabel(status.ref)),
  ).size
  checks.push(
    limited === 0
      ? { state: "ok", message: "Health: no models limited" }
      : {
          state: "ok",
          message: `Health: ${plural(limited, "model")} limited`,
          action: "Check /adaptive → Diagnostics → Health; reset only after checking the provider.",
        },
    snapshot.parked === 0
      ? { state: "ok", message: "No parked work" }
      : {
          state: "ok",
          message: plural(snapshot.parked, "parked task"),
          action: "Use /adaptive → Diagnostics → Parked work in the waiting session.",
        },
  )
  return checks
}

const LABELS: Record<DoctorCheck["state"], string> = { ok: "OK", warning: "CHECK", error: "FIX" }

const SEVERITY: readonly DoctorCheck["state"][] = ["error", "warning", "ok"]

/** Problems first: the first screen answers "is anything wrong, and what do I do". */
export function doctorLines(checks: readonly DoctorCheck[]): string[] {
  const count = (state: DoctorCheck["state"]) =>
    checks.filter((check) => check.state === state).length
  const problems = count("error") + count("warning")
  return [
    problems === 0
      ? `All ${String(checks.length)} checks OK`
      : `${String(count("error"))} to fix · ${String(count("warning"))} to check · ${String(count("ok"))} OK`,
    ...SEVERITY.flatMap((state) => checks.filter((check) => check.state === state)).flatMap(
      (check) => [
        `${LABELS[check.state]} ${check.message}`,
        ...(check.action === undefined ? [] : [`  ${check.action}`]),
      ],
    ),
  ]
}
