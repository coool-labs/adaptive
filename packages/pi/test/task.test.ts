import { expect, it } from "vitest"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import {
  branchState,
  CONTINUATION_TYPE,
  escalationAfterRun,
  parseTaskState,
  pendingRecovery,
  pendingTierRequest,
  planRoute,
  restartAfterRun,
  parkingAfterRun,
  servedTask,
  unitEvidence,
  type BranchEntry,
  type TaskState,
} from "../src/task.js"

const ESCALATE = "adaptive_escalate"
const quick = { providerID: "local", id: "q" }
const standard = { providerID: "local", id: "s" }
const advanced = { providerID: "local", id: "a" }
const settings = {
  ...defaultSettings(),
  mode: "active" as const,
  tiers: { quick: [quick], standard: [standard], advanced: [advanced] },
}
const state: TaskState = {
  version: 1,
  task: "t1",
  unit: "u1",
  tier: "standard",
  escalations: 0,
  restarts: 0,
  tried: [],
}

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
const overflow = "prompt is too long: 250000 tokens > 200000 maximum"

it("parses persisted task state and names the malformed field", () => {
  expect(parseTaskState(undefined)).toBeUndefined()
  expect(parseTaskState(state)).toEqual(state)
  expect(parseTaskState({ ...state, consumed: "k" })).toEqual({ ...state, consumed: "k" })
  expect(() => parseTaskState(null)).toThrow("Adaptive task state: version must be 1")
  expect(() => parseTaskState({ ...state, version: 2 })).toThrow("version must be 1")
  expect(() => parseTaskState({ ...state, consumed: "" })).toThrow(
    "consumed must be a non-empty string",
  )
  expect(() => parseTaskState({ ...state, consumed: 3 })).toThrow("consumed")
  expect(() => parseTaskState({ ...state, task: "" })).toThrow("task must be a non-empty string")
  expect(() => parseTaskState({ ...state, unit: 1 })).toThrow("unit must be a non-empty string")
  expect(() => parseTaskState({ ...state, tier: "ultra" })).toThrow(
    "tier must be quick, standard, or advanced",
  )
  expect(() => parseTaskState({ ...state, tier: 1 })).toThrow("tier must be")
  for (const escalations of [-1, 1.5, "1"])
    expect(() => parseTaskState({ ...state, escalations })).toThrow(
      "escalations must be a non-negative integer",
    )
  expect(() => parseTaskState({ ...state, restarts: -1 })).toThrow(
    "restarts must be a non-negative integer",
  )
  expect(() => parseTaskState({ ...state, tried: undefined })).toThrow("tried must be an array")
  expect(() => parseTaskState({ ...state, tried: [{ providerID: "local" }] })).toThrow(
    "Adaptive task state: tried[0]: id must be a non-empty string",
  )
  expect(() => parseTaskState({ ...state, tried: [standard, "s"] })).toThrow(
    "tried[1]: providerID must be a non-empty string",
  )
  expect(parseTaskState({ ...state, tried: [standard] })).toEqual({ ...state, tried: [standard] })
  expect(parseTaskState({ ...state, hops: 2, wakes: 1 })).toMatchObject({ hops: 2, wakes: 1 })
  expect(() => parseTaskState({ ...state, hops: -1 })).toThrow("hops")
  expect(() => parseTaskState({ ...state, wakes: "1" })).toThrow("wakes")
  expect(() => parseTaskState({ ...state, wakeToken: "" })).toThrow("wakeToken")
  expect(() => parseTaskState({ ...state, wakeToken: 1 })).toThrow("wakeToken")
})

it("reads the latest router state of the matching virtual model only", () => {
  const later = { ...state, unit: "u2" }
  const branch = [
    routerState("auto", state),
    routerState("quick", { ...state, tier: "quick" }),
    {
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { provider: "x", modelId: "auto" },
    },
    { type: "custom", customType: "other", data: { provider: "adaptive", modelId: "auto" } },
    routerState("auto", later),
  ]
  expect(branchState(branch, "auto")).toEqual(later)
  expect(branchState(branch, "quick")?.tier).toBe("quick")
  expect(branchState(branch, "advanced")).toBeUndefined()
  expect(branchState([], "auto")).toBeUndefined()
})

