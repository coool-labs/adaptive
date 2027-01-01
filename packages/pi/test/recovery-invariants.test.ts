// covers: ["ADP-010", "ADP-011", "ADP-013", "ADP-015", "ADP-061", "ADP-065"]
import { readFileSync } from "node:fs"
import fc from "fast-check"
import { expect, it } from "vitest"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import { classifyFailure } from "@coool/adaptive-core/health/classifier/classify"
import { FAILURE_CATEGORIES } from "@coool/adaptive-core/health/classifier/types"
import { failureEvidence } from "../src/evidence.js"
import {
  CONTINUATION_TYPE,
  MAX_RESTARTS_PER_TASK,
  parkingAfterRun,
  planRoute,
  restartAfterRun,
  type BranchEntry,
  type TaskState,
} from "../src/task.js"

interface CorpusEntry {
  readonly stopReason: string
  readonly errorMessage?: string
}

const corpus = JSON.parse(
  readFileSync(new URL("fixtures/pi-errors/1.5.0.json", import.meta.url), "utf8"),
) as readonly CorpusEntry[]

const models = [
  { providerID: "local", id: "q" },
  { providerID: "local", id: "s" },
  { providerID: "local", id: "a" },
]
const [quick, standard, advanced] = models
const settings = {
  ...defaultSettings(),
  mode: "active" as const,
  sets: defaultSettings().sets.map((set) => {
    let setModels: NonNullable<typeof quick>[]
    if (set.id === "quick") setModels = quick === undefined ? [] : [quick]
    else if (set.id === "standard") setModels = standard === undefined ? [] : [standard]
    else setModels = advanced === undefined ? [] : [advanced]
    return {
      ...set,
      models: setModels,
    }
  }),
}
const initial: TaskState = {
  version: 2,
  task: "task",
  unit: "unit",
  route: { kind: "set", id: "standard" },
  restarts: 0,
  tried: [],
}

function ids(): () => string {
  let next = 0
  return () => `id-${String(++next)}`
}

function routerState(state: TaskState): BranchEntry {
  return {
    type: "custom",
    customType: "pi.virtual-model-state",
    data: { provider: "adaptive", modelId: "auto", state },
  }
}

/** The branch Pi holds when a run settles on `entry`, served by the set's standard model. */
function settled(state: TaskState, entry: CorpusEntry): BranchEntry[] {
  return [
    routerState(state),
    { type: "message", message: { role: "user" } },
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "local",
        model: "s",
        stopReason: entry.stopReason,
        ...(entry.errorMessage === undefined ? {} : { errorMessage: entry.errorMessage }),
      },
    },
  ]
}

function afterRunInput(branch: BranchEntry[], newId: () => string) {
  return { id: "auto" as const, settings, branch, newId }
}

function decisions(state: TaskState, entry: CorpusEntry) {
  const input = afterRunInput(settled(state, entry), ids())
  return {
    restart: restartAfterRun(input),
    parking: parkingAfterRun(input),
  }
}

function classified(entry: CorpusEntry) {
  return classifyFailure(failureEvidence(entry))
}

it("derives recovery only from the labelled Pi error corpus, never escalating capability failures", () => {
  const seen = new Set<string>()
  const none = { restart: undefined, parking: undefined }
  for (const entry of corpus) {
    const classification = classified(entry)
    seen.add(classification.category)
    const label = `${classification.category}: ${entry.errorMessage ?? entry.stopReason}`
    const fresh = decisions(initial, entry)
    const spent = decisions({ ...initial, restarts: MAX_RESTARTS_PER_TASK }, entry)
    // Only stopReason "error" is evidence of anything: a user abort is not a failure.
    const failed = entry.stopReason === "error"
    const infra = failed && classification.failoverEligible

    expect(fresh.restart !== undefined, label).toBe(infra)
    expect(fresh.parking, label).toBeUndefined()
    expect(spent.parking !== undefined, label).toBe(infra)
    expect(spent.restart, label).toBeUndefined()
    if (!infra) {
      expect(fresh, label).toEqual(none)
      expect(spent, label).toEqual(none)
    }
    for (const recovery of [fresh.restart, spent.parking])
      if (recovery !== undefined)
        expect(recovery.route, label).toEqual({ kind: "set", id: "standard" })

    const retry = planRoute({
      id: "auto",
      reason: "retry",
      state: initial,
      branch: [],
      settings,
      sessionPin: { kind: "off" },
      failed: { model: standard ?? { providerID: "local", id: "s" }, message: entry },
      newId: ids(),
    })
    expect(retry.routing.kind, label).toBe("set")
    expect(retry.sticky, label).toBe(!infra)
    expect(retry.exclude.length, label).toBe(infra ? 1 : 0)
    if (infra) expect(retry.state?.tried).toHaveLength(1)
  }
  // The corpus must keep exercising every category the policy distinguishes.
  expect([...seen].sort()).toEqual([...FAILURE_CATEGORIES].sort())
})

/**
 * Simulates Pi settling runs one after another on whatever the corpus throws
 * at a single task, applying exactly the recovery chain `afterRun` applies
 * (restart, else park) and the continuation that follows.
 */
function chain(entries: readonly CorpusEntry[]) {
  let state = initial
  const next = ids()
  const trace = { restarts: 0, parks: 0, routes: [state.route?.id] }
  for (const entry of entries) {
    const branch = settled(state, entry)
    const input = afterRunInput(branch, next)
    const recovery = restartAfterRun(input)
    if (recovery === undefined) {
      // Parking waits for a reset and ends the immediate chain; so does everything else.
      if (parkingAfterRun(input) !== undefined) trace.parks += 1
      break
    }
    trace.restarts += 1
    const continuation: BranchEntry = {
      type: "custom_message",
      customType: CONTINUATION_TYPE,
      details: recovery,
    }
    const unit = planRoute({
      id: "auto",
      reason: "continuation",
      state,
      branch: [...branch, continuation],
      settings,
      sessionPin: { kind: "off" },
      newId: next,
    })
    if (unit.state === undefined) throw new Error("an owned continuation must start a unit")
    expect(unit.state.route).toEqual({ kind: "set", id: "standard" })
    expect(unit.state.task).toBe(state.task)
    state = unit.state
    trace.routes.push(state.route?.id)
  }
  return trace
}

it("bounds immediate recovery per task and never changes model sets, whatever fails", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...corpus), { maxLength: 40 }), (entries) => {
      const trace = chain(entries)
      expect(trace.restarts).toBeLessThanOrEqual(MAX_RESTARTS_PER_TASK)
      expect(trace.parks).toBeLessThanOrEqual(1)
      expect(new Set(trace.routes)).toEqual(new Set(["standard"]))
    }),
    { numRuns: 300 },
  )
})

it("never escalates a task whose every failure is infrastructure, however long it keeps failing", () => {
  const infrastructure = corpus.filter(
    (entry) => entry.stopReason === "error" && classified(entry).failoverEligible,
  )
  expect(infrastructure.length).toBeGreaterThan(3)
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...infrastructure), { minLength: 1, maxLength: 40 }),
      (entries) => {
        const trace = chain(entries)
        expect(trace.restarts).toBe(Math.min(entries.length, MAX_RESTARTS_PER_TASK))
        expect(new Set(trace.routes)).toEqual(new Set(["standard"]))
      },
    ),
  )
})
