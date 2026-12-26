/**
 * The goal watch (ADP-028): a goal can pause with no report reaching the
 * supervisor — the host restarted, the reviewer's own call failed, or the
 * host lost the event while its storage was failing. The eventless watch must
 * bring back exactly the machine-written pauses, on quiet sessions only, and
 * must stay bounded when the same pause keeps returning.
 */
// covers: ["ADP-015", "ADP-025", "ADP-028"]
import { describe, expect, it } from "vitest"

import { GOAL_RESUME_REFILL_MS, CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { WAKE_GRACE_MS } from "@coool/adaptive-core/execution/parking/wake"
import { PARKED_KEY } from "@coool/adaptive-core/state/parked-work/types"
import { processLedger, type ProcessLedger } from "../../src/adapters/opencode/process-ledger.js"
import type { GoalSnapshot, GoalSurface } from "../../src/supervisor/types.js"
import { GOAL_QUIET_MS, GOAL_SWEEP_MS } from "../../src/supervisor/supervisor.js"
import {
  activeStorage,
  FakeScheduler,
  FakeSupervisorSession,
  flush,
  makeSupervisor,
  ref,
  seed,
} from "./helpers.js"
import type { KeyFailStorage } from "./helpers.js"

const CONTINUE = `prompt:s1:${CONTINUATION_PROMPT}`
const MODEL = ref("prov", "a")

/** Goal surface scripted per session; records every read and resume. */
class FakeGoal {
  readonly log: string[] = []
  readonly states = new Map<string, GoalSnapshot | null>()
  failGet = false
  failResume = false
  onGet: ((sessionID: string) => void) | undefined

  readonly source: GoalSurface = {
    get: (sessionID: string) => {
      this.log.push(`get:${sessionID}`)
      this.onGet?.(sessionID)
      if (this.failGet) return Promise.reject(new Error("goal rpc failed"))
      return Promise.resolve(this.states.get(sessionID) ?? null)
    },
    resume: (sessionID: string) => {
      this.log.push(`resume:${sessionID}`)
      if (this.failResume) return Promise.reject(new Error("resume failed"))
      return Promise.resolve()
    },
  }
}

interface Harness {
  clock: { now: number }
  session: FakeSupervisorSession
  storage: KeyFailStorage
  scheduler: FakeScheduler
  goal: FakeGoal
  supervisor: ReturnType<typeof makeSupervisor>
}

function harness(
  options: {
    goal?: FakeGoal
    session?: FakeSupervisorSession
    storage?: KeyFailStorage
    ledger?: ProcessLedger
  } = {},
): Harness {
  const clock = { now: 1_000_000 }
  const session = options.session ?? new FakeSupervisorSession()
  const storage = options.storage ?? activeStorage()
  const scheduler = new FakeScheduler()
  const goal = options.goal ?? new FakeGoal()
  const supervisor = makeSupervisor({
    storage,
    session,
    clock: () => clock.now,
    scheduler,
    goal: goal.source,
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
  })
  return { clock, session, storage, scheduler, goal, supervisor }
}

/** One quiet top-level session (older than the quiet window at every fire). */
function quiet(
  h: Harness,
  id: string,
  extra: { parentID?: string; archived?: number; updated?: number } = {},
): void {
  h.session.sessions.push({
    id,
    ...(extra.parentID === undefined ? {} : { parentID: extra.parentID }),
    time: {
      updated: extra.updated ?? h.clock.now - GOAL_QUIET_MS - 1,
      ...(extra.archived === undefined ? {} : { archived: extra.archived }),
    },
  })
}

/** Let the initial plan settle, then fire the due goal watch. */
async function sweep(h: Harness): Promise<void> {
  await h.supervisor.settings()
  await flush()
  h.clock.now += GOAL_SWEEP_MS
  await h.scheduler.fire()
}

function resumes(goal: FakeGoal): string[] {
  return goal.log.filter((entry) => entry.startsWith("resume:"))
}

describe("goal watch", () => {
  it("resumes a machine-paused goal on a quiet session with no report at all", async () => {
    const h = harness()
    h.goal.states.set("s1", {
      status: "paused",
      reason: "The server restarted while the goal was active",
    })
    quiet(h, "s1")
    await h.supervisor.settings()
    await flush()
    expect(h.scheduler.pending()).toHaveLength(1)
    expect(h.scheduler.pending()[0]?.delayMs).toBe(GOAL_SWEEP_MS)

    h.clock.now += GOAL_SWEEP_MS
    await h.scheduler.fire()

    expect(h.goal.log).toEqual(["get:s1", "resume:s1"])
  })

  it("leaves a deliberate pause paused", async () => {
    const h = harness()
    h.goal.states.set("s1", { status: "paused", reason: "Paused by the user" })
    quiet(h, "s1")
    await sweep(h)
    expect(h.goal.log).toEqual(["get:s1"])
  })

  it("starts a fresh resume budget once the goal is no longer paused", async () => {
    const h = harness()
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    quiet(h, "s1")
    await sweep(h)
    // The active goal clears the spent tokens; its next pause spell gets a
    // full burst instead of inheriting an exhausted budget.
    h.goal.states.set("s1", { status: "active" })
    await sweep(h)
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    await sweep(h)
    expect(resumes(h.goal)).toEqual(["resume:s1", "resume:s1"])
  })

  it("spends a bounded burst and refills one token per quiet period", async () => {
    const h = harness()
    h.goal.states.set("s1", {
      status: "paused",
      reason: "Nothing ran for 30 minutes while the goal waited on background work",
    })
    quiet(h, "s1")
    await h.supervisor.settings()
    await flush()

    for (let attempt = 0; attempt < 4; attempt += 1) {
      h.clock.now += GOAL_SWEEP_MS
      await h.scheduler.fire()
    }
    expect(resumes(h.goal)).toHaveLength(3)
    expect(h.goal.log.at(-1)).toBe("get:s1")

    h.clock.now += GOAL_RESUME_REFILL_MS
    await h.scheduler.fire()
    expect(resumes(h.goal)).toHaveLength(4)
  })

  it("skips children, archived, recent, and unobserved sessions", async () => {
    const h = harness()
    for (const id of ["child", "archived", "recent", "observed", "s1"]) {
      h.goal.states.set(id, { status: "paused", reason: "The goal stopped after an error" })
    }
    quiet(h, "child", { parentID: "parent" })
    quiet(h, "archived", { archived: 1 })
    quiet(h, "recent", { updated: h.clock.now })
    quiet(h, "observed")
    await h.supervisor.setSessionMode("observed", "observe")
    quiet(h, "s1")
    await sweep(h)
    expect(h.goal.log).toEqual(["get:s1", "resume:s1"])
  })

  it("does not watch goals while parked work owns the timer", async () => {
    const storage = activeStorage()
    seed(storage, PARKED_KEY, {
      version: 1,
      parked: [
        {
          id: "s1#1",
          sessionID: "s1",
          route: { kind: "tier", tier: "standard" },
          reason: "all-blocked",
          parkedAt: 5,
        },
      ],
    })
    const h = harness({ storage })
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    quiet(h, "s1")
    await h.supervisor.settings()
    await flush()
    // Parked work's own wake owns the session; the goal leg is suppressed.
    expect(h.scheduler.pending()[0]?.delayMs).toBe(WAKE_GRACE_MS)

    h.clock.now += WAKE_GRACE_MS
    await h.scheduler.fire()
    expect(h.goal.log).toEqual([])
    // The record was popped and its continuation delivered, so the next
    // timer is the goal watch again.
    expect(h.session.log).toContain(CONTINUE)
    expect(h.scheduler.pending()[0]?.delayMs).toBe(GOAL_SWEEP_MS)
  })

  it("leaves the goal of a session whose parked tier is not configured", async () => {
    const storage = activeStorage()
    seed(storage, PARKED_KEY, {
      version: 1,
      parked: [
        {
          id: "s1#1",
          sessionID: "s1",
          route: { kind: "tier", tier: "advanced" },
          reason: "all-blocked",
          parkedAt: 5,
        },
      ],
    })
    const h = harness({ storage })
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    quiet(h, "s1")
    await sweep(h)
    // Held parked work owns the session even when its own wake waits on
    // configuration; the goal watch must not prompt around it.
    expect(h.goal.log).toEqual([])
  })

  it("skips a session with an active unit, a pending recovery, or a pending goal resume", async () => {
    const h = harness()
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    quiet(h, "s1")
    await h.supervisor.settings()
    await flush()
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: h.clock.now - 1,
      model: MODEL,
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: h.clock.now })
    h.clock.now += GOAL_SWEEP_MS
    await h.scheduler.fire()
    expect(h.goal.log).toEqual([])
  })

  it("does not race a recovery it already owns", async () => {
    const session = new FakeSupervisorSession({ holdWait: true })
    const h = harness({ session })
    h.goal.states.set("s1", { status: "paused", reason: "The session failed: quota" })
    quiet(h, "s1")
    await h.supervisor.settings()
    await flush()
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: h.clock.now - 1,
      model: MODEL,
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: h.clock.now })
    await h.supervisor.handleReport({
      kind: "execution-failed",
      sessionID: "s1",
      at: h.clock.now,
      error: { type: "UnknownError", message: "Model quota exhausted" },
    })
    await flush()

    // Recovery is pinned mid-settle: the watch must leave the session alone.
    h.clock.now += GOAL_SWEEP_MS
    await h.scheduler.fire()
    expect(h.goal.log).toEqual([])

    session.releaseWait()
    await flush()
    // The continuation is out; its delivered episode decides the goal.
    h.clock.now += GOAL_SWEEP_MS
    await h.scheduler.fire()
    expect(h.goal.log).toEqual([])
  })

  it("fails open when the session listing or the goal read fails", async () => {
    const failingList = harness({
      session: new FakeSupervisorSession({ failList: true }),
    })
    quiet(failingList, "s1")
    await sweep(failingList)
    expect(failingList.goal.log).toEqual([])

    const failingGoal = harness()
    failingGoal.goal.failGet = true
    quiet(failingGoal, "s1")
    await sweep(failingGoal)
    expect(failingGoal.goal.log).toEqual(["get:s1"])
    expect(failingGoal.scheduler.pending()).toHaveLength(1)
  })

  it("defers to the instance that hears the host", async () => {
    const holder = {}
    const listener = harness({ ledger: processLedger(holder) })
    listener.goal.states.set("s1", {
      status: "paused",
      reason: "The goal stopped after an error",
    })
    quiet(listener, "s1")
    await listener.supervisor.settings()
    await flush()

    const pump = harness({
      storage: listener.storage,
      session: listener.session,
      ledger: processLedger(holder),
      goal: listener.goal,
    })
    await pump.supervisor.handleReport({ kind: "prompt", sessionID: "other" })
    await pump.supervisor.settings()
    await flush()

    // The listener hears nothing: the live pump resumes, it only backs off.
    listener.clock.now += GOAL_SWEEP_MS
    pump.clock.now = listener.clock.now
    await listener.scheduler.fire()
    expect(listener.goal.log).toEqual([])
    await pump.scheduler.fire()
    expect(listener.goal.log).toEqual(["get:s1", "resume:s1"])
  })

  it("stops watching once disposed mid-sweep", async () => {
    const h = harness()
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    h.goal.states.set("s2", { status: "paused", reason: "The goal stopped after an error" })
    quiet(h, "s1")
    quiet(h, "s2")
    await h.supervisor.settings()
    await flush()
    h.goal.onGet = (sessionID) => {
      if (sessionID === "s1") h.supervisor.dispose()
    }
    h.clock.now += GOAL_SWEEP_MS
    await h.scheduler.fire()
    // The current session settles; the next one is not read, and nothing
    // re-arms a watch on a disposed supervisor.
    expect(h.goal.log).toEqual(["get:s1", "resume:s1"])
    expect(h.scheduler.pending()).toEqual([])
  })

  it("treats a goal resume failure as fail-open", async () => {
    const h = harness()
    h.goal.states.set("s1", { status: "paused", reason: "The goal stopped after an error" })
    h.goal.failResume = true
    quiet(h, "s1")
    await sweep(h)
    expect(h.goal.log).toEqual(["get:s1", "resume:s1"])
    expect(h.scheduler.pending()).toHaveLength(1)
  })
})
