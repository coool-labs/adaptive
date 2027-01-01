// covers: ["ADP-024", "ADP-066", "ADP-067", "ADP-069", "ADP-073", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: parked work routed to a manual model set
 * that the user deletes is HELD, never rerouted to another set and never
 * dropped. Deleted ids are never reused; an explicit cancel clears the held work.
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, rpcRaw, startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  configureSets,
  exhausted,
  poll,
  receipts,
  recovered,
  pinSession,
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

/** Install the sets, pin a fresh session to the manual set, exhaust it, and wait for the park. */
const parkOnSet = async (host: StartedHost): Promise<string> => {
  await configureSets(
    host,
    [setOf("standard", "Standard", [MODEL_B]), setOf("opus-only", "Opus only", [MODEL_A])],
    { defaultSetId: "standard" },
  )
  const session = await host.client.session.create()
  await pinSession(host, session.id, { kind: "set", setId: "opus-only" })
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
    "holds the parked continuation across the deleted set and clears it only on cancel",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const sessionID = await parkOnSet(host)
      const callsAtPark = host.provider.calls.length

      // The user deletes the set while the unit is parked on it.
      const deleted = (await rpc(host).settings.set({
        sets: [setOf("standard", "Standard", [MODEL_B])],
      })) as {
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
      // default set, nor the parked payload dropped.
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

      // Deleted set ids are never reused: re-adding the same id is rejected.
      const reused = (await rpc(host).settings.set({
        sets: [
          setOf("standard", "Standard", [MODEL_B]),
          setOf("opus-only", "Opus only", [MODEL_A]),
        ],
      })) as { ok: boolean; errors?: readonly string[] }
      expect(reused.ok).toBe(false)
      expect(reused.errors?.join(" ")).toContain("already used by a deleted set")

      // Held work stays parked and untouched even when the restored quota
      // would let another set succeed; no continuation is replayed.
      const afterHeld = await receipts(host)
      expect(succeededFor(sessionID)(afterHeld)).toBe(false)
      const afterPark = host.provider.calls.slice(callsAtPark)
      expect(afterPark.filter((call) => modelOf(call) === MODEL_B.id)).toHaveLength(0)
      expect(afterPark.filter((call) => modelOf(call) === MODEL_A.id)).toHaveLength(0)

      // Explicitly cancelling parked work releases the held record.
      const cancelled = await rpcRaw(host, "parked.cancel", { input: { sessionID } })
      expect(cancelled.ok).toBe(true)
      expect((await cancelled.json()) as { output: unknown }).toMatchObject({ output: "cancelled" })

      const snap = await status(host)
      expect(snap.parked).toBe(0)
      expect(snap.waiting).toEqual([])
      expect(snap.held).toEqual([])
      expect(snap.sets.find((set) => set.id === "opus-only")).toMatchObject({ exists: false })
    },
  )
})
