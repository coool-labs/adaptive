// covers: ["ADP-024", "ADP-066", "ADP-067"]
/**
 * Runtime E2E on a real OpenCode host: parked work routed to a manual model set
 * that the user deletes is HELD, never rerouted to another tier and never
 * dropped. Restoring the set releases the same parked continuation.
 */
import { afterAll, describe, expect, it } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"

import { rpc, startHost, type StartedHost } from "./helpers.js"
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
  settle,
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
const parkOnSet = async (host: StartedHost): Promise<string> => {
  await configureSets(host, [setOf("opus-only", "Opus only", [MODEL_A])], {
    tiers: { standard: [MODEL_B] },
  })
  const session = await host.client.session.create()
  await routeSession(host, session.id, { kind: "set", id: "opus-only" })
  host.provider.setModelScripts({ "fake-model": exhausted, "fake-model-2": exhausted })
  await host.client.session.prompt({ sessionID: session.id, text: "set-check: finish this" })
  await poll(
    () => status(host),
    (value) => value.waiting.some((entry) => entry.sessionID === session.id),
    60_000,
  )
  return session.id
}

describe("runtime e2e: deleting a parked set holds its work", () => {
  it(
    "holds the parked continuation across the deleted set and resumes it on restore",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const sessionID = await parkOnSet(host)
      const callsAtPark = host.provider.calls.length

      // The user deletes the set while the unit is parked on it.
      const deleted = (await rpc(host).settings.set({ version: 2, sets: [] })) as {
        ok: boolean
        errors?: readonly string[]
      }
      expect(deleted.ok, JSON.stringify(deleted)).toBe(true)

      const held = await status(host)
      expect(held.parked).toBe(1)
      expect(held.waiting).toEqual([])
      // Held work is visible to the user and doctor, not just counted.
      expect(held.held).toEqual([{ sessionID, route: { kind: "set", id: "opus-only" } }])
      expect(held.sets.find((set) => set.id === "opus-only")).toMatchObject({
        id: "opus-only",
        exists: false,
      })

      // Quota returns, but the deleted set must NOT be rerouted to the
      // standard tier, nor the parked payload dropped.
      host.provider.setModelScripts(recovered("held until the set returns"))
      await settle(5_000)
      const heldReceipts = await receipts(host)
      expect(succeededFor(sessionID)(heldReceipts)).toBe(false)
      expect(host.provider.calls.filter((call) => modelOf(call) === MODEL_B.id)).toHaveLength(0)
      expect(
        heldReceipts.some(
          (receipt) =>
            receipt.sessionID === sessionID &&
            receipt.decision.kind === "park" &&
            receipt.decision.reason === "all-blocked",
        ),
      ).toBe(true)

      const stillHeld = await status(host)
      expect(stillHeld.parked).toBe(1)
      expect(stillHeld.waiting).toEqual([])
      expect(stillHeld.sets.find((set) => set.id === "opus-only")).toMatchObject({
        id: "opus-only",
        exists: false,
      })

      // Restoring the set reconfigures the route the parked record waits on.
      const restored = (await rpc(host).settings.set({
        version: 2,
        sets: [setOf("opus-only", "Opus only", [MODEL_A])],
      })) as { ok: boolean; errors?: readonly string[] }
      expect(restored.ok, JSON.stringify(restored)).toBe(true)

      const after = await poll(() => receipts(host), succeededFor(sessionID), 60_000)
      expect(succeededFor(sessionID)(after), JSON.stringify(after)).toBe(true)

      const snap = await status(host)
      expect(snap.waiting).toEqual([])
      expect(snap.held).toEqual([])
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
