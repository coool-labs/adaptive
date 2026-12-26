// covers: ["ADP-024", "ADP-066", "ADP-067"]
/**
 * Runtime E2E on a real OpenCode host: a session explicitly routed to a manual
 * model set whose only resource is out of quota parks ON THAT SET (the
 * standard tier's model is never borrowed) and wakes on the set once the
 * quota window ends.
 */
import { afterAll, describe, expect, it } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import type { StatusSnapshot } from "@coool/adaptive-core/status"

import { startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  appliedModel,
  callPrompt,
  configureSets,
  continuationCalls,
  exhausted,
  poll,
  receipts,
  recovered,
  routeSession,
  setOf,
  status,
  succeededFor,
} from "./sets.js"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

/** The chat-completion model a captured provider call asked for, if any. */
const modelOf = (call: { body: string }): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(call.body)
    if (typeof parsed !== "object" || parsed === null || !("model" in parsed)) return undefined
    const value = (parsed as Record<string, unknown>)["model"]
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

/** Install the set, route a fresh session to it, run both models out of quota, and wait for the park. */
const parkOnSet = async (
  host: StartedHost,
): Promise<{ sessionID: string; snap: StatusSnapshot }> => {
  await configureSets(host, [setOf("opus-only", "Opus only", [MODEL_A])], {
    tiers: { standard: [MODEL_B] },
  })
  const session = await host.client.session.create()
  await routeSession(host, session.id, { kind: "set", id: "opus-only" })
  host.provider.setModelScripts({ "fake-model": exhausted, "fake-model-2": exhausted })
  await host.client.session.prompt({ sessionID: session.id, text: "set-check: finish this" })
  const snap = await poll(
    () => status(host),
    (value) => value.waiting.some((entry) => entry.sessionID === session.id),
    60_000,
  )
  return { sessionID: session.id, snap }
}

describe("runtime e2e: a parked set resumes on its own resources", () => {
  it(
    "parks on the set and resumes on the set's model without borrowing the tier",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const { sessionID, snap: waiting } = await parkOnSet(host)

      const entry = waiting.waiting.find((item) => item.sessionID === sessionID)
      expect(entry, JSON.stringify(waiting)).toMatchObject({
        route: { kind: "set", id: "opus-only" },
      })
      expect(entry?.resumeAt).toEqual(expect.any(Number))

      const parkedReceipts = await receipts(host)
      const park = parkedReceipts.find(
        (receipt) =>
          receipt.sessionID === sessionID &&
          receipt.decision.kind === "park" &&
          receipt.decision.reason === "all-blocked",
      )
      expect(park, JSON.stringify(parkedReceipts)).toBeDefined()
      expect(park?.route).toEqual({ kind: "set", id: "opus-only" })

      // Parking never borrows the standard tier's model: its resource was
      // never asked to run the unit.
      expect(host.provider.calls.filter((call) => modelOf(call) === MODEL_B.id)).toHaveLength(0)

      // Quota is back: the wake resumes the set.
      const callsAtPark = host.provider.calls.length
      host.provider.setModelScripts(recovered("resumed on the set"))
      const after = await poll(() => receipts(host), succeededFor(sessionID), 60_000)
      expect(succeededFor(sessionID)(after), JSON.stringify(after)).toBe(true)

      const snap = await status(host)
      expect(snap.waiting).toEqual([])
      expect(snap.parked).toBe(0)
      expect(appliedModel(after, sessionID)).toEqual(MODEL_A)

      const afterPark = host.provider.calls.slice(callsAtPark)
      expect(continuationCalls(afterPark)).toBe(1)
      const continuations = afterPark.filter((call) => callPrompt(call) === CONTINUATION_PROMPT)
      expect(continuations).toHaveLength(1)
      expect(continuations[0] === undefined ? undefined : modelOf(continuations[0])).toBe(
        MODEL_A.id,
      )
      expect(host.provider.calls.filter((call) => modelOf(call) === MODEL_B.id)).toHaveLength(0)
    },
  )
})
