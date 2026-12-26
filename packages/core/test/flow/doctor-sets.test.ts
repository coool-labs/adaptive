/**
 * Doctor checks for manual model sets (ADP-066): an empty set is a valid
 * editing state that can only defer, while a set still referenced by parked
 * work but missing from settings is an error the user must resolve.
 */
// covers: ["ADP-062", "ADP-066"]
import { describe, expect, it } from "vitest"
import { doctorLines, statusChecks } from "../../src/flow/doctor.js"
import { resource, snapshot } from "./fake-env.js"

describe("statusChecks: manual model sets", () => {
  it("warns about empty sets and errors on sets deleted under parked work", () => {
    const checks = statusChecks(
      snapshot({
        tiers: { quick: [resource()], standard: [resource()], advanced: [resource()] },
        sets: [
          {
            id: "live",
            label: "Live",
            resources: [resource()],
            exists: true,
          },
          { id: "empty", label: "Empty", resources: [], exists: true },
          { id: "gone", label: "gone", resources: [], exists: false },
        ],
      }),
    )
    expect(checks).toEqual([
      {
        state: "warning",
        message: 'set "Empty": no configured models',
        action: "Add a model in /adaptive → Models.",
      },
      {
        state: "error",
        message: 'set "gone": deleted but still referenced by parked work or a session route',
        action: "Recreate the set, clear the session route, or cancel the parked work.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
    // A configured set is not flagged.
    expect(checks.map((check) => check.message)).not.toContain('set "Live": no configured models')
  })

  it("renders the deleted set as the first thing to fix", () => {
    const checks = statusChecks(
      snapshot({
        tiers: { quick: [resource()], standard: [resource()], advanced: [resource()] },
        sets: [
          { id: "empty", label: "Empty", resources: [], exists: true },
          { id: "gone", label: "gone", resources: [], exists: false },
        ],
      }),
    )
    const lines = doctorLines(checks)
    expect(lines[0]).toBe("1 to fix · 1 to check · 2 OK")
    expect(lines[1]).toBe(
      'FIX set "gone": deleted but still referenced by parked work or a session route',
    )
    expect(lines[3]).toBe('CHECK set "Empty": no configured models')
  })
})
