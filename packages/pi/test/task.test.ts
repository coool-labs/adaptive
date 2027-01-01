import { expect, it } from "vitest"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import {
  branchState,
  CONTINUATION_TYPE,
  infraFailure,
  MAX_RESTARTS_PER_TASK,
  parkingAfterRun,
  parseTaskState,
  pendingAgentSelection,
  pendingRecovery,
  planRoute,
  restartAfterRun,
  SELECT_SET_TOOL,
  servedTask,
  startTask,
  type BranchEntry,
  type TaskState,
} from "../src/task.js"

const quick = { providerID: "local", id: "q" }
const standard = { providerID: "local", id: "s" }
const state: TaskState = {
  version: 2,
  task: "t1",
  unit: "u1",
  route: { kind: "set", id: "standard" },
  restarts: 0,
  tried: [],
}
function settingsFor(overrides: Partial<Settings> = {}): Settings {
  const base = defaultSettings()
  return {
    ...base,
    ...overrides,
    sets: base.sets.map((set) => {
      if (set.id === "standard") return { ...set, models: [standard] }
      if (set.id === "quick") return { ...set, models: [quick] }
      return set
    }),
  }
}
const settings = settingsFor({ mode: "active" })

function ids(): () => string {
  let next = 0
  return () => {
    next += 1
    return `id-${String(next)}`
  }
}
function routerState(id: string, value: unknown): BranchEntry {
  return {
    type: "custom",
    customType: "pi.virtual-model-state",
    data: { provider: "adaptive", modelId: id, state: value },
  }
}
const user: BranchEntry = { type: "message", message: { role: "user" } }
function toolResult(toolName: string, details: unknown): BranchEntry {
  return { type: "message", message: { role: "toolResult", toolName, details } }
}
function failure(errorMessage?: string, extra: object = {}): BranchEntry {
  return {
    type: "message",
    message: {
      role: "assistant",
      provider: "local",
      model: "s",
      stopReason: "error",
      ...(errorMessage === undefined ? {} : { errorMessage }),
      ...extra,
    },
  }
}
function continuation(details: unknown): BranchEntry {
  return { type: "custom_message", customType: CONTINUATION_TYPE, details }
}

it("parses persisted v2 task state and migrates legacy v1 tier state", () => {
  expect(parseTaskState(undefined)).toBeUndefined()
  expect(parseTaskState(state)).toEqual(state)
  expect(parseTaskState({ ...state, consumed: "k", hops: 2, wakes: 1, wakeToken: "w" })).toEqual({
    ...state,
    consumed: "k",
    hops: 2,
    wakes: 1,
    wakeToken: "w",
  })
  expect(parseTaskState({ ...state, tried: [{ ...standard, variant: "high" }] })).toEqual({
    ...state,
    tried: [{ ...standard, variant: "high" }],
  })
  expect(
    parseTaskState({
      version: 1,
      task: "t1",
      unit: "u1",
      tier: "advanced",
      escalations: 2,
      restarts: 1,
      tried: [],
    }),
  ).toEqual({
    version: 2,
    task: "t1",
    unit: "u1",
    route: { kind: "set", id: "advanced" },
    restarts: 1,
    tried: [],
  })
  expect(() => parseTaskState(null)).toThrow("version must be 2")
  expect(() => parseTaskState({ ...state, version: 3 })).toThrow("version must be 2")
  expect(() => parseTaskState({ ...state, consumed: "" })).toThrow(
    "consumed must be a non-empty string",
  )
  expect(() => parseTaskState({ ...state, consumed: 3 })).toThrow("consumed")
  expect(() => parseTaskState({ ...state, task: "" })).toThrow("task must be a non-empty string")
  expect(() => parseTaskState({ ...state, unit: 1 })).toThrow("unit must be a non-empty string")
  expect(() => parseTaskState({ ...state, route: { kind: "tier", tier: "quick" } })).toThrow(
    "route must be a model set route",
  )
  expect(() => parseTaskState({ ...state, route: { kind: "set", id: "bad id" } })).toThrow(
    "route must be a model set route",
  )
  expect(() => parseTaskState({ ...state, route: null })).toThrow("route must be a model set route")
  expect(() => parseTaskState({ ...state, restarts: -1 })).toThrow(
    "restarts must be a non-negative integer",
  )
  expect(() => parseTaskState({ ...state, tried: undefined })).toThrow("tried must be an array")
  expect(() => parseTaskState({ ...state, tried: [{ providerID: "local" }] })).toThrow(
    "Adaptive task state: tried[0]: id must be a non-empty string",
  )
  expect(() => parseTaskState({ ...state, tried: [{ ...standard, variant: "" }] })).toThrow(
    "variant must be a non-empty string",
  )
  expect(() => parseTaskState({ ...state, hops: -1 })).toThrow("hops")
  expect(() => parseTaskState({ ...state, wakes: "1" })).toThrow("wakes")
  expect(() => parseTaskState({ ...state, wakeToken: "" })).toThrow("wakeToken")
  expect(() => parseTaskState({ ...state, wakeToken: 1 })).toThrow("wakeToken")
  expect(
    parseTaskState({
      version: 1,
      task: "t1",
      unit: "u1",
      tier: "quick",
      restarts: 0,
      tried: [],
      consumed: "k",
    }),
  ).toMatchObject({ consumed: "k" })
  for (const consumed of ["", 3])
    expect(() =>
      parseTaskState({
        version: 1,
        task: "t1",
        unit: "u1",
        tier: "quick",
        restarts: 0,
        tried: [],
        consumed,
      }),
    ).toThrow("consumed")
  for (const tier of ["ultra", 1, undefined])
    expect(() =>
      parseTaskState({ version: 1, task: "t", unit: "u", tier, restarts: 0, tried: [] }),
    ).toThrow("tier must be quick, standard, or advanced")
})

