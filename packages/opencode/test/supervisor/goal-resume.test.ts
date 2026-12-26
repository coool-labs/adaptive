/**
 * A limit hit pauses the host's goal (`The session failed: ...`) before
 * Adaptive recovers; an owned continuation that lands and succeeds must
 * bring the goal back, while every deliberate pause stays paused (ADP-015,
 * ADP-028).
 */
// covers: ["ADP-015", "ADP-024", "ADP-025", "ADP-028"]
import { describe, expect, it } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { WAKE_GRACE_MS } from "@coool/adaptive-core/execution/parking/wake"
import { DEFAULT_HEALTH_CONFIG } from "@coool/adaptive-core/health/resource-health/types"
import { parseParkedPayload } from "@coool/adaptive-core/state/parked-work/index"
import { makeInfo, wireRef } from "../adapters/opencode/helpers.js"
import {
  FakeScheduler,
  FakeSupervisorSession,
  flush,
  KeyFailStorage,
  makeSupervisor,
  ref,
  seed,
  settingsJSON,
  storedParked,
} from "./helpers.js"
import type { GoalSnapshot, GoalSurface } from "../../src/supervisor/types.js"

const QUOTA_WINDOW = DEFAULT_HEALTH_CONFIG.defaultQuotaWindowMs

const CLAUDE = ref("anthropic", "claude-sonnet-4")
const CODEX = ref("openai", "codex-gpt-5")
const GLM = ref("openrouter", "glm-flash")
const LADDER_INFOS = [makeInfo("anthropic", "claude-sonnet-4"), makeInfo("openai", "codex-gpt-5")]
const DEEP_INFOS = [...LADDER_INFOS, makeInfo("openrouter", "glm-flash")]

const CONTINUE = (sessionID: string): string => `prompt:${sessionID}:${CONTINUATION_PROMPT}`

function ladderStorage(): KeyFailStorage {
  const storage = new KeyFailStorage("unused")
  seed(
    storage,
    "coool.adaptive/settings",
    settingsJSON("active", {
      standard: [wireRef("anthropic", "claude-sonnet-4"), wireRef("openai", "codex-gpt-5")],
    }),
  )
  return storage
}

/** Three-rung standard ladder: the second rung can fail after being reclaimed. */
function deepStorage(): KeyFailStorage {
  const storage = new KeyFailStorage("unused")
  seed(
    storage,
    "coool.adaptive/settings",
    settingsJSON("active", {
      standard: [
        wireRef("anthropic", "claude-sonnet-4"),
        wireRef("openai", "codex-gpt-5"),
        wireRef("openrouter", "glm-flash"),
      ],
    }),
  )
  return storage
}

/** Goal surface that records reads and resumes; the current state is scripted. */
class FakeGoal {
  readonly log: string[] = []
  state: GoalSnapshot | null = null
  failGet = false
  failResume = false

