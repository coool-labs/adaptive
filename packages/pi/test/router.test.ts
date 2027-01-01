// covers: ["ADP-004"]
import { expect, it } from "vitest"
import { schedulerHealthKey } from "@coool/adaptive-core/routing/scheduler/types"
import type { RoutingDecision } from "@coool/adaptive-core/routing/set-policy/types"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { ModelSet, Settings } from "@coool/adaptive-core/state/settings/types"
import {
  routeAdmission,
  routeOf,
  routingCandidates,
  VIRTUAL_IDS,
  type RouteInput,
} from "../src/router.js"

const a = { providerID: "faux", id: "a" }
const b = { providerID: "faux", id: "b" }
function sets(models: readonly (typeof a)[]): ModelSet[] {
  return [
    { id: "quick", label: "Quick", description: "", models: [], agentSelectable: true },
    { id: "standard", label: "Standard", description: "", models, agentSelectable: true },
    { id: "advanced", label: "Advanced", description: "", models: [], agentSelectable: true },
  ]
}
const settings: Settings = {
  ...defaultSettings(),
  mode: "active",
  sets: sets([b, a]),
}
const setRoute: RoutingDecision = { kind: "set", id: "standard", source: "default" }
const input: RouteInput = {
  routing: setRoute,
  settings,
  inventory: [a, b].map((ref) => ({
    providerID: ref.providerID,
    modelID: ref.id,
    enabled: true,
    providerEnabled: true,
    variantAvailable: true,
  })),
  demand: {},
  health: {},
  capacity: {},
  exclude: [],
}

it("registers exactly the single intended virtual ID", () => {
  expect(VIRTUAL_IDS).toEqual(["auto"])
})

it("admits within the selected set in user order and keeps exact model pins exact", () => {
  expect(routeAdmission(input)).toMatchObject({ kind: "apply", model: b })
  expect(routeAdmission({ ...input, routing: { kind: "pin", model: a } })).toMatchObject({
    kind: "apply",
    model: a,
    reason: "pin",
  })
  expect(routingCandidates(settings, { kind: "pin", model: a })).toEqual([a])
  expect(routingCandidates(settings, setRoute)).toEqual([b, a])
  expect(
    routingCandidates(settings, {
      kind: "broken-pin",
      scope: "session",
      setId: "x",
      reason: "missing",
    }),
  ).toEqual([])
  expect(routingCandidates(settings, { kind: "defer", reason: "no-default" })).toEqual([])
  expect(routingCandidates(settings, { kind: "set", id: "missing", source: "default" })).toEqual([])
})

it("never borrows from another set and gates compatibility", () => {
  expect(
    routeAdmission({
      ...input,
      settings: { ...settings, sets: sets([]) },
    }),
  ).toMatchObject({ kind: "park", reason: "no-candidates" })
  expect(routeAdmission({ ...input, demand: { tools: true } })).toMatchObject({
    kind: "park",
    reason: "no-compatible-resource",
  })
  expect(
    routeAdmission({
      ...input,
      routing: { kind: "broken-pin", scope: "global", setId: "standard", reason: "missing" },
    }),
  ).toMatchObject({ kind: "park", reason: "broken-pin" })
  expect(
    routeAdmission({ ...input, routing: { kind: "defer", reason: "no-default" } }),
  ).toMatchObject({ kind: "defer", reason: "routing-defer", detail: "no-default" })
})

it("avoids models the unit already failed on, falling back to them when nothing else fits", () => {
  expect(routeAdmission({ ...input, exclude: [b] })).toMatchObject({ kind: "apply", model: a })
  expect(routeAdmission({ ...input, exclude: [b] })).toMatchObject({
    kind: "apply",
    model: a,
    reason: "preferred",
  })
  expect(routeAdmission({ ...input, exclude: [b, a] })).toMatchObject({
    kind: "apply",
    model: b,
  })
  // Health still blocks the fallback: an excluded, limited model is not retried.
  expect(
    routeAdmission({
      ...input,
      exclude: [b],
      health: {
        [schedulerHealthKey(b)]: {
          kind: "blocked",
          reason: "rate-limited",
          key: { providerID: "faux", modelID: "b" },
        },
        [schedulerHealthKey(a)]: {
          kind: "blocked",
          reason: "rate-limited",
          key: { providerID: "faux", modelID: "a" },
        },
      },
    }),
  ).toMatchObject({ kind: "park" })
})

it("maps routing decisions to route references for receipts and parking", () => {
  expect(routeOf(setRoute)).toEqual({ kind: "set", id: "standard" })
  expect(routeOf({ kind: "broken-pin", scope: "session", setId: "gone", reason: "empty" })).toEqual(
    { kind: "set", id: "gone" },
  )
  expect(routeOf({ kind: "pin", model: a })).toBeUndefined()
  expect(routeOf({ kind: "defer", reason: "default-empty" })).toBeUndefined()
})
