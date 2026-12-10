// covers: ["ADP-025", "ADP-028"]
import { describe, expect, it } from "vitest"

import {
  GOAL_RESUME_BURST,
  GOAL_RESUME_REFILL_MS,
  goalResumeTokens,
  shouldResumeGoal,
} from "../../../src/execution/continuation/goal.js"

describe("shouldResumeGoal", () => {
  it("resumes a goal the host paused over a session failure", () => {
    expect(
      shouldResumeGoal({
        status: "paused",
        reason: "The session failed: Model API quota exceeded across all providers",
      }),
    ).toBe(true)
  })

  // The host's stall detector pauses the goal when a session waited on
  // background work (subagents, jobs) without producing a message. That pause
  // is machine-generated like the session-failure one: the work being waited
  // on is exactly what an owned continuation resuming the goal continues.
  it("resumes a goal the host paused over background work", () => {
    for (const reason of [
      "Nothing ran for 5 minutes while the goal waited on background work",
      "Nothing ran for 30 minutes while the goal waited on background work",
      "Nothing ran for 1 minute while the goal waited on background work",
    ]) {
      expect(shouldResumeGoal({ status: "paused", reason })).toBe(true)
    }
  })

  // The host writes these without any user intent: a restart or a failed
  // reviewer must not leave a goal parked until someone happens to look.
  it("resumes the pauses the host writes on its own", () => {
    for (const reason of [
      "The server restarted while the goal was active",
      "The goal stopped after an error",
      "The goal reviewer gave no usable verdict",
    ]) {
      expect(shouldResumeGoal({ status: "paused", reason })).toBe(true)
    }
  })

  it("leaves every deliberate pause paused", () => {
    const deliberate = [
      "Paused by the user",
      "Stopped by the user",
      "Not making progress: the reviewer found no tool calls",
      "The goal reviewer's request is too large for the model",
      "Nothing ran for 30 minutes",
      "Nothing ran for 30 minutes while the goal waited on background work. Paused by the user",
      "Reached the limit of 50 rounds",
    ]
    for (const reason of deliberate) {
      expect(shouldResumeGoal({ status: "paused", reason })).toBe(false)
    }
  })

  it("ignores the reason on non-paused goals and missing reasons", () => {
    expect(shouldResumeGoal({ status: "active" })).toBe(false)
    expect(shouldResumeGoal({ status: "complete" })).toBe(false)
    expect(shouldResumeGoal({ status: "paused" })).toBe(false)
  })

  it("treats an absent goal as nothing to resume", () => {
    expect(shouldResumeGoal(null)).toBe(false)
    expect(shouldResumeGoal(undefined)).toBe(false)
  })
})

describe("goalResumeTokens", () => {
  it("starts a goal with a full burst", () => {
    expect(goalResumeTokens(undefined, 1_000)).toEqual({ tokens: GOAL_RESUME_BURST, at: 1_000 })
  })

  it("leaves a budget alone until a whole period has passed", () => {
    const budget = { tokens: 1, at: 5_000 }
    expect(goalResumeTokens(budget, 5_000)).toBe(budget)
    expect(goalResumeTokens(budget, 4_000)).toBe(budget)
    expect(goalResumeTokens(budget, 5_000 + GOAL_RESUME_REFILL_MS - 1)).toBe(budget)
  })

  it("refills one token per elapsed period and keeps the partial period", () => {
    expect(goalResumeTokens({ tokens: 0, at: 0 }, GOAL_RESUME_REFILL_MS * 2 + 7)).toEqual({
      tokens: 2,
      at: GOAL_RESUME_REFILL_MS * 2,
    })
  })

  it("caps the refill at the burst", () => {
    expect(goalResumeTokens({ tokens: 1, at: 0 }, GOAL_RESUME_REFILL_MS * 10)).toEqual({
      tokens: GOAL_RESUME_BURST,
      at: GOAL_RESUME_REFILL_MS * 10,
    })
  })
})