it("reads the latest router state of the matching virtual model only", () => {
  const later = { ...state, unit: "u2" }
  const branch = [
    routerState("auto", state),
    routerState("quick", { ...state, route: { kind: "set", id: "quick" } }),
    {
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { provider: "x", modelId: "auto" },
    },
    { type: "custom", customType: "other", data: { provider: "adaptive", modelId: "auto" } },
    routerState("auto", later),
  ]
  expect(branchState(branch, "auto")).toEqual(later)
  expect(branchState(branch, "quick")?.route).toEqual({ kind: "set", id: "quick" })
  expect(branchState(branch, "advanced")).toBeUndefined()
  expect(branchState([], "auto")).toBeUndefined()
})

it("reads one pending agent set selection for the next prompt and replaces it with a later valid call", () => {
  expect(pendingAgentSelection([])).toBeUndefined()
  expect(pendingAgentSelection([user, toolResult(SELECT_SET_TOOL, { setId: "advanced" })])).toBe(
    "advanced",
  )
  expect(
    pendingAgentSelection([
      user,
      toolResult(SELECT_SET_TOOL, { setId: "quick" }),
      toolResult(SELECT_SET_TOOL, { setId: "bad id" }),
      toolResult("other", { setId: "standard" }),
      { type: "message", message: { role: "assistant", details: { setId: "standard" } } },
      toolResult(SELECT_SET_TOOL, { setId: "standard" }),
    ]),
  ).toBe("standard")
  // A later prompt consumes it: it never becomes sticky.
  expect(
    pendingAgentSelection([
      user,
      toolResult(SELECT_SET_TOOL, { setId: "advanced" }),
      user,
      routerState("auto", state),
      user,
    ]),
  ).toBeUndefined()
  // The incoming prompt may already be on the branch when it is routed.
  expect(
    pendingAgentSelection([user, toolResult(SELECT_SET_TOOL, { setId: "advanced" }), user]),
  ).toBe("advanced")
  // A later session mode/pin write clears the pending selection.
  expect(
    pendingAgentSelection([
      user,
      toolResult(SELECT_SET_TOOL, { setId: "advanced" }),
      { type: "custom", customType: "adaptive.session", data: { version: 2, mode: "observe" } },
      user,
    ]),
  ).toBeUndefined()
})

it("accepts only our latest unconsumed continuation for the current task", () => {
  const recovery = {
    task: "t1",
    token: "k1",
    route: { kind: "set", id: "advanced" },
    restarts: 1,
    tried: [standard],
  }
  expect(pendingRecovery([continuation(recovery)], undefined)).toBeUndefined()
  expect(pendingRecovery([], state)).toBeUndefined()
  expect(pendingRecovery([continuation(recovery)], state)).toEqual(recovery)
  expect(pendingRecovery([continuation(recovery), user], state)).toBeUndefined()
  expect(
    pendingRecovery(
      [continuation(recovery), { type: "custom_message", customType: "other" }],
      state,
    ),
  ).toBeUndefined()
  expect(pendingRecovery([continuation(recovery), routerState("auto", state)], state)).toEqual(
    recovery,
  )
  expect(pendingRecovery([continuation(recovery)], { ...state, task: "t2" })).toBeUndefined()
  expect(pendingRecovery([continuation(recovery)], { ...state, consumed: "k1" })).toBeUndefined()
  // Legacy continuation details migrate their tier to a set route.
  expect(
    pendingRecovery(
      [continuation({ task: "t1", token: "k2", tier: "quick", restarts: 0, tried: [] })],
      state,
    ),
  ).toEqual({
    task: "t1",
    token: "k2",
    route: { kind: "set", id: "quick" },
    restarts: 0,
    tried: [],
  })
  expect(() => pendingRecovery([continuation({ ...recovery, token: "" })], state)).toThrow(
    "Adaptive continuation: token must be a non-empty string",
  )
  expect(() =>
    pendingRecovery([continuation({ ...recovery, route: { kind: "set", id: "bad id" } })], state),
  ).toThrow("route must be a model set route")
  expect(() =>
    pendingRecovery([continuation({ ...recovery, tier: "ultra", route: undefined })], state),
  ).toThrow("tier must be quick, standard, or advanced")
})