it("keeps an agent tier request only for the task that follows it", () => {
  expect(pendingTierRequest([])).toBeUndefined()
  // Recorded during the latest task: pending for the next prompt.
  expect(pendingTierRequest([user, toolResult("adaptive_tier", { tier: "advanced" })])).toBe(
    "advanced",
  )
  // The latest valid declaration wins; junk results are ignored.
  expect(
    pendingTierRequest([
      user,
      toolResult("adaptive_tier", { tier: "quick" }),
      toolResult("adaptive_tier", { tier: "ultra" }),
      toolResult("adaptive_tier", {}),
      toolResult("other", { tier: "standard" }),
      { type: "message", message: { role: "assistant", details: { tier: "quick" } } },
    ]),
  ).toBe("quick")
  // A later user prompt starts a new task: the declaration is spent once
  // another task boundary follows the prompt it was meant to steer.
  expect(
    pendingTierRequest([
      user,
      toolResult("adaptive_tier", { tier: "advanced" }),
      user,
      routerState("auto", state),
      user,
    ]),
  ).toBeUndefined()
  // The incoming prompt may already be on the branch when it is routed: the
  // declaration still applies to it.
  expect(pendingTierRequest([user, toolResult("adaptive_tier", { tier: "advanced" }), user])).toBe(
    "advanced",
  )
})

it("accepts only our latest unconsumed continuation for the current task", () => {
  const recovery = {
    task: "t1",
    token: "k1",
    tier: "advanced",
    escalations: 1,
    restarts: 0,
    tried: [],
  }
  expect(pendingRecovery([continuation(recovery)], undefined)).toBeUndefined()
  expect(pendingRecovery([], state)).toBeUndefined()
  expect(pendingRecovery([continuation(recovery)], state)).toEqual(recovery)
  // A later conversation entry (user prompt, another extension) invalidates it.
  expect(pendingRecovery([continuation(recovery), user], state)).toBeUndefined()
  expect(
    pendingRecovery(
      [continuation(recovery), { type: "custom_message", customType: "other" }],
      state,
    ),
  ).toBeUndefined()
  // Non-conversation entries (router state, labels) do not.
  expect(pendingRecovery([continuation(recovery), routerState("auto", state)], state)).toEqual(
    recovery,
  )
  expect(pendingRecovery([continuation(recovery)], { ...state, task: "t2" })).toBeUndefined()
  expect(pendingRecovery([continuation(recovery)], { ...state, consumed: "k1" })).toBeUndefined()
  expect(() => pendingRecovery([continuation({ ...recovery, token: "" })], state)).toThrow(
    "Adaptive continuation: token must be a non-empty string",
  )
})

it("plans user prompts as new tasks with the base tier", () => {
  const steered = [toolResult("adaptive_tier", { tier: "advanced" })]
  expect(planRoute({ id: "auto", reason: "user", state, branch: [], newId: ids() })).toEqual({
    tier: "standard",
    sticky: false,
    exclude: [],
    state: {
      version: 1,
      task: "id-1",
      unit: "id-2",
      tier: "standard",
      escalations: 0,
      restarts: 0,
      tried: [],
    },
  })
  expect(
    planRoute({ id: "auto", reason: "user", state: undefined, branch: steered, newId: ids() }).tier,
  ).toBe("advanced")
  // The user's sticky request outranks the agent's one-shot declaration.
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: steered,
      requestedTier: "quick",
      newId: ids(),
    }).tier,
  ).toBe("quick")
  // A declaration recorded before the latest prompt is spent, not sticky.
  expect(
    planRoute({
      id: "auto",
      reason: "user",
      state: undefined,
      branch: [
        user,
        toolResult("adaptive_tier", { tier: "advanced" }),
        user,
        routerState("auto", state),
        user,
      ],
      newId: ids(),
    }).tier,
  ).toBe("standard")
  // A pinned virtual model is a user pin: tier requests never override it.
  expect(
    planRoute({ id: "quick", reason: "user", state: undefined, branch: steered, newId: ids() })
      .tier,
  ).toBe("quick")
})