  readonly source: GoalSurface = {
    get: (sessionID: string) => {
      this.log.push(`get:${sessionID}`)
      if (this.failGet) return Promise.reject(new Error("goal rpc failed"))
      return Promise.resolve(this.state)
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
    storage?: KeyFailStorage
    infos?: ReturnType<typeof makeInfo>[]
  } = {},
): Harness {
  const clock = { now: 1_000 }
  const session = new FakeSupervisorSession()
  const storage = options.storage ?? ladderStorage()
  const scheduler = new FakeScheduler()
  const goal = options.goal ?? new FakeGoal()
  const supervisor = makeSupervisor({
    storage,
    session,
    clock: () => clock.now,
    scheduler,
    infos: options.infos ?? LADDER_INFOS,
    goal: goal.source,
  })
  return { clock, session, storage, scheduler, goal, supervisor }
}

/** One fresh turn on `sessionID` that ends out of quota on `model`. */
async function runOutOfQuota(
  h: Harness,
  sessionID: string,
  model: { providerID: string; id: string },
): Promise<void> {
  await h.supervisor.handleReport({ kind: "prompt", sessionID })
  await h.supervisor.handleReport({
    kind: "model-selected",
    sessionID,
    at: h.clock.now - 1,
    model,
  })
  await h.supervisor.handleReport({ kind: "execution-started", sessionID, at: h.clock.now })
  await h.supervisor.handleReport({
    kind: "execution-failed",
    sessionID,
    at: h.clock.now,
    error: { type: "UnknownError", message: "Model quota exhausted" },
  })
  await flush()
}

/** The owned continuation's turn: admitted, runs on the recovered model, succeeds. */
async function continuationSucceeds(
  h: Harness,
  sessionID: string,
  model: { providerID: string; id: string },
): Promise<void> {
  await h.supervisor.handleReport({ kind: "prompt", sessionID })
  await h.supervisor.handleReport({
    kind: "model-selected",
    sessionID,
    at: h.clock.now,
    model,
  })
  await h.supervisor.handleReport({ kind: "execution-started", sessionID, at: h.clock.now })
  await h.supervisor.handleReport({ kind: "execution-succeeded", sessionID, at: h.clock.now })
  await flush()
}

/** The continuation's unit opens on the recovered model. */
async function continuationStarts(
  h: Harness,
  sessionID: string,
  model: { providerID: string; id: string },
): Promise<void> {
  await h.supervisor.handleReport({
    kind: "model-selected",
    sessionID,
    at: h.clock.now,
    model,
  })
  await h.supervisor.handleReport({ kind: "execution-started", sessionID, at: h.clock.now })
}

/** The host's retry hook for a 429 on the continuation's rung. */
async function retryOutOfQuota(
  h: Harness,
  sessionID: string,
  model: { providerID: string; id: string },
): Promise<{ decision: unknown }> {
  const retry = {
    sessionID,
    model,
    error: { type: "UnknownError", message: "Model quota exhausted", status: 429 },
    attempt: 1,
    decision: { retry: true as const, delay: 100 },
  }
  await h.supervisor.handleRetry(retry)
  await flush()
  return retry
}

async function executionFailed(h: Harness, sessionID: string): Promise<void> {
  await h.supervisor.handleReport({
    kind: "execution-failed",
    sessionID,
    at: h.clock.now,
    error: { type: "UnknownError", message: "Model quota exhausted" },
  })
  await flush()
}

describe("goal resume after an owned continuation", () => {
  it("resumes a goal the limit hit paused once the continuation succeeds", async () => {
    const h = harness()
    h.goal.state = {
      status: "paused",
      reason: "The session failed: Model API quota exceeded across all providers",
    }
    await runOutOfQuota(h, "s1", CLAUDE)
    expect(h.session.log).toContain(`switch:s1:openai/codex-gpt-5`)
    expect(h.session.log).toContain(CONTINUE("s1"))

    await continuationSucceeds(h, "s1", CODEX)
    expect(h.goal.log).toEqual([`get:s1`, `resume:s1`])
  })

  // The host's event pump can deliver the failed rung's terminal echo after
  // the retry veto's recovery has already prompted the next rung. That echo
  // closes the OLD unit and must not clear the resume mark the fresh delivery
  // owns; otherwise a goal pauses even though work continued elsewhere.
  it("keeps the mark when the failed rung's terminal echo lands after the next delivery", async () => {
    const h = harness({ storage: deepStorage(), infos: DEEP_INFOS })
    h.goal.state = {
      status: "paused",
      reason: "The session failed: Model API quota exceeded across all providers",
    }
    await runOutOfQuota(h, "s1", CLAUDE)
    await continuationStarts(h, "s1", CODEX)

    const retry = await retryOutOfQuota(h, "s1", CODEX)
    expect(retry.decision).toEqual({ retry: false })
    expect(h.session.log).toContain(`switch:s1:openrouter/glm-flash`)
    expect(h.session.log.filter((line) => line === CONTINUE("s1"))).toHaveLength(2)

    // The host prompt hook has run for the delivered continuation, but its
    // unit has not started when the previous rung's terminal failure lands.
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await executionFailed(h, "s1")

    await continuationStarts(h, "s1", GLM)
    await h.supervisor.handleReport({
      kind: "execution-succeeded",
      sessionID: "s1",
      at: h.clock.now,
    })
    await flush()

    expect(h.goal.log).toEqual([`get:s1`, `resume:s1`])
  })

  it("keeps the mark when the terminal echo lands before the prompt hook", async () => {
    const h = harness({ storage: deepStorage(), infos: DEEP_INFOS })
    h.goal.state = {
      status: "paused",
      reason: "The session failed: Model API quota exceeded across all providers",
    }
    await runOutOfQuota(h, "s1", CLAUDE)
    await continuationStarts(h, "s1", CODEX)
    await retryOutOfQuota(h, "s1", CODEX)
    expect(h.session.log).toContain(`switch:s1:openrouter/glm-flash`)

    // The delivered prompt has not reached the host's prompt hook yet.
    await executionFailed(h, "s1")

    await continuationStarts(h, "s1", GLM)
    await h.supervisor.handleReport({
      kind: "execution-succeeded",
      sessionID: "s1",
      at: h.clock.now,
    })
    await flush()

    expect(h.goal.log).toEqual([`get:s1`, `resume:s1`])
  })

  // The host's own stall detector pauses a goal after waiting on background
  // work (subagents, jobs) for too long. That pause is machine-generated, so
  // the first owned continuation that succeeds brings the goal back.
  it("resumes a goal the host paused while waiting on background work", async () => {
    const h = harness()
    h.goal.state = {
      status: "paused",
      reason: "Nothing ran for 30 minutes while the goal waited on background work",
    }
    await runOutOfQuota(h, "s1", CLAUDE)
    await continuationSucceeds(h, "s1", CODEX)
    expect(h.goal.log).toEqual([`get:s1`, `resume:s1`])
  })

  it("leaves a deliberately paused goal paused", async () => {
    const h = harness()
    h.goal.state = { status: "paused", reason: "Paused by the user" }
    await runOutOfQuota(h, "s1", CLAUDE)
    await continuationSucceeds(h, "s1", CODEX)
    expect(h.goal.log).toEqual([`get:s1`])
  })

  it("does nothing when the goal is active or absent", async () => {
    const h = harness()
    h.goal.state = { status: "active" }
    await runOutOfQuota(h, "s1", CLAUDE)
    await continuationSucceeds(h, "s1", CODEX)
    expect(h.goal.log).toEqual([`get:s1`])
  })

  it("does not resume when the continuation's unit failed again", async () => {
    const h = harness()
    h.goal.state = {
      status: "paused",
      reason: "The session failed: Model API quota exceeded across all providers",
    }
    await runOutOfQuota(h, "s1", CLAUDE)
    expect(h.session.log).toContain(CONTINUE("s1"))
    // The continuation unit runs and fails on the second model too: the
    // ladder is spent, work parks, nothing continued — the goal stays paused.
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: h.clock.now,
      model: CODEX,
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: h.clock.now })
    await h.supervisor.handleReport({
      kind: "execution-failed",
      sessionID: "s1",
      at: h.clock.now,
      error: { type: "UnknownError", message: "Model quota exhausted" },
    })
    await flush()
    // The parked wake never delivers: no resume while the work did not continue.
    expect(h.goal.log).toEqual([])
    // A later unrelated success on the session does not resurrect the goal either.
    h.clock.now += QUOTA_WINDOW + 1
    await continuationSucceeds(h, "s1", CLAUDE)
    expect(h.goal.log).toEqual([])
  })