it("plans new tasks with pin precedence, pending selection revalidation, and default fallbacks", () => {
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state,
      branch: [],
      settings,
      sessionPin: { kind: "off" },
      newId: ids(),
    }),
  ).toEqual({
    routing: { kind: "set", id: "standard", source: "default" },
    route: { kind: "set", id: "standard" },
    sticky: false,
    exclude: [],
    state: {
      version: 2,
      task: "id-1",
      unit: "id-2",
      route: { kind: "set", id: "standard" },
      restarts: 0,
      tried: [],
    },
  })
  const steered = [toolResult(SELECT_SET_TOOL, { setId: "quick" })]
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: steered,
      settings,
      sessionPin: { kind: "off" },
      newId: ids(),
    }).routing,
  ).toEqual({ kind: "set", id: "quick", source: "agent-selection" })
  // Session and global pins win over pending selection.
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: steered,
      settings,
      sessionPin: { kind: "set", setId: "standard" },
      newId: ids(),
    }).routing,
  ).toEqual({ kind: "set", id: "standard", source: "session-pin" })
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: steered,
      settings: { ...settings, pin: { kind: "model", model: quick } },
      sessionPin: { kind: "off" },
      newId: ids(),
    }),
  ).toMatchObject({ routing: { kind: "pin", model: quick }, route: undefined })
  // Invalid pending selection is discarded at the boundary.
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: [toolResult(SELECT_SET_TOOL, { setId: "missing" })],
      settings,
      sessionPin: { kind: "off" },
      newId: ids(),
    }).routing,
  ).toEqual({ kind: "set", id: "standard", source: "default" })
  // A missing/empty default defers to the host.
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: [],
      settings: { ...settings, defaultSetId: null },
      sessionPin: { kind: "off" },
      newId: ids(),
    }).routing,
  ).toEqual({ kind: "defer", reason: "no-default" })
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: [],
      settings: {
        ...settings,
        sets: settings.sets.map((set) => (set.id === "standard" ? { ...set, models: [] } : set)),
      },
      sessionPin: { kind: "off" },
      newId: ids(),
    }).routing,
  ).toEqual({ kind: "defer", reason: "default-empty" })
})

it("plans resumed parked input without starting a fresh task", () => {
  const resumed: TaskState = { ...state, wakes: 1, wakeToken: "w" }
  const plan = planRoute({
    id: "auto",
    reason: "user",
    state: undefined,
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    resumed,
    newId: ids(),
  })
  expect(plan.state).toMatchObject({ task: "t1", unit: "u1", wakes: 1, wakeToken: "w" })
  expect(plan.exclude).toEqual([])
  const modelPinned = planRoute({
    id: "auto",
    reason: "user",
    state: undefined,
    branch: [],
    settings: { ...settings, pin: { kind: "model", model: standard } },
    sessionPin: { kind: "off" },
    resumed,
    newId: ids(),
  })
  expect(modelPinned.route).toBeUndefined()
  expect(modelPinned.state?.route).toBeUndefined()
})