it("keeps continuations, retries and direct calls in the current unit", () => {
  const escalated = { ...state, tier: "advanced" as const }
  const continued = planRoute({
    id: "auto",
    reason: "continuation",
    state: escalated,
    branch: [],
    newId: ids(),
  })
  expect(continued).toEqual({ tier: "advanced", sticky: true, exclude: [], state: escalated })
  expect(continued.state).toBe(escalated)
  expect(
    planRoute({ id: "quick", reason: "retry", state: undefined, branch: [], newId: ids() }),
  ).toEqual({ tier: "quick", sticky: true, exclude: [], state: undefined })
  expect(planRoute({ id: "advanced", reason: "direct", state, branch: [], newId: ids() })).toEqual({
    tier: "quick",
    sticky: false,
    exclude: [],
    state,
  })
})

it("turns an owned continuation into a new unit of the same task exactly once", () => {
  const branch = [
    continuation({
      task: "t1",
      token: "k1",
      tier: "advanced",
      escalations: 1,
      restarts: 1,
      tried: [standard],
    }),
  ]
  const plan = planRoute({ id: "auto", reason: "continuation", state, branch, newId: ids() })
  expect(plan).toEqual({
    tier: "advanced",
    sticky: false,
    exclude: [standard],
    state: {
      version: 1,
      task: "t1",
      unit: "id-1",
      tier: "advanced",
      escalations: 1,
      restarts: 1,
      tried: [standard],
      consumed: "k1",
    },
  })
  const again = planRoute({
    id: "auto",
    reason: "continuation",
    state: plan.state,
    branch,
    newId: ids(),
  })
  expect(again).toEqual({ tier: "advanced", sticky: true, exclude: [], state: plan.state })
  // A retry of the continued request never re-consumes the token.
  expect(planRoute({ id: "auto", reason: "retry", state, branch, newId: ids() }).sticky).toBe(true)
})

it("collects escalation requests of the current unit only", () => {
  const request = { reason: "too hard", evidence: "tests fail" }
  expect(
    unitEvidence(
      [
        toolResult(ESCALATE, { reason: "old", evidence: "earlier unit" }),
        user,
        toolResult(ESCALATE, request),
        toolResult(ESCALATE, { reason: "" }),
      ],
      ESCALATE,
    ),
  ).toEqual([{ kind: "agent-request", detail: "too hard: tests fail" }])
  expect(
    unitEvidence([toolResult(ESCALATE, request), continuation({}), failure(overflow)], ESCALATE),
  ).toEqual([])
})

function escalation(
  branch: readonly BranchEntry[],
  overrides: Partial<Parameters<typeof escalationAfterRun>[0]> = {},
) {
  return escalationAfterRun({
    id: "auto",
    escalateFromPinned: false,
    settings,
    branch,
    available: [quick, standard, advanced],
    tool: ESCALATE,
    newId: ids(),
    ...overrides,
  })
}

it("escalates a capability failure one tier up within the per-task budget", () => {
  const branch = [routerState("auto", state), user, failure(overflow)]
  expect(escalation(branch)).toEqual({
    task: "t1",
    token: "id-1",
    tier: "advanced",
    escalations: 1,
    restarts: 0,
    tried: [],
  })
  const quickTask = [routerState("auto", { ...state, tier: "quick" }), user, failure(overflow)]
  expect(escalation(quickTask)?.tier).toBe("standard")
  // Missing provider metadata still classifies on the error text.
  expect(
    escalation([
      routerState("auto", { ...state, tier: "quick" }),
      user,
      failure(overflow, { provider: undefined, model: undefined }),
    ])?.tier,
  ).toBe("standard")
})

