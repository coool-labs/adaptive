/**
 * Phone surface (ADP-069): parking notifies the paired phone, and every way a
 * wait ends clears the note. The mobile app sees no finished turn while work
 * is parked, so without this the session just looks stalled.
 */
// covers: ["ADP-069"]
import { describe, expect, it } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { MAX_PARKED_ATTEMPTS } from "@coool/adaptive-core/execution/parking/plan"
import { WAKE_GRACE_MS } from "@coool/adaptive-core/execution/parking/wake"
import { DEFAULT_HEALTH_CONFIG } from "@coool/adaptive-core/health/resource-health/types"
import { parseParkedPayload } from "@coool/adaptive-core/state/parked-work/index"
import { PARKED_KEY } from "@coool/adaptive-core/state/parked-work/types"
import { processLedger } from "../../src/adapters/opencode/process-ledger.js"
import type { PhoneNotifications } from "../../src/adapters/opencode/push.js"
import {
  activeStorage,
  FakeScheduler,
  FakeSupervisorSession,
  flush,
  makeSupervisor,
  ref,
  seed,
  storedParked,
} from "./helpers.js"

const QUOTA_WINDOW = DEFAULT_HEALTH_CONFIG.defaultQuotaWindowMs
const PROMPT = { kind: "prompt", sessionID: "s1" } as const
const CONTINUE = `prompt:s1:${CONTINUATION_PROMPT}`

interface PhoneCalls {
  readonly waiting: { sessionID: string; resumeAt: number | undefined }[]
  readonly settled: string[]
}

function fakePhones(options: { failWaiting?: boolean; failSettled?: boolean } = {}): {
  port: PhoneNotifications
  calls: PhoneCalls
} {
  const calls: PhoneCalls = { waiting: [], settled: [] }
  return {
    calls,
    port: {
      waiting: (input) => {
        calls.waiting.push(input)
        return options.failWaiting === true
          ? Promise.reject(new Error("push unavailable"))
          : Promise.resolve()
      },
      settled: (sessionID) => {
        calls.settled.push(sessionID)
        return options.failSettled === true
          ? Promise.reject(new Error("push unavailable"))
          : Promise.resolve()
      },
    },
  }
}

function harness(
  port: PhoneNotifications,
  storage = activeStorage(),
  session = new FakeSupervisorSession(),
) {
  const clock = { now: 1_000 }
  const scheduler = new FakeScheduler()
  const supervisor = makeSupervisor({
    storage,
    session,
    scheduler,
    clock: () => clock.now,
    ledger: processLedger({}),
    phones: port,
  })
  return { clock, session, storage, scheduler, supervisor }
}

function quotaFailure(at: number) {
  return {
    kind: "execution-failed",
    sessionID: "s1",
    at,
    error: { type: "UnknownError", message: "Model quota exhausted" },
  } as const
}

/** One s1 turn on `id` that ends out of quota and starts its recovery. */
async function runOutOfQuota(h: ReturnType<typeof harness>, id: string): Promise<void> {
  const { supervisor, clock } = h
  await supervisor.handleReport(PROMPT)
  await supervisor.handleReport({
    kind: "model-selected",
    sessionID: "s1",
    at: clock.now - 1,
    model: ref("prov", id),
  })
  await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: clock.now })
  await supervisor.handleReport(quotaFailure(clock.now))
  await flush()
}

/** Runs s1 into both standard models' quota (prov/a, then prov/b), parking it. */
async function exhaustBoth(h: ReturnType<typeof harness>): Promise<void> {
  await runOutOfQuota(h, "a")
  await runOutOfQuota(h, "b")
}