it("keeps continuations, retries and direct requests within the task's set", () => {
  const continued = planRoute({
    id: "auto",
    reason: "continuation",
    state,
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    newId: ids(),
  })
  expect(continued).toEqual({
    routing: { kind: "set", id: "standard", source: "session-pin" },
    route: { kind: "set", id: "standard" },
    sticky: true,
    exclude: [],
    state,
  })
  const sticky = planRoute({
    id: "auto",
    reason: "continuation",
    state,
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    previous: standard,
    newId: ids(),
  })
  expect(sticky).toMatchObject({
    routing: { kind: "pin", model: standard },
    sticky: true,
    route: { kind: "set", id: "standard" },
    state,
  })
  const direct = planRoute({
    id: "auto",
    reason: "direct",
    state: undefined,
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    newId: ids(),
  })
  expect(direct).toMatchObject({ routing: { kind: "set", id: "standard", source: "default" } })
  const retry = planRoute({
    id: "auto",
    reason: "retry",
    state,
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    failed: { model: standard, message: { stopReason: "error", errorMessage: "503" } },
    newId: ids(),
  })
  expect(retry).toMatchObject({
    sticky: false,
    exclude: [standard],
    state: { tried: [standard], hops: 1 },
  })
  const deduped = planRoute({
    id: "auto",
    reason: "retry",
    state: { ...state, tried: [standard] },
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    failed: {
      model: { ...standard, variant: "high" },
      message: { stopReason: "error", errorMessage: "503" },
    },
    newId: ids(),
  })
  expect(deduped.state?.tried).toHaveLength(1)
  // Retrying a model-pinned task never moves to another model.
  const pinned = planRoute({
    id: "auto",
    reason: "retry",
    state: { ...state, route: undefined },
    branch: [],
    settings: { ...settings, pin: { kind: "model", model: standard } },
    sessionPin: { kind: "off" },
    failed: { model: standard, message: { stopReason: "error", errorMessage: "503" } },
    newId: ids(),
  })
  expect(pinned).toMatchObject({
    routing: { kind: "pin", model: standard },
    sticky: true,
    exclude: [],
  })
  const auth = planRoute({
    id: "auto",
    reason: "retry",
    state,
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    failed: { model: standard, message: { stopReason: "error", errorMessage: "401 invalid" } },
    newId: ids(),
  })
  expect(auth).toMatchObject({ sticky: true, exclude: [], state })
})

it("drops a stored set route when a model pin wins over retry or recovery", () => {
  const pinned = { ...settings, pin: { kind: "model" as const, model: standard } }
  const retry = planRoute({
    id: "auto",
    reason: "retry",
    state: { ...state, route: { kind: "set", id: "standard" } },
    branch: [],
    settings: pinned,
    sessionPin: { kind: "off" },
    failed: { model: standard, message: { stopReason: "error", errorMessage: "503" } },
    newId: ids(),
  })
  expect(retry).toMatchObject({ routing: { kind: "pin", model: standard }, route: undefined })
  expect(retry.state?.route).toBeUndefined()
  const recovery = {
    task: "t1",
    token: "k-r",
    route: { kind: "set", id: "standard" },
    restarts: 0,
    tried: [],
  }
  const continued = planRoute({
    id: "auto",
    reason: "continuation",
    state,
    branch: [continuation(recovery)],
    settings: pinned,
    sessionPin: { kind: "off" },
    newId: ids(),
  })
  expect(continued.route).toBeUndefined()
  expect(continued.state?.route).toBeUndefined()
})

it("carries wake counters through an immediate restart recovery", () => {
  const branch = [
    routerState("auto", { ...state, wakes: 2, wakeToken: "w" }),
    user,
    failure("503 status code"),
  ]
  expect(restartAfterRun(afterRunInput(branch))).toMatchObject({ wakes: 2, wakeToken: "w" })
})

it("turns an owned continuation into a new unit of the same task exactly once", () => {
  const recovery = {
    task: "t1",
    token: "k1",
    route: { kind: "set", id: "quick" },
    restarts: 1,
    wakes: 2,
    wakeToken: "w",
    tried: [standard],
  }
  const branch = [continuation(recovery)]
  const plan = planRoute({
    id: "auto",
    reason: "continuation",
    state,
    branch,
    settings,
    sessionPin: { kind: "off" },
    newId: ids(),
  })
  expect(plan).toEqual({
    routing: { kind: "set", id: "quick", source: "session-pin" },
    route: { kind: "set", id: "quick" },
    sticky: false,
    exclude: [standard],
    state: {
      version: 2,
      task: "t1",
      unit: "id-1",
      route: { kind: "set", id: "quick" },
      restarts: 1,
      wakes: 2,
      wakeToken: "w",
      tried: [standard],
      consumed: "k1",
    },
  })
  const again = planRoute({
    id: "auto",
    reason: "continuation",
    state: plan.state,
    branch,
    settings,
    sessionPin: { kind: "off" },
    newId: ids(),
  })
  expect(again.state).toBe(plan.state)
  expect(again.sticky).toBe(true)
})