  it("does not resume after the user interrupted the recovered turn", async () => {
    const h = harness()
    h.goal.state = {
      status: "paused",
      reason: "The session failed: Model API quota exceeded across all providers",
    }
    await runOutOfQuota(h, "s1", CLAUDE)
    expect(h.session.log).toContain(CONTINUE("s1"))
    await h.supervisor.handleReport({
      kind: "execution-interrupted",
      sessionID: "s1",
      at: h.clock.now,
      reason: "user",
    })
    await continuationSucceeds(h, "s1", CODEX)
    expect(h.goal.log).toEqual([])
  })

  it("survives a failing goal surface without disturbing the recovery", async () => {
    const h = harness()
    h.goal.failGet = true
    h.goal.state = { status: "paused", reason: "The session failed: quota" }
    await runOutOfQuota(h, "s1", CLAUDE)
    await expect(continuationSucceeds(h, "s1", CODEX)).resolves.toBeUndefined()
    expect(h.goal.log).toEqual([`get:s1`])

    const h2 = harness()
    h2.goal.failResume = true
    h2.goal.state = { status: "paused", reason: "The session failed: quota" }
    await runOutOfQuota(h2, "s1", CLAUDE)
    await expect(continuationSucceeds(h2, "s1", CODEX)).resolves.toBeUndefined()
    expect(h2.goal.log).toEqual([`get:s1`, `resume:s1`])
  })

