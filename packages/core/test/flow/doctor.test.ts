/**
 * Doctor report: the checks every host derives from its status snapshot, and
 * the problems-first rendering both hosts show.
 */
// covers: ["ADP-062", "ADP-069", "ADP-070", "ADP-073"]
import { describe, expect, it } from "vitest"
import { doctorLines, statusChecks } from "../../src/flow/doctor.js"
import { resource, setStatus, snapshot } from "./fake-env.js"

describe("statusChecks", () => {
  it("warns when no model set exists and reports clean health/parked rows", () => {
    expect(statusChecks(snapshot())).toEqual([
      {
        state: "warning",
        message: "No model sets: Adaptive defers to OpenCode",
        action: "Create a set in /adaptive → Model sets.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
  })

  it("warns when selectable usable sets exist but no default is set", () => {
    const checks = statusChecks(
      snapshot({
        sets: [setStatus({ id: "coding", label: "Coding", resources: [resource()] })],
      }),
    )
    expect(checks).toEqual([
      {
        state: "warning",
        message: "No default set: the agent may choose one, or set a default",
        action: "Make a model set the default in /adaptive → Model sets.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
  })

  it("warns about an empty default set", () => {
    const checks = statusChecks(
      snapshot({
        sets: [
          setStatus({
            id: "standard",
            label: "Standard",
            isDefault: true,
            resources: [],
          }),
        ],
      }),
    )
    expect(checks).toEqual([
      {
        state: "warning",
        message: 'default set "Standard": no configured models',
        action: "Add a model in /adaptive → Model sets.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
  })

  it("warns about empty non-default selectable sets but not Pin-only or missing sets", () => {
    const checks = statusChecks(
      snapshot({
        sets: [
          setStatus({
            id: "standard",
            label: "Standard",
            isDefault: true,
            resources: [resource()],
          }),
          setStatus({ id: "empty", label: "Empty", resources: [] }),
          setStatus({
            id: "pin-only",
            label: "Pin only",
            resources: [],
            agentSelectable: false,
          }),
        ],
      }),
    )
    expect(checks).toEqual([
      {
        state: "warning",
        message: 'set "Empty": no configured models',
        action: "Add a model in /adaptive → Model sets.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
  })

  it("warns when only Pin-only sets are usable", () => {
    const checks = statusChecks(
      snapshot({
        sets: [
          setStatus({
            id: "pin-only",
            label: "Pin only",
            resources: [resource()],
            agentSelectable: false,
          }),
        ],
      }),
    )
    expect(checks).toEqual([
      {
        state: "warning",
        message: "No set the agent can choose: pin a set to use Adaptive",
        action: "Pin a set or let the agent choose after adding a selectable set.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
  })

  it("errors on sets deleted under a pin or parked work", () => {
    const checks = statusChecks(
      snapshot({
        sets: [
          setStatus({
            id: "standard",
            label: "Standard",
            isDefault: true,
            resources: [resource()],
          }),
          setStatus({ id: "gone", label: "gone", exists: false, resources: [] }),
        ],
      }),
    )
    expect(checks).toEqual([
      {
        state: "error",
        message: 'set "gone": deleted but still referenced by a pin or parked work',
        action: "Choose another pin, clear the pin, or cancel the parked work.",
      },
      { state: "ok", message: "Health: no models limited" },
      { state: "ok", message: "No parked work" },
    ])
  })

  it("counts each limited model once and reports parked work counts", () => {
    const limited = resource({ health: "quota_exhausted" })
    const checks = statusChecks(
      snapshot({
        sets: [
          setStatus({
            id: "standard",
            label: "Standard",
            isDefault: true,
            resources: [
              limited,
              limited,
              resource({
                ref: { providerID: "prov", id: "b" },
                health: "unavailable",
              }),
            ],
          }),
        ],
        parked: 1,
      }),
    )
    expect(checks).toEqual([
      {
        state: "ok",
        message: "Health: 2 models limited",
        action: "Check /adaptive → Diagnostics → Health; reset only after checking the provider.",
      },
      {
        state: "ok",
        message: "1 parked task",
        action: "Use /adaptive → Diagnostics → Parked work in the waiting session.",
      },
    ])
    expect(
      statusChecks(
        snapshot({
          sets: [
            setStatus({
              id: "standard",
              label: "Standard",
              isDefault: true,
              resources: [limited],
            }),
          ],
          parked: 3,
        }),
      ).map((check) => check.message),
    ).toEqual(["Health: 1 model limited", "3 parked tasks"])
  })
})

describe("doctorLines", () => {
  it("leads with a verdict, then problems first", () => {
    expect(doctorLines([{ state: "error", message: "bad", action: "fix" }])).toEqual([
      "1 to fix · 0 to check · 0 OK",
      "FIX bad",
      "  fix",
    ])
    expect(
      doctorLines([
        { state: "ok", message: "fine" },
        { state: "warning", message: "meh" },
        { state: "error", message: "bad" },
      ]),
    ).toEqual(["1 to fix · 1 to check · 1 OK", "FIX bad", "CHECK meh", "OK fine"])
    expect(doctorLines([{ state: "ok", message: "fine" }])).toEqual(["All 1 checks OK", "OK fine"])
  })
})
