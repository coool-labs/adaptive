/**
 * Phone push adapter (ADP-069): one notification per parked session, keyed by
 * session so a re-park replaces the note instead of stacking, and cleared when
 * the wait ends.
 */
// covers: ["ADP-069"]
import { describe, expect, it } from "vitest"

import { waitingLabel } from "@coool/adaptive-core/flow/waiting"
import {
  phoneId,
  phoneNotifications,
  type PushDomain,
} from "../../../src/adapters/opencode/push.js"

interface Sent {
  id: string
  sessionID: string
  title: string
  body: string
  attention?: boolean
}

function fakePush(): PushDomain & { sent: Sent[]; cleared: string[][] } {
  const sent: Sent[] = []
  const cleared: string[][] = []
  return {
    sent,
    cleared,
    send: (input) => {
      sent.push(input)
      return Promise.resolve()
    },
    clear: (ids) => {
      cleared.push([...ids])
      return Promise.resolve()
    },
  }
}

describe("phone notifications", () => {
  it("keys the note by session so a re-park replaces it", () => {
    expect(phoneId("s1")).toBe("adaptive:s1")
  })

  it("sends the shared waiting label with attention", async () => {
    const push = fakePush()
    const now = Date.UTC(2026, 11, 27, 12, 0)
    const resumeAt = now + 3_600_000
    await phoneNotifications(push, () => now).waiting({ sessionID: "s1", resumeAt })
    expect(push.sent).toEqual([
      {
        id: "adaptive:s1",
        sessionID: "s1",
        title: "Adaptive paused this session",
        body: `${waitingLabel(resumeAt, now)}. Nothing was lost — it continues on its own.`,
        attention: true,
      },
    ])
  })

  it("says waiting when the resume time is not known yet", async () => {
    const push = fakePush()
    const now = Date.UTC(2026, 11, 27, 12, 0)
    await phoneNotifications(push, () => now).waiting({ sessionID: "s1", resumeAt: undefined })
    expect(push.sent[0]?.body).toBe(
      `${waitingLabel(null, now)}. Nothing was lost — it continues on its own.`,
    )
  })

  it("clears the note when the wait ends", async () => {
    const push = fakePush()
    await phoneNotifications(push, () => 0).settled("s7")
    expect(push.cleared).toEqual([["adaptive:s7"]])
  })

  it("sends a clear only after an in-flight send finishes", async () => {
    const push = fakePush()
    let release: (() => void) | undefined
    push.send = (input) => {
      push.sent.push(input)
      return new Promise<void>((resolve) => {
        release = resolve
      })
    }
    const phones = phoneNotifications(push, () => 0)
    const sent = phones.waiting({ sessionID: "s1", resumeAt: undefined })
    const cleared = phones.settled("s1")
    await Promise.resolve()
    expect(push.sent).toHaveLength(1)
    expect(push.cleared).toEqual([])
    release?.()
    await sent
    await cleared
    expect(push.cleared).toEqual([["adaptive:s1"]])
  })

  it("does not hold one session's clear behind another session's send", async () => {
    const push = fakePush()
    let release: (() => void) | undefined
    push.send = (input) => {
      push.sent.push(input)
      return new Promise<void>((resolve) => {
        release = resolve
      })
    }
    const phones = phoneNotifications(push, () => 0)
    const sent = phones.waiting({ sessionID: "s1", resumeAt: undefined })
    // s2's wait ended while s1's send is still in flight: that clear is its own
    // chain and must not wait on an unrelated session.
    await phones.settled("s2")
    expect(push.cleared).toEqual([["adaptive:s2"]])
    release?.()
    await sent
    expect(push.cleared).toEqual([["adaptive:s2"]])
  })

  it("clears even when the send failed", async () => {
    const push = fakePush()
    push.send = () => Promise.reject(new Error("push unavailable"))
    const phones = phoneNotifications(push, () => 0)
    await expect(phones.waiting({ sessionID: "s1", resumeAt: undefined })).rejects.toThrow(
      "push unavailable",
    )
    await phones.settled("s1")
    expect(push.cleared).toEqual([["adaptive:s1"]])
  })
})