it("never escalates without capability evidence, budget, ceiling room or candidates", () => {
  const failing = [routerState("auto", state), user, failure(overflow)]
  expect(escalation(failing, { id: "standard" })).toBeUndefined()
  expect(escalation(failing, { settings: { ...settings, mode: "observe" } })).toBeUndefined()
  expect(escalation(failing, { settings: { ...settings, pin: standard } })).toBeUndefined()
  expect(escalation([user, failure(overflow)])).toBeUndefined()
  expect(escalation([routerState("auto", state), user])).toBeUndefined()
  const succeeded = {
    type: "message",
    message: { role: "assistant", stopReason: "stop" },
  }
  expect(
    escalation([
      routerState("auto", state),
      user,
      toolResult(ESCALATE, { reason: "hard", evidence: "x" }),
      succeeded,
    ]),
  ).toBeUndefined()
  expect(
    escalation([routerState("auto", state), user, failure("503 Service Unavailable")]),
  ).toBeUndefined()
  expect(escalation([routerState("auto", state), user, failure()])).toBeUndefined()
  expect(
    escalation([routerState("auto", { ...state, escalations: 2 }), user, failure(overflow)]),
  ).toBeUndefined()
  expect(
    escalation([routerState("auto", { ...state, tier: "advanced" }), user, failure(overflow)]),
  ).toBeUndefined()
  expect(escalation(failing, { available: [standard] })).toBeUndefined()
})

it.each([false, true])(
  "bounds pinned escalation with opt-in %s and capability failures only",
  (escalateFromPinned) => {
    for (const id of ["quick", "standard", "advanced"] as const) {
      const pinned = { ...state, tier: id }
      for (const message of [
        failure(overflow),
        failure("503 Service Unavailable"),
        failure(undefined, { stopReason: "stop" }),
      ]) {
        const recovery = escalation([routerState(id, pinned), user, message], {
          id,
          escalateFromPinned,
        })
        if (escalateFromPinned && id !== "advanced" && message.message?.errorMessage === overflow) {
          expect(recovery).toMatchObject({
            tier: id === "quick" ? "standard" : "advanced",
            escalations: 1,
          })
        } else expect(recovery).toBeUndefined()
      }
      expect(
        escalation([routerState(id, { ...pinned, escalations: 2 }), user, failure(overflow)], {
          id,
          escalateFromPinned,
        }),
      ).toBeUndefined()
      expect(
        escalation([routerState(id, pinned), user, failure(overflow)], {
          id,
          escalateFromPinned,
          settings: { ...settings, pin: standard },
        }),
      ).toBeUndefined()
    }
  },
)

const OUTAGE = "503 status code (no body)"
const QUOTA = "429 You exceeded your current quota, please check your plan and billing details."
function failedMessage(errorMessage: string) {
  return { stopReason: "error", errorMessage }
}

it("carries the automatic-wake budget through both restart and escalation units", () => {
  const input = {
    id: "auto" as const,
    escalateFromPinned: false,
    settings,
    available: [standard, advanced],
    tool: ESCALATE,
    newId: ids(),
  }
  const parked = { ...state, wakes: 2 }
  const escalated = escalationAfterRun({
    ...input,
    branch: [routerState("auto", parked), user, failure(overflow)],
  })
  const restarted = restartAfterRun({
    ...input,
    branch: [routerState("auto", parked), user, failure(QUOTA)],
  })
  expect(escalated?.wakes).toBe(2)
  expect(restarted?.wakes).toBe(2)
  expect(
    planRoute({
      id: "auto",
      reason: "continuation",
      state: parked,
      branch: [continuation(restarted)],
      newId: ids(),
    }).state,
  ).toMatchObject({ wakes: 2 })
})

it("offers parking, not an immediate restart, after the restart budget is spent", () => {
  const input = {
    id: "auto" as const,
    escalateFromPinned: false,
    settings,
    available: [standard],
    tool: ESCALATE,
    newId: ids(),
  }
  expect(parkingAfterRun({ ...input, branch: [] })).toBeUndefined()
  expect(
    parkingAfterRun({ ...input, branch: [routerState("auto", state), user, failure(QUOTA)] }),
  ).toBeUndefined()
  expect(
    parkingAfterRun({
      ...input,
      branch: [routerState("auto", { ...state, restarts: 2 }), user, failure(QUOTA)],
    }),
  ).toMatchObject({ tier: "standard", restarts: 2, wakes: 0 })
  expect(
    parkingAfterRun({
      ...input,
      branch: [routerState("auto", { ...state, restarts: 2, wakes: 3 }), user, failure(QUOTA)],
    }),
  ).toMatchObject({ wakes: 3 })
})