it("holds a task whose stored set disappeared instead of rerouting it", () => {
  const plan = planRoute({
    id: "auto",
    reason: "continuation",
    state: { ...state, route: { kind: "set", id: "gone" } },
    branch: [],
    settings,
    sessionPin: { kind: "off" },
    newId: ids(),
  })
  expect(plan.routing).toEqual({
    kind: "broken-pin",
    scope: "session",
    setId: "gone",
    reason: "missing",
  })
  expect(plan.route).toEqual({ kind: "set", id: "gone" })
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: [],
      settings: {
        ...settings,
        sets: settings.sets.map((set) => (set.id === "standard" ? { ...set, models: [] } : set)),
      },
      sessionPin: { kind: "off" },
      resumed: state,
      newId: ids(),
    }).routing,
  ).toEqual({ kind: "broken-pin", scope: "session", setId: "standard", reason: "empty" })
})

it("starts tasks with or without a set route and classifies failover-eligible failures", () => {
  expect(startTask(undefined, ids())).toMatchObject({ version: 2, restarts: 0, tried: [] })
  expect(startTask({ kind: "set", id: "q" }, ids()).route).toEqual({ kind: "set", id: "q" })
  expect(infraFailure({ stopReason: "error", errorMessage: "503 status code" })).toBeDefined()
  expect(
    infraFailure({ stopReason: "error", errorMessage: "prompt is too long: 9 > 8" }),
  ).toBeUndefined()
})

function afterRunInput(branch: readonly BranchEntry[], settingsOverride: Settings = settings) {
  return { id: "auto" as const, settings: settingsOverride, branch, newId: ids() }
}

it("restarts only infrastructure failures on a set-routed active task, bounded per task", () => {
  const branch = [routerState("auto", state), user, failure("503 status code")]
  const recovery = restartAfterRun(afterRunInput(branch))
  expect(recovery).toEqual({
    task: "t1",
    token: "id-1",
    route: { kind: "set", id: "standard" },
    restarts: 1,
    tried: [standard],
  })
  expect(
    restartAfterRun(
      afterRunInput([
        routerState("auto", { ...state, restarts: MAX_RESTARTS_PER_TASK }),
        user,
        failure("503"),
      ]),
    ),
  ).toBeUndefined()
  expect(
    restartAfterRun(
      afterRunInput([routerState("auto", state), user, failure("503")], {
        ...settings,
        mode: "observe",
      }),
    ),
  ).toBeUndefined()
  expect(
    restartAfterRun(
      afterRunInput([routerState("auto", state), user, failure("prompt is too long")]),
    ),
  ).toBeUndefined()
  expect(
    restartAfterRun(afterRunInput([routerState("auto", state), user, failure("401")])),
  ).toBeUndefined()
  expect(
    restartAfterRun(
      afterRunInput([
        routerState("auto", state),
        user,
        {
          type: "message",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "503",
            provider: "adaptive",
          },
        },
      ]),
    ),
  ).toBeUndefined()
  expect(
    restartAfterRun(
      afterRunInput([routerState("auto", { ...state, route: undefined }), user, failure("503")]),
    ),
  ).toBeUndefined()
  expect(restartAfterRun(afterRunInput([routerState("auto", state), user]))).toBeUndefined()
  expect(
    restartAfterRun(
      afterRunInput([
        routerState("auto", state),
        user,
        failure("503", { provider: undefined, model: undefined }),
      ]),
    ),
  ).toMatchObject({ tried: [] })
})

it("parks a spent restart budget, counting wakes only for woken lineages", () => {
  const spent = { ...state, restarts: MAX_RESTARTS_PER_TASK }
  expect(
    parkingAfterRun(afterRunInput([routerState("auto", spent), user, failure("503")])),
  ).toEqual({
    task: "t1",
    token: "id-1",
    route: { kind: "set", id: "standard" },
    restarts: MAX_RESTARTS_PER_TASK,
    wakes: 0,
    tried: [],
  })
  expect(
    parkingAfterRun(
      afterRunInput([
        routerState("auto", { ...spent, wakes: 2, wakeToken: "k" }),
        user,
        failure("503"),
      ]),
    ),
  ).toMatchObject({ wakes: 3, wakeToken: "k" })
  expect(
    parkingAfterRun(afterRunInput([routerState("auto", state), user, failure("503")])),
  ).toBeUndefined()
  expect(
    parkingAfterRun(afterRunInput([routerState("auto", spent), user, failure("401")])),
  ).toBeUndefined()
})

it("serves only a successful wake lineage", () => {
  const success = {
    type: "message",
    message: { role: "assistant", stopReason: "stop" },
  }
  expect(servedTask(afterRunInput([routerState("auto", state), user, success]))).toBe("t1")
  expect(
    servedTask(afterRunInput([routerState("auto", state), user, failure("503")])),
  ).toBeUndefined()
  expect(
    servedTask(
      afterRunInput([routerState("auto", state), user, success], { ...settings, mode: "off" }),
    ),
  ).toBe("t1")
})