describe("parked-work phone notifications", () => {
  it("tells the phone why the session stopped and when capacity returns", async () => {
    const { port, calls } = fakePhones()
    const h = harness(port)
    await exhaustBoth(h)
    expect(parseParkedPayload(storedParked(h.storage))).toHaveLength(1)
    expect(calls.waiting).toEqual([{ sessionID: "s1", resumeAt: 1_000 + QUOTA_WINDOW }])
    // Still waiting, so the note stays.
    expect(calls.settled).toEqual([])
  })

  it("clears the note once the continuation lands", async () => {
    const { port, calls } = fakePhones()
    const h = harness(port)
    await exhaustBoth(h)
    h.clock.now += QUOTA_WINDOW + WAKE_GRACE_MS
    await h.scheduler.fire()
    // The pre-park recovery to prov/b, then the wake continuing on prov/a.
    expect(h.session.log.filter((line) => line === CONTINUE)).toHaveLength(2)
    expect(calls.settled).toEqual(["s1"])
  })

  it("clears the note when the user takes the parked session over", async () => {
    const { port, calls } = fakePhones()
    const h = harness(port)
    await exhaustBoth(h)
    await h.supervisor.handleReport({ kind: "execution-succeeded", sessionID: "s1", at: 50 })
    await h.supervisor.handleReport(PROMPT)
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
    expect(calls.settled).toEqual(["s1"])
  })

  it("clears the note when the resume budget is spent", async () => {
    const storage = activeStorage()
    seed(storage, PARKED_KEY, {
      parked: [
        {
          id: "u1",
          sessionID: "s1",
          route: { kind: "tier", tier: "standard" },
          reason: "all-blocked",
          parkedAt: 5,
          attempts: MAX_PARKED_ATTEMPTS - 1,
        },
      ],
    })
    const { port, calls } = fakePhones()
    const h = harness(port, storage)
    await h.supervisor.settings()
    await flush()
    h.clock.now += QUOTA_WINDOW + WAKE_GRACE_MS
    await h.scheduler.fire()
    await exhaustBoth(h)
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
    expect(calls.settled).toContain("s1")
    expect((await h.supervisor.status()).waiting).toEqual([])
  })

  it("keeps parking when the phone cannot be reached", async () => {
    const { port, calls } = fakePhones({ failWaiting: true })
    const h = harness(port)
    await exhaustBoth(h)
    expect(calls.waiting).toHaveLength(1)
    // The failure surfaced after the record was stored; parking stands.
    expect(parseParkedPayload(storedParked(h.storage))).toHaveLength(1)
    expect((await h.supervisor.status()).waiting).toHaveLength(1)
  })

  it("clears the note when the user cancels the wait", async () => {
    const { port, calls } = fakePhones()
    const h = harness(port)
    await exhaustBoth(h)
    await expect(h.supervisor.cancelParked("s1")).resolves.toBe("cancelled")
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
    expect(calls.settled).toEqual(["s1"])
  })

  it("re-sends the note when a resume fails and the work parks again", async () => {
    const { port, calls } = fakePhones()
    const h = harness(port, activeStorage(), new FakeSupervisorSession({ failPrompt: true }))
    await exhaustBoth(h)
    h.clock.now += QUOTA_WINDOW + WAKE_GRACE_MS
    await h.scheduler.fire()
    // The attempt cleared the stale note; re-parking sent a fresh one, so the
    // phone still says the session is waiting instead of looking finished.
    expect(calls.settled).toEqual(["s1"])
    expect(calls.waiting).toHaveLength(2)
    expect(parseParkedPayload(storedParked(h.storage))).toHaveLength(1)
  })

  it("keeps resuming when the note cannot be cleared", async () => {
    const { port, calls } = fakePhones({ failSettled: true })
    const h = harness(port)
    await exhaustBoth(h)
    h.clock.now += QUOTA_WINDOW + WAKE_GRACE_MS
    await h.scheduler.fire()
    // The pre-park recovery to prov/b, then the wake continuing on prov/a.
    expect(h.session.log.filter((line) => line === CONTINUE)).toHaveLength(2)
    expect(calls.settled).toEqual(["s1"])
  })
})