it("burns a wake only when the resumed state carries a wake token", () => {
  const input = {
    id: "auto" as const,
    escalateFromPinned: false,
    settings,
    available: [standard, advanced],
    tool: ESCALATE,
    newId: ids(),
  }
  const resumed = { ...state, restarts: 2, wakes: 1, wakeToken: "p1" }
  // A delivered wake whose run failed again consumes its round and passes the token on.
  expect(
    parkingAfterRun({ ...input, branch: [routerState("auto", resumed), user, failure(QUOTA)] }),
  ).toMatchObject({ wakes: 2, wakeToken: "p1" })
  // A fresh park without a wake token consumes nothing.
  expect(
    parkingAfterRun({
      ...input,
      branch: [routerState("auto", { ...state, restarts: 2 }), user, failure(QUOTA)],
    }),
  ).toMatchObject({ wakes: 0 })
  // Escalation and restart units carry the budget through unchanged.
  const mid = { ...state, restarts: 1, wakes: 1, wakeToken: "p1" }
  const escalated = escalationAfterRun({
    ...input,
    branch: [routerState("auto", mid), user, failure(overflow)],
  })
  const restarted = restartAfterRun({
    ...input,
    branch: [routerState("auto", mid), user, failure(QUOTA)],
  })
  expect(escalated).toMatchObject({ wakes: 1, wakeToken: "p1" })
  expect(restarted).toMatchObject({ wakes: 1, wakeToken: "p1" })
  expect(
    planRoute({
      id: "auto",
      reason: "continuation",
      state: resumed,
      branch: [continuation(restarted)],
      newId: ids(),
    }).state,
  ).toMatchObject({ wakes: 1, wakeToken: "p1" })
})

it("serves a task only when a successful settle concludes its wake lineage", () => {
  const input = {
    id: "auto" as const,
    escalateFromPinned: false,
    settings,
    available: [standard],
    tool: ESCALATE,
    newId: ids(),
  }
  const done: BranchEntry = {
    type: "message",
    message: { role: "assistant", provider: "local", model: "s", stopReason: "stop" },
  }
  // A woken lineage that finished is served by task id.
  expect(
    servedTask({
      ...input,
      branch: [routerState("auto", { ...state, wakeToken: "p1" }), user, done],
    }),
  ).toBe("t1")
  // A failed settle never serves — the recovery chain owns the lineage then.
  expect(
    servedTask({
      ...input,
      branch: [
        routerState("auto", { ...state, wakeToken: "p1" }),
        user,
        failure("429 Too Many Requests"),
      ],
    }),
  ).toBeUndefined()
  // A success without recorded router state carries no lineage to serve.
  expect(servedTask({ ...input, branch: [user, done] })).toBeUndefined()
})

it("redirects a native retry after an infra failure within the tier, avoiding tried models", () => {
  const first = planRoute({
    id: "auto",
    reason: "retry",
    state,
    branch: [],
    failed: { model: standard, message: failedMessage(OUTAGE) },
    newId: ids(),
  })
  expect(first).toEqual({
    tier: "standard",
    sticky: false,
    exclude: [standard],
    state: { ...state, tried: [standard], hops: 1 },
  })
  // The same model failing again in this unit is recorded once.
  const again = planRoute({
    id: "auto",
    reason: "retry",
    state: first.state,
    branch: [],
    failed: { model: standard, message: failedMessage(OUTAGE) },
    newId: ids(),
  })
  expect(again.exclude).toEqual([standard])
  expect(again.state?.tried).toEqual([standard])
  const other = { providerID: "other", id: "s" }
  expect(
    planRoute({
      id: "auto",
      reason: "retry",
      state: first.state,
      branch: [],
      failed: { model: other, message: failedMessage(OUTAGE) },
      newId: ids(),
    }).exclude,
  ).toEqual([standard, other])
})