  it("resumes the goal the parked wake recovered once its continuation succeeds", async () => {
    const h = harness()
    h.goal.state = {
      status: "paused",
      reason: "The session failed: Model API quota exceeded across all providers",
    }
    // First turn fails on the preferred model; the veto failover continues on
    // the second rung.
    await runOutOfQuota(h, "s1", CLAUDE)
    expect(h.session.log).toContain(CONTINUE("s1"))
    // That continuation fails too: the ladder is spent, the work parks and a
    // wake is armed at the end of the quota window.
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: h.clock.now,
      model: CODEX,
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: h.clock.now })
    await h.supervisor.handleReport({
      kind: "execution-failed",
      sessionID: "s1",
      at: h.clock.now,
      error: { type: "UnknownError", message: "Model quota exhausted" },
    })
    await flush()
    expect(parseParkedPayload(storedParked(h.storage))).toMatchObject([
      { sessionID: "s1", route: { kind: "tier", tier: "standard" }, reason: "all-blocked" },
    ])
    expect(h.scheduler.pending()).toHaveLength(1)
    expect(h.scheduler.pending()[0]?.delayMs).toBe(QUOTA_WINDOW + WAKE_GRACE_MS)
    expect(h.goal.log).toEqual([])

    // The wake fires at the window's end and delivers an owned continuation;
    // the window has lifted, so admission reclaims the preferred rung.
    h.clock.now += QUOTA_WINDOW + WAKE_GRACE_MS
    await h.scheduler.fire()
    await flush()
    expect(h.session.log).toContain(`switch:s1:anthropic/claude-sonnet-4`)
    expect(h.session.log).toContain(CONTINUE("s1"))

    // The woken continuation's turn lands and succeeds: the paused goal
    // (the host paused it when the session failed) is brought back.
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: h.clock.now,
      model: CLAUDE,
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: h.clock.now })
    await h.supervisor.handleReport({
      kind: "execution-succeeded",
      sessionID: "s1",
      at: h.clock.now,
    })
    await flush()
    expect(h.goal.log).toEqual([`get:s1`, `resume:s1`])
  })

  it("runs without a goal surface", async () => {
    const clock = { now: 1_000 }
    const session = new FakeSupervisorSession()
    const supervisor = makeSupervisor({
      storage: ladderStorage(),
      session,
      clock: () => clock.now,
      scheduler: new FakeScheduler(),
      infos: LADDER_INFOS,
    })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: clock.now - 1,
      model: CLAUDE,
    })
    await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: clock.now })
    await supervisor.handleReport({
      kind: "execution-failed",
      sessionID: "s1",
      at: clock.now,
      error: { type: "UnknownError", message: "Model quota exhausted" },
    })
    await flush()
    expect(session.log).toContain(`prompt:s1:${CONTINUATION_PROMPT}`)
  })
})