it("keeps a retry sticky when the failure is not infra or nothing is known", () => {
  for (const failed of [
    { model: standard, message: failedMessage(overflow) },
    { model: standard, message: { stopReason: "aborted" } },
    undefined,
  ])
    expect(
      planRoute({ id: "auto", reason: "retry", state, branch: [], failed, newId: ids() }),
    ).toEqual({ tier: "standard", sticky: true, exclude: [], state })
  expect(
    planRoute({
      id: "quick",
      reason: "retry",
      state: undefined,
      branch: [],
      failed: { model: quick, message: failedMessage(OUTAGE) },
      newId: ids(),
    }),
  ).toEqual({ tier: "quick", sticky: true, exclude: [], state: undefined })
})

function restart(
  branch: readonly BranchEntry[],
  overrides: Partial<Parameters<typeof restartAfterRun>[0]> = {},
) {
  return restartAfterRun({
    id: "standard",
    escalateFromPinned: false,
    settings,
    branch,
    available: [quick, standard, advanced],
    tool: ESCALATE,
    newId: ids(),
    ...overrides,
  })
}

it("restarts a run that ended on an infra failure on the same tier, at most twice per task", () => {
  const quota = [routerState("standard", state), user, failure(QUOTA)]
  expect(restart(quota)).toEqual({
    task: "t1",
    token: "id-1",
    tier: "standard",
    escalations: 0,
    restarts: 1,
    tried: [standard],
  })
  expect(
    restart([routerState("auto", { ...state, restarts: 1 }), user, failure(OUTAGE)], {
      id: "auto",
    }),
  ).toMatchObject({ restarts: 2, tier: "standard" })
  expect(
    restart([routerState("standard", { ...state, restarts: 2 }), user, failure(QUOTA)]),
  ).toBeUndefined()
  // Without provider metadata there is no model to avoid, and the
  // continuation must still parse.
  for (const extra of [{ provider: undefined }, { model: undefined }]) {
    const unnamed = restart([routerState("standard", state), user, failure(QUOTA, extra)])
    expect(unnamed?.tried).toEqual([])
    expect(pendingRecovery([continuation(unnamed)], state)?.token).toBe("id-1")
  }
})

it("never restarts an aborted, capability, successful, pinned or observed run", () => {
  const quota = [routerState("standard", state), user, failure(QUOTA)]
  expect(
    restart([
      routerState("standard", state),
      user,
      { type: "message", message: { role: "assistant", stopReason: "aborted" } },
    ]),
  ).toBeUndefined()
  expect(restart([routerState("standard", state), user, failure(overflow)])).toBeUndefined()
  expect(
    restart([
      routerState("standard", state),
      user,
      failure("401 Incorrect API key provided: sk-***."),
    ]),
  ).toBeUndefined()
  expect(
    restart([
      routerState("standard", state),
      user,
      { type: "message", message: { role: "assistant", stopReason: "stop" } },
    ]),
  ).toBeUndefined()
  // Adaptive's own routing failure is not provider evidence.
  expect(
    restart([
      routerState("standard", state),
      user,
      failure("Adaptive unavailable: all-blocked. Check your tier settings.", {
        provider: "adaptive",
        model: "standard",
      }),
    ]),
  ).toBeUndefined()
  expect(
    restart([
      routerState("standard", state),
      user,
      failure(OUTAGE, { provider: "adaptive", model: "standard" }),
    ]),
  ).toBeUndefined()
  expect(restart(quota, { settings: { ...settings, pin: standard } })).toBeUndefined()
  expect(restart(quota, { settings: { ...settings, mode: "observe" } })).toBeUndefined()
  // Infra evidence is never capability evidence (ADP-013).
  expect(escalation([routerState("auto", state), user, failure(QUOTA)])).toBeUndefined()
})
